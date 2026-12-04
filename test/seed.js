'use strict';
// Seeds a data folder with 7 days of realistic-looking history. Used for screenshots and tests only.
const path = require('path');
const { ScannerDB, MIN, HOUR, DAY } = require('../src/engine/db');

function seed(dir, days = 7) {
  const db = new ScannerDB(dir);
  const now = Math.floor(Date.now() / MIN) * MIN;
  const start = now - days * DAY;
  let btc = 94000;
  const ex = ['binance', 'bybit', 'okx', 'bitget'];
  const syms = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'ADA', 'SUI', 'LINK', 'PEPE'];
  let seedN = 7;
  const rnd = () => { seedN = (seedN * 16807) % 2147483647; return seedN / 2147483647; };
  const stmts = [];
  db.tx(() => {
    for (let ts = start, i = 0; ts <= now; ts += MIN, i++) {
      const wave = Math.sin(i / 700) * 0.9 + Math.sin(i / 160) * 0.35 + (rnd() - 0.5) * 0.25;
      btc *= 1 + wave * 0.00012 + (rnd() - 0.5) * 0.0004;
      const score = Math.max(4, Math.min(96, 50 + wave * 32 + (rnd() - 0.5) * 6));
      const hourOfDay = new Date(ts).getUTCHours();
      const vol = 3.2e10 * (1 + 0.35 * Math.sin(((hourOfDay - 8) / 24) * Math.PI * 2) + (score > 60 || score < 40 ? 0.25 : 0)) * (1 + (rnd() - 0.5) * 0.06);
      const snap = { score, label: score > 58 ? 'bull' : score < 42 ? 'bear' : 'neutral', bullPct: score, volumeUsd: vol, oiUsd: vol * 0.55, funding: 0.0001 + wave * 0.00005, fng: Math.round(50 + wave * 18), btc, eth: btc / 27, coinsUp: Math.round(score * 1.2), coinsTotal: 120, components: { momentum: wave } };
      const readings = ex.map((id, k) => ({ id, score: Math.max(2, Math.min(98, score + (k - 1.5) * 3 + (rnd() - 0.5) * 4)), volumeUsd: vol * [0.45, 0.27, 0.16, 0.12][k], oiUsd: vol * 0.55 * [0.4, 0.3, 0.2, 0.1][k], funding: snap.funding * (1 + (k - 1.5) * 0.15), longPct: 50 + wave * 4 + k, takerBuy: 0.5 + wave * 0.01, coinsUp: 50, coinsTotal: 120, latencyMs: 120 + k * 30 }));
      const coins = i % 15 === 0 ? syms.map((s, j) => ({ symbol: s, volumeUsd: (vol / 3) / (j + 1.4), changePct: wave * 2, price: 1, oiUsd: 1, funding: 0 })) : null;
      db.saveSnapshot(ts, snap, readings, coins);
    }
  });
  db.rollup(now);
  const last = db.latestSnapshot();
  const nowSig = [[8, 'BULLISH'], [30, 'BEARISH'], [55, 'BULLISH'], [80, 'BEARISH'], [120, 'BULLISH']];
  for (const [h, dir] of nowSig) {
    const ts = now - h * HOUR;
    const id = db.insertSignal({ ts, direction: dir, score: dir === 'BULLISH' ? 66 : 33, price: last.btc_price * 0.99 });
    const win = rnd() > 0.35, r1 = (win ? 1 : -1) * (0.2 + rnd()), r4 = (rnd() > 0.4 ? 1 : -1) * (0.3 + rnd() * 1.5);
    const sign = dir === 'BULLISH' ? 1 : -1;
    db.updateSignal(id, { ret1h: r1, ret4h: r4, hit1h: r1 * sign > 0, hit4h: r4 * sign > 0, status: 'done' });
  }
  db.insertAlert({ ts: now - 25 * MIN, type: 'swing', severity: 'warn', title: 'Sentiment is turning bullish fast', detail: 'The meter moved +14 points in 12 minutes (now 64).' });
  db.insertAlert({ ts: now - 3 * HOUR, type: 'funding', severity: 'warn', title: 'Longs are crowded', detail: 'Average funding is 0.052% per 8 hours. Long traders are paying a premium.' });
  db.insertAlert({ ts: now - 9 * HOUR, type: 'connection', severity: 'warn', title: 'Bitget data is delayed', detail: 'Bitget has not answered for a while (Timed out). It is left out of the aggregate until it recovers.' });
  db.close();
}

module.exports = { seed };
if (require.main === module) { seed(process.argv[2] || path.join(__dirname, '..', '.seeded')); console.log('seeded'); }
