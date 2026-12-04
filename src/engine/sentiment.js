'use strict';
// Sentiment model. Every component is expressed on a -1 (fully bearish) .. +1 (fully bullish) scale,
// combined with user-adjustable weights, then mapped to a 0-100 meter (50 = neutral).
//
//   momentum    price change of the busiest coins (volume-weighted) blended with market breadth
//   taker       share of recent volume that was aggressive buying vs aggressive selling
//   longShort   share of accounts holding long vs short positions on the biggest coins
//   fearGreed   the public Fear & Greed index (global, once a day)
//
// Funding rate and open interest are measured and stored but do not move the meter;
// they drive the "crowded trade" alerts instead.

const clamp = (v, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, v));
const KEYS = ['momentum', 'taker', 'longShort', 'fearGreed'];

function wavg(items, valueFn, weightFn) {
  let s = 0, w = 0;
  for (const it of items) {
    const v = valueFn(it), x = weightFn(it);
    if (v == null || !Number.isFinite(v) || !(x > 0)) continue;
    s += v * x; w += x;
  }
  return w > 0 ? s / w : null;
}

function exchangeMetrics(coins, slow, sampleN) {
  const liquid = coins.filter((c) => c.volumeUsd >= 1e6 && c.changePct != null);
  const top = coins.slice().sort((a, b) => b.volumeUsd - a.volumeUsd);
  const volumeUsd = coins.reduce((a, c) => a + (c.volumeUsd || 0), 0);
  const coinsUp = coins.filter((c) => c.changePct != null && c.changePct > 0).length;
  const coinsTotal = coins.filter((c) => c.changePct != null).length;

  let momentum = null;
  if (liquid.length >= 5) {
    const chg = wavg(liquid.slice().sort((a, b) => b.volumeUsd - a.volumeUsd).slice(0, 60), (c) => c.changePct, (c) => Math.sqrt(c.volumeUsd));
    const up = liquid.filter((c) => c.changePct > 0).length / liquid.length;
    momentum = clamp(0.7 * Math.tanh(chg / 4) + 0.3 * (up - 0.5) * 2);
  }

  const sample = top.slice(0, sampleN);
  const withSlow = sample.map((c) => ({ c, s: (slow || {})[c.symbol] })).filter((x) => x.s);
  const longPct = wavg(withSlow, (x) => x.s.longPct, (x) => x.c.volumeUsd);
  const takerBuy = wavg(withSlow, (x) => x.s.takerBuy, (x) => x.c.volumeUsd);
  const funding = wavg(sample, (c) => (c.funding != null ? c.funding : ((slow || {})[c.symbol] || {}).funding), (c) => c.volumeUsd);
  const oiUsd = sample.reduce((a, c) => a + (c.oiUsd != null ? c.oiUsd : (((slow || {})[c.symbol] || {}).oiUsd || 0)), 0) || null;

  return {
    volumeUsd, coinsUp, coinsTotal, longPct, takerBuy, funding, oiUsd,
    components: {
      momentum,
      longShort: longPct != null ? clamp((longPct - 50) / 15) : null,
      taker: takerBuy != null ? clamp((takerBuy - 0.5) / 0.05) : null
    }
  };
}

function composite(comps, weights) {
  let s = 0, w = 0;
  for (const k of KEYS) {
    const c = comps[k], wt = weights[k];
    if (c == null || !(wt > 0)) continue;
    s += wt * c; w += wt;
  }
  return w > 0 ? 50 + 50 * (s / w) : null;
}

function labelFor(score) {
  if (score == null) return { key: 'unknown', text: 'No data' };
  if (score < 25) return { key: 'strong-bear', text: 'Strongly bearish' };
  if (score < 42) return { key: 'bear', text: 'Bearish' };
  if (score < 58) return { key: 'neutral', text: 'Neutral' };
  if (score < 75) return { key: 'bull', text: 'Bullish' };
  return { key: 'strong-bull', text: 'Strongly bullish' };
}

// readings: [{id, weight, volumeUsd, components:{momentum,taker,longShort}, ...}] - fresh exchanges only
function aggregate(readings, weights, fng) {
  const comps = {};
  for (const k of ['momentum', 'taker', 'longShort']) {
    comps[k] = wavg(readings, (r) => r.components[k], (r) => (r.volumeUsd || 0) * (r.weight == null ? 1 : r.weight));
  }
  comps.fearGreed = fng != null ? clamp((fng - 50) / 50) : null;
  const score = composite(comps, weights);
  return { components: comps, score, label: labelFor(score) };
}

// Merge the same coin across exchanges: total volume, volume-weighted change, venue split.
function mergeCoins(perExchange) {
  const map = new Map();
  for (const { id, coins } of perExchange) {
    for (const c of coins) {
      let m = map.get(c.symbol);
      if (!m) { m = { symbol: c.symbol, volumeUsd: 0, _chgW: 0, _chgV: 0, price: null, _pv: -1, funding: null, _fw: 0, _fv: 0, oiUsd: 0, _hasOi: false, venues: {} }; map.set(c.symbol, m); }
      m.volumeUsd += c.volumeUsd;
      m.venues[id] = c.volumeUsd;
      if (c.changePct != null) { m._chgW += c.changePct * c.volumeUsd; m._chgV += c.volumeUsd; }
      if (c.volumeUsd > m._pv) { m._pv = c.volumeUsd; m.price = c.price; }
      if (c.funding != null) { m._fw += c.funding * c.volumeUsd; m._fv += c.volumeUsd; }
      if (c.oiUsd != null) { m.oiUsd += c.oiUsd; m._hasOi = true; }
    }
  }
  return [...map.values()].map((m) => ({
    symbol: m.symbol, volumeUsd: m.volumeUsd, price: m.price,
    changePct: m._chgV > 0 ? m._chgW / m._chgV : null,
    funding: m._fv > 0 ? m._fw / m._fv : null,
    oiUsd: m._hasOi ? m.oiUsd : null,
    venues: m.venues
  })).sort((a, b) => b.volumeUsd - a.volumeUsd);
}

module.exports = { exchangeMetrics, aggregate, composite, labelFor, mergeCoins, clamp, KEYS };
