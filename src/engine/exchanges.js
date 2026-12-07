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

// Official alternative hostnames for the same public APIs. If the main one is blocked or unreachable
// on the user's network, the next one is tried automatically (and remembered while it works).
const MIRRORS = {
  'https://fapi.binance.com': ['https://fapi1.binance.com', 'https://fapi2.binance.com', 'https://fapi3.binance.com'],
  'https://api.bybit.com': ['https://api.bytick.com'],
  'https://www.okx.com': ['https://aws.okx.com'],
  'https://api.bitget.com': []
};
const preferred = {};   // base -> host that last worked

// In the desktop app this is Electron's network stack (uses Windows proxy / VPN settings, certificates and DNS
// exactly like a browser). Plain Node fetch ignores the Windows proxy, which is why it can fail where Chrome works.
const doFetch = (...a) => (globalThis.MSP_FETCH || fetch)(...a);

// Secure-DNS backup route (desktop only): used when the provider's DNS cannot find or reach an exchange.
let dohModule = null;
try { dohModule = require('./doh'); } catch { /* not available (e.g. on the phone) */ }
const dohFetcher = () => globalThis.MSP_DOH_FETCH || (dohModule && dohModule.dohFetch) || null;
const netOpts = { secureDnsFallback: true };
function setNetworkOptions(o) { if (o && typeof o.secureDnsFallback === 'boolean') netOpts.secureDnsFallback = o.secureDnsFallback; }
const dohUntil = new Map();     // hostname -> time until which the secure-DNS route is tried first
const routeOf = {};             // hostname -> 'system' | 'secure-dns' (last successful route)
const DOH_STICKY_MS = 10 * 60 * 1000;
const DOH_TRIGGERS = ['dns', 'timeout', 'refused', 'reset', 'cert'];   // symptoms of a blocked or poisoned lookup

// Turn low-level network errors into something a person can act on.
function explain(e) {
  if (e && e.userMessage) return e;
  const c = e && e.cause;
  const code = String((c && (c.code || c.message)) || '') + ' ' + String((e && e.message) || '');
  let msg, kind;
  if (e && e.name === 'AbortError') [msg, kind] = ['Timed out (slow or blocked connection)', 'timeout'];
  else if (/ENOTFOUND|EAI_AGAIN|NAME_NOT_RESOLVED/i.test(code)) [msg, kind] = ['Cannot find the exchange address (DNS). Check your internet or VPN', 'dns'];
  else if (/TUNNEL|PROXY/i.test(code)) [msg, kind] = ['Your proxy or VPN refused the connection to the exchange. Try switching VPN server or turning it off', 'proxy'];
  else if (/ECONNREFUSED|CONNECTION_REFUSED/i.test(code)) [msg, kind] = ['Connection refused (firewall or proxy is blocking it)', 'refused'];
  else if (/ETIMEDOUT|CONNECTION_TIMED_OUT|TIMED_OUT/i.test(code)) [msg, kind] = ['Connection timed out (slow network, or the site is blocked)', 'timeout'];
  else if (/ECONNRESET|CONNECTION_RESET|CONNECTION_CLOSED|EPIPE|SOCKET/i.test(code)) [msg, kind] = ['Connection was cut off (network, VPN or firewall)', 'reset'];
  else if (/CERT|SSL|TLS|UNABLE_TO_VERIFY|SELF_SIGNED/i.test(code)) [msg, kind] = ['Security certificate problem (antivirus or proxy is intercepting HTTPS)', 'cert'];
  else if (/INTERNET_DISCONNECTED|NETWORK_CHANGED|ENETUNREACH|EHOSTUNREACH/i.test(code)) [msg, kind] = ['No internet connection', 'offline'];
  else [msg, kind] = [(e && e.message) || 'Unknown network error', 'other'];
  const out = new Error(msg);
  out.userMessage = true; out.status = e && e.status; out.kind = (e && e.kind) || kind;
  return out;
}

// One request through one network route. The timer is a hard stop even if the route ignores the abort signal.
async function attempt(fetchFn, url, timeoutMs) {
  const ctl = new AbortController();
  let timer;
  const hardStop = new Promise((_, rej) => { timer = setTimeout(() => { ctl.abort(); const e = new Error('Timed out'); e.name = 'AbortError'; rej(e); }, timeoutMs); });
  const work = (async () => {
    const res = await fetchFn(url, { signal: ctl.signal, headers: { 'User-Agent': UA, Accept: 'application/json' } });
    if (!res.ok) {
      let body = '';
      try { body = (await res.text()).slice(0, 160); } catch { /* ignore */ }
      const err = new Error(`HTTP ${res.status}${res.status === 451 || res.status === 403 ? ' (blocked in your region or by your network)' : ''}${body ? ': ' + body : ''}`);
      err.status = res.status; err.userMessage = true; err.kind = 'http';
      throw err;
    }
    return res.json();
  })();
  work.catch(() => {});      // avoid an unhandled rejection if the hard stop wins
  try { return await Promise.race([work, hardStop]); }
  catch (e) { throw explain(e); }
  finally { clearTimeout(timer); }
}

async function once(url, timeoutMs) {
  let host = '';
  try { host = new URL(url).hostname; } catch { /* keep empty */ }
  const doh = dohFetcher();
  const canDoh = netOpts.secureDnsFallback && !!doh && !!host;
  const preferDoh = canDoh && (dohUntil.get(host) || 0) > Date.now();
  if (preferDoh) {
    try { const r = await attempt(doh, url, Math.min(timeoutMs, 15000)); routeOf[host] = 'secure-dns'; return r; }
    catch (e) { if (!DOH_TRIGGERS.includes(e.kind)) throw e; /* otherwise try the normal route below */ }
  }
  try { const r = await attempt(doFetch, url, timeoutMs); routeOf[host] = 'system'; dohUntil.delete(host); return r; }
  catch (e) {
    if (!canDoh || preferDoh || !DOH_TRIGGERS.includes(e.kind)) throw e;
    try { const r = await attempt(doh, url, Math.min(timeoutMs, 15000)); dohUntil.set(host, Date.now() + DOH_STICKY_MS); routeOf[host] = 'secure-dns'; return r; }
    catch (e2) {
      const err = new Error(`${e.message}. The secure DNS backup also failed: ${e2.message}`);
      err.userMessage = true; err.kind = e.kind; err.status = e.status;
      throw err;
    }
  }
}

async function getJson(url, timeoutMs = 25000) {
  const base = Object.keys(MIRRORS).find((b) => url.startsWith(b));
  if (!base) return once(url, timeoutMs);
  const all = [base, ...MIRRORS[base]];
  const first = preferred[base] && all.includes(preferred[base]) ? preferred[base] : base;
  const order = [first, ...all.filter((h) => h !== first)].slice(0, 2);     // at most two hosts per call, rotating on failure
  let lastErr;
  for (let i = 0; i < order.length; i++) {
    try {
      const out = await once(order[i] + url.slice(base.length), i === 0 ? timeoutMs : Math.min(timeoutMs, 15000));
      preferred[base] = order[i];
      return out;
    } catch (e) {
      lastErr = e;
      // A normal API answer such as 400/404/429 is not a connection problem: another host will not help.
      if (e.status && ![403, 451].includes(e.status) && e.status < 500) throw e;
    }
  }
  const idx = all.indexOf(order[order.length - 1]);        // next call starts from the following host
  preferred[base] = all[(idx + 1) % all.length];
  throw lastErr;
}

// Quick connection check used by the "Test connection" button.
async function diagnose() {
  const t = async (id, name, url) => {
    const t0 = Date.now();
    try { await getJson(url, 20000); const h = new URL(url).hostname; return { id, name, ok: true, ms: Date.now() - t0, route: routeOf[h] || null }; }
    catch (e) { return { id, name, ok: false, ms: Date.now() - t0, error: e.message }; }
  };
  const net = async () => {
    const t0 = Date.now();
    try {
      const res = await doFetch('https://www.cloudflare.com/cdn-cgi/trace', { headers: { 'User-Agent': UA } });
      await res.text();
      return { id: 'internet', name: 'General internet', ok: res.ok, ms: Date.now() - t0, error: res.ok ? undefined : 'HTTP ' + res.status };
    } catch (e) { return { id: 'internet', name: 'General internet', ok: false, ms: Date.now() - t0, error: explain(e).message }; }
  };
  return Promise.all([
    net(),
    t('binance', 'Binance', HOSTS.binance + '/fapi/v1/ping'),
    t('bybit', 'Bybit', HOSTS.bybit + '/v5/market/time'),
    t('okx', 'OKX', HOSTS.okx + '/api/v5/public/time'),
    t('bitget', 'Bitget', HOSTS.bitget + '/api/v2/public/time'),
    t('fng', 'Fear & Greed index', 'https://api.alternative.me/fng/?limit=1&format=json')
  ]);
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
  const j = await getJson('https://api.alternative.me/fng/?limit=1&format=json', 15000);
  const d = j && j.data && j.data[0];
  if (!d) throw new Error('No Fear & Greed data');
  return { value: n(d.value), label: d.value_classification, ts: n(d.timestamp) ? n(d.timestamp) * 1000 : Date.now() };
}

const ALL = { binance, bybit, okx, bitget };

module.exports = { ALL, fetchFearGreed, parseBinance, parseBybit, parseOkx, parseBitget, getJson, diagnose, explain, setNetworkOptions, HOSTS, MIRRORS, _preferred: preferred, _dohUntil: dohUntil };
