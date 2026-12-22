// ==UserScript==
// @name         Torn Stock Ledger
// @namespace    https://github.com/Eaglewing91
// @version      1.6.4
// @author       Eaglewing [571041]
// @homepageURL  https://github.com/Eaglewing91/torn-day-trader-logbook
// @updateURL    https://raw.githubusercontent.com/Eaglewing91/torn-day-trader-logbook/main/torn-day-trader-logbook.user.js
// @downloadURL  https://raw.githubusercontent.com/Eaglewing91/torn-day-trader-logbook/main/torn-day-trader-logbook.user.js
// @description  View your Torn stock trades, costs, fees and profit for 7/14/30 days, custom dates or your full account history. Uses only your own API data; your key and trades are stored locally and never shared. Requires a Custom key (user log, profile, stocks; torn stocks) or a Full Access key.
// @match        https://www.torn.com/*
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @connect      api.torn.com
// @license      MIT
// ==/UserScript==

// Terms of Service (also shown in-page via the ToS button next to the key box)
// | Data Storage            | Data Sharing | Purpose of Use                                   | Key Storage & Sharing                        | Key Access Level                                       |
// |-------------------------|--------------|--------------------------------------------------|----------------------------------------------|--------------------------------------------------------|
// | Only locally            | Nobody       | Non malicious statistical analysis (own stock    | Stored locally (Tampermonkey) / Not shared;  | Custom - user: log, profile, stocks, networth,         |
// | (Tampermonkey storage)  |              | trades, stock value, stock profit and networth)  | used only for api.torn.com calls             | personalstats; torn: stocks, items, pawnshop (or Full)  |
//
// On the Stocks page a "Torn Stock Ledger" link is added to the header. On the
// ledger URL the stock application is replaced with the ledger page.
// Tracking: while any Torn page is open, one tab reads your stock value from the
// API about once a minute, along with any new trades, and your networth and stock profit once an hour.
// Network use: only calls to api.torn.com, with the key sent in the
// Authorization header. If Torn's older v1 API rejects the header, the v1 calls
// (stock prices, holdings, networth, stock profit and item values) send the key
// in the address instead, still only to api.torn.com. Nothing is requested from
// torn.com pages and no data is sent anywhere else.
(function () {
  'use strict';

  const STOCKS_URL = '/page.php?sid=stocks';
  const LEDGER_URL = STOCKS_URL + '&ewStockLedger=1';
  const API = 'https://api.torn.com';
  const DAY = 86400;
  const PAGE_LIMIT = 100;
  const WINDOW = 90 * DAY;
  const STOCK_BUY = 5510;
  const STOCK_SELL = 5511;
  const RECENT_GAP = 60;          // seconds: the last minute is re-checked next time
  const FLUSH_EVERY = 10;         // API windows between cache writes
  const ROWS_PER_PAGE = 100;      // trades rendered per "Show more"
  const LOCK_STALE = 90000;       // ms before another tab's import lock is ignored
  const STOCK_MAP_TTL = 3600000;  // ms between stock-name refreshes for unknown IDs
  const TAB_ID = Math.random().toString(36).slice(2);

  // Earlier storage keys are kept so already-imported history carries over.
  const KEY = Object.freeze({
    api: 'tdtl_history_test_api_key_v111exp',
    range: 'tdtl_history_test_last_range_v111exp',
    from: 'tdtl_history_test_custom_from_v111exp',
    to: 'tdtl_history_test_custom_to_v111exp',
    stockMap: 'tdtl_history_test_stock_map_v111exp',
    manual: 'tdtl_history_test_manual_buys_v111exp',
    ticker: 'tdtl_history_test_active_ticker_v111exp',
    logs: 'tdtl_history_test_log_cache_v111exp',
    coverage: 'tdtl_history_test_stock_cov_v1110test',
    signup: 'torn_stock_ledger_signup_v1',
    stockMapTs: 'torn_stock_ledger_stock_map_ts_v1',
    lock: 'torn_stock_ledger_import_lock_v1',
    compacted: 'torn_stock_ledger_compacted_v1',
    pause: 'torn_stock_ledger_api_pause_v1',
    v1Query: 'torn_stock_ledger_v1_query_key_v1',
    holdings: 'torn_stock_ledger_holdings_v1',
    excluded: 'torn_stock_ledger_excluded_v1',
    live: 'torn_stock_ledger_live_v1',
    liveHold: 'torn_stock_ledger_live_holdings_v1',
    blocks: 'torn_stock_ledger_benefit_blocks_v1',
    trackState: 'torn_stock_ledger_track_state_v1',
    payoutValues: 'torn_stock_ledger_payout_values_v1',
    sold: 'torn_stock_ledger_sold_now_v1',
    tradesAt: 'torn_stock_ledger_trades_changed_v1',
    marks: 'torn_stock_ledger_sale_marks_v1',
    settings: 'torn_stock_ledger_settings_v1',
    track: 'torn_stock_ledger_track_v1',
    pollLock: 'torn_stock_ledger_track_lock_v1',
    section: 'torn_stock_ledger_section_v1'
  });
  const API_COMMENT = 'StockLedger';
  // TornPDA swaps this placeholder for the user's key. It is split so PDA's
  // substitution never rewrites the comparison itself.
  const PDA_KEY = '###PDA-APIKEY###';
  const PDA_PLACEHOLDER = '###' + 'PDA-APIKEY' + '###';

  let activeAbort = null;
  let lockHeld = false;

  class Cancelled extends Error {
    constructor() {
      super('Import cancelled. Everything fetched so far was saved.');
      this.name = 'Cancelled';
    }
  }

  const now = () => Math.floor(Date.now() / 1000);
  const readObject = (key) => {
    const value = GM_getValue(key, {});
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  };
  const number = (value) => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string') return null;
    const clean = value.replace(/[^\d.-]/g, '');
    if (!clean || clean === '-' || clean === '.') return null;
    const parsed = Number(clean);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const currency = (value, decimals = 0) => value == null ? '—' :
    '$' + Number(value).toLocaleString(undefined, {
      minimumFractionDigits: decimals, maximumFractionDigits: decimals
    });
  const quantity = (value) => Number(value).toLocaleString();
  // All dates and times use Torn City Time (UTC).
  const when = (timestamp) =>
    new Date(timestamp * 1000).toLocaleString(undefined, { timeZone: 'UTC' }) + ' TCT';
  const clock = (timestamp) => new Date(timestamp * 1000).toLocaleTimeString(undefined,
    { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hour12: false }) + ' TCT';
  const stamp = (timestamp) => new Date(timestamp * 1000).toISOString().slice(0, 19).replace('T', ' ');

  // Cancellable delay: rejects with Cancelled if the user presses Cancel.
  const wait = (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Cancelled());
    const onAbort = () => { clearTimeout(timer); reject(new Cancelled()); };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

  // Custom dates are read as Torn City Time (UTC), midnight to midnight.
  function dateBoundary(text, end = false) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return NaN;
    const [y, m, d] = text.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, d, end ? 23 : 0, end ? 59 : 0, end ? 59 : 0));
    if (date.getUTCFullYear() !== y || date.getUTCMonth() + 1 !== m || date.getUTCDate() !== d) return NaN;
    return Math.floor(date.getTime() / 1000);
  }

  // ---------- Import lock (stops two tabs overwriting each other's cache) ----------
  // The background read marks its lock, so an import you start takes over from it
  // straight away instead of waiting. Saves merge, so neither can undo the other.
  function acquireLock(background = false) {
    if (lockHeld) return false;
    const lock = GM_getValue(KEY.lock, null);
    if (lock && lock.owner !== TAB_ID && Date.now() - Number(lock.ts) < LOCK_STALE &&
        (background || !lock.background)) return false;
    lockHeld = background ? 'background' : 'import';
    GM_setValue(KEY.lock, { owner: TAB_ID, ts: Date.now(), background });
    return true;
  }
  function heartbeat() {
    if (lockHeld && GM_getValue(KEY.lock, null)?.owner === TAB_ID) {
      GM_setValue(KEY.lock, { owner: TAB_ID, ts: Date.now(), background: lockHeld === 'background' });
    }
  }
  function releaseLock() {
    if (!lockHeld) return;
    if (GM_getValue(KEY.lock, null)?.owner === TAB_ID) GM_setValue(KEY.lock, null);
    lockHeld = false;
  }
  // Stops this tab's background trade read and waits for it to finish.
  let backgroundRead = null;
  async function stopBackgroundRead() {
    if (!backgroundRead) return;
    backgroundRead.abort.abort();
    await backgroundRead.done;
  }
  window.addEventListener('pagehide', releaseLock);

  // ---------- Coverage (which date ranges have been fully fetched) ----------
  function normalizeCoverage(intervals) {
    const sorted = (Array.isArray(intervals) ? intervals : [])
      .map(pair => [Number(pair?.[0]), Number(pair?.[1])])
      .filter(([start, end]) => Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end)
      .sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const interval of sorted) {
      const previous = merged[merged.length - 1];
      if (previous && interval[0] <= previous[1] + 1) {
        previous[1] = Math.max(previous[1], interval[1]);
      } else {
        merged.push([...interval]);
      }
    }
    return merged;
  }

  function coverage() {
    return normalizeCoverage(GM_getValue(KEY.coverage, []));
  }

  function missingIntervals(start, end) {
    let cursor = start;
    const missing = [];
    for (const [a, b] of coverage()) {
      if (b < cursor) continue;
      if (a > end) break;
      if (a > cursor) missing.push([cursor, Math.min(a - 1, end)]);
      cursor = Math.max(cursor, b + 1);
      if (cursor > end) break;
    }
    if (cursor <= end) missing.push([cursor, end]);
    return missing;
  }

  function windowsFor(intervals) {
    const windows = [];
    for (const [start, end] of [...intervals].reverse()) {
      for (let last = end; last >= start;) {
        const first = Math.max(start, last - WINDOW + 1);
        windows.push([first, last]);
        last = first - 1;
      }
    }
    return windows;
  }

  // ---------- API ----------
  const KEY_HELP = 'Use a Custom key with user → log, profile, stocks, networth and personalstats and torn → stocks, items and pawnshop, or a Full Access key.';
  const API_ERRORS = {
    1: 'No API key reached Torn. Enter your key and try again.',
    2: 'Incorrect API key. Check the key and try again.',
    8: 'Torn has temporarily blocked API requests from your IP address.',
    9: 'Torn\'s API is temporarily disabled.',
    10: 'This key\'s owner is in federal jail, so the key cannot be used.',
    13: 'This key is disabled because its owner has been inactive.',
    14: 'This key has reached its daily read limit.',
    16: 'This key\'s access level is too low. ' + KEY_HELP,
    18: 'This key is paused. Unpause it in your Torn API settings.',
    24: 'Torn\'s API is temporarily closed.'
  };
  // Errors that pause every API call (in all tabs) until the given time.
  const PAUSE_FOR = {
    8: () => Date.now() + 600000,
    9: () => Date.now() + 600000,
    24: () => Date.now() + 600000,
    14: () => { const d = new Date(); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1); }
  };
  const TEMPORARY = new Set([0, 15, 17]); // unknown / temporary / backend errors: retry

  class ApiError extends Error {
    constructor(code, message) {
      super(message);
      this.name = 'ApiError';
      this.code = code;
    }
  }

  function pauseMessage() {
    const pause = GM_getValue(KEY.pause, null);
    if (!pause || !(Number(pause.until) > Date.now())) return null;
    return (pause.reason || 'API calls are paused.') + ' The ledger will not call the API again until ' +
      new Date(Number(pause.until)).toLocaleTimeString(undefined, { timeZone: 'UTC', hour: '2-digit', minute: '2-digit' }) +
      ' TCT.';
  }

  // One GET request. Tampermonkey's GM_xmlhttpRequest first (no CORS limits
  // on the Authorization header), then TornPDA's handler, then fetch.
  function httpGet(url, headers, signal) {
    if (signal?.aborted) return Promise.reject(new Cancelled());
    const headerOf = (raw) => (name) => {
      const match = String(raw || '').match(new RegExp('^' + name + ':\\s*(.*)$', 'im'));
      return match ? match[1].trim() : null;
    };
    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise((resolve, reject) => {
        let request = null;
        const onAbort = () => { try { request?.abort(); } catch {} reject(new Cancelled()); };
        signal?.addEventListener('abort', onAbort, { once: true });
        const done = (fn) => (value) => { signal?.removeEventListener('abort', onAbort); fn(value); };
        request = GM_xmlhttpRequest({
          method: 'GET', url, headers, timeout: 30000, anonymous: true,
          onload: done(r => resolve({ status: r.status, text: r.responseText, header: headerOf(r.responseHeaders) })),
          onerror: done(() => reject(new Error('Network error'))),
          ontimeout: done(() => reject(new Error('Request timed out')))
        });
      });
    }
    if (typeof window.PDA_httpGet === 'function') {
      return Promise.resolve(window.PDA_httpGet(url, headers)).then(r => {
        if (signal?.aborted) throw new Cancelled();
        return { status: Number(r?.status) || 200, text: r?.responseText ?? '', header: headerOf(r?.responseHeaders) };
      });
    }
    return fetch(url, { headers, cache: 'no-store', signal }).then(async r => ({
      status: r.status, text: await r.text(), header: (name) => r.headers.get(name)
    }));
  }

  const attempts = [];
  // The key travels in the Authorization header. keyInQuery is only used if
  // Torn's v1 API rejects the header (see v1).
  async function apiJSON(path, params, report = () => {}, { key, keyInQuery = false, signal = activeAbort?.signal } = {}) {
    const url = new URL(path, API);
    const query = new URLSearchParams({ ...params, comment: API_COMMENT });
    if (keyInQuery) query.set('key', key);
    url.search = query.toString();
    const headers = keyInQuery ? {} : { Authorization: 'ApiKey ' + key };
    for (let retry = 0; retry < 4; retry++) {
      if (signal?.aborted) throw new Cancelled();
      const paused = pauseMessage();
      if (paused) throw new Error(paused);
      const current = Date.now();
      while (attempts.length && current - attempts[0] >= 60000) attempts.shift();
      if (attempts.length >= 45) {
        const delay = 61000 - (current - attempts[0]);
        report('Waiting ' + Math.ceil(delay / 1000) + 's for the API request limit…');
        await wait(delay, signal);
        while (attempts.length && Date.now() - attempts[0] >= 60000) attempts.shift();
      }
      attempts.push(Date.now());
      heartbeat();
      let response;
      let data;
      try {
        response = await httpGet(url.href, headers, signal);
        data = JSON.parse(response.text);
      } catch (error) {
        if (error instanceof Cancelled || signal?.aborted) throw new Cancelled();
        if (retry === 3) throw new Error('Could not reach the Torn API (' + (error.message || error) + ').');
        report('Connection interrupted; retrying…');
        await wait(2000 * (retry + 1), signal);
        continue;
      }
      const code = data?.error ? Number(data.error.code) : null;
      if (response.status === 429 || response.status === 503 || code === 5) {
        if (retry === 3) throw new Error('Torn is still rate limiting requests. Try again to continue.');
        const after = Number(response.header('Retry-After'));
        const delay = Number.isFinite(after) && after > 0 ? Math.min(after, 300) * 1000 + 1000 : 65000;
        report('Torn is rate limiting requests; waiting ' + Math.round(delay / 1000) + 's…');
        await wait(delay, signal);
        continue;
      }
      if (code != null && TEMPORARY.has(code) && retry < 3) {
        report('Torn API error ' + code + '; retrying…');
        await wait(5000 * (retry + 1), signal);
        continue;
      }
      if (code != null) {
        const message = API_ERRORS[code] || 'API error ' + code + ': ' + data.error.error;
        if (PAUSE_FOR[code]) {
          GM_setValue(KEY.pause, { until: PAUSE_FOR[code](), reason: message });
          throw new ApiError(code, pauseMessage() || message);
        }
        throw new ApiError(code, message);
      }
      if (response.status < 200 || response.status >= 300 || !data) {
        throw new Error('Unexpected API response (HTTP ' + response.status + ').');
      }
      return data;
    }
    throw new Error('Could not reach the Torn API.');
  }

  // Torn's older v1 API. The key goes in the header; if v1 rejects that (error 1
  // or 2), it is sent in the address instead and that choice is remembered.
  async function v1(key, path, params, report, signal) {
    const keyInQuery = Boolean(GM_getValue(KEY.v1Query, false));
    try {
      return await apiJSON(path, params, report, { key, keyInQuery, signal });
    } catch (error) {
      if (keyInQuery || !(error instanceof ApiError) || (error.code !== 1 && error.code !== 2)) throw error;
      const data = await apiJSON(path, params, report, { key, keyInQuery: true, signal });
      GM_setValue(KEY.v1Query, true);
      return data;
    }
  }
  const objectOf = (value) => value && typeof value === 'object' ? value : {};

  // One stock's purchases as Torn records them, each with its own shares, buy
  // price and date. Shares Torn lists without a purchase become one ':rest' entry.
  function purchasesOf(id, stock) {
    const list = [];
    let listed = 0;
    for (const [txid, purchase] of Object.entries(objectOf(stock?.transactions))) {
      const shares = Number(purchase?.shares);
      const price = Number(purchase?.bought_price);
      const time = Number(purchase?.time_bought);
      if (!(shares > 0) || !/^[A-Za-z0-9_-]{1,40}$/.test(String(txid))) continue;
      listed += shares;
      list.push({ id: id + ':' + txid, stock: id, shares,
        price: price > 0 ? price : null, time: Number.isSafeInteger(time) && time > 0 ? time : 0 });
    }
    const rest = Number(stock?.total_shares) - listed;
    if (rest > 0) list.push({ id: id + ':rest', stock: id, shares: rest, price: null, time: 0 });
    return list;
  }

  // Your current holdings, saved so the Holdings tab shows without a call.
  async function holdingsFor(key, report) {
    let data;
    try {
      data = await v1(key, '/user/', { selections: 'stocks' }, report);
    } catch (error) {
      if (error instanceof ApiError && error.code === 16) {
        const saved = { at: now(), list: [], error: 'access' };
        GM_setValue(KEY.holdings, saved);
        return saved;
      }
      throw error;
    }
    const list = [];
    for (const [key, stock] of Object.entries(objectOf(data?.stocks))) {
      const id = String(stock?.stock_id ?? key);
      if (/^\d{1,6}$/.test(id)) list.push(...purchasesOf(id, stock));
    }
    const saved = { at: now(), list };
    GM_setValue(KEY.holdings, saved);
    // Forget block ticks for holdings that have since been sold. An empty reply
    // never clears them, in case Torn simply left the holdings out.
    if (list.length) {
      const excluded = readObject(KEY.excluded);
      const kept = {};
      for (const item of list) if (excluded[item.id] || excluded[item.stock + ':all']) kept[item.id] = true;
      if (Object.keys(kept).sort().join() !== Object.keys(excluded).sort().join()) GM_setValue(KEY.excluded, kept);
    }
    return saved;
  }

  // The newest holdings on record, from the minute reads or the Holdings tab.
  // Null when none have been read yet.
  function newestHoldings() {
    const live = readObject(KEY.liveHold), saved = readObject(KEY.holdings);
    const liveAt = Array.isArray(live.list) ? Number(live.at) || 0 : 0;
    const savedAt = Array.isArray(saved.list) && !saved.error ? Number(saved.at) || 0 : 0;
    if (!liveAt && !savedAt) return null;
    return liveAt >= savedAt ? live.list.map(h => ({ id: String(h?.id || ''), stock: String(h?.id || '').split(':')[0],
      shares: Number(h?.n), price: Number.isFinite(h?.c) ? h.c / h.n : null, time: Number(h?.t) || 0 })) : saved.list;
  }
  // Holdings ticked as benefit blocks.
  function tickedBlocks() {
    const excluded = readObject(KEY.excluded);
    return (newestHoldings() || []).filter(item => excluded[item.id] && item.shares > 0);
  }

  // Stock names are cached, but refreshed (at most hourly) when a trade
  // references a stock ID the cache does not know, e.g. a newly added stock.
  async function stockMapFor(key, report) {
    const saved = readObject(KEY.stockMap);
    const used = new Set(Object.values(readObject(KEY.logs))
      .map(log => String(log?.data?.stock ?? '')).filter(Boolean));
    // Older caches have no benefit block sizes; they are loaded once on the next import.
    const unknown = [...used].some(id => !saved[id]);
    const needBlocks = Object.values(saved).some(stock => !stock || typeof stock !== 'object' || !('block' in stock));
    const fresh = Date.now() - Number(GM_getValue(KEY.stockMapTs, 0)) < STOCK_MAP_TTL;
    if (Object.keys(saved).length && !needBlocks && (!unknown || fresh)) return saved;
    try {
      const data = await v1(key, '/torn/', { selections: 'stocks' }, report);
      const map = { ...saved };
      for (const [id, stock] of Object.entries(data.stocks || {})) {
        map[id] = { acronym: stock.acronym || stock.name || id, name: stock.name || id,
          block: Number(stock.benefit?.requirement) > 0 ? Number(stock.benefit.requirement) : 0 };
      }
      GM_setValue(KEY.stockMap, map);
      GM_setValue(KEY.stockMapTs, Date.now());
      return map;
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      return saved;
    }
  }

  async function accountSignup(key, report) {
    const saved = Number(GM_getValue(KEY.signup, 0));
    if (Number.isSafeInteger(saved) && saved > 0 && saved <= now()) return saved;
    const data = await apiJSON('/v2/user/profile', {}, report, { key });
    const signup = Number(data.profile?.signed_up);
    if (!Number.isSafeInteger(signup) || signup <= 0 || signup > now()) {
      throw new Error('Could not read your account creation date.');
    }
    GM_setValue(KEY.signup, signup);
    return signup;
  }

  // Only the fields the ledger uses are stored, which keeps the cache small.
  function compactTrade(entry) {
    const d = entry?.data || {};
    return {
      id: String(entry.id), timestamp: Number(entry.timestamp), log: Number(entry.log),
      data: { stock: d.stock, amount: d.amount, price: d.price, worth: d.worth }
    };
  }

  function normalizeTrade(raw) {
    const id = raw?.id == null ? '' : String(raw.id);
    const timestamp = Number(raw?.timestamp);
    const type = Number(raw?.details?.id);
    if (!id || !Number.isSafeInteger(timestamp) || (type !== STOCK_BUY && type !== STOCK_SELL)) {
      throw new Error('The API returned an unexpected stock trade.');
    }
    return compactTrade({ id, timestamp, log: type, data: raw.data });
  }

  // One-time shrink of caches written by earlier versions.
  function migrateCache() {
    if (GM_getValue(KEY.compacted, false)) return;
    const cache = readObject(KEY.logs);
    const compacted = {};
    for (const [id, entry] of Object.entries(cache)) {
      if (entry && entry.id != null) compacted[id] = compactTrade(entry);
    }
    GM_setValue(KEY.logs, compacted);
    GM_setValue(KEY.compacted, true);
  }

  // Fetches every date range not yet covered between start and end. Trades and
  // coverage are written together in batches, so an interrupted import never
  // marks dates as checked without their trades being saved. The final minute
  // is never marked covered, so trades still being logged are picked up later.
  // Each save merges into what is stored at that moment.
  async function importRange(key, start, end, report, signal) {
    const cap = Math.min(end, now() - RECENT_GAP);
    const queue = windowsFor(missingIntervals(start, end));
    const total = queue.reduce((sum, [a, b]) => sum + (b - a + 1), 0);
    const cache = readObject(KEY.logs);
    let covered = [];
    let pending = {};
    let dirty = 0;
    let done = 0;
    let requests = 0;
    let added = 0;
    const percent = () => total ? Math.min(100, Math.floor(done * 100 / total)) : 100;
    const flush = () => {
      if (!dirty && !covered.length) return;
      if (dirty) {
        GM_setValue(KEY.logs, { ...readObject(KEY.logs), ...pending });
        GM_setValue(KEY.tradesAt, Date.now());
      }
      if (covered.length) GM_setValue(KEY.coverage, normalizeCoverage([...coverage(), ...covered]));
      covered = [];
      pending = {};
      dirty = 0;
    };
    try {
      while (queue.length) {
        const [first, last] = queue[0];
        report({ percent: percent(), message: 'Checking ' + new Date(first * 1000).toLocaleDateString(undefined, { timeZone: 'UTC' }) +
          ' – ' + new Date(last * 1000).toLocaleDateString(undefined, { timeZone: 'UTC' }) + '…' });
        const data = await apiJSON('/v2/user/log', {
          log: STOCK_BUY + ',' + STOCK_SELL, limit: PAGE_LIMIT, from: first, to: last
        }, message => report({ percent: percent(), message }), { key, ...(signal ? { signal } : {}) });
        if (!Array.isArray(data.log) || !data._metadata?.links || !('next' in data._metadata.links)) {
          throw new Error('The stock log API response was incomplete. Progress was saved.');
        }
        requests++;
        const entries = data.log.map(normalizeTrade);
        if (entries.some(entry => entry.timestamp < first || entry.timestamp > last)) {
          throw new Error('The API returned trades outside the requested dates. Progress was saved.');
        }
        let fresh = 0;
        for (const entry of entries) {
          if (!cache[entry.id]) { added++; fresh++; }
          cache[entry.id] = entry;
          pending[entry.id] = entry;
        }
        // Only rewrite the (possibly large) trade cache when something new arrived; date coverage is saved either way.
        if (fresh) dirty++;
        if (entries.length >= PAGE_LIMIT || data._metadata.links.next) {
          if (first === last) throw new Error('More than 100 trades occurred in one second. Progress was saved.');
          const middle = first + Math.floor((last - first) / 2);
          queue.splice(0, 1, [middle + 1, last], [first, middle]);
          continue;
        }
        const coveredEnd = Math.min(last, cap);
        if (coveredEnd >= first) covered.push([first, coveredEnd]);
        done += last - first + 1;
        queue.shift();
        if (dirty >= FLUSH_EVERY || covered.length >= FLUSH_EVERY) flush();
        report({ percent: percent(), message: requests + ' requests · ' + added + ' new trades · ' +
          queue.length + ' windows left' });
      }
    } finally {
      flush();
    }
    return { requests, added };
  }

  // ---------- Ledger maths (average cost per stock) ----------
  // A purchase ticked as a benefit block is still held, so its shares were never
  // part of a sale. They are kept apart from the trading average, matched to the
  // buy they came from (same stock and time). A block Torn has merged with other
  // purchases has no single buy to match and stays in the average.
  function ledgerRows(logs, stockMap, manual, blocks = []) {
    const events = logs
      .filter(log => Number(log?.log) === STOCK_BUY || Number(log?.log) === STOCK_SELL)
      .map(log => {
        const shares = number(log.data?.amount);
        const worth = number(log.data?.worth);
        let price = number(log.data?.price);
        if (price == null && shares > 0 && worth != null) price = worth / shares;
        const spent = worth ?? (shares != null && price != null ? shares * price : null);
        if (!Number.isSafeInteger(Number(log.timestamp)) || !shares || shares <= 0 || spent == null) return null;
        const stockId = String(log.data?.stock ?? '');
        const stock = stockMap[stockId];
        const ticker = typeof stock === 'string' ? stock : stock?.acronym || stockId || '—';
        return {
          id: String(log.id), ts: Number(log.timestamp), ticker, stockId,
          action: Number(log.log) === STOCK_BUY ? 'BUY' : 'SELL',
          shares, price, spent
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id, undefined, { numeric: true }));

    const aside = new Map();
    const unmatched = [];
    for (const block of blocks) {
      const buy = block.time > 0 ? events.filter(event => event.action === 'BUY' && event.stockId === block.stock &&
        Math.abs(event.ts - block.time) <= 60 && event.shares - (aside.get(event.id) || 0) >= block.shares)
        .sort((a, b) => Math.abs(a.ts - block.time) - Math.abs(b.ts - block.time))[0] : null;
      if (buy) aside.set(buy.id, (aside.get(buy.id) || 0) + block.shares);
      else unmatched.push(block);
    }

    const holdings = new Map();
    const rows = [];
    for (const event of events) {
      const lot = holdings.get(event.ticker) || { shares: 0, cost: 0, blockShares: 0, blockCost: 0 };
      holdings.set(event.ticker, lot);
      // Money held in this stock (at cost) before and after the trade, used for return on capital.
      const heldBefore = lot.cost;
      const sharesBefore = lot.shares;
      if (event.action === 'BUY') {
        const kept = aside.get(event.id) || 0;
        const keptCost = event.spent * kept / event.shares;
        lot.shares += event.shares - kept;
        lot.cost += event.spent - keptCost;
        lot.blockShares += kept;
        lot.blockCost += keptCost;
        rows.push({
          ...event, buyPrice: event.price, sellPrice: null, gross: null, fee: 0,
          cost: event.spent, net: null, profit: null, manual: false, editable: false,
          tracked: 0, untracked: 0, trackedAvg: null, heldBefore, heldAfter: lot.cost,
          sharesBefore, sharesAfter: lot.shares
        });
        continue;
      }
      const gross = Math.round((event.price ?? 0) * 100) * event.shares / 100;
      const fee = Math.ceil(gross * 0.001);
      const net = Math.floor(gross - fee);
      // Shares covered by tracked buys use the average cost; any extra
      // (untracked) shares need a manually entered buy price.
      const tracked = Math.min(lot.shares, event.shares);
      const untracked = event.shares - tracked;
      const trackedAvg = lot.shares > 0 ? lot.cost / lot.shares : null;
      const trackedCost = tracked > 0 ? trackedAvg * tracked : 0;
      if (tracked > 0) {
        lot.shares -= tracked;
        lot.cost -= trackedCost;
        if (lot.shares <= 0) { lot.shares = 0; lot.cost = 0; }
      }
      let cost = null;
      let manualUsed = false;
      if (untracked === 0) {
        cost = trackedCost;
      } else {
        const override = Number(manual[event.id]?.buyPrice);
        if (Number.isFinite(override) && override > 0) {
          cost = trackedCost + override * untracked;
          manualUsed = true;
        }
      }
      rows.push({
        ...event, buyPrice: cost == null ? null : cost / event.shares, sellPrice: event.price,
        gross, fee, cost, net, profit: cost == null ? null : net - cost,
        manual: manualUsed, editable: untracked > 0,
        tracked, untracked, trackedAvg: tracked > 0 ? trackedAvg : null, heldBefore, heldAfter: lot.cost,
        sharesBefore, sharesAfter: lot.shares
      });
    }
    return { rows: rows.reverse(), holdings, unmatched };
  }

  function addStyles() {
  GM_addStyle(`
    #tsl-link{display:inline-block;margin-left:12px;padding-left:12px;border-left:1px solid #77343c;
      color:#ed5863!important;font-size:12px;font-weight:700;text-decoration:none;white-space:nowrap}
    #tsl-link:hover{text-decoration:underline}
    #tsl-page{--bg:#0e0b0d;--surface:#191316;--raised:#25191d;--line:#4b2b32;
      --text:#f6eef0;--muted:#b9a6aa;--red:#e44756;--green:#93dcbe;
      display:block;box-sizing:border-box;width:100%;min-width:0;min-height:600px;margin:12px 0 24px;
      background:var(--bg);color:var(--text);border:1px solid var(--line);
      border-radius:11px;font:13px/1.45 system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;
      box-shadow:0 14px 36px #0004;overflow:hidden}
    #tsl-page *{box-sizing:border-box}
    #tsl-page [hidden]{display:none!important}
    #tsl-page button,#tsl-page input,#tsl-page select{font:inherit}
    #tsl-page button{cursor:pointer}
    #tsl-page .header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:20px;
      padding:20px 24px;background:linear-gradient(110deg,#34191e,#1c1316 57%,#110d0f);
      border-bottom:1px solid #72353f}
    #tsl-page .heading{display:flex;align-items:center;gap:13px;min-width:0}
    #tsl-page .mark{display:grid;place-items:center;width:35px;height:35px;border-radius:9px;
      background:var(--red);color:#1a080c;font-size:20px;font-weight:900}
    #tsl-page h2{margin:0;color:var(--text);font-size:18px;line-height:1.2}
    #tsl-page h3{margin:0 0 8px;color:var(--text);font-size:13px}
    #tsl-page .subtitle{color:#d7a5ad;font-size:11px;letter-spacing:.09em;text-transform:uppercase}
    #tsl-page .back{color:#ff8790!important;white-space:nowrap;text-decoration:none;font-weight:700}
    #tsl-page .back:hover{text-decoration:underline}
    #tsl-page .toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:9px;padding:12px 20px;
      background:var(--surface);border-bottom:1px solid var(--line)}
    #tsl-page .toolbar.dates{background:#1b1215}
    #tsl-page .toolbar.secondary{background:#140f11}
    #tsl-page .toolbar-group{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0;max-width:100%}
    #tsl-page .spacer{flex:1 1 12px}
    #tsl-page label{color:var(--muted);font-size:11px;font-weight:700}
    #tsl-page .button{min-height:33px;padding:6px 11px;border:1px solid #66414a!important;
      border-radius:7px;background:#291d20!important;color:var(--text)!important;font-weight:700}
    #tsl-page .button:hover{background:#3c272d!important;border-color:#ba6270!important}
    #tsl-page .button.active,#tsl-page .button.primary{background:#bb3342!important;
      border-color:#ef6472!important;color:#fff!important}
    #tsl-page .button:disabled{opacity:.55;cursor:default}
    #tsl-page input,#tsl-page select{height:33px;padding:5px 9px;border-radius:7px;
      border:1px solid #64414a!important;background:#100c0e!important;color:var(--text)!important;
      color-scheme:dark}
    #tsl-page input[type=date]{width:137px;max-width:100%}
    #tsl-page #tsl-key{width:190px;max-width:100%}
    #tsl-page .progress{height:5px;background:#281a1e;overflow:hidden}
    #tsl-page .progress>span{display:block;width:0;height:100%;background:var(--red);
      transition:width .15s ease}
    #tsl-page .progress.running:not(.measured)>span{width:32%;
      animation:tsl-loading 1.3s linear infinite}
    @keyframes tsl-loading{from{transform:translateX(-110%)}to{transform:translateX(420%)}}
    #tsl-page .filterbar{display:flex;align-items:center;flex-wrap:wrap;gap:10px;padding:10px 20px;
      border-bottom:1px solid var(--line);background:#201519}
    #tsl-page #tsl-count{color:var(--muted);font-size:11px}
    #tsl-page .tabs{display:flex;flex-wrap:wrap;gap:7px;padding:14px 20px 3px}
    #tsl-page .tab{padding:6px 10px;border-radius:7px;border:1px solid #624049!important;
      background:#21171a!important;color:#eadadd!important;font-weight:700}
    #tsl-page .tab.active{border-color:#f47681!important;background:#a92d3b!important;color:#fff!important}
    #tsl-page .summary{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));
      gap:10px;padding:13px 20px 18px}
    #tsl-page .card{min-width:0;padding:13px;border-radius:9px;border:1px solid var(--line);
      background:var(--surface)}
    #tsl-page .card.profit{background:#28161b;border-color:#8a3442}
    #tsl-page .card small{display:block;color:var(--muted);font-size:10px;font-weight:700;
      letter-spacing:.06em;text-transform:uppercase}
    #tsl-page .card strong{display:block;margin-top:5px;font-size:clamp(14px,1.8vw,20px);
      overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
    #tsl-page .card strong.positive{color:var(--green)}
    #tsl-page .card strong.negative{color:#ff8a96}
    #tsl-page .card .roi{display:block;margin-top:4px;font-size:12px;font-weight:700}
    #tsl-page .card .roi.positive{color:var(--green)}
    #tsl-page .card .roi.negative{color:#ff8a96}
    #tsl-page .card .roi.muted{margin-top:2px;color:var(--muted);font-weight:600}
    #tsl-page .missing{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin:0 20px 12px;
      padding:9px 12px;border:1px solid #9a6b2f;border-radius:8px;background:#2a1f12;color:#f3d7a8}
    #tsl-page .positions{padding:0 20px 14px}
    #tsl-page .position-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,170px),1fr));gap:8px}
    #tsl-page .position{padding:9px 11px;border:1px solid var(--line);border-radius:8px;background:#161012;
      font-variant-numeric:tabular-nums}
    #tsl-page .position b{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:13px;margin-bottom:3px}
    #tsl-page .holding-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,210px),1fr));gap:8px}
    #tsl-page .holding.excluded{opacity:.6}
    #tsl-page .tab.holdings-tab{margin-left:auto}
    #tsl-page.holdings-view #tsl-action,#tsl-page.holdings-view label[for="tsl-action"],
    #tsl-page.holdings-view #tsl-clear-filters,#tsl-page.holdings-view #tsl-export{display:none}
    #tsl-page .position span{display:block;color:var(--muted);font-size:11px}
    #tsl-page .trades{display:grid;width:100%;min-width:0;gap:6px;padding:0 20px 20px}
    #tsl-page .trade-card{display:block;width:100%;min-width:0;
      border:1px solid var(--line);border-radius:8px;background:var(--surface);overflow:hidden}
    #tsl-page .trade-card:nth-child(2n){background:#21181b}
    #tsl-page .trade-card:hover,#tsl-page .trade-card.selected{background:#49272f}
    #tsl-page .trade-main{display:grid;width:100%;min-width:0;
      grid-template-columns:repeat(auto-fit,minmax(min(100%,90px),1fr));
      gap:2px;padding:6px 7px;border:0!important;border-radius:0!important;
      background:transparent!important;color:var(--text)!important;text-align:center;
      white-space:normal!important;font-size:11.9px!important;line-height:1.25}
    #tsl-page .trade-main:focus-visible{outline:2px solid var(--red);outline-offset:-2px}
    #tsl-page .trade-cell,#tsl-page .trade-field{display:block;min-width:0;
      padding:5px 4px;text-align:center;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
    #tsl-page .trade-cell{padding:3px 2px}
    #tsl-page .trade-cell small,#tsl-page .trade-field small{display:block;margin-bottom:3px;color:var(--muted);
      font-size:10px;font-weight:700;text-transform:uppercase}
    #tsl-page .trade-cell small{font-size:9.2px!important;margin-bottom:2px}
    #tsl-page .trade-value{display:block;min-width:0;max-width:100%;white-space:normal;
      overflow-wrap:anywhere}
    #tsl-page .trade-cell .trade-value{font-weight:700}
    #tsl-page .trade-cell:first-child{display:grid;place-items:center}
    #tsl-page .trade-cell:first-child .trade-value{font-size:13.2px;font-weight:900}
    #tsl-page .trade-details{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,155px),1fr));
      gap:6px;padding:10px;border-top:1px solid var(--line);background:#170f12}
    #tsl-page .buy{color:var(--green);font-weight:800}
    #tsl-page .sell,#tsl-page .negative{color:#ff96a0;font-weight:800}
    #tsl-page .positive{color:var(--green);font-weight:800}
    #tsl-page .warn{color:#f3c27a;font-weight:800}
    #tsl-page .edit{margin-left:5px;border:1px solid #8d5963!important;border-radius:5px;
      background:#342127!important;color:var(--text)!important}
    #tsl-page .edit-input{width:96px;max-width:100%;height:26px;padding:2px 5px}
    #tsl-page .more{justify-self:center;margin-top:6px}
    #tsl-page .note{padding:24px 20px;text-align:center;color:var(--muted)}
    #tsl-page .footer{display:flex;flex-wrap:wrap;justify-content:space-between;gap:14px;align-items:center;
      padding:12px 20px;border-top:1px solid var(--line);background:#1b1316;color:var(--muted)}
    #tsl-page #tsl-status{overflow-wrap:anywhere}
    #tsl-page .tos{margin:0;padding:12px 20px 14px;background:#140f11;border-bottom:1px solid var(--line)}
    #tsl-page .tos-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px}
    #tsl-page .tos-head h3{margin:0}
    #tsl-page .tos-table{display:grid;gap:1px;border:1px solid var(--line);border-radius:8px;overflow:hidden;
      background:var(--line)}
    #tsl-page .tos-table>div{display:grid;grid-template-columns:minmax(120px,190px) 1fr;background:var(--surface)}
    #tsl-page .tos-table b,#tsl-page .tos-table span{padding:7px 10px;font-size:12px}
    #tsl-page .tos-table b{color:var(--muted);background:#1f1619}
    #tsl-page .tos-note{margin:8px 0 0;color:var(--muted);font-size:11px}
    #tsl-page .tos-note a{color:#ff8790!important}
    #tsl-page .button.armed{background:#7a1f2a!important;border-color:#ff8a96!important;color:#fff!important}
    #tsl-page .tip{position:fixed;z-index:999999;max-width:260px;padding:6px 9px;border-radius:6px;
      border:1px solid #8a3442;background:#120c0e;color:#f6eef0;font-size:11px;line-height:1.35;
      pointer-events:none;box-shadow:0 6px 18px #0008}
    @media(max-width:520px){#tsl-page .tos-table>div,#tsl-page .summary{grid-template-columns:1fr}}
    @media(max-width:850px){
      #tsl-page .header,#tsl-page .toolbar,#tsl-page .filterbar{padding-left:12px;padding-right:12px}
      #tsl-page .tabs{padding-left:12px}
      #tsl-page .summary,#tsl-page .positions,#tsl-page .trades{padding-left:12px;padding-right:12px}
      #tsl-page .missing{margin-left:12px;margin-right:12px}
      #tsl-page .tos{padding-left:12px;padding-right:12px}
    }
  `);

  // Interface themes. Each theme is a set of values on #tsl-page[data-theme]; the
  // rules below it are shared. No web fonts are loaded. Motion is skipped for
  // anyone whose device asks for reduced motion.
  GM_addStyle(`
    #tsl-page{--edge:#24262c;--r-page:14px;--r-card:12px;--r-inner:10px;--r-btn:8px;--r-badge:999px;--r-sec:999px;--r-tray:0px;
      --page-shadow:0 14px 36px #0008;--card-shadow:none;--blur:none;--card-border:1px solid var(--line);
      --font:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--head-font:var(--font);--fig:var(--font);
      --head-track:0;--label-track:.02em;--label-case:none;--warn:#f3c27a;--down:#ff5252;--scheme:dark;
      --tray-bg:transparent;--tray-pad:0px;--tray-gap:6px;--sec-bg:var(--card);--sec-border:1px solid transparent;
      --sec-on-bg:var(--accent);--sec-on-text:var(--on-accent);--btn-bg:var(--card2);--btn-border:1px solid var(--line2);
      --surface:var(--card);--raised:var(--card2);--red:var(--accent);--green:var(--up);
      position:relative;background:var(--bg);color:var(--text);border:1px solid var(--edge);border-radius:var(--r-page);
      font:14px/1.5 var(--font);font-variant-numeric:tabular-nums;box-shadow:var(--page-shadow);color-scheme:var(--scheme)}
    #tsl-page[data-theme="terminal"]{--bg:#050807;--edge:#14261d;--text:#d9f7e6;--muted:#6f9482;--line:#12231a;--line2:#1f3a2c;
      --card:#09110d;--card2:#0d1a13;--field:#040706;--accent:#34f5a0;--on-accent:#04140c;--up:#34f5a0;
      --font:ui-monospace,"SF Mono","Cascadia Mono",Menlo,Consolas,monospace;--r-page:6px;--r-card:4px;--r-inner:3px;--r-btn:3px;
      --r-badge:3px;--r-sec:3px;--label-case:uppercase;--label-track:.08em}
    #tsl-page[data-theme="aurora"]{--bg:#0a0914;--edge:#2a2745;--text:#f1efff;--muted:#a7a3c7;--line:#ffffff1a;--line2:#ffffff33;
      --card:#ffffff0f;--card2:#ffffff17;--field:#00000047;--accent:#8f7bff;--on-accent:#fff;--up:#2bd98f;--blur:blur(14px);
      --card-border:1px solid #ffffff1f;--r-page:22px;--r-card:16px;--r-btn:10px;--tray-bg:#ffffff0d;--tray-pad:4px;--r-tray:999px;
      --sec-bg:transparent;--sec-on-bg:#ffffff24;--sec-on-text:#fff;--btn-bg:#ffffff12;--btn-border:1px solid #ffffff24}
    #tsl-page[data-theme="gold"]{--bg:#0b0a08;--edge:#2c2618;--text:#f5efe0;--muted:#a39a82;--line:#221e14;--line2:#3d3521;
      --card:#12100b;--card2:#18150e;--field:#080705;--accent:#d4af37;--on-accent:#171204;--up:#2bd98f;
      --head-font:Georgia,"Times New Roman",serif;--fig:Georgia,"Times New Roman",serif;--r-page:6px;--r-card:4px;--r-inner:3px;
      --r-btn:2px;--r-badge:2px;--r-sec:2px;--sec-bg:transparent;--sec-border:1px solid #2c2618;--label-case:uppercase;
      --label-track:.1em;--card-border:1px solid #2c2618}
    #tsl-page[data-theme="arctic"]{--bg:#e9eef3;--edge:#d3dce5;--text:#12202e;--muted:#5d6f82;--line:#d9e1e9;--line2:#bccad6;
      --card:#ffffffb8;--card2:#dfe8ef;--field:#ffffff;--accent:#0e8f8f;--on-accent:#fff;--up:#0a8f5b;--down:#d23b3b;--warn:#9a5b00;
      --scheme:light;--blur:blur(10px);--card-border:1px solid #ffffff;--card-shadow:0 8px 24px #1b3a5a14;--page-shadow:0 14px 36px #0004;
      --r-page:18px;--r-card:14px;--r-btn:9px;--r-sec:9px;--tray-bg:#dbe4ec;--tray-pad:4px;--r-tray:12px;--sec-bg:transparent;
      --sec-on-bg:#fff;--sec-on-text:#12202e;--btn-bg:#ffffffb8}

    /* Moving light behind the cards (Aurora Glass and Arctic only). */
    #tsl-page::before,#tsl-page::after{content:"";position:absolute;z-index:0;pointer-events:none;border-radius:50%;display:none}
    #tsl-page[data-theme="aurora"]::before,#tsl-page[data-theme="aurora"]::after,#tsl-page[data-theme="arctic"]::before{display:block;
      width:70%;height:520px;filter:blur(70px);opacity:.5;animation:tsl-drift 18s ease-in-out infinite}
    #tsl-page[data-theme="aurora"]::before{left:-10%;top:-140px;background:#6a4bff}
    #tsl-page[data-theme="aurora"]::after{right:-15%;top:260px;background:#14b8a6;animation-duration:23s;animation-direction:reverse}
    #tsl-page[data-theme="arctic"]::before{right:-10%;left:auto;top:-180px;width:60%;background:#7fd6d6}
    #tsl-page>*:not(.tip){position:relative;z-index:1}

    #tsl-page .header{padding:16px 20px 12px;background:transparent;border-bottom:0;box-shadow:none}
    #tsl-page .mark{display:none}
    #tsl-page h2{font:700 19px/1.1 var(--head-font);letter-spacing:var(--head-track);color:var(--text);text-transform:none}
    #tsl-page h2 b{color:var(--accent)}
    #tsl-page[data-theme="terminal"] h2::after{content:"_";color:var(--accent);animation:tsl-blink 1s steps(1) infinite}
    #tsl-page .subtitle{margin-top:4px;color:var(--muted)!important;font:500 11px var(--font);letter-spacing:.08em}
    #tsl-page h3{margin:0 0 8px;font:650 15px var(--head-font);letter-spacing:var(--head-track);color:var(--text);text-transform:none}
    #tsl-page label{font:600 12px var(--font);letter-spacing:.02em;color:var(--muted)}

    #tsl-page .button,#tsl-page .tab,#tsl-page .back,#tsl-page .edit{border:var(--btn-border)!important;border-radius:var(--r-btn)!important;
      background:var(--btn-bg)!important;color:var(--text)!important;font:600 13px var(--font)!important;letter-spacing:0;
      text-decoration:none;box-shadow:none;transition:background .2s,border-color .2s,transform .15s}
    #tsl-page .button:hover,#tsl-page .tab:hover,#tsl-page .back:hover{border-color:var(--accent)!important;text-decoration:none}
    #tsl-page .button:active,#tsl-page .tab:active{transform:translateY(1px)}
    #tsl-page .button.active,#tsl-page .button.primary,#tsl-page .tab.active{background:var(--accent)!important;
      border-color:var(--accent)!important;color:var(--on-accent)!important}
    #tsl-page .button.armed{background:var(--down)!important;border-color:var(--down)!important;color:#fff!important}
    #tsl-page .button{min-height:34px;padding:0 12px}
    #tsl-page .tab{min-height:32px;padding:0 11px}
    #tsl-page .tab:disabled,#tsl-page .button:disabled{opacity:.55;cursor:default}
    #tsl-page .back{padding:7px 12px}
    #tsl-page input,#tsl-page select{height:34px;border:1px solid var(--line2)!important;border-radius:var(--r-btn);
      background:var(--field)!important;color:var(--text)!important;font:500 13px var(--font);color-scheme:var(--scheme)}
    #tsl-page input[type=checkbox]{width:18px;height:18px;padding:0;margin:0;accent-color:var(--accent);cursor:pointer}
    #tsl-page input:focus-visible,#tsl-page select:focus-visible,#tsl-page button:focus-visible{outline:2px solid var(--accent);outline-offset:1px}

    #tsl-page .sections{display:flex;gap:var(--tray-gap);margin:0 20px 12px;padding:var(--tray-pad);background:var(--tray-bg);
      border:0;border-radius:var(--r-tray)}
    #tsl-page .sec,#tsl-page .gear{flex:1;min-height:36px;padding:0 8px;border:var(--sec-border)!important;border-radius:var(--r-sec)!important;
      background:var(--sec-bg)!important;color:var(--muted)!important;font:600 13px var(--font)!important;letter-spacing:0;text-transform:none;
      box-shadow:none;transition:background .25s,color .25s}
    #tsl-page .gear{flex:0 0 auto;padding:0 14px}
    #tsl-page .sec:hover,#tsl-page .gear:hover{color:var(--text)!important}
    #tsl-page .sec.active,#tsl-page .gear.active{background:var(--sec-on-bg)!important;color:var(--sec-on-text)!important;box-shadow:none}
    #tsl-page .toolbar,#tsl-page .toolbar.dates,#tsl-page .toolbar.secondary,#tsl-page .filterbar,#tsl-page .tos{
      background:transparent;border-bottom:1px solid var(--line)}
    #tsl-page #tsl-settings .spacer{display:none}
    #tsl-page .progress{height:2px;background:var(--line)}
    #tsl-page .progress>span{background:var(--accent);box-shadow:none}

    #tsl-page .card,#tsl-page .panel,#tsl-page #tsl-results{position:relative;border:var(--card-border);border-radius:var(--r-card);
      background:var(--card);backdrop-filter:var(--blur);-webkit-backdrop-filter:var(--blur);box-shadow:var(--card-shadow)}
    #tsl-page .card{padding:12px 14px;transition:transform .2s}
    #tsl-page .card.profit{background:var(--card);border:var(--card-border);border-color:var(--accent)}
    #tsl-page .card small{font:500 11.5px var(--font);letter-spacing:var(--label-track);color:var(--muted);text-transform:var(--label-case)}
    #tsl-page .card strong{margin-top:3px;font:700 clamp(20px,2.7vw,30px)/1.15 var(--fig);text-shadow:none}
    #tsl-page .card strong.positive,#tsl-page .positive,#tsl-page .buy,#tsl-page .card .roi.positive{color:var(--up);text-shadow:none}
    #tsl-page .card strong.negative,#tsl-page .negative,#tsl-page .sell,#tsl-page .card .roi.negative{color:var(--down)}
    #tsl-page .warn{color:var(--warn)}
    #tsl-page .card .roi{font:600 12px var(--font)}
    #tsl-page .card .roi.muted{color:var(--muted)}
    #tsl-page .panel{min-width:0;margin-bottom:10px;padding:14px 16px}

    #tsl-page .tabs{padding:12px 20px 4px}
    #tsl-page #tsl-results{gap:0;width:auto;margin:0 20px 20px;padding:0;overflow:hidden}
    #tsl-page .trade-card{border:0;border-bottom:1px solid var(--line);border-radius:0;background:transparent}
    #tsl-page .trade-card:last-of-type{border-bottom:0}
    #tsl-page .trade-card:nth-child(2n){background:transparent}
    #tsl-page .trade-card:hover,#tsl-page .trade-card.selected{background:var(--card2);box-shadow:inset 2px 0 0 var(--accent)}
    #tsl-page .trade-main{font-family:var(--fig)!important;font-size:13.5px!important;color:var(--text)!important}
    #tsl-page .trade-cell small,#tsl-page .trade-field small{font:600 11px var(--font)!important;letter-spacing:.06em;color:var(--muted)}
    #tsl-page .trade-details{background:var(--card2);border-top:1px solid var(--line)}
    #tsl-page .position{border:1px solid var(--line);border-radius:var(--r-inner);background:var(--card2)}
    #tsl-page .missing{border:1px solid var(--line2);border-radius:var(--r-inner);background:var(--card2);color:var(--text)}
    #tsl-page .tos-table{border-color:var(--line);border-radius:var(--r-inner);background:var(--line)}
    #tsl-page .tos-table>div{background:var(--bg)}
    #tsl-page .tos-table b{background:var(--card2);color:var(--muted)}
    #tsl-page .tos-note{color:var(--muted)}
    #tsl-page .tos-note a{color:var(--accent)!important}
    #tsl-page .footer{background:transparent;border-top:1px solid var(--line);color:var(--muted);font:500 12.5px var(--font)}
    #tsl-page .tip{border:1px solid var(--line2);border-radius:var(--r-inner);background:var(--bg);color:var(--text)}
    #tsl-page .note,#tsl-page #tsl-count{color:var(--muted)}
    #tsl-page .block-check{display:inline-flex;align-items:center;gap:6px;cursor:pointer}

    #tsl-page .tracking{padding:0 20px 18px}
    #tsl-page .tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,170px),1fr));gap:10px;margin-bottom:10px}
    /* Tile figures stay on one line and scale with the tile's own width. */
    #tsl-page .tiles .card{container-type:inline-size}
    #tsl-page .tiles .card strong{white-space:nowrap;overflow-wrap:normal;font-size:22px;font-size:clamp(17px,14cqi,28px)}
    #tsl-page .tiles .card:hover{transform:translateY(-2px)}
    #tsl-page .pair{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:10px}
    #tsl-page .chart{display:block;width:100%;height:auto}
    #tsl-page .chart text{font-family:var(--font);fill:var(--muted)}
    #tsl-page .chart .axis{stroke:var(--line2)}
    #tsl-page .chart .ln-accent{stroke:var(--accent)}#tsl-page .chart .ln-up{stroke:var(--up)}
    #tsl-page .chart .ar-accent,#tsl-page .chart .dot-accent{fill:var(--accent)}#tsl-page .chart .ar-up,#tsl-page .chart .dot-up{fill:var(--up)}
    #tsl-page .chart .bar-up{fill:var(--up)}#tsl-page .chart .bar-down{fill:var(--down)}
    #tsl-page .chart-tip{min-height:18px;margin-top:4px;color:var(--muted);font:500 12.5px var(--font)}
    #tsl-page .track-note{margin-bottom:10px;color:var(--warn);font:600 13px var(--font)}
    #tsl-page .track-settings{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px}
    #tsl-page .track-settings label{display:flex;align-items:center;gap:6px}
    #tsl-page .hold-row{display:grid;grid-template-columns:.9fr 1.2fr 1fr 1.1fr 1.1fr 52px;align-items:center;gap:8px;padding:8px 2px;
      border-bottom:1px solid var(--line);text-align:right;white-space:nowrap;font:500 14px var(--fig)}
    #tsl-page .hold-row>:first-child{text-align:left;font-weight:700}
    #tsl-page .hold-row.head{color:var(--muted);font:600 11px var(--font);letter-spacing:.06em;text-transform:uppercase;border-bottom-color:var(--line2)}
    #tsl-page .hold-row.total{border-bottom:0;font-weight:700}
    #tsl-page .hold-row.ignored>span{opacity:.4}
    #tsl-page .hold-row>span{min-width:0}
    #tsl-page .hold-row .compact{display:none}
    #tsl-page .hold-row>span small{display:block;color:var(--muted);font:500 11px var(--font)}
    #tsl-page .hold-row input[type=checkbox]{justify-self:end}
    #tsl-page .sold-now{position:relative;overflow:hidden;display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:12px;
      padding:12px 14px;border:0;border-radius:var(--r-inner);background:var(--card2)}
    #tsl-page[data-theme="gold"] .sold-now::after{content:"";position:absolute;top:0;bottom:0;left:0;width:35%;
      background:linear-gradient(90deg,transparent,#d4af3726,transparent);animation:tsl-sheen 4s ease-in-out infinite}
    #tsl-page .sold-now b{display:block;font:700 13px var(--font);letter-spacing:0;text-transform:none}
    #tsl-page .sold-now small{display:block;margin-top:2px;color:var(--muted);font-size:12px}
    #tsl-page .sold-now strong{font:700 clamp(18px,2.4vw,24px)/1.1 var(--fig);white-space:nowrap;text-shadow:none}
    #tsl-page .ben-filters{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:10px}
    #tsl-page .read-at{margin-left:auto;color:var(--muted);font:500 12.5px var(--font)}
    #tsl-page .ben-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,230px),1fr));gap:10px}
    #tsl-page .ben{opacity:.6}
    #tsl-page .ben.owned,#tsl-page .ben.unowned-view{opacity:1}
    #tsl-page .ben.ready{border-color:var(--up)}
    #tsl-page .ben-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
    #tsl-page .ben-top b{font:700 17px var(--head-font)}
    #tsl-page .badge{padding:1px 8px;border:1px solid var(--line2);border-radius:var(--r-badge);font:600 11px var(--font);white-space:nowrap;color:var(--muted)}
    #tsl-page .badge.go{border-color:var(--up);color:var(--up)}
    #tsl-page .badge.off{border-color:var(--line)}
    #tsl-page .badge.rank{border-color:var(--accent);background:var(--accent);color:var(--on-accent)}
    #tsl-page .ben-pay{margin:5px 0 2px;font:700 16px/1.2 var(--fig);overflow-wrap:anywhere}
    #tsl-page .ben small{margin-top:2px;font:500 12px var(--font);letter-spacing:0;text-transform:none}
    #tsl-page .ben-next{display:grid;grid-template-columns:auto 1fr;gap:4px 16px;margin-top:8px;padding-top:8px;border-top:1px solid var(--line)}
    #tsl-page .ben-next small{margin:0}
    #tsl-page .ben-next b{display:block;font:700 15px/1.2 var(--fig);overflow-wrap:anywhere}

    /* Motion: plays when a section is opened, never on the regular redraws. */
    #tsl-page.play .tiles .card,#tsl-page.play .panel,#tsl-page.play .summary .card,#tsl-page.play .ben{animation:tsl-rise .45s cubic-bezier(.2,.7,.2,1) both}
    #tsl-page.play .tiles .card:nth-child(2){animation-delay:.05s}#tsl-page.play .tiles .card:nth-child(3){animation-delay:.1s}
    #tsl-page.play .tiles .card:nth-child(4){animation-delay:.15s}#tsl-page.play .panel{animation-delay:.18s}
    #tsl-page.play .chart .ln{stroke-dasharray:1;stroke-dashoffset:1;animation:tsl-draw 1.2s .3s ease forwards}
    #tsl-page.play .chart .bar{transform-box:fill-box;transform-origin:bottom;animation:tsl-bar .55s .3s cubic-bezier(.2,.8,.2,1) both}
    #tsl-page.play .chart .bar-down{transform-origin:top}
    @keyframes tsl-rise{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
    @keyframes tsl-draw{to{stroke-dashoffset:0}}
    @keyframes tsl-bar{from{transform:scaleY(0)}to{transform:scaleY(1)}}
    @keyframes tsl-drift{0%{transform:translate(-8%,-6%)}50%{transform:translate(10%,8%)}100%{transform:translate(-8%,-6%)}}
    @keyframes tsl-sheen{0%{transform:translateX(-120%)}60%,100%{transform:translateX(320%)}}
    @keyframes tsl-blink{50%{opacity:0}}
    @media(prefers-reduced-motion:reduce){#tsl-page,#tsl-page *,#tsl-page::before,#tsl-page::after{animation:none!important;transition:none!important}}
    @media(max-width:850px){
      #tsl-page .tracking,#tsl-page .header{padding-left:12px;padding-right:12px}
      #tsl-page .sections{margin-left:12px;margin-right:12px}
      #tsl-page #tsl-results{margin:0 12px 16px;padding:0}
    }
    @media(max-width:520px){
      #tsl-page .hold-row{grid-template-columns:.7fr 1.2fr 1.1fr .9fr 1.1fr 44px;gap:4px;font-size:12px}
      #tsl-page .hold-row.head{font-size:10px}
      #tsl-page .hold-row .full{display:none}
      #tsl-page .hold-row .compact{display:inline}
      #tsl-page .sec,#tsl-page .gear{padding:0 3px;font-size:12px!important}
      #tsl-page h2{font-size:17px}
    }
  `);

  }

  function makePage() {
    const page = document.createElement('section');
    page.id = 'tsl-page';
    page.innerHTML = `
      <div class="header">
        <div class="heading"><span class="mark">S</span>
          <div><h2>Torn <b>Stock Ledger</b></h2><div class="subtitle">Trades · Profit · Benefits</div></div>
        </div>
        <a class="back" href="/page.php?sid=stocks">Back to Stocks</a>
      </div>
      <div class="sections">
        <button class="sec" type="button" data-section="overview">Overview</button>
        <button class="sec" type="button" data-section="ledger">Ledger</button>
        <button class="sec" type="button" data-section="benefits">Benefits</button>
        <button id="tsl-settings-toggle" class="gear" type="button" aria-expanded="false" aria-controls="tsl-settings">Settings</button>
      </div>
      <div class="ledger-part">
      <div class="toolbar">
        <div class="toolbar-group">
          <label>View</label>
          <button class="button" type="button" data-days="7">7D</button>
          <button class="button" type="button" data-days="14">14D</button>
          <button class="button" type="button" data-days="30">30D</button>
          <button id="tsl-full" class="button" type="button">Full History</button>
        </div>
        <span class="spacer"></span>
        <button id="tsl-cancel" class="button" type="button" hidden>Cancel</button>
        <button id="tsl-pull" class="button primary" type="button">Refresh View</button>
      </div>
      <div class="toolbar dates">
        <div class="toolbar-group">
          <label>Custom dates</label>
          <label for="tsl-from">From</label><input id="tsl-from" type="date">
          <label for="tsl-to">To</label><input id="tsl-to" type="date">
          <button id="tsl-pull-dates" class="button" type="button">Pull Dates</button>
          <button id="tsl-clear-dates" class="button" type="button">Clear Dates</button>
        </div>
      </div>
      </div>
      <div id="tsl-settings" hidden>
      <div class="toolbar secondary">
        <span class="spacer"></span>
        <div class="toolbar-group">
          <label for="tsl-key">API key (Custom or Full)</label>
          <input id="tsl-key" type="password" autocomplete="off" placeholder="Stored in Tampermonkey">
          <button id="tsl-test" class="button" type="button">Test Key</button>
          <button id="tsl-tos-toggle" class="button" type="button" aria-expanded="false"
            aria-controls="tsl-tos" data-tip="How your API key and data are used">ToS</button>
        </div>
        <div class="toolbar-group">
          <button id="tsl-backup" class="button" type="button"
            data-tip="Download your imported trades as a file (never includes your API key)">Backup</button>
          <button id="tsl-restore" class="button" type="button"
            data-tip="Load a backup file; trades are merged with what is here">Restore</button>
          <input id="tsl-restore-file" type="file" accept=".json,application/json" hidden>
          <button id="tsl-clear-manual" class="button" type="button">Clear Manual</button>
          <button id="tsl-clear-cache" class="button" type="button">Clear Cache</button>
        </div>
      </div>
      <div id="tsl-tos" class="tos" hidden>
        <div class="tos-head"><h3>Terms of Service</h3>
          <button id="tsl-tos-close" class="button" type="button" aria-label="Close Terms of Service">Close</button></div>
        <div class="tos-table" role="table" aria-label="Torn Stock Ledger Terms of Service">
          <div role="row"><b role="rowheader">Data Storage</b><span role="cell">Only locally (Tampermonkey / TornPDA storage on your device)</span></div>
          <div role="row"><b role="rowheader">Data Sharing</b><span role="cell">Nobody</span></div>
          <div role="row"><b role="rowheader">Purpose of Use</b><span role="cell">Non malicious statistical analysis of your own stock trades, stock value, stock profit and networth</span></div>
          <div role="row"><b role="rowheader">Key Storage &amp; Sharing</b><span role="cell">Stored locally / Not shared. Used only for calls to api.torn.com, sent in the Authorization header (if Torn's older v1 API rejects the header, the calls for stock prices, holdings, networth, stock profit and item values send it in the address instead)</span></div>
          <div role="row"><b role="rowheader">Key Access Level</b><span role="cell">Custom: user → log, profile, stocks, networth, personalstats; torn → stocks, items, pawnshop. A Full Access key also works</span></div>
        </div>
        <p class="tos-note">The key and your trade cache never leave your device except in requests to Torn's own API.
          Calls are labelled "StockLedger" in your Torn API access log.
          While a Torn page is open, your stock value, holdings and any new trades are read about once a minute, and your networth, stock profit and item values once an hour. Clear the key field to delete the stored key.
          Backup saves a file to your device only, and never includes your key.
          <a href="https://www.torn.com/api.html" target="_blank" rel="noopener">Torn API</a></p>
      </div>
      </div>
      <div class="ledger-part">
      <div class="progress" id="tsl-progress" role="progressbar"
        aria-label="History dates checked" aria-valuemin="0" aria-valuemax="100"><span></span></div>
      <div class="filterbar">
        <label for="tsl-action">Action</label>
        <select id="tsl-action"><option value="ALL">All trades</option>
          <option value="BUY">Buys only</option><option value="SELL">Sells only</option>
          <option value="MISSING">Sells missing buy price</option></select>
        <button id="tsl-clear-filters" class="button" type="button">Clear Filters</button>
        <button id="tsl-export" class="button" type="button" data-tip="Download the trades matching the current view and filters">Export CSV</button>
        <span class="spacer"></span><span id="tsl-count">No trades loaded</span>
      </div>
      <div id="tsl-tabs" class="tabs"></div>
      <div id="tsl-summary" class="summary"></div>
      <div id="tsl-missing" class="missing" hidden></div>
      <div id="tsl-positions" class="positions" hidden></div>
      <div id="tsl-results" class="trades">
        <div class="note">Select a date range or choose Full History.</div>
      </div>
      </div>
      <div id="tsl-overview" class="tracking" hidden></div>
      <div id="tsl-benefits" class="tracking" hidden></div>
      <div class="footer"><span id="tsl-status">Ready</span>
        <span>Made by Eaglewing [571041]</span></div>`;

    const find = (selector) => page.querySelector(selector);

    // Own tooltip for [data-tip]: Torn turns title attributes into its own
    // pop-ups, which get stuck when the element is re-rendered under the cursor.
    const tip = document.createElement('div');
    tip.className = 'tip';
    tip.hidden = true;
    tip.setAttribute('role', 'tooltip');
    let tipTarget = null;
    let seenTradesAt = 0;
    function hideTip() { tip.hidden = true; tipTarget = null; }
    function showTip(target) {
      tipTarget = target;
      tip.textContent = target.dataset.tip;
      tip.hidden = false;
      const box = target.getBoundingClientRect();
      const width = tip.offsetWidth;
      const height = tip.offsetHeight;
      const left = Math.max(6, Math.min(window.innerWidth - width - 6, box.left + box.width / 2 - width / 2));
      const top = box.top - height - 8 >= 6 ? box.top - height - 8 : box.bottom + 8;
      tip.style.left = left + 'px';
      tip.style.top = top + 'px';
    }
    page.addEventListener('mouseover', event => {
      const target = event.target.closest?.('[data-tip]');
      if (target && target !== tipTarget && page.contains(target)) showTip(target);
      else if (!target) hideTip();
    });
    page.addEventListener('mouseleave', hideTip);
    page.addEventListener('focusin', event => {
      const target = event.target.closest?.('[data-tip]');
      if (target) showTip(target);
    });
    page.addEventListener('focusout', hideTip);
    page.addEventListener('click', hideTip);
    window.addEventListener('scroll', hideTip, { passive: true });

    // Inline "click again to confirm" instead of a blocking confirm() pop-up.
    function confirmClick(button, label, action) {
      const original = button.textContent;
      let timer = null;
      button.addEventListener('click', () => {
        if (!button.classList.contains('armed')) {
          button.classList.add('armed');
          button.textContent = label;
          timer = setTimeout(() => {
            button.classList.remove('armed');
            button.textContent = original;
          }, 4000);
          return;
        }
        clearTimeout(timer);
        button.classList.remove('armed');
        button.textContent = original;
        action();
      });
    }
    const keyInput = find('#tsl-key');
    const fromInput = find('#tsl-from');
    const toInput = find('#tsl-to');
    const progress = find('#tsl-progress');
    const status = find('#tsl-status');
    const action = find('#tsl-action');
    const savedRange = String(GM_getValue(KEY.range, '7'));
    const state = {
      days: ['7', '14', '30'].includes(savedRange) ? savedRange : '7',
      ticker: String(GM_getValue(KEY.ticker, 'ALL')),
      stockMap: readObject(KEY.stockMap), view: null, busy: false, shown: [],
      panel: 'trades', loadingHoldings: false
    };
    keyInput.value = String(GM_getValue(KEY.api, ''));
    // On TornPDA, offer the app's own key when none is saved yet. It is only
    // stored once the user uses it (Refresh, Pull or Test Key).
    const pdaKey = PDA_KEY !== PDA_PLACEHOLDER && /^[A-Za-z0-9]{16}$/.test(PDA_KEY) ? PDA_KEY : '';
    if (!keyInput.value && pdaKey) keyInput.value = pdaKey;
    fromInput.value = String(GM_getValue(KEY.from, ''));
    toInput.value = String(GM_getValue(KEY.to, ''));

    function setStatus(message) { status.textContent = message; }
    function setBusy(busy) {
      state.busy = busy;
      page.querySelectorAll('#tsl-pull,#tsl-pull-dates,#tsl-clear-dates,#tsl-from,#tsl-to,' +
        '#tsl-full,[data-days],#tsl-test,#tsl-clear-cache,#tsl-restore').forEach(button => {
        button.disabled = busy;
      });
      find('#tsl-cancel').hidden = !busy;
      progress.classList.toggle('running', busy);
      if (!busy) progress.classList.remove('measured');
    }
    function setProgress(percent, message) {
      if (percent != null) {
        progress.classList.add('measured');
        progress.firstElementChild.style.width = percent + '%';
        progress.setAttribute('aria-valuenow', String(percent));
        setStatus(percent + '% checked · ' + message);
      } else {
        progress.classList.remove('measured');
        progress.removeAttribute('aria-valuenow');
        setStatus(message);
      }
    }
    function updateRangeButtons() {
      const mode = state.view?.mode ?? (fromInput.value && toInput.value ? null : 'days');
      page.querySelectorAll('[data-days]').forEach(button => {
        button.classList.toggle('active', mode === 'days' && button.dataset.days === state.days);
      });
      find('#tsl-full').classList.toggle('active', mode === 'full');
      find('#tsl-pull-dates').classList.toggle('active', mode === 'dates');
      find('#tsl-pull').textContent = mode === 'full' ? 'Refresh Full History' :
        mode === 'dates' ? 'Refresh Dates' :
          mode === 'days' ? 'Refresh ' + state.days + 'D' : 'Refresh View';
    }
    updateRangeButtons();

    function addField(card, labelText, value, className = '', fieldClass = 'trade-field') {
      const field = document.createElement(fieldClass === 'trade-cell' ? 'span' : 'div');
      field.className = fieldClass;
      const label = document.createElement('small');
      label.textContent = labelText;
      const content = document.createElement('span');
      content.className = 'trade-value' + (className ? ' ' + className : '');
      content.textContent = value;
      if (labelText) field.appendChild(label);
      field.appendChild(content);
      card.appendChild(field);
      return content;
    }

    function smallButton(text, title, onClick) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'edit';
      button.textContent = text;
      if (title) {
        button.dataset.tip = title;
        button.setAttribute('aria-label', title);
      }
      button.addEventListener('click', onClick);
      return button;
    }

    function saveManual(id, price) {
      const manual = readObject(KEY.manual);
      if (price == null) delete manual[id];
      else manual[id] = { buyPrice: price, ts: now() };
      GM_setValue(KEY.manual, manual);
      render();
    }

    function buildRow(entry, index, results) {
      const row = document.createElement('article');
      row.className = 'trade-card';
      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'trade-main';
      main.setAttribute('aria-expanded', 'false');
      const details = document.createElement('div');
      details.className = 'trade-details';
      details.id = 'tsl-details-' + index;
      details.hidden = true;
      main.setAttribute('aria-controls', details.id);
      main.addEventListener('click', event => {
        if (!event.ctrlKey && !event.metaKey) {
          results.querySelectorAll('.trade-main[aria-expanded="true"]').forEach(other => {
            if (other === main) return;
            other.setAttribute('aria-expanded', 'false');
            other.nextElementSibling.hidden = true;
            other.parentElement.classList.remove('selected');
          });
        }
        const open = main.getAttribute('aria-expanded') !== 'true';
        main.setAttribute('aria-expanded', String(open));
        details.hidden = !open;
        row.classList.toggle('selected', open);
      });
      const missing = entry.action === 'SELL' && entry.cost == null;
      addField(main, '', entry.action, entry.action.toLowerCase(), 'trade-cell');
      addField(main, 'When', when(entry.ts), '', 'trade-cell');
      addField(main, 'Stock', entry.ticker, '', 'trade-cell');
      addField(main, 'Shares', quantity(entry.shares), '', 'trade-cell');
      addField(main, entry.action === 'BUY' ? 'Buy Price' : 'Sell Price',
        currency(entry.action === 'BUY' ? entry.buyPrice : entry.sellPrice, 2), '', 'trade-cell');
      addField(main, 'Profit', missing ? 'Needs buy price' : entry.profit == null ? '—' :
        (entry.profit > 0 ? '+' : '') + currency(entry.profit),
        missing ? 'warn' : entry.profit == null ? '' : entry.profit >= 0 ? 'positive' : 'negative', 'trade-cell');

      const buyCell = addField(details, 'Avg Buy Price', currency(entry.buyPrice, 2));
      if (entry.manual) buyCell.append(' (manual)');
      if (entry.editable) {
        const manualPrice = Number(readObject(KEY.manual)[entry.id]?.buyPrice) || '';
        buyCell.appendChild(smallButton('✎', 'Set the buy price for the ' +
          quantity(entry.untracked) + ' untracked shares', () => {
          buyCell.replaceChildren();
          const input = document.createElement('input');
          input.type = 'number';
          input.min = '0.01';
          input.step = '0.01';
          input.className = 'edit-input';
          input.value = manualPrice;
          input.setAttribute('aria-label', 'Buy price per share for the ' + quantity(entry.untracked) + ' untracked shares');
          input.dataset.tip = input.getAttribute('aria-label');
          const commit = () => {
            const price = Number(input.value);
            if (!Number.isFinite(price) || price <= 0) {
              setStatus('Enter a buy price greater than zero.');
              input.focus();
              return;
            }
            saveManual(entry.id, price);
          };
          input.addEventListener('keydown', event => {
            if (event.key === 'Enter') commit();
            if (event.key === 'Escape') render();
          });
          buyCell.append(input, smallButton('✓', 'Save', commit), smallButton('×', 'Cancel', render));
          input.focus();
        }));
        if (entry.manual) {
          buyCell.appendChild(smallButton('↺ Reset', 'Remove the manual buy price',
            () => saveManual(entry.id, null)));
        }
      }
      if (entry.action === 'SELL' && entry.untracked > 0) {
        addField(details, 'Untracked Shares', quantity(entry.untracked) +
          (entry.tracked ? ' (' + quantity(entry.tracked) + ' tracked at ' +
            currency(entry.trackedAvg, 2) + ')' : ''), 'warn');
      }
      addField(details, 'Sell Price', currency(entry.sellPrice, 2));
      addField(details, 'Gross (Sell)', entry.action === 'BUY' ? '—' : currency(entry.gross));
      addField(details, 'Fee (0.10%)', currency(entry.fee));
      addField(details, 'Total Cost', currency(entry.cost));
      addField(details, 'Net Proceeds', entry.action === 'BUY' ? 'N/A' : currency(entry.net));
      row.append(main, details);
      return row;
    }

    function renderRows(results, rows, start) {
      results.querySelector('.more')?.remove();
      const end = Math.min(rows.length, start + ROWS_PER_PAGE);
      for (let i = start; i < end; i++) results.appendChild(buildRow(rows[i], i, results));
      if (end < rows.length) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'button more';
        more.textContent = 'Show ' + quantity(Math.min(ROWS_PER_PAGE, rows.length - end)) +
          ' more (' + quantity(rows.length - end) + ' remaining)';
        more.addEventListener('click', () => renderRows(results, rows, end));
        results.appendChild(more);
      }
    }

    const tickerOf = (stockId) => {
      const stock = state.stockMap?.[stockId];
      return typeof stock === 'string' ? stock : stock?.acronym || stockId;
    };
    // Loads holdings once when the Holdings tab is opened and none are saved
    // (or they are over 5 minutes old). One API call, only on that click.
    async function openHoldings() {
      state.panel = 'holdings';
      render();
      const saved = readObject(KEY.holdings);
      const key = keyInput.value.trim();
      if (state.busy || state.loadingHoldings || !key || (saved.at && now() - saved.at < 300)) return;
      state.loadingHoldings = true;
      render();
      try {
        await holdingsFor(key, setStatus);
      } catch (error) {
        setStatus(error.message || String(error));
      } finally {
        state.loadingHoldings = false;
        render();
      }
    }

    function renderHoldings(results) {
      const saved = readObject(KEY.holdings);
      const excluded = readObject(KEY.excluded);
      const note = (text) => {
        const box = document.createElement('div');
        box.className = 'note';
        box.textContent = text;
        results.appendChild(box);
      };
      if (state.loadingHoldings) return note('Loading holdings…');
      if (saved.error === 'access') return note('Add user → stocks to your API key to see your holdings.');
      if (!saved.at) return note(keyInput.value.trim() ? 'No holdings loaded yet.' : 'Enter your API key to see your holdings.');
      const list = [...(saved.list || [])].sort((a, b) =>
        tickerOf(a.stock).localeCompare(tickerOf(b.stock)) || a.time - b.time);
      find('#tsl-count').textContent = quantity(list.length) + (list.length === 1 ? ' holding' : ' holdings') +
        ' · updated ' + clock(saved.at);
      if (!list.length) return note('You have no stock holdings.');
      const grid = document.createElement('div');
      grid.className = 'holding-grid';
      for (const item of list) {
        const off = Boolean(excluded[item.id]);
        const card = document.createElement('div');
        card.className = 'position holding' + (off ? ' excluded' : '');
        const name = document.createElement('b');
        name.textContent = tickerOf(item.stock);
        const toggle = document.createElement('label');
        toggle.className = 'block-check';
        toggle.dataset.tip = 'Tick if this holding is a benefit block, not trading money';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = off;
        box.addEventListener('change', () => {
          const current = readObject(KEY.excluded);
          if (box.checked) current[item.id] = true; else delete current[item.id];
          GM_setValue(KEY.excluded, current);
          render();
        });
        toggle.append(box, 'Block');
        name.appendChild(toggle);
        const shares = document.createElement('span');
        shares.textContent = quantity(item.shares) + ' shares';
        const bought = document.createElement('span');
        bought.textContent = (item.price != null ? currency(item.price, 2) + ' · ' + currency(item.shares * item.price) : 'Buy price unknown') +
          (item.time ? ' · ' + stamp(item.time).slice(0, 10) : '');
        card.append(name, shares, bought);
        grid.appendChild(card);
      }
      results.appendChild(grid);
    }

    // What you paid for the holdings you have now, leaving out ticked blocks.
    // Null when no holdings have been read yet.
    function heldNow(ticker) {
      const list = newestHoldings();
      if (!list) return null;
      const excluded = readObject(KEY.excluded);
      return list.reduce((sum, item) => excluded[item.id] || item.price == null ||
        (ticker !== 'ALL' && tickerOf(item.stock) !== ticker) ? sum : sum + item.price * item.shares, 0);
    }

    // Trading Fund: the most money invested at once (at cost) in the stocks traded
    // in this range, from what they held at the start and after each second with
    // trades. Selling and rebuying with the same money counts once. Blocks are
    // left out; those with no matching buy are taken off from their purchase date.
    function tradingFund(rows, from, unmatched) {
      const ordered = [...rows].reverse(); // rows arrive newest first
      const trading = (ticker, cost, shares, ts) => {
        let out = 0;
        for (const item of unmatched) {
          if (tickerOf(item.stock) !== ticker || item.time > ts) continue;
          out += item.price != null ? item.shares * item.price : (shares > 0 ? cost / shares * item.shares : 0);
        }
        return Math.max(0, cost - out);
      };
      const held = new Map();
      for (const row of ordered) {
        if (!held.has(row.ticker)) held.set(row.ticker, trading(row.ticker, row.heldBefore, row.sharesBefore, from));
      }
      const total = () => [...held.values()].reduce((sum, value) => sum + value, 0);
      let peak = total();
      for (let i = 0; i < ordered.length; i++) {
        const row = ordered[i];
        held.set(row.ticker, trading(row.ticker, row.heldAfter, row.sharesAfter, row.ts));
        if (i === ordered.length - 1 || ordered[i + 1].ts !== ordered[i].ts) peak = Math.max(peak, total());
      }
      return peak;
    }

    function render() {
      hideTip();
      seenTradesAt = Number(GM_getValue(KEY.tradesAt, 0));
      const view = state.view;
      if (!view) return;
      const logs = Object.values(readObject(KEY.logs)).filter(log => Number(log?.timestamp) <= view.to);
      const ledger = ledgerRows(logs, state.stockMap, readObject(KEY.manual), tickedBlocks());
      const all = ledger.rows.filter(row => row.ts >= view.from && row.ts <= view.to);
      const tickers = [...new Set(all.map(row => row.ticker))].sort();
      if (state.ticker !== 'ALL' && !tickers.includes(state.ticker)) state.ticker = 'ALL';
      const tabs = find('#tsl-tabs');
      tabs.replaceChildren();
      for (const ticker of ['ALL', ...tickers]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'tab' + (state.panel === 'trades' && ticker === state.ticker ? ' active' : '');
        button.textContent = ticker;
        button.addEventListener('click', () => {
          state.panel = 'trades';
          state.ticker = ticker;
          GM_setValue(KEY.ticker, ticker);
          render();
        });
        tabs.appendChild(button);
      }
      const holdingsTab = document.createElement('button');
      holdingsTab.type = 'button';
      holdingsTab.className = 'tab holdings-tab' + (state.panel === 'holdings' ? ' active' : '');
      holdingsTab.textContent = 'Holdings';
      holdingsTab.addEventListener('click', openHoldings);
      tabs.appendChild(holdingsTab);
      // Holdings shows totals for all stocks.
      const activeTicker = state.panel === 'holdings' ? 'ALL' : state.ticker;

      const stockRows = all.filter(row => activeTicker === 'ALL' || row.ticker === activeTicker);
      const shown = stockRows.filter(row =>
        action.value === 'ALL' ? true :
          action.value === 'MISSING' ? row.action === 'SELL' && row.cost == null :
            row.action === action.value);
      state.shown = shown;
      const sells = stockRows.filter(row => row.action === 'SELL');
      const complete = sells.filter(row => row.cost != null);
      const incomplete = sells.length - complete.length;
      // Totals use only sells with a known buy price, so cost, proceeds and
      // profit always describe the same set of trades.
      const totals = {
        cost: complete.reduce((sum, row) => sum + row.cost, 0),
        net: complete.reduce((sum, row) => sum + row.net, 0),
        profit: complete.reduce((sum, row) => sum + row.profit, 0),
        fee: sells.reduce((sum, row) => sum + row.fee, 0),
        bought: stockRows.filter(row => row.action === 'BUY').reduce((sum, row) => sum + row.spent, 0),
        capital: tradingFund(stockRows, view.from, ledger.unmatched)
      };
      const percent = (value) => value == null ? '—' : (value > 0 ? '+' : '') +
        value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '%';
      const summary = find('#tsl-summary');
      summary.replaceChildren();
      for (const [label, value, title, special] of [
        ['Trading Fund', totals.capital, 'The most you had invested at once in the stocks traded in this range, not counting blocks'],
        ['Profit', totals.profit, 'Sell proceeds after fees minus buy cost. ROI is profit on your trading fund; per trade is profit on buy cost', true],
        ['Fees Paid', totals.fee, 'Sale fees on every sell in this range']
      ]) {
        const card = document.createElement('div');
        card.className = 'card' + (special ? ' profit' : '');
        card.dataset.tip = title;
        const caption = document.createElement('small');
        caption.textContent = label;
        const amount = document.createElement('strong');
        amount.textContent = currency(value);
        if (special) amount.className = value >= 0 ? 'positive' : 'negative';
        card.append(caption, amount);
        const current = label === 'Trading Fund' ? heldNow(activeTicker) : null;
        if (current != null) {
          const line = document.createElement('span');
          line.className = 'roi muted';
          line.textContent = 'Held now: ' + currency(current);
          card.appendChild(line);
        }
        if (special) {
          const roi = totals.capital > 0 && complete.length ? totals.profit / totals.capital * 100 : null;
          const perTrade = totals.cost > 0 ? totals.profit / totals.cost * 100 : null;
          const percentage = document.createElement('span');
          percentage.className = 'roi' + (roi == null ? '' : roi >= 0 ? ' positive' : ' negative');
          percentage.textContent = 'ROI: ' + percent(roi);
          const margin = document.createElement('span');
          margin.className = 'roi muted';
          margin.textContent = 'Per trade: ' + percent(perTrade);
          card.append(percentage, margin);
        }
        summary.appendChild(card);
      }

      const missingBox = find('#tsl-missing');
      missingBox.replaceChildren();
      missingBox.hidden = !incomplete || state.panel !== 'trades';
      if (incomplete) {
        const text = document.createElement('span');
        text.textContent = quantity(incomplete) + (incomplete === 1 ? ' sell is' : ' sells are') +
          ' missing a buy price and left out of the totals above.';
        missingBox.append(text, smallButton('Show them', 'Show sells missing a buy price', () => {
          action.value = 'MISSING';
          render();
        }));
      }

      const positions = [...ledger.holdings.entries()]
        .filter(([ticker, lot]) => lot.shares + lot.blockShares > 0 && state.panel === 'trades' && (state.ticker === 'ALL' || ticker === state.ticker))
        .sort((a, b) => a[0].localeCompare(b[0]));
      const positionBox = find('#tsl-positions');
      positionBox.replaceChildren();
      positionBox.hidden = !positions.length;
      if (positions.length) {
        const heading = document.createElement('h3');
        heading.textContent = 'Open positions at end of range (from tracked trades)';
        const grid = document.createElement('div');
        grid.className = 'position-grid';
        for (const [ticker, lot] of positions) {
          const card = document.createElement('div');
          card.className = 'position';
          const name = document.createElement('b');
          name.textContent = ticker;
          card.append(name);
          for (const [label, shares, cost] of [['', lot.shares, lot.cost], ['Block: ', lot.blockShares, lot.blockCost]]) {
            if (!(shares > 0)) continue;
            const count = document.createElement('span');
            count.textContent = label + quantity(shares) + ' shares';
            const avg = document.createElement('span');
            avg.textContent = 'Avg ' + currency(cost / shares, 2) + ' · ' + currency(cost);
            card.append(count, avg);
          }
          grid.appendChild(card);
        }
        positionBox.append(heading, grid);
      }

      find('#tsl-count').textContent =
        'Showing ' + quantity(shown.length) + ' of ' + quantity(stockRows.length) +
        ' trades · Bought in range ' + currency(totals.bought) + ' · ' + view.label;

      const results = find('#tsl-results');
      results.replaceChildren();
      page.classList.toggle('holdings-view', state.panel === 'holdings');
      if (state.panel === 'holdings') {
        state.shown = [];
        renderHoldings(results);
        return;
      }
      if (!shown.length) {
        const note = document.createElement('div');
        note.className = 'note';
        note.textContent = stockRows.length ?
          'No trades match the action filter.' : 'No stock trades found for ' + view.label + '.';
        results.appendChild(note);
        return;
      }
      renderRows(results, shown, 0);
    }

    function exportCsv() {
      const rows = state.shown;
      if (!state.view || !rows.length) {
        setStatus('Nothing to export for the current view and filters.');
        return;
      }
      const cell = (value) => {
        const text = value == null ? '' : String(value);
        return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
      };
      const money = (value) => value == null ? '' : Math.round(value * 100) / 100;
      const lines = [[
        'Date (TCT)', 'Action', 'Stock', 'Shares',
        'Avg Buy Price', 'Sell Price', 'Gross', 'Fee', 'Total Cost', 'Net Proceeds', 'Profit',
        'Manual Buy Price', 'Untracked Shares'
      ]];
      for (const row of [...rows].reverse()) {
        lines.push([
          stamp(row.ts), row.action, row.ticker, row.shares, money(row.buyPrice), money(row.sellPrice),
          money(row.gross), row.action === 'SELL' ? row.fee : '', money(row.cost), money(row.net),
          money(row.profit), row.manual ? 'yes' : '', row.untracked || ''
        ]);
      }
      const csv = '﻿' + lines.map(line => line.map(cell).join(',')).join('\r\n');
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'torn-stock-ledger-' + stamp(now()).slice(0, 10) + '.csv';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus('Exported ' + quantity(rows.length) + ' trades to CSV.');
    }

    function selectedRange(mode) {
      if (mode !== 'dates') {
        const to = now();
        return { from: to - Number(state.days) * DAY, to,
          label: 'last ' + state.days + ' days', mode: 'days' };
      }
      const fromText = fromInput.value;
      const toText = toInput.value;
      if (!fromText || !toText) throw new Error('Choose both From and To dates.');
      const from = dateBoundary(fromText);
      const to = dateBoundary(toText, true);
      const current = now();
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) ||
          from <= 0 || from > to || from > current) {
        throw new Error('Choose a valid date range starting no later than today.');
      }
      return { from, to: Math.min(to, current),
        label: fromText + ' → ' + toText + ' TCT' +
          (to > current ? ' (through today)' : ''),
        mode: 'dates' };
    }

    function currentKey() {
      const key = keyInput.value.trim();
      if (!key) throw new Error('Enter an API key first. ' + KEY_HELP);
      GM_setValue(KEY.api, key);
      return key;
    }

    // Every view imports from account creation, so each sell can be matched
    // with its earlier buys. After the first run only new dates are fetched.
    async function pull(mode, { preferCache = false } = {}) {
      if (state.busy) return;
      let key;
      try {
        key = currentKey();
        if (mode === 'dates') selectedRange('dates');
      } catch (error) {
        setStatus(error.message);
        return;
      }
      setBusy(true);
      await stopBackgroundRead();
      if (!acquireLock()) {
        setBusy(false);
        setStatus('An import is already running in another Torn tab. Let it finish, then try again here.');
        return;
      }
      activeAbort = new AbortController();
      try {
        setProgress(null, 'Reading your account creation date…');
        const signup = await accountSignup(key, setStatus);
        const view = mode === 'full' ?
          { from: signup, to: now(), label: 'Full History', mode: 'full' } : selectedRange(mode);
        state.view = view;
        updateRangeButtons();
        // Already imported up to the last few minutes (e.g. just after a full report)? Show the cached trades
        // straight away. A range button (7D/14D/30D) then stops there, with no API call, so switching views never
        // waits for the API rate limit; "Refresh" still checks the last few minutes.
        const gaps = missingIntervals(signup, view.to);
        if (coverage().length && gaps.every(([a]) => a >= now() - 3600)) {
          state.stockMap = readObject(KEY.stockMap);
          render();
          const lastChecked = Math.min(now(), (coverage().slice(-1)[0] || [0, 0])[1]);
          if (preferCache && gaps.every(([a]) => a >= now() - 600)) {
            setStatus(view.label + ': showing your cached trades, checked up to ' +
              clock(lastChecked) +
              '. Press Refresh to check for newer trades.');
            return;
          }
          setProgress(null, gaps.length ? 'Showing your cached trades · checking the last few minutes…' : 'Showing your cached trades.');
        }
        if (missingIntervals(signup, view.to).length > 1 || !coverage().length) {
          setProgress(null, 'Fetching your earlier trades once so every sell has a buy price…');
        }
        const result = signup > view.to ? { requests: 0, added: 0 } :
          await importRange(key, signup, view.to, update => setProgress(update.percent, update.message));
        setProgress(null, 'Loading stock names…');
        state.stockMap = await stockMapFor(key, setStatus);
        try {
          await holdingsFor(key, setStatus);
        } catch (error) {
          if (error instanceof Cancelled) throw error;
        }
        render();
        setStatus(view.label + ': ' + result.added + ' new trades cached in ' +
          result.requests + ' API requests.');
      } catch (error) {
        state.stockMap = readObject(KEY.stockMap);
        if (state.view) render();
        setStatus(error.message || String(error));
      } finally {
        activeAbort = null;
        releaseLock();
        setBusy(false);
      }
    }

    keyInput.addEventListener('change', () => {
      // An empty field removes the saved key, as the ToS panel states.
      GM_setValue(KEY.api, keyInput.value.trim());
      if (!keyInput.value.trim()) setStatus('Saved API key removed.');
    });
    for (const input of [fromInput, toInput]) {
      input.addEventListener('change', () => {
        GM_setValue(KEY.from, fromInput.value);
        GM_setValue(KEY.to, toInput.value);
        setStatus('Dates changed. Click Pull Dates to update trades and totals.');
      });
    }
    page.querySelectorAll('[data-days]').forEach(button => {
      button.addEventListener('click', () => {
        state.days = button.dataset.days;
        GM_setValue(KEY.range, state.days);
        fromInput.value = '';
        toInput.value = '';
        GM_setValue(KEY.from, '');
        GM_setValue(KEY.to, '');
        if (keyInput.value.trim()) pull('days', { preferCache: true });
        else {
          state.view = selectedRange('days');
          updateRangeButtons();
          render();
        }
      });
    });
    find('#tsl-clear-dates').addEventListener('click', () => {
      fromInput.value = '';
      toInput.value = '';
      GM_setValue(KEY.from, '');
      GM_setValue(KEY.to, '');
      if (state.view?.mode === 'dates') {
        if (keyInput.value.trim()) pull('days', { preferCache: true });
        else {
          state.view = selectedRange('days');
          updateRangeButtons();
          render();
          setStatus('Custom dates cleared. Showing cached ' + state.days + 'D trades.');
        }
      } else {
        updateRangeButtons();
        setStatus(state.view ? 'Custom dates cleared. Current view unchanged.' :
          'Custom dates cleared. Choose 7D, 14D or 30D to load trades.');
      }
    });
    find('#tsl-pull-dates').addEventListener('click', () => pull('dates'));
    find('#tsl-pull').addEventListener('click', () => {
      pull(state.view?.mode ?? (fromInput.value && toInput.value ? 'dates' : 'days'));
    });
    find('#tsl-full').addEventListener('click', () => pull('full'));
    find('#tsl-cancel').addEventListener('click', () => {
      if (activeAbort) {
        activeAbort.abort();
        setStatus('Cancelling…');
      }
    });
    action.addEventListener('change', render);
    find('#tsl-export').addEventListener('click', exportCsv);
    find('#tsl-clear-filters').addEventListener('click', () => {
      action.value = 'ALL';
      state.ticker = 'ALL';
      GM_setValue(KEY.ticker, 'ALL');
      render();
    });
    // Checks everything the script reads, one small call each, and names what is missing.
    find('#tsl-test').addEventListener('click', async () => {
      if (state.busy) return;
      try {
        const key = currentKey();
        setBusy(true);
        setStatus('Checking your API key…');
        const missing = [];
        for (const [name, read] of [
          ['user → log', () => apiJSON('/v2/user/log', { log: STOCK_BUY + ',' + STOCK_SELL, limit: 1 }, setStatus, { key })],
          ['user → profile', () => apiJSON('/v2/user/profile', {}, setStatus, { key })],
          ['user → stocks', () => v1(key, '/user/', { selections: 'stocks' }, setStatus)],
          ['user → networth', () => v1(key, '/user/', { selections: 'networth' }, setStatus)],
          ['user → personalstats', () => v1(key, '/user/', { selections: 'personalstats', stat: 'stockprofits' }, setStatus)],
          ['torn → stocks', () => v1(key, '/torn/', { selections: 'stocks' }, setStatus)],
          ['torn → items', () => v1(key, '/torn/', { selections: 'items' }, setStatus)],
          ['torn → pawnshop', () => v1(key, '/torn/', { selections: 'pawnshop' }, setStatus)]
        ]) {
          try {
            await read();
          } catch (error) {
            if (!(error instanceof ApiError) || error.code !== 16) throw error;
            missing.push(name);
          }
        }
        // Access may have been added to the same key, so earlier refusals are forgotten.
        logDeniedUntil = 0;
        GM_setValue(KEY.pollLock, {});
        GM_setValue(KEY.track, { ...trackData(), noAccess: 0 });
        GM_setValue(KEY.payoutValues, { ...readObject(KEY.payoutValues), denied: null });
        setStatus(missing.length ? 'API key works, but it is missing: ' + missing.join(', ') + '.' :
          'API key works and can read everything the ledger uses.');
        drawTracking();
      } catch (error) {
        setStatus('API key test: ' + (error.message || String(error)));
      } finally {
        setBusy(false);
      }
    });
    confirmClick(find('#tsl-clear-manual'), 'Click again to clear', () => {
      GM_setValue(KEY.manual, {});
      render();
      setStatus('Manual buy prices cleared.');
    });
    find('#tsl-clear-manual').dataset.tip = 'Delete every manually entered buy price';
    confirmClick(find('#tsl-clear-cache'), 'Click again to clear', async () => {
      await stopBackgroundRead();
      GM_setValue(KEY.logs, {});
      GM_setValue(KEY.coverage, []);
      for (const name of [KEY.live, KEY.sold]) GM_setValue(name, []);
      for (const name of [KEY.track, KEY.liveHold, KEY.marks, KEY.blocks, KEY.payoutValues]) GM_setValue(name, {});
      render();
      drawTracking();
      setStatus('Cached trades and tracking history cleared. Refresh to import trades again.');
    });
    find('#tsl-clear-cache').dataset.tip = 'Delete all cached trades and tracking history; trades will need importing again';

    // ---------- Backup / restore ----------
    // Moves imported history to another device or browser. The file holds trades,
    // checked dates, manual buy prices, stock names, ticked blocks and tracking
    // history. It never contains the API key, and nothing is uploaded anywhere.
    const BACKUP_APP = 'torn-stock-ledger';
    const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
    const plain = (value) => typeof value === 'number' || typeof value === 'string' ? value : undefined;

    function downloadFile(name, text, type) {
      const url = URL.createObjectURL(new Blob([text], { type }));
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function backup() {
      const logs = Object.values(readObject(KEY.logs));
      const tracked = trackData();
      const tracking = { live: liveData(), sold: soldData(), N: tracked.N, p: tracked.p, S: tracked.S };
      if (!logs.length && !tracking.live.length && !tracking.N.length) {
        setStatus('Nothing to back up yet. Import some trades first.');
        return;
      }
      const data = {
        app: BACKUP_APP, format: 1, exported: now(),
        signup: Number(GM_getValue(KEY.signup, 0)) || null,
        coverage: coverage(), logs,
        manual: readObject(KEY.manual), stockMap: readObject(KEY.stockMap), excluded: readObject(KEY.excluded),
        tracking
      };
      downloadFile('torn-stock-ledger-backup-' + stamp(now()).slice(0, 10) + '.json',
        JSON.stringify(data), 'application/json');
      setStatus('Backed up ' + quantity(logs.length) + ' trades and your tracking history. The file does not include your API key.');
    }

    async function restore(file) {
      if (!file) return;
      if (state.busy) {
        setStatus('Wait for the current import to finish, then restore.');
        return;
      }
      let data;
      try {
        if (file.size > 50 * 1024 * 1024) throw new Error('that file is too large to be a ledger backup.');
        data = JSON.parse(await file.text());
      } catch (error) {
        setStatus('Restore failed: ' + (error instanceof SyntaxError ? 'the file is not valid JSON.' : error.message));
        return;
      }
      if (!data || data.app !== BACKUP_APP || data.format !== 1 || !Array.isArray(data.logs)) {
        setStatus('Restore failed: this is not a Torn Stock Ledger backup file.');
        return;
      }
      await stopBackgroundRead();
      if (!acquireLock()) {
        setStatus('An import is running in another tab. Let it finish, then restore.');
        return;
      }
      try {
        const exported = Number(data.exported);
        const cache = readObject(KEY.logs);
        let added = 0;
        let skipped = 0;
        for (const raw of data.logs) {
          const id = raw?.id == null ? '' : String(raw.id);
          const timestamp = Number(raw?.timestamp);
          const type = Number(raw?.log);
          const d = raw?.data;
          if (!SAFE_ID.test(id) || id === '__proto__' || !Number.isSafeInteger(timestamp) || timestamp <= 0 ||
              (type !== STOCK_BUY && type !== STOCK_SELL) || !d || typeof d !== 'object') {
            skipped++;
            continue;
          }
          if (!cache[id]) added++;
          cache[id] = compactTrade({ id, timestamp, log: type,
            data: { stock: plain(d.stock), amount: plain(d.amount), price: plain(d.price), worth: plain(d.worth) } });
        }
        // Checked dates only count up to when the backup was made.
        const limit = Math.min(now(), Number.isSafeInteger(exported) ? exported : 0);
        const restoredCoverage = (Array.isArray(data.coverage) ? data.coverage : [])
          .map(pair => [Number(pair?.[0]), Math.min(Number(pair?.[1]), limit)]);
        const manual = readObject(KEY.manual);
        let manualAdded = 0;
        for (const [id, entry] of Object.entries(data.manual && typeof data.manual === 'object' ? data.manual : {})) {
          const price = Number(entry?.buyPrice);
          if (!SAFE_ID.test(id) || id === '__proto__' || manual[id] || !Number.isFinite(price) || price <= 0) continue;
          manual[id] = { buyPrice: price, ts: Number(entry?.ts) || now() };
          manualAdded++;
        }
        const stockMap = readObject(KEY.stockMap);
        for (const [id, stock] of Object.entries(data.stockMap && typeof data.stockMap === 'object' ? data.stockMap : {})) {
          const acronym = typeof stock === 'string' ? stock : stock?.acronym;
          const name = typeof stock === 'string' ? stock : stock?.name;
          if (!/^\d{1,6}$/.test(id) || typeof acronym !== 'string' || !acronym || acronym.length > 12) continue;
          const block = Number(stock?.block);
          if (!stockMap[id]) stockMap[id] = { acronym, name: typeof name === 'string' ? name.slice(0, 80) : acronym,
            ...(Number.isSafeInteger(block) && block >= 0 ? { block } : {}) };
        }
        const excludedNow = readObject(KEY.excluded);
        for (const [id, on] of Object.entries(data.excluded && typeof data.excluded === 'object' ? data.excluded : {})) {
          if (on === true && /^\d{1,6}:[A-Za-z0-9_-]{1,40}$/.test(id)) excludedNow[id.replace(/:all$/, ':rest')] = true;
        }
        GM_setValue(KEY.excluded, excludedNow);
        const signup = Number(data.signup);
        if (!Number(GM_getValue(KEY.signup, 0)) && Number.isSafeInteger(signup) && signup > 0 && signup <= now()) {
          GM_setValue(KEY.signup, signup);
        }
        GM_setValue(KEY.logs, cache);
        GM_setValue(KEY.tradesAt, Date.now());
        GM_setValue(KEY.coverage, normalizeCoverage([...coverage(), ...restoredCoverage]));
        GM_setValue(KEY.manual, manual);
        GM_setValue(KEY.stockMap, stockMap);
        state.stockMap = stockMap;
        if (!state.view) {
          state.view = selectedRange(fromInput.value && toInput.value ? 'dates' : 'days');
          updateRangeButtons();
        }
        // Tracking history is merged by time; readings already here are kept.
        if (data.tracking && typeof data.tracking === 'object') {
          const merge = (mine, theirs) => {
            const have = new Set(mine.map(p => p[0]));
            for (const p of pairs(theirs)) if (p[0] > 0 && p[0] <= now() && !have.has(p[0])) mine.push([p[0], p[1]]);
            return mine.sort((a, b) => a[0] - b[0]);
          };
          GM_setValue(KEY.live, merge(liveData(), data.tracking.live));
          GM_setValue(KEY.sold, merge(soldData(), data.tracking.sold));
          const track = trackData();
          merge(track.N, data.tracking.N);
          merge(track.p, data.tracking.p);
          if (data.tracking.S) merge(track.S, data.tracking.S);
          GM_setValue(KEY.track, track);
        }
        render();
        drawTracking();
        setStatus('Restored ' + quantity(added) + ' new trades' +
          (manualAdded ? ' and ' + quantity(manualAdded) + ' manual buy prices' : '') +
          (skipped ? ' (' + quantity(skipped) + ' unreadable entries skipped)' : '') +
          '. Press Refresh to fetch anything newer.');
      } catch (error) {
        setStatus('Restore failed: ' + (error.message || String(error)));
      } finally {
        releaseLock();
      }
    }

    const restoreInput = find('#tsl-restore-file');
    find('#tsl-backup').addEventListener('click', backup);
    find('#tsl-restore').addEventListener('click', () => restoreInput.click());
    restoreInput.addEventListener('change', () => {
      const file = restoreInput.files?.[0];
      restoreInput.value = '';
      restore(file);
    });
    const tos = find('#tsl-tos');
    const tosToggle = find('#tsl-tos-toggle');
    const setTos = (open) => {
      tos.hidden = !open;
      tosToggle.setAttribute('aria-expanded', String(open));
      tosToggle.classList.toggle('active', open);
    };
    tosToggle.addEventListener('click', () => setTos(tos.hidden));
    find('#tsl-tos-close').addEventListener('click', () => setTos(false));
    find('.back').addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      location.assign(STOCKS_URL);
    });

    // Show already cached trades without making any request on page load.
    if (Object.keys(readObject(KEY.logs)).length) {
      try {
        const view = selectedRange(fromInput.value && toInput.value ? 'dates' : 'days');
        state.view = view;
        updateRangeButtons();
        render();
        const signup = Number(GM_getValue(KEY.signup, 0));
        const earlierComplete = signup > 0 &&
          (signup >= view.from || !missingIntervals(signup, view.from - 1).length);
        setStatus(earlierComplete ? 'Showing cached trades. Click Refresh to fetch anything new.' :
          'Showing cached trades. Earlier history is not fully loaded, so some buy prices may be ' +
          'missing. Click Refresh to complete it.');
      } catch {
        setStatus('Check both custom dates, then click Pull Dates.');
      }
    } else if (fromInput.value && toInput.value) {
      setStatus('Custom dates saved. Click Pull Dates to load accurate totals.');
    }
    if (!GM_getValue(KEY.api, '') && keyInput.value) {
      setStatus('Your TornPDA API key was filled in. Open ToS to see how it is used, then choose a range.');
    }
    // ---------- Overview and Networth (drawn from saved data; makes no requests) ----------
    const SVG = 'http://www.w3.org/2000/svg';
    const short = (v) => {
      if (v == null || !Number.isFinite(v)) return '—';
      const a = Math.abs(v), sign = v < 0 ? '-' : '';
      if (a >= 9.995e11) return sign + '$' + (a / 1e12).toFixed(2) + 't';
      if (a >= 9.995e8) return sign + '$' + (a / 1e9).toFixed(2) + 'b';
      if (a >= 9.995e5) return sign + '$' + (a / 1e6).toFixed(1) + 'm';
      return sign + '$' + Math.round(a).toLocaleString();
    };
    const plus = (v) => (v > 0 ? '+' : '') + short(v);
    const tone = (v) => v > 0 ? 'positive' : v < 0 ? 'negative' : '';
    const dayText = (ts) => new Date(ts * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: '2-digit', timeZone: 'UTC' });
    const timeText = (ts) => new Date(ts * 1000).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' });
    const valueAt = (list, ts) => { let found = null; for (const p of list) { if (p[0] <= ts) found = p[1]; else break; } return found; };
    const svgNode = (tag, attrs, text) => {
      const node = document.createElementNS(SVG, tag);
      for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
      if (text != null) node.textContent = text;
      return node;
    };
    const make = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text != null) node.textContent = text;
      return node;
    };
    function tile(label, value, sub, valueClass = '', subClass = '') {
      const card = make('div', 'card');
      card.append(make('small', '', label), make('strong', valueClass, value));
      if (sub) card.append(make('span', 'roi ' + (subClass || 'muted'), sub));
      return card;
    }
    function panel(title) {
      const box = make('div', 'panel');
      box.append(make('h3', '', title));
      return box;
    }
    function emptyChart(svg, width, height) {
      svg.append(svgNode('text', { x: width / 2, y: height / 2, fill: '#9a9aa3', 'text-anchor': 'middle', 'font-size': 24 }, 'Collecting data'));
    }
    function lineChart(box, points, colour, label, height) {
      const W = 1000, H = height, L = 128, R = 12, T = 14, B = 34;
      const svg = svgNode('svg', { class: 'chart', viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': box.querySelector('h3')?.textContent || 'Chart' });
      const tipLine = make('div', 'chart-tip');
      box.append(svg, tipLine);
      if (points.length < 2) return emptyChart(svg, W, H);
      const x0 = points[0][0], x1 = points[points.length - 1][0];
      let lo = Infinity, hi = -Infinity;
      for (const p of points) { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); }
      if (hi === lo) { hi += 1; lo -= 1; }
      const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
      const X = (t) => L + (t - x0) / ((x1 - x0) || 1) * (W - L - R);
      const Y = (v) => T + (hi - v) / (hi - lo) * (H - T - B);
      for (const f of [0, 0.5, 1]) {
        const v = lo + (hi - lo) * f, y = Y(v);
        svg.append(svgNode('line', { class: 'axis', x1: L, x2: W - R, y1: y, y2: y, stroke: 'rgba(255,255,255,.09)' }),
          svgNode('text', { x: L - 8, y: y + 7, fill: '#9a9aa3', 'text-anchor': 'end', 'font-size': 22 }, short(v)));
      }
      let d = '';
      points.forEach((p, i) => { d += (i ? 'L' : 'M') + X(p[0]).toFixed(1) + ' ' + Y(p[1]).toFixed(1); });
      const kind = colour === '#2dffb0' ? 'up' : 'accent'; // the theme supplies the actual colour
      svg.append(svgNode('path', { class: 'ar-' + kind, d: d + 'L' + X(x1) + ' ' + (H - B) + 'L' + X(x0) + ' ' + (H - B) + 'Z', fill: colour, opacity: 0.13 }),
        svgNode('path', { class: 'ln ln-' + kind, pathLength: 1, d, fill: 'none', stroke: colour, 'stroke-width': 2.5 }),
        svgNode('text', { x: L, y: H - 6, fill: '#9a9aa3', 'font-size': 22 }, label(x0)),
        svgNode('text', { x: W - R, y: H - 6, fill: '#9a9aa3', 'text-anchor': 'end', 'font-size': 22 }, label(x1)));
      const dot = svgNode('circle', { class: 'dot-' + kind, r: 6, fill: colour, cx: -20, cy: -20 });
      svg.append(dot);
      const move = (event) => {
        const rect = svg.getBoundingClientRect();
        const clientX = event.touches ? event.touches[0].clientX : event.clientX;
        const t = x0 + ((clientX - rect.left) / rect.width * W - L) / (W - L - R) * (x1 - x0);
        let best = points[0];
        for (const p of points) if (Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
        dot.setAttribute('cx', X(best[0])); dot.setAttribute('cy', Y(best[1]));
        tipLine.textContent = label(best[0]) + '   ' + short(best[1]);
      };
      svg.addEventListener('mousemove', move);
      svg.addEventListener('touchstart', move, { passive: true });
      svg.addEventListener('touchmove', move, { passive: true });
    }
    function barChart(box, rows, height, hint = '') {
      const W = 1000, H = height, L = 128, R = 12, T = 18, B = 34;
      const svg = svgNode('svg', { class: 'chart', viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': box.querySelector('h3')?.textContent || 'Chart' });
      const tipLine = make('div', 'chart-tip');
      tipLine.textContent = hint;
      box.append(svg, tipLine);
      if (!rows.length) return emptyChart(svg, W, H);
      let hi = 0, lo = 0;
      for (const r of rows) { hi = Math.max(hi, r[1]); lo = Math.min(lo, r[1]); }
      if (hi === lo) hi = 1;
      const Y = (v) => T + (hi - v) / (hi - lo) * (H - T - B), width = (W - L - R) / rows.length;
      svg.append(svgNode('line', { class: 'axis', x1: L, x2: W - R, y1: Y(0), y2: Y(0), stroke: 'rgba(255,255,255,.09)' }),
        svgNode('text', { x: L - 8, y: Y(hi) + 7, fill: '#9a9aa3', 'text-anchor': 'end', 'font-size': 22 }, short(hi)));
      if (lo < 0) svg.append(svgNode('text', { x: L - 8, y: Y(lo) + 7, fill: '#9a9aa3', 'text-anchor': 'end', 'font-size': 22 }, short(lo)));
      rows.forEach((r, i) => {
        const bar = svgNode('rect', {
          x: L + i * width + width * 0.12, y: Math.min(Y(r[1]), Y(0)), width: width * 0.76,
          height: Math.max(2, Math.abs(Y(r[1]) - Y(0))), fill: r[1] < 0 ? '#ff4d4d' : '#2dffb0', tabindex: 0,
          class: r[1] < 0 ? 'bar bar-down' : 'bar bar-up'
        });
        const say = () => { tipLine.textContent = r[0] + '   ' + plus(r[1]); };
        bar.addEventListener('mouseenter', say); bar.addEventListener('focus', say); bar.addEventListener('click', say);
        svg.append(bar);
      });
      svg.append(svgNode('text', { x: L, y: H - 6, fill: '#9a9aa3', 'font-size': 22 }, rows[0][0]),
        svgNode('text', { x: W - R, y: H - 6, fill: '#9a9aa3', 'text-anchor': 'end', 'font-size': 22 }, rows[rows.length - 1][0]));
    }
    function monthly(points) {
      const lastOf = new Map();
      for (const [ts, value] of points) {
        const date = new Date(ts * 1000);
        lastOf.set(date.getUTCFullYear() + '-' + String(date.getUTCMonth() + 1).padStart(2, '0'), value);
      }
      const names = [...lastOf.keys()], out = [];
      for (let i = 1; i < names.length; i++) out.push([names[i], lastOf.get(names[i]) - lastOf.get(names[i - 1])]);
      return out.slice(-18);
    }

    // Profit from the trades already saved by the ledger: no request needed, and
    // the figures match the Ledger section. Recalculated only when the cache changes.
    let profitMemo = { sign: '', value: null };
    function cachedProfit(t) {
      const cache = readObject(KEY.logs), manual = readObject(KEY.manual);
      const count = Object.keys(cache).length, blocks = tickedBlocks();
      if (!count) return null;
      const sign = [count, JSON.stringify(manual), JSON.stringify(blocks), Math.floor(t / DAY)].join('|');
      if (profitMemo.sign === sign) return profitMemo.value;
      const sells = ledgerRows(Object.values(cache), state.stockMap, manual, blocks).rows.filter(row => row.action === 'SELL');
      const byMonth = new Map();
      let total = 0, recent = 0, unknown = 0;
      for (const row of sells) {
        if (row.profit == null) { unknown++; continue; }
        total += row.profit;
        if (row.ts >= t - 30 * DAY) recent += row.profit;
        const date = new Date(row.ts * 1000);
        const name = date.getUTCFullYear() + '-' + String(date.getUTCMonth() + 1).padStart(2, '0');
        byMonth.set(name, (byMonth.get(name) || 0) + row.profit);
      }
      const months = [...byMonth.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-18);
      profitMemo = { sign, value: { total, recent, unknown, months } };
      return profitMemo.value;
    }

    const overview = find('#tsl-overview');
    const overviewBody = make('div', '');
    const settingsRow = make('div', 'toolbar track-settings');
    function choice(labelText, name, options) {
      const label = make('label', '', labelText), select = document.createElement('select');
      for (const [value, text] of options) {
        const option = make('option', '', text);
        option.value = String(value);
        select.append(option);
      }
      select.value = String(settings()[name]);
      select.addEventListener('change', () => {
        const value = name === 'track' ? select.value === 'true' : name === 'theme' ? select.value : Number(select.value);
        GM_setValue(KEY.settings, { ...settings(), [name]: value });
        // Without Tampermonkey's notices, the browser asks once for permission.
        if (name === 'step' && value > 0 && typeof GM_notification !== 'function' &&
            typeof Notification === 'function' && Notification.permission === 'default') Notification.requestPermission();
        if (name === 'step') GM_setValue(KEY.marks, {});
        if (name === 'theme') page.dataset.theme = settings().theme;
        drawTracking();
      });
      label.append(select);
      return label;
    }
    settingsRow.append(
      choice('Tracking', 'track', [[true, 'On'], [false, 'Off']]),
      choice('Read every', 'every', [[60, '1 minute'], [120, '2 minutes'], [300, '5 minutes']]),
      choice('Sale alert', 'step', [[0, 'Off'], [0.25, 'Every +0.25%'], [0.5, 'Every +0.50%'], [1, 'Every +1%'], [2, 'Every +2%'], [5, 'Every +5%']]),
      choice('Theme', 'theme', [['terminal', 'Emerald Terminal'], ['aurora', 'Aurora Glass'], ['gold', 'Gold Ledger'], ['arctic', 'Arctic']]));
    page.dataset.theme = settings().theme;
    overview.append(overviewBody);
    // Key, tracking choices, backup and clearing all live behind the Settings button.
    const settingsBox = find('#tsl-settings'), settingsToggle = find('#tsl-settings-toggle');
    settingsBox.prepend(settingsRow);
    const setSettings = (open) => {
      settingsBox.hidden = !open;
      settingsToggle.setAttribute('aria-expanded', String(open));
      settingsToggle.classList.toggle('active', open);
    };
    settingsToggle.addEventListener('click', () => setSettings(settingsBox.hidden));
    setSettings(!keyInput.value.trim());
    const sectionButtons = [...page.querySelectorAll('.sec')];
    const savedSection = String(GM_getValue(KEY.section, 'ledger'));
    let section = ['overview', 'ledger', 'benefits'].includes(savedSection) ? savedSection : 'ledger';
    const benefitsBox = find('#tsl-benefits');
    let benefitFilter = 'all';
    function trackingProblem() {
      const state = readObject(KEY.trackState), claim = GM_getValue(KEY.pollLock, null) || {};
      const key = String(GM_getValue(KEY.api, '')).trim();
      if (!key) return 'Enter your API key in Settings.';
      if (pauseMessage()) return pauseMessage();
      if (claim.denied === keySign(key) && Date.now() < Number(claim.until)) return 'Torn refused this key. Check it in Settings.';
      if (state.error) return 'Last read failed: ' + state.error;
      if (!settings().track) return 'Tracking is off. Press Read now, or turn it on in Settings.';
      return '';
    }
    function drawBenefits(note) {
      try { drawBenefitCards(note); }
      catch (error) { benefitsBox.replaceChildren(make('div', 'track-note', 'Benefits could not be shown: ' + (error?.message || error))); }
    }
    function drawBenefitCards(note) {
      const data = readObject(KEY.blocks), values = readObject(KEY.payoutValues);
      const rows = (Array.isArray(data.list) ? data.list : []).filter(r => r && typeof r.a === 'string').map(r => {
        const info = BENEFITS[r.a] || null;
        const kind = info ? info[0] : 'passive', days = info ? info[1] : 0;
        const need = Number(r.need) > 0 ? Number(r.need) : info ? info[2] : 0;
        const cap = kind === 'passive' ? 1 : 10; // one perk for passive stocks, ten blocks for the rest
        const held = blocksHeld(Number(r.n) || 0, need, kind, cap);
        const payFor = (count) => !info ? 'Benefit' : kind === 'cash' ? short(info[3] * count) :
          kind === 'stat' ? quantity(info[3] * count) + ' ' + info[4] :
          kind === 'item' ? count + 'x ' + info[3] : info[3];
        const pay = payFor(Math.max(held, 1));
        const cycle = r.cycle && typeof r.cycle === 'object' ? r.cycle : null;
        const ready = Boolean(held && cycle?.ready);
        const full = held >= cap;
        const more = full || !(need > 0) ? 0 : (2 ** (held + 1) - 1) * need - (Number(r.n) || 0);
        const cost = more * (Number(r.p) || 0), worth = payoutValue(r.a, values);
        // Return on the next block alone: one more payout per cycle against what that block costs.
        const roi = more > 0 && cost > 0 && worth != null && days > 0 ? worth / days * 365 / cost * 100 : null;
        return { ...r, kind, days, need, held, cap, pay, cycle, ready, more, cost, roi,
          nextPay: more > 0 ? payFor(held + 1) : '' };
      });
      const ownedRows = rows.filter(r => r.held > 0), readyRows = rows.filter(r => r.ready && r.kind !== 'passive');
      const tiles = make('div', 'tiles');
      tiles.append(
        tile('Blocks owned', quantity(ownedRows.reduce((sum, r) => sum + r.held, 0)), ownedRows.length + ' of ' + rows.length + ' stocks'),
        tile('Ready to collect', quantity(readyRows.length), readyRows.map(r => r.a).join(' · '), readyRows.length ? 'positive' : ''));
      const filters = make('div', 'ben-filters');
      for (const [name, text] of [['all', 'All'], ['owned', 'Owned'], ['ready', 'Ready'], ['unowned', 'Unowned']]) {
        const button = make('button', 'tab' + (benefitFilter === name ? ' active' : ''), text);
        button.type = 'button';
        button.addEventListener('click', () => { benefitFilter = name; drawTracking(); });
        filters.append(button);
      }
      const readNow = make('button', 'tab read-now', 'Read now');
      readNow.type = 'button';
      readNow.addEventListener('click', async () => {
        readNow.disabled = true;
        readNow.textContent = 'Reading';
        await trackTick(true);
        drawTracking();
      });
      const readAt = make('span', 'read-at', data.at ? 'Read ' + new Date(data.at * 1000).toLocaleTimeString(undefined,
        { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hour12: false }) + ' TCT · ' + rows.length + ' stocks' : '');
      filters.append(readAt, readNow);
      note = trackingProblem() || note;
      // Unowned blocks are ranked by yearly return on the first block; those with no cash value come last.
      const ranked = benefitFilter === 'unowned';
      const shown = ranked ?
        rows.filter(r => !r.held).sort((a, b) => (b.roi ?? -1) - (a.roi ?? -1) || a.cost - b.cost) :
        (benefitFilter === 'owned' ? ownedRows : benefitFilter === 'ready' ? readyRows : rows)
          .sort((a, b) => Number(b.ready) - Number(a.ready) || Number(b.held > 0) - Number(a.held > 0) || a.a.localeCompare(b.a));
      let rank = 0;
      const grid = make('div', 'ben-grid');
      for (const r of shown) {
        const card = make('div', 'card ben' + (r.held ? ' owned' : '') + (ranked ? ' unowned-view' : '') + (r.ready && r.kind !== 'passive' ? ' ready' : ''));
        const top = make('div', 'ben-top');
        const status = !r.held ? 'Not owned' :
          r.kind === 'passive' ? (!r.cycle || r.cycle.ready ? 'Active' :
            Number.isFinite(r.cycle.progress) && r.cycle.frequency > 0 ? r.cycle.progress + ' / ' + r.cycle.frequency + ' days' : 'Pending') :
          r.ready ? 'Ready' :
          r.cycle && Number.isFinite(r.cycle.progress) && r.cycle.frequency > 0 ? r.cycle.progress + ' / ' + r.cycle.frequency + ' days' : 'Held';
        const place = ranked && r.roi != null ? '#' + (++rank) : '';
        top.append(make('b', '', r.a), make('span', 'badge' + (status === 'Ready' ? ' go' : place ? ' rank' : status === 'Not owned' ? ' off' : ''), place || status));
        card.append(top, make('div', 'ben-pay', r.held ? r.pay : '—'),
          make('small', '', (r.kind === 'passive' ? 'Passive' : 'Every ' + r.days + ' days') + ' · ' + r.held + '/' + r.cap + ' owned'));
        if (r.more > 0) {
          const next = make('div', 'ben-next');
          const price = make('div', ''), gives = make('div', '');
          price.append(make('small', '', r.held ? 'Next block' : 'First block'), make('b', '', short(r.cost)));
          gives.append(make('small', '', 'Pays'), make('b', '', r.nextPay));
          next.append(price, gives);
          card.append(next, make('small', '', quantity(r.more) + ' shares' +
            (r.roi != null ? ' · ' + r.roi.toFixed(r.roi < 10 ? 2 : 1) + '% a year' : r.kind === 'passive' ? '' : ' · no cash value')));
        }
        grid.append(card);
      }
      if (!shown.length) grid.append(make('div', 'note', data.at ? 'Nothing to show here' : 'Collecting data'));
      benefitsBox.replaceChildren(...(note ? [make('div', 'track-note', note)] : []), tiles, filters, grid);
    }
    function drawTracking() {
      if (section === 'ledger') return;
      const track = trackData(), live = liveData(), t = now();
      const hasKey = Boolean(String(GM_getValue(KEY.api, '')).trim());
      const note = !hasKey ? 'Enter your API key to start tracking.' :
        !settings().track ? 'Tracking is off.' :
        t - track.noAccess < 6 * 3600 ? 'Your key cannot read networth and personalstats. Add them to your Custom key, or use Full Access.' :
        !track.done && track.queue ? 'Loading history: ' + Math.max(0, Math.max(track.total, 53, track.queue.length) - track.queue.length) +
          ' of ' + Math.max(track.total, 53, track.queue.length) + ' dates' :
        !track.done ? 'Loading history' : '';
      if (section === 'benefits') return drawBenefits(note && !/^Loading history/.test(note) ? note : '');
      if (section === 'overview') {
        const worth = track.N.length ? track.N[track.N.length - 1][1] : null, worthThen = valueAt(track.N, t - 30 * DAY);
        const stocks = live.length ? live[live.length - 1][1] : null, stocksThen = valueAt(live, t - DAY);
        const profit = track.p.length ? track.p[track.p.length - 1][1] : null, profitThen = valueAt(track.p, t - 30 * DAY);
        const worthMove = worth != null && worthThen != null ? worth - worthThen : null;
        const stocksMove = stocks != null && stocksThen != null ? stocks - stocksThen : null;
        const cached = cachedProfit(t);
        const profitMove = cached ? cached.recent : profit != null && profitThen != null ? profit - profitThen : null;
        const profitAll = cached ? cached.total : profit;
        const other = worthMove != null && profitMove != null ? worthMove - profitMove : null;
        const tiles = make('div', 'tiles');
        tiles.append(
          tile('Networth', short(worth), worthMove == null ? '' : plus(worthMove) + ' in 30 days', '', tone(worthMove)),
          tile('Stocks', short(stocks), stocksMove == null ? '' : plus(stocksMove) + ' in 24 hours', '', tone(stocksMove)),
          tile('Stock profit, 30 days', profitMove == null ? '—' : plus(profitMove), profitAll == null ? '' : 'All time ' + plus(profitAll), tone(profitMove)),
          tile('Outside stocks, 30 days', other == null ? '—' : plus(other), other == null ? '' : 'Networth change less stock profit', tone(other)));
        const worthPanel = panel('Networth');
        lineChart(worthPanel, track.N, '#ff3b4e', dayText, 260);
        const pair = make('div', 'pair'), livePanel = panel('Stocks, live'), monthPanel = panel('Stock profit each month');
        const soldPanel = panel('Profit if sold now');
        const span = settings().span, spanText = span > 2 ? dayText : timeText;
        // Longer views start with Torn's own daily record, then carry on with the script's readings.
        const liveFrom = live.length ? live[0][0] : t;
        const liveSpan = (span > 2 ? track.S.filter(p => p[0] < liveFrom) : []).concat(live).filter(p => p[0] >= t - span * DAY);
        const ranges = make('div', 'ben-filters chart-range');
        for (const [days, text] of [[2, '48H'], [30, '1M'], [365, '1Y']]) {
          const button = make('button', 'tab' + (span === days ? ' active' : ''), text);
          button.type = 'button';
          button.addEventListener('click', () => { GM_setValue(KEY.settings, { ...settings(), span: days }); drawTracking(); });
          ranges.append(button);
        }
        livePanel.append(ranges);
        lineChart(livePanel, liveSpan, '#2dffb0', spanText, 320);
        lineChart(soldPanel, soldData().filter(p => p[0] >= t - 7 * DAY), '#ff3b4e', timeText, 320);
        barChart(monthPanel, cached ? cached.months : monthly(track.p), 260,
          cached?.unknown ? cached.unknown + (cached.unknown === 1 ? ' sale' : ' sales') + ' without a buy price not counted' : '');
        pair.append(livePanel, soldPanel);
        const holdPanel = panel('Current holdings'), holdings = readObject(KEY.liveHold);
        const list = (Array.isArray(holdings.list) ? holdings.list.filter(h => h && Number.isFinite(h.v) && Number.isFinite(h.n)) : [])
          .map(h => ({ ...h, id: String(h.id || h.a) }));
        const holdRow = (cells, className) => {
          const line = make('div', 'hold-row' + (className ? ' ' + className : ''));
          for (const cell of cells) line.append(typeof cell === 'string' ? make('span', '', cell) : make('span', cell[1], cell[0]));
          return line;
        };
        if (!list.length) holdPanel.append(make('div', 'note', holdings.at ? 'No stocks held' : 'Collecting data'));
        else {
          holdPanel.append(holdRow(['Stock', 'Shares', 'Bought', 'Value', 'If sold', 'Block'], 'head'));
          const ignored = readObject(KEY.excluded);
          const ordered = [...list].sort((a, b) => Boolean(ignored[a.id]) - Boolean(ignored[b.id]));
          // What a sale would pay right now, after Torn's 0.10% sell fee (same sums as the ledger).
          let sumValue = 0, sumGain = 0, uncosted = 0, counted = 0;
          for (const h of ordered) {
            const off = Boolean(ignored[h.id]);
            const gain = h.c == null ? null : saleNet(h.p, h.n) - h.c;
            if (!off) {
              counted++;
              sumValue += h.v;
              if (gain == null) uncosted++; else sumGain += gain;
            }
            const line = holdRow([String(h.a), quantity(h.n), h.c == null ? '—' : currency(h.c / h.n, 2), short(h.v),
              gain == null ? '—' : [plus(gain), off ? '' : tone(gain)]], off ? 'ignored' : '');
            line.firstChild.append(make('small', '', currency(h.p, 2)));
            // Narrow screens show the share count in short form so the row keeps its shape.
            line.children[1].replaceChildren(make('span', 'full', quantity(h.n)), make('span', 'compact', short(h.n).replace('$', '')));
            const toggle = document.createElement('input');
            toggle.type = 'checkbox';
            toggle.checked = off;
            toggle.dataset.tip = 'Tick if this holding is a benefit block, not trading money';
            toggle.setAttribute('aria-label', 'Block benefit: ' + h.a + ' ' + quantity(h.n));
            toggle.addEventListener('change', () => {
              const saved = readObject(KEY.excluded);
              if (toggle.checked) saved[h.id] = true; else delete saved[h.id];
              GM_setValue(KEY.excluded, saved);
              hideTip();
              render();
              drawTracking();
            });
            line.append(toggle);
            holdPanel.append(line);
          }
          const skipped = ordered.length - counted;
          holdPanel.append(holdRow(['Total', '', '', short(sumValue), '', ''], 'total'));
          const sold = make('div', 'sold-now');
          const label = make('div', '');
          label.append(make('b', '', 'Total profit if sold now'), make('small', '', 'After the 0.10% sell fee' +
            (uncosted ? ' · ' + uncosted + (uncosted === 1 ? ' holding' : ' holdings') + ' without a buy price not counted' : '') +
            (skipped ? ' · ' + skipped + (skipped === 1 ? ' block' : ' blocks') + ' left out' : '')));
          sold.append(label, make('strong', uncosted === counted ? '' : tone(sumGain), uncosted === counted ? '—' : plus(sumGain)));
          holdPanel.append(sold, make('div', 'chart-tip', 'Read ' + new Date(holdings.at * 1000).toLocaleTimeString(undefined,
            { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hour12: false }) + ' TCT'));
        }
        overviewBody.replaceChildren(...(note ? [make('div', 'track-note', note)] : []), tiles, holdPanel, pair, worthPanel, monthPanel);
      }
    }
    let playTimer = 0;
    function showSection(name) {
      section = name;
      GM_setValue(KEY.section, name);
      for (const button of sectionButtons) button.classList.toggle('active', button.dataset.section === name);
      for (const part of page.querySelectorAll('.ledger-part')) part.hidden = name !== 'ledger';
      overview.hidden = name !== 'overview';
      benefitsBox.hidden = name !== 'benefits';
      page.classList.add('play');
      clearTimeout(playTimer);
      playTimer = setTimeout(() => page.classList.remove('play'), 1900);
      drawTracking();
    }
    // Trades brought in by a read: extend a view that runs up to the present, then redraw.
    // Waits while an import runs or a buy price is being typed.
    onNewTrades = () => {
      if (!page.isConnected || state.busy || page.querySelector('.edit-input')) return;
      if (state.view && state.view.to >= now() - 2 * DAY) state.view = { ...state.view, to: Math.max(state.view.to, now()) };
      render();
      drawTracking();
    };
    for (const button of sectionButtons) button.addEventListener('click', () => showSection(button.dataset.section));
    showSection(section);
    // Redraws from saved data only; the readings themselves come from the tracking timer.
    // New trades may have been read by another Torn tab. A chart being pointed at is left alone.
    setInterval(() => {
      if (!page.isConnected || document.hidden) return;
      if (Number(GM_getValue(KEY.tradesAt, 0)) !== seenTradesAt) onNewTrades();
      else if (!page.querySelector('.chart:hover')) {
        drawTracking();
        if (tipTarget && !tipTarget.isConnected) hideTip();
      }
    }, 15000);

    page.appendChild(tip);
    return page;
  }

  // ---------- Tracking (stock value, networth and stock profit over time) ----------
  // API only. While any Torn page is open, one tab reads your stock value about
  // once a minute and your networth and stock profit once an hour. Nothing is
  // requested from torn.com pages. Everything is saved in Tampermonkey storage.
  const TRACK_CHECK = 15000;   // ms between checks of whether a read is due
  const TRACK_STALE = 150000;  // ms before another tab's tracking claim is ignored
  const TRACK_BUILD = 8;       // raised when the saved readings change; older tabs then hand over
  const TRACK_DENIED = new Set([1, 2, 10, 13, 16, 18]); // key problems: stop until the key changes
  const dayStart = (t) => t - (t % DAY);
  const pairs = (value) => Array.isArray(value) ?
    value.filter(p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])) : [];
  const liveData = () => pairs(GM_getValue(KEY.live, []));
  const soldData = () => pairs(GM_getValue(KEY.sold, []));
  function settings() {
    const s = readObject(KEY.settings);
    return {
      track: s.track !== false,
      every: [60, 120, 300].includes(Number(s.every)) ? Number(s.every) : 60,
      step: [0.25, 0.5, 1, 2, 5].includes(Number(s.step)) ? Number(s.step) : 0,
      theme: ['terminal', 'aurora', 'gold', 'arctic'].includes(s.theme) ? s.theme : 'terminal',
      span: [2, 30, 365].includes(Number(s.span)) ? Number(s.span) : 2
    };
  }
  // What a sale pays after Torn's 0.10% sell fee (same sums as the ledger).
  const saleNet = (price, shares) => { const gross = Math.round(price * 100) * shares / 100; return Math.floor(gross - Math.ceil(gross * 0.001)); };
  // Adds a reading when the value changed (or every 10 minutes). Keeps every
  // reading for a day, then one an hour for 60 days, then one a day for a year.
  function addReading(name, t, value) {
    let list = pairs(GM_getValue(name, []));
    const last = list[list.length - 1];
    if (last && last[1] === value && t - last[0] < 600) return;
    list.push([t, value]);
    if (list.length > 3600) {
      const seen = new Set();
      list = list.filter(([ts]) => {
        if (ts >= t - DAY) return true;
        if (ts < t - 365 * DAY) return false;
        const slot = ts < t - 60 * DAY ? 'd' + Math.floor(ts / DAY) : Math.floor(ts / 3600);
        if (seen.has(slot)) return false;
        seen.add(slot);
        return true;
      });
    }
    GM_setValue(name, list);
  }
  function notify(title, text) {
    try {
      if (typeof GM_notification === 'function') GM_notification({ title, text, timeout: 20000 });
      else if (typeof Notification === 'function' && Notification.permission === 'granted') new Notification(title, { body: text });
    } catch {}
  }
  // Sale alerts: one notice each time a purchase's profit-if-sold passes the next
  // step (for example every +0.50%). A step is only repeated after a real dip.
  function saleAlerts(held, step) {
    const marks = readObject(KEY.marks), next = {}, hits = [];
    for (const h of held) {
      if (h.c == null || !(h.c > 0)) continue;
      const gain = saleNet(h.p, h.n) - h.c;
      const level = Math.floor(gain / h.c * 100 / step + 1e-9);
      let mark = Number(marks[h.id]) || 0;
      if (level > mark && level >= 1) {
        mark = level;
        hits.push(h.a + ' ' + quantity(h.n) + ' shares +' + (level * step).toFixed(2) + '% (' + (gain > 0 ? '+' : '') + currency(gain) + ')');
      } else if (level < mark - 1) mark = Math.max(0, level + 1);
      next[h.id] = mark;
    }
    GM_setValue(KEY.marks, next);
    if (hits.length) notify('Stock Ledger: sale milestone', hits.join(' · ') + ' if sold now, after the fee');
  }
  function trackData() {
    const t = readObject(KEY.track);
    return {
      N: pairs(t.N), p: pairs(t.p), S: pairs(t.S), sDone: Boolean(t.sDone),
      sq: Array.isArray(t.sq) ? t.sq.filter(Number.isSafeInteger) : null,
      hourAt: Number(t.hourAt) || 0, queue: Array.isArray(t.queue) ? t.queue.filter(Number.isSafeInteger) : null,
      done: Boolean(t.done), noAccess: Number(t.noAccess) || 0, total: Number(t.total) || 0
    };
  }
  const keySign = (key) => key.length + ':' + [...key].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  const netProfit = (s) => (Number(s?.stockprofits) || 0) - (Number(s?.stocklosses) || 0) - (Number(s?.stockfees) || 0);
  function upsert(list, ts, value) {
    const at = list.findIndex(p => p[0] === ts);
    if (at >= 0) list[at] = [ts, value];
    else { list.push([ts, value]); list.sort((a, b) => a[0] - b[0]); }
  }
  // Benefit blocks. Payouts are fixed by Torn; the share requirement is read from
  // the API when available and falls back to this table. kind: cash ($ per block),
  // stat (amount of a bar or points per block), item (one per block), passive (a perk).
  const BENEFITS = {
    ASS: ['item', 7, 1000000, 'Six Pack of Alcohol', ['six','pack','alcohol']], BAG: ['item', 7, 3000000, 'Ammunition Pack', ['ammunition','pack']],
    CNC: ['cash', 31, 7500000, 80000000], EWM: ['item', 7, 1000000, 'Box of Grenades', ['box','grenades']],
    ELT: ['passive', 0, 5000000, '10% home upgrade discount'], EVL: ['stat', 7, 100000, 1000, 'Happy'],
    FHG: ['item', 7, 2000000, 'FHC', ['feathery','coupon']], GRN: ['cash', 31, 500000, 4000000], CBD: ['stat', 7, 350000, 50, 'Nerve'],
    HRG: ['item', 31, 10000000, 'Random Property'], IIL: ['passive', 0, 1000000, '50% virus coding time reduction'],
    IOU: ['cash', 31, 3000000, 12000000], IST: ['passive', 0, 100000, 'Free education courses'],
    LAG: ['item', 7, 750000, 'Lawyer Business Card', ['lawyer','business','card']], LOS: ['passive', 0, 7500000, '25% mission credits and money boost'],
    LSC: ['item', 7, 500000, 'Lottery Voucher', ['lottery','voucher']], MCS: ['stat', 7, 350000, 100, 'Energy', 10],
    MSG: ['passive', 0, 300000, 'Free classified advertising'], MUN: ['item', 7, 5000000, 'Six Pack of Energy Drink', ['six','pack','energy']],
    PRN: ['item', 7, 1000000, 'Erotic DVD', ['erotic','dvd']], PTS: ['stat', 7, 10000000, 100, 'Points'], SYM: ['item', 7, 500000, 'Drug Pack', ['drug','pack']],
    SYS: ['passive', 0, 3000000, 'Advanced Firewall'], TCP: ['passive', 0, 1000000, 'Company sales boost'],
    TMI: ['cash', 31, 6000000, 25000000], TGP: ['passive', 0, 2500000, 'Company advertising boost'],
    TCT: ['cash', 31, 100000, 1000000], TSB: ['cash', 31, 3000000, 50000000], TCC: ['item', 31, 7500000, 'Clothing Cache', ['clothing','cache']],
    THS: ['item', 7, 150000, 'Box of Medical Supplies', ['box','medical','supplies']], TCI: ['passive', 0, 1500000, '10% bank interest bonus'],
    TCM: ['passive', 0, 1000000, '10% racing skill boost'], WSU: ['passive', 0, 1000000, '10% education course time reduction'],
    WLT: ['passive', 0, 9000000, 'Private jet access'], YAZ: ['passive', 0, 1000000, 'Free banner advertising']
  };
  // Blocks held: each extra block of an active stock costs double the one before
  // (totals of 1x, 3x, 7x, 15x the first block). Passive perks only ever count once.
  function blocksHeld(shares, need, kind, cap) {
    if (!(need > 0) || !(shares >= need)) return 0;
    if (kind === 'passive') return 1;
    let held = 0;
    while (held < (cap || 30) && shares >= (2 ** (held + 1) - 1) * need) held++;
    return held;
  }

  // What one block's payout is worth in cash, for ranking by return. Cash payouts
  // are fixed; item payouts use Torn's own market value for the item (read from the
  // API once an hour). Perks, bars and random properties have no cash value.
  function payoutValue(acronym, values) {
    const info = BENEFITS[acronym];
    if (!info) return null;
    if (info[0] === 'cash') return info[3];
    if (info[0] === 'item') return Number(values?.items?.[acronym]) > 0 ? Number(values.items[acronym]) : null;
    if (info[0] === 'stat' && info[4] === 'Points') return Number(values?.point) > 0 ? info[3] * Number(values.point) : null;
    return null;
  }
  async function readPayoutValues(key, t) {
    const saved = readObject(KEY.payoutValues);
    if (t - (Number(saved.at) || 0) < 3600) return;
    // A key without torn → items is not asked again for 6 hours (or until Test Key).
    if (saved.denied?.key === keySign(key) && t < Number(saved.denied.until)) return;
    const out = { at: t, items: {}, point: Number(saved.point) || 0 };
    let data;
    try {
      data = await v1(key, '/torn/', { selections: 'items' }, undefined, null);
    } catch (error) {
      if (error instanceof ApiError && error.code === 16) {
        GM_setValue(KEY.payoutValues, { ...saved, denied: { key: keySign(key), until: t + 6 * 3600 } });
      }
      throw error;
    }
    const names = Object.values(data?.items && typeof data.items === 'object' ? data.items : {})
      .map(item => ({ name: String(item?.name || '').toLowerCase(), value: Number(item?.market_value) || 0 }));
    for (const [acronym, info] of Object.entries(BENEFITS)) {
      if (info[0] !== 'item' || !Array.isArray(info[4])) continue;
      const match = names.filter(item => info[4].every(word => item.name.includes(word)))
        .sort((a, b) => a.name.length - b.name.length)[0];
      if (match?.value > 0) out.items[acronym] = match.value;
    }
    try {
      const pawn = await v1(key, '/torn/', { selections: 'pawnshop' }, undefined, null);
      if (Number(pawn?.pawnshop?.points_value) > 0) out.point = Number(pawn.pawnshop.points_value);
    } catch (error) { if (!(error instanceof ApiError)) throw error; }
    GM_setValue(KEY.payoutValues, out);
  }

  // Set by the ledger page so it can redraw when a read brings in new trades.
  let onNewTrades = null;
  let logDeniedUntil = 0;
  // New trades since the last date already checked: one call per read, usually
  // empty. The first full import is still started from the Ledger, and an import
  // you start stops this read.
  async function readNewTrades(key, t) {
    const checked = coverage();
    if (!checked.length || Date.now() < logDeniedUntil) return;
    const from = Math.max(...checked.map(pair => Number(pair[1]) || 0)) + 1;
    if (!(from > 1) || from > t || !acquireLock(true)) return;
    let finished;
    backgroundRead = { abort: new AbortController(), done: new Promise(resolve => { finished = resolve; }) };
    try {
      const result = await importRange(key, from, t, () => {}, backgroundRead.abort.signal);
      if (result.added && onNewTrades) onNewTrades();
    } catch (error) {
      if (error instanceof ApiError && error.code === 16) logDeniedUntil = Date.now() + 6 * 3600000;
      // Anything else (a dropped connection, an incomplete page) is simply tried again on the next read.
    } finally {
      releaseLock();
      backgroundRead = null;
      finished();
    }
  }

  let tracking = false;
  // force: a read the user asked for (the Read now button); skips the wait between reads.
  async function trackTick(force = false) {
    if (tracking || lockHeld || activeAbort) return;
    const key = String(GM_getValue(KEY.api, '')).trim();
    if (!/^[A-Za-z0-9]{16}$/.test(key) || pauseMessage()) return;
    const set = settings();
    if (!set.track && !force) return;
    const claim = GM_getValue(KEY.pollLock, null) || {};
    const age = Date.now() - (Number(claim.ts) || 0);
    if (!force) {
      if (age < set.every * 1000 - 5000) return;
      if (claim.owner && claim.owner !== TAB_ID && (Number(claim.build) || 0) >= TRACK_BUILD &&
          age < Math.max(TRACK_STALE, set.every * 2500)) return;
      if (claim.denied === keySign(key) && Date.now() < Number(claim.until)) return;
    }
    GM_setValue(KEY.pollLock, { owner: TAB_ID, ts: Date.now(), build: TRACK_BUILD });
    tracking = true;
    try {
      const t = now();
      const market = await v1(key, '/torn/', { selections: 'stocks' }, undefined, null);
      const mine = await v1(key, '/user/', { selections: 'stocks' }, undefined, null);
      let value = 0;
      const held = [], owned = {};
      const marketById = {};
      for (const [key, info] of Object.entries(market?.stocks && typeof market.stocks === 'object' ? market.stocks : {})) {
        marketById[String(info?.stock_id ?? key)] = info;
      }
      for (const [key, stock] of Object.entries(mine?.stocks && typeof mine.stocks === 'object' ? mine.stocks : {})) {
        // Torn's own stock_id identifies the stock, exactly as the Ledger's Holdings tab does.
        const id = String(stock?.stock_id ?? key);
        const info = marketById[id];
        const price = Number(info?.current_price);
        const shares = Number(stock?.total_shares);
        if (shares > 0) {
          // Torn's own cycle record for this stock (field names differ between API versions).
          const cycle = stock?.dividend || stock?.benefit || stock?.bonus || null;
          owned[id] = { n: shares, cycle: cycle && typeof cycle === 'object' ? {
            ready: Number(cycle.ready ?? cycle.available) > 0, progress: Number(cycle.progress),
            frequency: Number(cycle.frequency), increment: Number(cycle.increment) } : null };
        }
        if (!(price > 0) || !(shares > 0)) continue;
        value += price * shares;
        // One line per purchase, as Torn records them.
        const name = String(info?.acronym || id).slice(0, 12);
        for (const item of purchasesOf(id, stock)) {
          held.push({ id: item.id, a: name, n: item.shares, p: price, v: price * item.shares,
            c: item.price != null ? item.price * item.shares : null, t: item.time });
        }
      }
      held.sort((a, b) => a.a.localeCompare(b.a) || a.t - b.t);
      GM_setValue(KEY.liveHold, { at: t, list: held });
      // Every stock with its block size, plus what you hold of it, for the Benefits section.
      GM_setValue(KEY.blocks, { at: t, list: Object.entries(marketById)
        .map(([id, info]) => ({
          a: String(info?.acronym || id).slice(0, 12), name: String(info?.name || '').slice(0, 60),
          p: Number(info?.current_price) || 0, need: Number(info?.benefit?.requirement) || 0,
          n: owned[id]?.n || 0, cycle: owned[id]?.cycle || null
        })) });
      GM_setValue(KEY.trackState, { at: t, ok: true });
      await readNewTrades(key, t);
      // Payout values are extra: a key without torn → items simply shows no return figures.
      try { await readPayoutValues(key, t); } catch (error) { if (!(error instanceof ApiError)) throw error; }
      addReading(KEY.live, t, value);
      // Purchases marked as benefit blocks stay out of the sold-now total and the alerts.
      // This is the same list the Ledger's Holdings tab uses, so marking in either place counts in both.
      const ignored = readObject(KEY.excluded);
      const trading = held.filter(h => !ignored[h.id]);
      const costed = trading.filter(h => h.c != null);
      if (costed.length) addReading(KEY.sold, t, costed.reduce((sum, h) => sum + saleNet(h.p, h.n) - h.c, 0));
      if (set.step > 0) saleAlerts(trading, set.step);

      const track = trackData();
      if (t - track.noAccess < 6 * 3600) return;
      try {
        if (t - track.hourAt >= 3600) {
          const worth = await v1(key, '/user/', { selections: 'networth' }, undefined, null);
          const total = Number(worth?.networth?.total);
          if (Number.isFinite(total)) upsert(track.N, dayStart(t), total);
          const stats = await v1(key, '/user/', { selections: 'personalstats', stat: 'stockprofits,stocklosses,stockfees' }, undefined, null);
          if (stats?.personalstats) upsert(track.p, dayStart(t), netProfit(stats.personalstats));
          track.hourAt = t;
        }
        // Past values are loaded once, a few dates per read, so the key's limit is barely touched.
        if (!track.done) {
          if (!track.queue) {
            const today = dayStart(t), date = new Date(today * 1000);
            track.queue = [];
            for (let i = 1; i <= 30; i++) track.queue.push(today - i * DAY);
            for (let i = 0; i < 24; i++) {
              const month = Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - i, 1) / 1000);
              if (month < today - 30 * DAY) track.queue.push(month);
            }
            track.total = track.queue.length;
          }
          for (let i = 0; i < 15 && track.queue.length; i++) {
            const ts = track.queue[0];
            const past = await v1(key, '/user/', {
              selections: 'personalstats', stat: 'networth,stockprofits,stocklosses,stockfees', timestamp: ts
            }, undefined, null);
            track.queue.shift();
            const s = past?.personalstats || {};
            if (Number(s.networth) || Number(s.stockprofits)) {
              upsert(track.N, ts, Number(s.networth) || 0);
              upsert(track.p, ts, netProfit(s));
            }
            GM_setValue(KEY.track, track); // saved per date, so leaving the page loses nothing
          }
          if (!track.queue.length) track.done = true;
        } else if (!track.sDone) {
          // Past stock value for the longer chart views: daily for a month, then every two weeks for a year.
          if (!track.sq) {
            const today = dayStart(t);
            track.sq = [];
            for (let i = 1; i <= 30; i++) track.sq.push(today - i * DAY);
            for (let i = 44; i <= 365; i += 14) track.sq.push(today - i * DAY);
          }
          for (let i = 0; i < 15 && track.sq.length; i++) {
            const ts = track.sq[0];
            let past = null;
            try {
              past = await v1(key, '/user/', { selections: 'personalstats', stat: 'networthstockmarket', timestamp: ts }, undefined, null);
            } catch (error) {
              if (!(error instanceof ApiError) || error.code === 16 || error.code === 5) throw error;
            }
            track.sq.shift();
            const value = Number(past?.personalstats?.networthstockmarket);
            if (value > 0) upsert(track.S, ts, value);
            GM_setValue(KEY.track, track);
          }
          if (!track.sq.length) track.sDone = true;
        }
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.code === 16) track.noAccess = t;
        else if (!track.done && track.queue?.length) track.queue.shift(); // a date Torn cannot serve
      } finally {
        GM_setValue(KEY.track, track);
      }
    } catch (error) {
      GM_setValue(KEY.trackState, { at: now(), error: String(error?.message || error).slice(0, 200) });
      if (error instanceof ApiError && TRACK_DENIED.has(error.code)) {
        GM_setValue(KEY.pollLock, { owner: null, ts: Date.now(), build: TRACK_BUILD, denied: keySign(key), until: Date.now() + 6 * 3600000 });
      }
    } finally {
      tracking = false;
    }
  }
  function startTracking() {
    window.addEventListener('pagehide', () => {
      const claim = GM_getValue(KEY.pollLock, null);
      if (claim?.owner === TAB_ID) GM_setValue(KEY.pollLock, { ...claim, owner: null });
    });
    setTimeout(() => trackTick(), 4000);
    setInterval(() => trackTick(), TRACK_CHECK);
  }

  // Adds the ledger link next to TornTools' stock value when present,
  // otherwise at the end of Torn's own Stocks page title.
  function insertLink(stockRoot) {
    const header = stockRoot.querySelector('[class*="appHeaderWrapper"]');
    const title = header?.querySelector('[class*="titleContainer"] h4') || header?.querySelector('h4');
    if (!title) return false;
    let link = document.getElementById('tsl-link');
    if (!link) {
      link = document.createElement('a');
      link.id = 'tsl-link';
      link.href = LEDGER_URL;
      link.textContent = 'Torn Stock Ledger';
      link.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        location.assign(LEDGER_URL);
      });
    }
    const profit = title.querySelector('.tt-total-stock-value');
    if (profit) {
      if (link.previousElementSibling !== profit) profit.after(link);
    } else if (link.parentElement !== title) {
      title.appendChild(link);
    }
    return true;
  }

  function start() {
    const params = new URLSearchParams(location.search);
    if (location.pathname !== '/page.php' || params.get('sid') !== 'stocks') return;
    addStyles();
    const dedicated = params.get('ewStockLedger') === '1';
    let scheduled = false;
    let watchingRoot = false;
    const observer = new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        mount();
      });
    });
    // DOM-only: the observer never triggers a network request. Once the stock
    // app exists it watches only that app (to re-add the link after re-renders).
    function mount() {
      const stockRoot = document.getElementById('stockmarketroot');
      if (!stockRoot) return;
      if (dedicated) {
        observer.disconnect();
        migrateCache();
        stockRoot.replaceWith(makePage());
        return;
      }
      insertLink(stockRoot);
      if (!watchingRoot) {
        watchingRoot = true;
        observer.disconnect();
        observer.observe(stockRoot, { childList: true, subtree: true });
      }
    }
    observer.observe(document.body, { childList: true, subtree: true });
    mount();
  }

  startTracking();
  start();
})();
