'use strict';
// Public market-data collectors. No API keys, no accounts, read-only.
// Every exchange exposes:
//   fast()        -> every USDT perpetual: price, 24h change, 24h volume (USD), funding, open interest where available
//   slow(coins)   -> extras for the biggest coins: long/short account ratio, taker buy share, funding / OI where not in fast()
// Each exchange fails on its own: one outage never stops the others.

const HOSTS = {
  binance: 'https://fapi.binance.com',
  bybit: 'https://api.bybit.com',
  okx: 'https://www.okx.com',
  bitget: 'https://api.bitget.com'
};

const UA = 'MarketScannerPro/1.0 (+desktop)';
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : null; };

async function getJson(url, timeoutMs = 10000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': UA, Accept: 'application/json' } });
    if (!res.ok) {
      let body = '';
      try { body = (await res.text()).slice(0, 160); } catch { /* ignore */ }
      const err = new Error(`HTTP ${res.status}${res.status === 451 || res.status === 403 ? ' (blocked in your region or by your network)' : ''}${body ? ': ' + body : ''}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Timed out');
    throw e;
  } finally { clearTimeout(timer); }
}

// Run fn over items with limited concurrency; never throws, returns [{ok, value|error}].
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try { out[idx] = { ok: true, value: await fn(items[idx], idx) }; }
      catch (e) { out[idx] = { ok: false, error: e.message }; }
    }
  });
  await Promise.all(workers);
  return out;
}

const topBy = (coins, k) => coins.slice().sort((a, b) => (b.volumeUsd || 0) - (a.volumeUsd || 0)).slice(0, k);
const baseOf = (sym) => sym.replace(/USDT$/, '');
const sharePct = (l, s) => (l != null && s != null && l + s > 0 ? (l / (l + s)) * 100 : null);

// ---------------------------------------------------------------------------------------------
// Parsers (pure functions - unit tested against sample payloads)
// ---------------------------------------------------------------------------------------------
function parseBinance(tickers, premium) {
  const fund = new Map((premium || []).map((p) => [p.symbol, n(p.lastFundingRate)]));
  return tickers
    .filter((t) => typeof t.symbol === 'string' && t.symbol.endsWith('USDT') && !t.symbol.includes('_'))
    .map((t) => ({
      symbol: baseOf(t.symbol), venueSymbol: t.symbol, price: n(t.lastPrice), changePct: n(t.priceChangePercent),
      volumeUsd: n(t.quoteVolume), funding: fund.has(t.symbol) ? fund.get(t.symbol) : null, oiUsd: null
    }))
    .filter((c) => c.price != null && c.volumeUsd != null);
}

function parseBybit(json) {
  const list = (json && json.result && json.result.list) || [];
  return list
    .filter((t) => typeof t.symbol === 'string' && t.symbol.endsWith('USDT') && !t.symbol.includes('-'))
    .map((t) => ({
      symbol: baseOf(t.symbol), venueSymbol: t.symbol, price: n(t.lastPrice),
      changePct: n(t.price24hPcnt) != null ? n(t.price24hPcnt) * 100 : null,
      volumeUsd: n(t.turnover24h), funding: t.fundingRate === '' ? null : n(t.fundingRate),
      oiUsd: n(t.openInterestValue)
    }))
    .filter((c) => c.price != null && c.volumeUsd != null);
}

function parseOkx(tickJson, oiJson) {
  const oi = new Map(((oiJson && oiJson.data) || []).map((o) => [o.instId, o]));
  return ((tickJson && tickJson.data) || [])
    .filter((t) => typeof t.instId === 'string' && t.instId.endsWith('-USDT-SWAP'))
    .map((t) => {
      const last = n(t.last), open = n(t.open24h), base = n(t.volCcy24h);
      const o = oi.get(t.instId);
      let oiUsd = null;
      if (o) oiUsd = n(o.oiUsd) != null ? n(o.oiUsd) : (n(o.oiCcy) != null && last != null ? n(o.oiCcy) * last : null);
      return {
        symbol: t.instId.replace('-USDT-SWAP', ''), venueSymbol: t.instId, price: last,
        changePct: last != null && open ? ((last - open) / open) * 100 : null,
        volumeUsd: base != null && last != null ? base * last : null, funding: null, oiUsd
      };
    })
    .filter((c) => c.price != null && c.volumeUsd != null);
}

function parseBitget(json) {
  return ((json && json.data) || [])
    .filter((t) => typeof t.symbol === 'string' && t.symbol.endsWith('USDT'))
    .map((t) => {
      const price = n(t.lastPr), hold = n(t.holdingAmount);
      return {
        symbol: baseOf(t.symbol), venueSymbol: t.symbol, price,
        changePct: n(t.change24h) != null ? n(t.change24h) * 100 : null,
        volumeUsd: n(t.usdtVolume) != null ? n(t.usdtVolume) : n(t.quoteVolume),
        funding: t.fundingRate === '' ? null : n(t.fundingRate),
        oiUsd: hold != null && price != null ? hold * price : null
      };
    })
    .filter((c) => c.price != null && c.volumeUsd != null);
}

// ---------------------------------------------------------------------------------------------
// Exchange definitions
// ---------------------------------------------------------------------------------------------
const binance = {
  id: 'binance', name: 'Binance',
  async fast() {
    const [t, p] = await Promise.all([getJson(HOSTS.binance + '/fapi/v1/ticker/24hr'), getJson(HOSTS.binance + '/fapi/v1/premiumIndex')]);
    return parseBinance(t, p);
  },
  async slow(coins, k) {
    const top = topBy(coins, k);
    const res = await pool(top, 4, async (c) => {
      const s = c.venueSymbol;
      const [ls, tk, oi] = await Promise.allSettled([
        getJson(`${HOSTS.binance}/futures/data/globalLongShortAccountRatio?symbol=${s}&period=5m&limit=3`),
        getJson(`${HOSTS.binance}/futures/data/takerlongshortRatio?symbol=${s}&period=5m&limit=3`),
        getJson(`${HOSTS.binance}/fapi/v1/openInterest?symbol=${s}`)
      ]);
      const out = { symbol: c.symbol };
      if (ls.status === 'fulfilled' && Array.isArray(ls.value) && ls.value.length) {
        const arr = ls.value.map((r) => sharePct(n(r.longAccount), n(r.shortAccount))).filter((v) => v != null);
        if (arr.length) out.longPct = arr.reduce((a, b) => a + b, 0) / arr.length;
      }
      if (tk.status === 'fulfilled' && Array.isArray(tk.value) && tk.value.length) {
        let b = 0, s2 = 0;
        for (const r of tk.value) { b += n(r.buyVol) || 0; s2 += n(r.sellVol) || 0; }
        if (b + s2 > 0) out.takerBuy = b / (b + s2);
      }
      if (oi.status === 'fulfilled' && oi.value && n(oi.value.openInterest) != null && c.price != null) out.oiUsd = n(oi.value.openInterest) * c.price;
      if (out.longPct == null && out.takerBuy == null && out.oiUsd == null) throw new Error('no data');
      return out;
    });
    return collect(res);
  }
};

const bybit = {
  id: 'bybit', name: 'Bybit',
  async fast() { return parseBybit(await getJson(HOSTS.bybit + '/v5/market/tickers?category=linear')); },
  async slow(coins, k) {
    const top = topBy(coins, k);
    const res = await pool(top, 4, async (c) => {
      const j = await getJson(`${HOSTS.bybit}/v5/market/account-ratio?category=linear&symbol=${c.venueSymbol}&period=5min&limit=3`);
      const list = (j && j.result && j.result.list) || [];
      const arr = list.map((r) => sharePct(n(r.buyRatio), n(r.sellRatio))).filter((v) => v != null);
      if (!arr.length) throw new Error('no data');
      return { symbol: c.symbol, longPct: arr.reduce((a, b) => a + b, 0) / arr.length };
    });
    return collect(res);
  }
};

const okx = {
  id: 'okx', name: 'OKX',
  async fast() {
    const [t, o] = await Promise.all([
      getJson(HOSTS.okx + '/api/v5/market/tickers?instType=SWAP'),
      getJson(HOSTS.okx + '/api/v5/public/open-interest?instType=SWAP').catch(() => null)
    ]);
    return parseOkx(t, o);
  },
  async slow(coins, k) {
    const top = topBy(coins, k);
    const res = await pool(top, 4, async (c) => {
      const ccy = c.symbol;
      const [fr, ls, tk] = await Promise.allSettled([
        getJson(`${HOSTS.okx}/api/v5/public/funding-rate?instId=${c.venueSymbol}`),
        getJson(`${HOSTS.okx}/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy=${ccy}&period=5m`),
        getJson(`${HOSTS.okx}/api/v5/rubik/stat/taker-volume?ccy=${ccy}&instType=CONTRACTS&period=5m`)
      ]);
      const out = { symbol: c.symbol };
      if (fr.status === 'fulfilled' && fr.value.data && fr.value.data[0]) out.funding = n(fr.value.data[0].fundingRate);
      if (ls.status === 'fulfilled' && Array.isArray(ls.value.data) && ls.value.data.length) {
        const rs = ls.value.data.slice(0, 3).map((r) => n(r[1])).filter((v) => v != null && v > 0);
        if (rs.length) { const r = rs.reduce((a, b) => a + b, 0) / rs.length; out.longPct = (r / (1 + r)) * 100; }
      }
      if (tk.status === 'fulfilled' && Array.isArray(tk.value.data) && tk.value.data.length) {
        let sell = 0, buy = 0;
        for (const r of tk.value.data.slice(0, 3)) { sell += n(r[1]) || 0; buy += n(r[2]) || 0; }
        if (buy + sell > 0) out.takerBuy = buy / (buy + sell);
      }
      if (out.funding == null && out.longPct == null && out.takerBuy == null) throw new Error('no data');
      return out;
    });
    return collect(res);
  }
};

const bitget = {
  id: 'bitget', name: 'Bitget',
  async fast() { return parseBitget(await getJson(HOSTS.bitget + '/api/v2/mix/market/tickers?productType=USDT-FUTURES')); },
  async slow(coins, k) {
    const top = topBy(coins, k);
    const res = await pool(top, 4, async (c) => {
      const j = await getJson(`${HOSTS.bitget}/api/v2/mix/market/account-long-short?symbol=${c.venueSymbol}&period=5m`);
      const list = (j && j.data) || [];
      const arr = list.slice(-3).map((r) => sharePct(n(r.longAccountRatio), n(r.shortAccountRatio))).filter((v) => v != null);
      if (!arr.length) throw new Error('no data');
      return { symbol: c.symbol, longPct: arr.reduce((a, b) => a + b, 0) / arr.length };
    });
    return collect(res);
  }
};

function collect(results) {
  const map = {};
  let ok = 0;
  for (const r of results) if (r.ok) { map[r.value.symbol] = r.value; ok++; }
  if (!ok && results.length) {
    const first = results.find((r) => !r.ok);
    throw new Error('Extras unavailable: ' + (first ? first.error : 'unknown'));
  }
  return map;
}

// Crowd-mood index (0-100). Published once a day, so it is cached by the scanner.
async function fetchFearGreed() {
  const j = await getJson('https://api.alternative.me/fng/?limit=1&format=json', 8000);
  const d = j && j.data && j.data[0];
  if (!d) throw new Error('No Fear & Greed data');
  return { value: n(d.value), label: d.value_classification, ts: n(d.timestamp) ? n(d.timestamp) * 1000 : Date.now() };
}

const ALL = { binance, bybit, okx, bitget };

module.exports = { ALL, fetchFearGreed, parseBinance, parseBybit, parseOkx, parseBitget, getJson, HOSTS };
