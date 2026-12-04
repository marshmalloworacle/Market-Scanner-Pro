# Market Scanner Pro

A Windows desktop app that shows, in real time, whether the crypto futures market is **bullish or bearish**, combining public data from **Binance, Bybit, OKX and Bitget**. It also shows **where traders are putting their volume**, with 24 hour, 7 day and 30 day charts. All history is saved locally in SQLite. No account, API key, or subscription is needed.

## Get it running

**Option A: installer (recommended).** Needs Node.js 22.13+ on a Windows PC, once, to build it.
1. Install Node.js LTS from https://nodejs.org
2. Double-click **Build Windows Installer.bat**. The first run takes a few minutes.
3. Run `dist\Market Scanner Pro Setup x.y.z.exe`. It installs a desktop shortcut and Start-menu entry.

No Windows PC handy? Push the folder to GitHub, open **Actions > Build Windows installer > Run workflow**, and download the finished `.exe`.

**Option B: no installer.** Double-click **Start Market Scanner (browser).bat**. The same app opens in your browser.

**Look around offline first:** `npm run demo` shows simulated data.

## What you see

| Page | What it answers |
|---|---|
| Overview | Sentiment meter (0 bearish to 100 bullish), what is driving it, 24h/7d/30d sentiment chart, volume bars coloured by mood, a volume heat map |
| Volume | Heat map of every coin (bigger = more volume, green = rising), share of volume per exchange, busiest coins now and over the period |
| Exchanges | Each exchange's own reading, funding rates, how the aggregate is built, and disagreement between exchanges |
| Signals & alerts | Bullish/bearish calls the scanner made and whether Bitcoin then moved that way after 1 and 4 hours, plus alerts |
| Data & backup | Database size, backup/restore, CSV export, clean-up |
| Settings | Night/Day/Match-Windows theme, refresh rate, exchange weights, thresholds, retention |

### How the meter is built
Each part is scored from -1 (very bearish) to +1 (very bullish), weighted (adjustable in Settings), and mapped to 0-100:
- **Price momentum** (35%): 24h price change of the busiest coins weighted by volume, plus how many coins are rising.
- **Buy vs sell pressure** (25%): share of recent volume that was aggressive buying (taker flow).
- **Long vs short traders** (25%): share of accounts positioned long on the biggest coins.
- **Fear & Greed index** (15%): the public daily crowd-mood index.

Exchanges are combined by volume and your weights. An exchange that stops answering for 3 minutes is left out until it recovers; the others carry on. Funding rate and open interest are recorded and drive "crowded trade" alerts, but do not move the meter.

> The meter describes the mood of the market. It is not a prediction and not financial advice. The Signals page keeps an honest record of how often its calls were right.

## Your data

Stored in `%APPDATA%\Market Scanner Pro\` (never in the install folder), so updating or reinstalling keeps everything:
- `data\scanner.db`: the SQLite database (created on first launch, upgraded automatically by built-in migrations; a safety copy is taken before any upgrade)
- `backups\`: a daily automatic backup (last 7 kept), manual backups, and safety copies made before a restore
- `exports\`: CSV files

What is stored: aggregated snapshots every minute (configurable), per-exchange readings, per-coin volume every 15 minutes (top 100), open interest, funding, alerts and signal results. Individual trades are never stored. Minute data is rolled up into hourly records and pruned after 14 days (configurable); hourly history is kept for 2 years.

Uninstalling does **not** delete your history.

## Notes
- Some exchanges block certain countries or networks (error 451/403). If one is blocked, the app says so on its card and carries on with the others. A VPN or different network may help.
- Long/short ratio and taker flow come from each exchange's public statistics and are sampled for the biggest coins (12 by default) to stay within rate limits.
- Tests: `npm test` (23 checks covering the database, migrations, backup/restore, CSV, sentiment maths, exchange parsers and outage handling).
