'use strict';
// Real traded volume per coin over the last 1-24 hours.
// Exchanges only publish a rolling 24h number, so for shorter windows we add up hourly candles
// (Binance first, Bybit as the backup) for the busiest coins. The newest, still-running hour is included.

const { getJson, HOSTS } = require('./exchanges');

const HOURS = [1, 2, 3, 4, 5, 6, 8, 12, 24];

// candles: oldest -> newest, [{ q: quote volume, o: open, c: close }]
function sumsFromAscending(candles) {
  const v = HOURS.map((h) => candles.slice(-h).reduce((a, k) => a + k.q, 0));
  const c = HOURS.map((h) => { const w = candles.slice(-h); const o = w[0].o, cl = w[w.length - 1].c; return o > 0 && Number.isFinite(cl) ? (cl / o - 1) * 100 : null; });
  return { v, c };
}

async function candlesBinance(sym) {
  const j = await getJson(`${HOSTS.binance}/fapi/v1/klines?symbol=${sym}&interval=1h&limit=24`, 10000);
  if (!Array.isArray(j) || !j.length) throw new Error('no candles');
  return j.map((k) => ({ q: Number(k[7]), o: Number(k[1]), c: Number(k[4]) })).filter((k) => Number.isFinite(k.q));
}
async function candlesBybit(sym) {
  const j = await getJson(`${HOSTS.bybit}/v5/market/kline?category=linear&symbol=${sym}&interval=60&limit=24`, 10000);
  const list = j && j.result && j.result.list;
  if (!Array.isArray(list) || !list.length) throw new Error('no candles');
  return list.map((k) => ({ q: Number(k[6]), o: Number(k[1]), c: Number(k[4]) })).filter((k) => Number.isFinite(k.q)).reverse();
}

// venues: scanner.venues; merged: coins sorted by volume. Returns { ts, depth, hours, coins:{SYM:[...]}, source, failed }
async function measure(venues, merged, depth, { concurrency = 6, log = () => {} } = {}) {
  const vs = (id) => new Map(((venues[id] && venues[id].coins) || []).map((c) => [c.symbol, c.venueSymbol]));
  const bn = vs('binance'), by = vs('bybit');
  const jobs = merged.slice(0, depth).map((c) => ({ symbol: c.symbol, bn: bn.get(c.symbol), by: by.get(c.symbol) })).filter((j) => j.bn || j.by);
  const coins = {};
  let failed = 0, i = 0;
  async function worker() {
    while (i < jobs.length) {
      const j = jobs[i++];
      let vols = null;
      if (j.bn) { try { vols = await candlesBinance(j.bn); } catch { /* try Bybit */ } }
      if (!vols && j.by) { try { vols = await candlesBybit(j.by); } catch { /* give up on this coin */ } }
      if (vols && vols.length) coins[j.symbol] = sumsFromAscending(vols); else failed++;
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length || 1) }, worker));
  if (!Object.keys(coins).length && jobs.length) throw new Error('Could not load hourly candles from Binance or Bybit');
  log('windowvol', `${Object.keys(coins).length} coins, ${failed} failed`);
  return { ts: Date.now(), depth: jobs.length, hours: HOURS, coins, failed };
}

// Demo mode: a believable split of the 24h number.
function demo(merged, depth, tick) {
  const coins = {};
  merged.slice(0, depth).forEach((c, i) => { coins[c.symbol] = { v: HOURS.map((h) => c.volumeUsd * (h / 24) * (1 + 0.25 * Math.sin(tick / 6 + i + h))), c: HOURS.map((h) => (c.changePct || 0) * Math.sqrt(h / 24) + Math.sin(i + h)) }; });
  return { ts: Date.now(), depth: Math.min(depth, merged.length), hours: HOURS, coins, failed: 0 };
}

module.exports = { measure, demo, HOURS, sumsFromAscending };
