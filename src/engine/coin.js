'use strict';
// One coin in detail: candles, volume, long/short ratio from several sources, open interest and funding.
// Public data only. Binance is the main source, Bybit fills in what Binance does not have (or when Binance is unreachable).

const { getJson, HOSTS } = require('./exchanges');

const INTERVALS = {
  '5m': { binance: '5m', bybit: '5', ratioBinance: '5m', ratioBybit: '5min' },
  '15m': { binance: '15m', bybit: '15', ratioBinance: '15m', ratioBybit: '15min' },
  '1h': { binance: '1h', bybit: '60', ratioBinance: '1h', ratioBybit: '1h' },
  '4h': { binance: '4h', bybit: '240', ratioBinance: '4h', ratioBybit: '4h' },
  '1d': { binance: '1d', bybit: 'D', ratioBinance: '1d', ratioBybit: '1d' }
};
const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : null; };

const jobs = {
  async candlesBinance(s, iv, limit) {
    const j = await getJson(`${HOSTS.binance}/fapi/v1/klines?symbol=${s}&interval=${iv.binance}&limit=${limit}`, 12000);
    if (!Array.isArray(j) || !j.length) throw new Error('no candles');
    return j.map((k) => ({ t: k[0], o: num(k[1]), h: num(k[2]), l: num(k[3]), c: num(k[4]), v: num(k[5]), q: num(k[7]) })).filter((k) => k.c != null);
  },
  async candlesBybit(s, iv, limit) {
    const j = await getJson(`${HOSTS.bybit}/v5/market/kline?category=linear&symbol=${s}&interval=${iv.bybit}&limit=${limit}`, 12000);
    const list = j && j.result && j.result.list;
    if (!Array.isArray(list) || !list.length) throw new Error('no candles');
    return list.map((k) => ({ t: Number(k[0]), o: num(k[1]), h: num(k[2]), l: num(k[3]), c: num(k[4]), v: num(k[5]), q: num(k[6]) })).filter((k) => k.c != null).reverse();
  },
  async ratioBinance(s, iv, limit, kind) {
    const path = kind === 'top' ? 'topLongShortPositionRatio' : 'globalLongShortAccountRatio';
    const j = await getJson(`${HOSTS.binance}/futures/data/${path}?symbol=${s}&period=${iv.ratioBinance}&limit=${Math.min(500, limit)}`, 12000);
    if (!Array.isArray(j) || !j.length) throw new Error('no ratio data');
    return j.map((r) => ({ t: Number(r.timestamp), long: num(r.longAccount) * 100, short: num(r.shortAccount) * 100 })).filter((r) => Number.isFinite(r.long) && Number.isFinite(r.short)).sort((a, b) => a.t - b.t);
  },
  async ratioBybit(s, iv, limit) {
    const j = await getJson(`${HOSTS.bybit}/v5/market/account-ratio?category=linear&symbol=${s}&period=${iv.ratioBybit}&limit=${Math.min(500, limit)}`, 12000);
    const list = j && j.result && j.result.list;
    if (!Array.isArray(list) || !list.length) throw new Error('no ratio data');
    return list.map((r) => ({ t: Number(r.timestamp), long: num(r.buyRatio) * 100, short: num(r.sellRatio) * 100 })).filter((r) => Number.isFinite(r.long) && Number.isFinite(r.short)).sort((a, b) => a.t - b.t);
  },
  async oiBinance(s, iv, limit) {
    const j = await getJson(`${HOSTS.binance}/futures/data/openInterestHist?symbol=${s}&period=${iv.ratioBinance}&limit=${Math.min(500, limit)}`, 12000);
    if (!Array.isArray(j) || !j.length) throw new Error('no open interest data');
    return j.map((r) => ({ t: Number(r.timestamp), v: num(r.sumOpenInterestValue) })).filter((r) => r.v != null).sort((a, b) => a.t - b.t);
  },
  async oiBybit(s, iv, limit) {
    const j = await getJson(`${HOSTS.bybit}/v5/market/open-interest?category=linear&symbol=${s}&intervalTime=${iv.ratioBybit}&limit=${Math.min(200, limit)}`, 12000);
    const list = j && j.result && j.result.list;
    if (!Array.isArray(list) || !list.length) throw new Error('no open interest data');
    return list.map((r) => ({ t: Number(r.timestamp), contracts: num(r.openInterest) })).filter((r) => r.contracts != null).sort((a, b) => a.t - b.t);
  },
  async fundingBinance(s) {
    const j = await getJson(`${HOSTS.binance}/fapi/v1/fundingRate?symbol=${s}&limit=90`, 12000);
    if (!Array.isArray(j) || !j.length) throw new Error('no funding data');
    return j.map((r) => ({ t: Number(r.fundingTime), r: num(r.fundingRate) })).filter((r) => r.r != null);
  },
  async fundingBybit(s) {
    const j = await getJson(`${HOSTS.bybit}/v5/market/funding/history?category=linear&symbol=${s}&limit=90`, 12000);
    const list = j && j.result && j.result.list;
    if (!Array.isArray(list) || !list.length) throw new Error('no funding data');
    return list.map((r) => ({ t: Number(r.fundingRateTimestamp), r: num(r.fundingRate) })).filter((r) => r.r != null).sort((a, b) => a.t - b.t);
  }
};

// venues: scanner.venues ({ id: { coins:[{symbol, venueSymbol}] } })
async function getCoinDetail(venues, symbol, interval, limit = 200) {
  const sym = String(symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20);
  if (!sym) throw new Error('Choose a coin');
  const iv = INTERVALS[interval] || INTERVALS['1h'];
  const find = (id) => { const c = ((venues[id] && venues[id].coins) || []).find((x) => x.symbol === sym); return c ? c.venueSymbol : null; };
  const bn = find('binance') || (venues.binance ? null : sym + 'USDT');
  const by = find('bybit') || (venues.bybit ? null : sym + 'USDT');
  if (!bn && !by) throw new Error(`${sym} is not listed on Binance or Bybit futures right now.`);

  const run = (name, fn) => fn().then((v) => ({ name, v }), (e) => ({ name, e }));
  const tasks = [];
  if (bn) tasks.push(run('candlesBinance', () => jobs.candlesBinance(bn, iv, limit)), run('ratioBinance', () => jobs.ratioBinance(bn, iv, limit, 'all')), run('ratioBinanceTop', () => jobs.ratioBinance(bn, iv, limit, 'top')), run('oiBinance', () => jobs.oiBinance(bn, iv, limit)), run('fundingBinance', () => jobs.fundingBinance(bn)));
  if (by) tasks.push(run('candlesBybit', () => jobs.candlesBybit(by, iv, limit)), run('ratioBybit', () => jobs.ratioBybit(by, iv, limit)), run('oiBybit', () => jobs.oiBybit(by, iv, limit)), run('fundingBybit', () => jobs.fundingBybit(by)));
  const done = Object.fromEntries((await Promise.all(tasks)).map((x) => [x.name, x]));
  const val = (n) => (done[n] && done[n].v) || null;
  const errors = {};
  for (const [n, x] of Object.entries(done)) if (x.e) errors[n] = x.e.message;

  let candles = val('candlesBinance'), priceSource = 'binance';
  if (!candles) { candles = val('candlesBybit'); priceSource = 'bybit'; }
  const lastClose = candles && candles.length ? candles[candles.length - 1].c : null;
  let oi = val('oiBinance'), oiSource = 'binance';
  if (!oi && val('oiBybit')) { oi = val('oiBybit').map((r) => ({ t: r.t, v: lastClose != null ? r.contracts * lastClose : null })).filter((r) => r.v != null); oiSource = 'bybit (estimated in USDT)'; }
  const funding = val('fundingBinance') || val('fundingBybit');
  const ratios = {};
  if (val('ratioBinance')) ratios.binance = val('ratioBinance');
  if (val('ratioBinanceTop')) ratios.binanceTop = val('ratioBinanceTop');
  if (val('ratioBybit')) ratios.bybit = val('ratioBybit');
  if (!candles && !Object.keys(ratios).length && !oi && !funding) {
    const first = Object.values(errors)[0];
    throw new Error('Could not load ' + sym + ' from Binance or Bybit. ' + (first || ''));
  }
  return { symbol: sym, interval: INTERVALS[interval] ? interval : '1h', ts: Date.now(), priceSource: candles ? priceSource : null, oiSource: oi ? oiSource : null,
    candles: candles || [], ratios, oi: oi || [], funding: funding || [], errors, venueSymbols: { binance: bn, bybit: by } };
}

module.exports = { getCoinDetail, INTERVALS, jobs };
