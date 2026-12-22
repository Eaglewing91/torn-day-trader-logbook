# Changelog

## 1.6.4 — 2026-12-22

### Fixes
- **Imports are safe alongside tracking.** Pressing Refresh or Full History during a background read could lose trades from that import. Saves now merge, and an import you start takes over from the background read straight away, in any tab.
- **Trading Fund and ROI for past ranges.** Trading Fund is again the most you had invested at once in the selected range, so stocks you have since sold and Full History show a real ROI. What you hold now is shown underneath as **Held now**.
- **Benefit blocks no longer change trade profit.** A holding ticked as Block is kept out of the average cost, so selling other shares of that stock shows the true profit. Open positions list block shares separately. A block that was merged with other purchases in Torn cannot be told apart, and stays in the average.
- Block ticks are no longer cleared when Torn returns an empty holdings reply.
- Overview profit updates as soon as a manual buy price is changed.
- New trades appear in the Ledger when another Torn tab is doing the tracking.
- A key without torn → items is no longer asked for it on every read.
- All times on the page are in TCT.

### Changed
- **Test Key** checks everything the script reads and names any access that is missing.
- The Terms of Service now say which calls can send the key in the address if Torn's older API rejects the header.
- Charts are not redrawn while you are pointing at them, and have labels for screen readers.
- Outside the Stocks page the script no longer adds its styles.

### Removed
- The website version and its files. The userscript is the only version.

### Not changed
- No change to key access, tracking, or your saved trades and settings.

## 1.6.3 — 2026-12-15

### New
- **Stocks, live history:** the 1M and 1Y views now start with Torn's own record of your stock value (daily for the last month, every two weeks before that), then carry on with the script's readings. It loads once over a few reads, with no change to key access.

### Changed
- The 48H / 1M / 1Y buttons now sit on the **Stocks, live** chart only. **Profit if sold now** is back to its 7-day view.

## 1.6.2 — 2026-12-15

### New
- **Chart ranges:** the **Stocks, live** and **Profit if sold now** charts can be switched between **48H**, **1M** and **1Y**. The choice is remembered.

### Changed
- Readings are now kept for a year: every reading for a day, one an hour for 60 days, then one a day. Older versions dropped them after 60 days, so the 1Y view fills in over time.

### Not changed
- No change to the API calls, key access, tracking or the Ledger maths.

## 1.6.1 — 2026-12-14

### New
- **Themes:** choose the look in Settings. There are four: **Emerald Terminal** (black and mint, monospaced, the default), **Aurora Glass** (frosted cards over slow-moving violet and teal light), **Gold Ledger** (black and gold with serif figures) and **Arctic** (a light theme in pale blue-grey with a teal accent). The choice applies straight away and is remembered.
- **Motion:** cards rise into place and the charts draw when you open a section, and tiles lift slightly on hover. Each theme adds one touch of its own: a blinking cursor, drifting light, a sheen on the profit strip or a soft glow. Motion plays when a section opens, not on the regular refreshes, and is skipped on devices set to reduce motion.

### Changed
- The interface from 1.6.0 is replaced by the themes above. The highlighted corners, scanline overlay and grid backdrop are gone.
- Charts take their colours from the chosen theme, and their axis labels have more room.

### Not changed
- No change to the API calls, key access, tracking, the Ledger maths or saved data.

## 1.6.0 — 2026-12-14

### New
- **Overview section:** your stock value, 30-day stock profit and networth at a glance, with charts for live stock value, profit if sold now, networth and stock profit each month. Profit figures come from the trades already saved by the ledger, so they match the Ledger section.
- **Current holdings:** one line per purchase, with its shares, buy price, current value and what you would make if you sold it now. **Total profit if sold now** adds these up after Torn's 0.10% sell fee.
- **Benefits section:** every stock's benefit block, with what it pays, how many blocks you own (for example 2/10, or 1/1 for passive perks), progress toward the next payout, and a Ready marker when a payout can be collected. Each card shows the next block's price and what it would pay. Filters: All, Owned, Ready and Unowned.
- **Unowned ranking:** blocks you do not hold are ranked by yearly return on the first block. Cash payouts use the fixed amount; item and points payouts use Torn's own market value. Perks, bars and random properties have no cash value and are listed unranked.
- **Tracking:** while any Torn page is open, one tab reads your stock value, holdings and any new trades about once a minute (or every 2 or 5 minutes), and your networth, stock profit and item values once an hour. New trades appear in the Ledger without pressing Refresh. Tracking can be switched off in Settings.
- **Sale alerts:** an optional notification each time a purchase's profit-if-sold passes the next step you choose (every +0.25%, +0.50%, +1%, +2% or +5%), measured against that purchase's own buy price after the sell fee. A step only repeats after a real dip.
- **Block checkbox:** tick a holding to mark it as a benefit block. Blocks are left out of the Trading Fund, the sold-now figures and sale alerts. This replaces Exclude; existing exclusions carry over as ticks.
- **Settings menu:** the API key, Test Key, ToS, tracking choices, Backup, Restore and the clear buttons now sit behind a Settings button. It opens by default when no key is saved.
- **Read now** in Benefits takes a reading on request, and the section says when it was last read or why it has no data.

### Changed
- **New interface:** bracketed glass panels, a figure strip and a dark red theme. No web fonts are loaded.
- **Capital is now Trading Fund:** what you paid for the holdings you have now, leaving out the ones marked as blocks. ROI is profit on that figure. Previously it was the most you had invested at once in the stocks traded in the selected range.
- The Holdings tab's built-in Block tag is replaced by the Block checkbox.
- Backup and Restore include tracking history. Clear Cache also clears it.
- The script now runs on every Torn page so tracking can continue. Outside the Stocks page it only runs the read timer and changes nothing on screen.

### Key access
- A Custom key now needs **user → networth, personalstats** and **torn → items, pawnshop** in addition to **user → log, profile, stocks** and **torn → stocks**. A Full Access key works as before.
- Without the extra selections the Ledger still works; the affected figures stay blank and the page says what to add.

### API use
- About 3 calls a minute while a Torn page is open (stock prices, your holdings, new trades), plus 4 an hour. Every request goes to api.torn.com. Nothing is requested from Torn's game pages.
- The first networth history load makes up to 15 extra calls per read for a few reads, once.
- Sale alerts use Tampermonkey's notifications, so it asks for that permission on update. Alerts only fire while a Torn page is open.
- The ToS panel and the Terms of Service table at the top of the script are updated to match.

### Not changed
- The trade import, average-cost maths, filters, CSV export and manual buy prices work as before.
- The website version in `docs/` has not been rebuilt for this release.

## 1.5.1 — 2026-11-25

### Changed
- **Simpler summary:** the cards are now **Capital** and **Profit** side by side, with **Fees Paid** below. Buy Cost and Sell Proceeds are removed; Profit's ROI and Per trade figures already cover them. On phones the cards stack.

## 1.5.0 — 2026-11-25

### New
- **Holdings tab** (after the stock tabs): your current holdings as Torn lists them, one entry per purchase, with Torn's own buy price and date. Holdings that are exactly a stock's benefit block are tagged **Block**.
- **Exclude** on each holding leaves it out of **Capital** (and so out of ROI) from the time it was bought. Use it for benefit blocks and long-term holdings, so Capital only counts the money you trade with. Other holdings in the same stock still count.
- Holdings load with each Refresh or Full History, or when you open the tab and they're over 5 minutes old (one API call). Excluding or including a holding makes no API calls.
- Backup and Restore include your excluded holdings.

### Key access
- The Holdings tab needs **user → stocks** on a Custom key. Without it, everything else works as before and the tab says what to add.

## 1.4.0 — 2026-11-25

### New
- **Capital card:** the most money you had invested at once in the stocks traded in the selected range, at cost. Selling a stock and putting the same money into the next one counts once, so it reflects the fund you actually trade with.
- **ROI is now profit on that capital.** The old figure, profit divided by the total buy cost of every trade, is still shown underneath as **Per trade**. For example, rotating about $122B through seven trades in a week for $1.70B profit shows ROI +1.40% and Per trade +0.21%.
- Both follow the stock tabs: selecting one stock shows the capital and ROI for that stock only.

## 1.3.0 — 2026-11-02

### New: Torn Stock Ledger website
- **Use the ledger in any browser, with no userscript: since removed**. It works on phones and PCs without Tampermonkey or TornPDA.
- It's the same ledger, built from this script: the same maths, views, filters, CSV export and ToS button.
- It runs entirely in your browser. The only network requests go to `api.torn.com`, and your key and trades are kept in that browser's storage. Nothing goes to GitHub or any other server.
- **Remember key** option: untick it and the key is only kept until you close the page.
- The key is sent in the request header. If your browser blocks that header for Torn's API, the site sends the key in the request address instead (still only to `api.torn.com`) and remembers that choice.

### New in the userscript and the website
- **Backup** downloads your imported trades, checked dates, manual buy prices and stock names as a file. It never includes your API key.
- **Restore** loads a backup and merges it with what's already there. Use it to move your history between the userscript and the website, or to another device, without importing it again from the API.

## 1.2.3 — 2026-11-02

### Fixed
- **No more pause when switching ranges after a full report.** 7D, 14D and 30D now show your cached trades with no API call when your history was checked in the last 10 minutes. Before, each range button re-checked the last minute of your log, and straight after a big full report that one call could wait up to a minute for the API rate limit, with the buttons locked. **Refresh** still checks for newer trades.

## 1.2.2 — 2026-11-02

### Faster
- **Switching to 7D, 14D or 30D after a full report shows your cached trades straight away.** Only the last few minutes still need checking, and that check now runs after the trades are on screen, so it can wait for the API rate limit without the page looking stuck.
- **The saved trade cache is only rewritten when new trades arrive.** Checking a range that has nothing new no longer rewrites your whole trade history in storage, which could take a moment with a large history.

## 1.2.1 — 2026-11-01

### Changed
- Terms of Service wording only: the Key Storage row and the header notes now say that if Torn's older v1 stock-names call rejects the header, that one call sends the key in the address instead (still only to api.torn.com).

## 1.2.0 — 2026-10-29

### Safer API keys
- **Custom keys supported.** You no longer need a Full Access key. Create a Custom key with only **user → log, profile** and **torn → stocks**. Full Access keys still work.
- **Key sent in the request header, not the web address.** Calls now use Torn's `Authorization: ApiKey …` header, so the key no longer appears in request URLs. If Torn's older v1 stock-names endpoint rejects the header, that one call falls back to the v1 format.
- Calls are labelled **"StockLedger"** in your Torn API access log.

### New
- **ToS button** next to the key box opens the Terms of Service table (data storage, sharing, purpose, key storage and access level) without cluttering the page.
- **TornPDA:** your PDA API key is filled in for you when none is saved. It's only stored once you use it.

### Changed
- **Clear Cache** and **Clear Manual** now ask you to click again to confirm, instead of showing a browser pop-up.
- Tooltips use the ledger's own style instead of Torn's, so they no longer get stuck on screen when the page updates.
- Clearer messages for API errors 1, 8, 9, 14 and 24. Errors 8, 9 and 24 (IP block, API disabled or closed) pause all API calls for 10 minutes; error 14 (daily limit) pauses them until midnight TCT. The status line shows when calls resume.
- Temporary Torn API errors (0, 15, 17) are retried, and rate-limit waits follow Torn's `Retry-After` time when it's given.

### Fixes
- **Gross (Sell)** showed $1 less than shares × price on some trades because of rounding. Fee, net proceeds, profit and all totals were already correct.

### Data and API use
All network requests still go to `api.torn.com` only. Your API key and trade cache stay in local script storage and are never shared.

## 1.1.0 — 2026-10-14

### Now on Torn PDA
- Torn Stock Ledger is now available on **Torn PDA** as well as Tampermonkey in desktop browsers.

### New
- **Export CSV** — download the trades in the current view and filters (TCT dates, prices, fees, cost, proceeds, profit, manual-price and untracked-share flags).
- **Cancel** button to stop an import partway; everything fetched so far is kept.
- **Open positions** panel showing the shares and average cost still held at the end of the selected range.
- **"Sells missing buy price"** filter, plus a banner counting those sells with a "Show them" shortcut.
- Long lists show 100 trades at a time with a **Show more** button.

### Changed
- **All dates and times now use Torn City Time (UTC)**, including custom From/To ranges.
- Every view (not only Full History) now imports back to your account creation date, so each sell can be matched with its earlier buys. After the first run only new dates are fetched.
- **Profit maths:** a sell larger than your tracked holdings is split into tracked shares (at average cost) and untracked shares (which need a manual buy price). Previously the whole sell was either costed or left blank.
- Summary cards renamed to **Buy Cost / Sell Proceeds / Profit / Fees Paid**. They now count only sells with a known buy price, so cost and profit always cover the same trades. The trade count line shows "Bought in range".
- Manual buy prices have a visible **↺ Reset** button (previously a right-click).
- **Test Key** now checks that the key can read stock logs, not just your profile.
- Saving an empty API key field now deletes the stored key.
- Clearer messages for API errors 2, 10, 13, 16 and 18.
- The ledger link now appears without TornTools too, at the end of the Stocks page title.
- Cached trades show straight away on page load, with a note when earlier history is incomplete.

### Fixes and internals
- Import lock stops two Torn tabs from overwriting each other's cache.
- Trades and date coverage are saved together in batches, so an interrupted import never marks dates as checked without their trades. The last minute is always re-checked next time.
- Stock names refresh (at most hourly) when a trade references a stock the cache doesn't know.
- The trade cache stores only the fields it uses; older caches are shrunk once on upgrade.
- `@match` narrowed to the Stocks page, `@noframes` added, and the page observer now watches only the stock app.
- Terms of Service table and network-use note added to the script header.

### Data and API use
All network requests go to `api.torn.com` only. The CSV export is generated and downloaded locally. Your API key and trade cache stay in local script storage and are never shared.
