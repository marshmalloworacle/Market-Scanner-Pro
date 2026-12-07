'use strict';
// The scanner: polls every enabled exchange, builds the aggregate reading, raises alerts and signals,
// and saves snapshots to SQLite. Keeps working (and keeps the last good numbers) when an exchange drops.

const { EventEmitter } = require('events');
const { ALL, fetchFearGreed, setNetworkOptions } = require('./exchanges');
const S = require('./sentiment');
const { MIN, HOUR } = require('./db');
const windowvol = require('./windowvol');

const STALE_MS = 3 * MIN;       // a reading older than this is excluded from the aggregate
const BTC = 'BTC', ETH = 'ETH';

class Scanner extends EventEmitter {
  constructor(db, { demo = false, log = () => {} } = {}) {
    super();
    this.db = db;
    this.demo = demo;
    this.log = log;
    this.settings = db.getSettings();
    setNetworkOptions(this.settings.network);
    this.venues = {};          // id -> state
    for (const id of Object.keys(ALL)) {
      this.venues[id] = { id, name: ALL[id].name, status: 'idle', coins: [], slow: {}, lastOk: 0, lastSlowOk: 0, lastError: null, latencyMs: null, errors: 0 };
    }
    this.fng = null;
    this.fngAt = 0;
    this.state = null;         // latest aggregate payload for the UI
    this.timers = [];
    this.lastSnapshotBucket = 0;
    this.lastCoinSnapshot = 0;
    this.lastMaintenance = 0;
    this.lastScore = null;
    this.scoreTrail = [];      // [{ts, score}] last ~20 min for swing detection
    this.alertCool = {};
    this.running = false;
    this.demoTick = 0;
    this.winVol = null; this.winVolAt = 0; this.winVolError = null; this.winVolBusy = false;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this._loopFast();
    this._loopSlow();
    this.timers.push(setInterval(() => this._housekeeping().catch((e) => this.log('housekeeping', e.message)), 5 * MIN));
    setTimeout(() => this._housekeeping().catch(() => {}), 20 * 1000);
    this.backfillFromBtc().catch((e) => this.log('backfill', e.message));
  }

  stop() { this.running = false; this.timers.forEach((t) => { clearInterval(t); clearTimeout(t); }); this.timers = []; }

  applySettings(next) {
    this.settings = next;
    setNetworkOptions(next.network);
    this.state = null;
    this._publish();
  }

  // ---- polling loops ---------------------------------------------------------
  _loopFast() {
    if (!this.running) return;
    this.pollFast().catch((e) => this.log('fast', e.message)).finally(() => {
      if (!this.running) return;
      this.timers.push(setTimeout(() => this._loopFast(), this.settings.refreshSec * 1000));
    });
  }
  _loopSlow() {
    if (!this.running) return;
    this.pollSlow().catch((e) => this.log('slow', e.message)).finally(() => {
      if (!this.running) return;
      this.timers.push(setTimeout(() => this._loopSlow(), this.settings.slowRefreshSec * 1000));
    });
  }

  async pollFast() {
    const s = this.settings;
    if (this.demo) { this._demoFast(); return; }
    const ids = Object.keys(ALL).filter((id) => s.exchanges[id] && s.exchanges[id].enabled);
    await Promise.all(ids.map(async (id) => {
      const v = this.venues[id];
      const t0 = Date.now();
      try {
        const coins = await ALL[id].fast();
        if (!coins.length) throw new Error('Empty response');
        v.coins = coins; v.lastOk = Date.now(); v.latencyMs = Date.now() - t0; v.status = 'ok'; v.lastError = null;
      } catch (e) {
        v.errors++; v.lastError = e.message; v.status = v.coins.length ? 'stale' : 'down';
      }
    }));
    for (const id of Object.keys(ALL)) if (!ids.includes(id)) this.venues[id].status = 'off';
    if (!this.fng || Date.now() - this.fngAt > 30 * MIN) {
      try { this.fng = await fetchFearGreed(); this.fngAt = Date.now(); } catch (e) { this.log('fng', e.message); }
    }
    this._publish();
  }

  async pollSlow() {
    const s = this.settings;
    this._refreshWindowVol();
    if (this.demo) return;
    const ids = Object.keys(ALL).filter((id) => s.exchanges[id] && s.exchanges[id].enabled);
    await Promise.all(ids.map(async (id) => {
      const v = this.venues[id];
      if (!v.coins.length) return;
      try { v.slow = await ALL[id].slow(v.coins, s.sampleCoins); v.lastSlowOk = Date.now(); }
      catch (e) { v.slowError = e.message; }
    }));
    this._publish();
  }

  // ---- hourly-window volume (1h..24h per coin) ----------------------------------------------
  async _refreshWindowVol() {
    const s = this.settings.windowVolume;
    if (!s.enabled || this.winVolBusy || !this._latestMerged || !this._latestMerged.length) return;
    if (this.winVol && Date.now() - this.winVolAt < s.refreshMin * MIN && this.winVol.depth >= Math.min(s.depth, this._latestMerged.length)) return;
    this.winVolBusy = true;
    try {
      this.winVol = this.demo ? windowvol.demo(this._latestMerged, s.depth, this.demoTick) : await windowvol.measure(this.venues, this._latestMerged, s.depth, { log: this.log });
      this.winVolAt = Date.now(); this.winVolError = null;
    } catch (e) { this.winVolError = e.message; this.winVolAt = Date.now() - (s.refreshMin - 1) * MIN; }
    finally { this.winVolBusy = false; }
  }

  // ---- aggregate ----------------------------------------------------------------------
  _publish() {
    const s = this.settings;
    const now = Date.now();
    const readings = [];
    const venueCards = [];

    for (const id of Object.keys(ALL)) {
      const v = this.venues[id];
      const cfg = s.exchanges[id] || { enabled: false, weight: 1 };
      const fresh = cfg.enabled && v.coins.length && now - v.lastOk <= STALE_MS;
      if (cfg.enabled && v.coins.length) {
        const m = S.exchangeMetrics(v.coins, now - v.lastSlowOk < 10 * MIN ? v.slow : {}, s.sampleCoins);
        const score = S.composite({ ...m.components, fearGreed: null }, s.sentimentWeights);
        const card = {
          id, name: v.name, status: fresh ? 'ok' : 'stale', score, label: S.labelFor(score),
          volumeUsd: m.volumeUsd, oiUsd: m.oiUsd, funding: m.funding, longPct: m.longPct, takerBuy: m.takerBuy,
          coinsUp: m.coinsUp, coinsTotal: m.coinsTotal, latencyMs: v.latencyMs, lastOk: v.lastOk, error: v.lastError, weight: cfg.weight
        };
        venueCards.push(card);
        if (fresh && cfg.weight > 0) readings.push({ ...card, weight: cfg.weight, components: m.components });
      } else {
        venueCards.push({ id, name: v.name, status: cfg.enabled ? (v.lastError ? 'down' : 'connecting') : 'off', error: v.lastError, weight: cfg.weight, lastOk: v.lastOk });
      }
    }

    if (!readings.length) {
      this.state = { ts: now, ready: false, venues: venueCards, live: false, demo: this.demo, message: this._offlineMessage(venueCards) };
      this.emit('state', this.state);
      return;
    }

    const agg = S.aggregate(readings, s.sentimentWeights, this.fng ? this.fng.value : null);
    const merged = S.mergeCoins(this.venues_fresh().map((v) => ({ id: v.id, coins: v.coins })));
    const btc = merged.find((c) => c.symbol === BTC), eth = merged.find((c) => c.symbol === ETH);
    const totalVol = readings.reduce((a, r) => a + (r.volumeUsd || 0), 0);
    const oi = readings.reduce((a, r) => a + (r.oiUsd || 0), 0) || null;
    const fundingW = readings.filter((r) => r.funding != null);
    const funding = fundingW.length ? fundingW.reduce((a, r) => a + r.funding * r.volumeUsd, 0) / fundingW.reduce((a, r) => a + r.volumeUsd, 0) : null;
    const up = merged.filter((c) => c.changePct != null && c.changePct > 0).length;
    const total = merged.filter((c) => c.changePct != null).length;
    const bullPct = total ? (up / total) * 100 : null;

    const spread = readings.length > 1 ? Math.max(...readings.map((r) => r.score)) - Math.min(...readings.map((r) => r.score)) : 0;

    this.state = {
      ts: now, ready: true, live: true, demo: this.demo,
      score: agg.score, label: agg.label, components: agg.components,
      volumeUsd: totalVol, oiUsd: oi, funding, fng: this.fng ? this.fng.value : null, fngLabel: this.fng ? this.fng.label : null,
      btc: btc ? btc.price : null, eth: eth ? eth.price : null, btcChange: btc ? btc.changePct : null, ethChange: eth ? eth.changePct : null,
      coinsUp: up, coinsTotal: total, bullPct, spread,
      venues: venueCards,
      coins: merged.slice(0, s.stateCoins).map((c) => ({ symbol: c.symbol, volumeUsd: c.volumeUsd, changePct: c.changePct, price: c.price, funding: c.funding, oiUsd: c.oiUsd, venues: c.venues })),
      totalCoins: merged.length,
      windowVol: this.winVol, windowVolError: this.winVolError,
      unacked: this.db.unackedAlerts()
    };
    this._latestMerged = merged;
    this._latestReadings = readings;
    this._latestVenueCards = venueCards;
    this._afterPublish(now);
    this.emit('state', this.state);
    this._refreshWindowVol();
  }

  venues_fresh() {
    const now = Date.now();
    return Object.values(this.venues).filter((v) => this.settings.exchanges[v.id].enabled && v.coins.length && now - v.lastOk <= STALE_MS);
  }

  _offlineMessage(cards) {
    const anyDown = cards.some((c) => c.status === 'down');
    return anyDown
      ? 'Cannot reach the exchanges right now. Check your internet connection, VPN or firewall. Saved history is still available and the scanner keeps retrying.'
      : 'Connecting to the exchanges…';
  }

  _afterPublish(now) {
    const st = this.state;
    // trail for swing detection
    this.scoreTrail.push({ ts: now, score: st.score });
    this.scoreTrail = this.scoreTrail.filter((p) => now - p.ts <= 20 * MIN);

    // snapshot to SQLite on a fixed bucket (default each minute)
    const every = Math.max(1, this.settings.snapshotMinutes) * MIN;
    const bucket = Math.floor(now / every) * every;
    if (bucket > this.lastSnapshotBucket) {
      this.lastSnapshotBucket = bucket;
      const writeCoins = bucket - this.lastCoinSnapshot >= this.settings.coinSnapshotMinutes * MIN;
      if (writeCoins) this.lastCoinSnapshot = bucket;
      try {
        this.db.saveSnapshot(bucket, {
          score: st.score, label: st.label.key, bullPct: st.bullPct, volumeUsd: st.volumeUsd, oiUsd: st.oiUsd, funding: st.funding,
          fng: st.fng, btc: st.btc, eth: st.eth, coinsUp: st.coinsUp, coinsTotal: st.coinsTotal, components: st.components
        }, this._latestVenueCards.filter((c) => c.status === 'ok').map((c) => ({ ...c, latencyMs: c.latencyMs })),
        writeCoins ? this._latestMerged.slice(0, this.settings.coinSnapshotTop) : null);
        this.emit('saved', { ts: bucket });
      } catch (e) { this.log('save', e.message); }
      this._evaluateAlerts(now, st);
      this._evaluateSignals(now, st);
      this._scoreSignals(now);
    }
  }

  // ---- alerts ----------------------------------------------------------------------------
  _cool(type, now) {
    const c = this.settings.alerts.cooldownMin * MIN;
    if (this.alertCool[type] && now - this.alertCool[type] < c) return false;
    this.alertCool[type] = now; return true;
  }
  _alert(now, type, severity, title, detail) {
    const id = this.db.insertAlert({ ts: now, type, severity, title, detail });
    const a = { id, ts: now, type, severity, title, detail, acked: 0 };
    this.emit('alert', a);
  }

  _evaluateAlerts(now, st) {
    const a = this.settings.alerts;
    if (!a.enabled) return;
    const old = this.scoreTrail[0];
    if (old && now - old.ts >= 8 * MIN) {
      const d = st.score - old.score;
      if (Math.abs(d) >= a.swingPoints && this._cool('swing' + Math.sign(d), now)) {
        this._alert(now, 'swing', 'warn', d > 0 ? 'Sentiment is turning bullish fast' : 'Sentiment is turning bearish fast',
          `The meter moved ${d > 0 ? '+' : ''}${d.toFixed(0)} points in ${Math.round((now - old.ts) / MIN)} minutes (now ${st.score.toFixed(0)}).`);
      }
    }
    if (st.funding != null && Math.abs(st.funding) >= a.fundingExtreme && this._cool('funding' + Math.sign(st.funding), now)) {
      this._alert(now, 'funding', 'warn', st.funding > 0 ? 'Longs are crowded' : 'Shorts are crowded',
        `Average funding is ${(st.funding * 100).toFixed(3)}% per 8 hours. ${st.funding > 0 ? 'Long' : 'Short'} traders are paying a premium, which often comes before a sharp reversal.`);
    }
    if (st.spread >= a.divergencePoints && this._cool('divergence', now)) {
      this._alert(now, 'divergence', 'info', 'Exchanges disagree',
        `Exchange readings are ${st.spread.toFixed(0)} points apart. Check the Exchanges page before trusting the aggregate.`);
    }
    for (const c of this._latestVenueCards) {
      const v = this.venues[c.id];
      if (this.settings.exchanges[c.id].enabled && c.status !== 'ok' && v.coins.length && this._cool('venue-' + c.id, now)) {
        this._alert(now, 'connection', 'warn', `${c.name} data is delayed`, `${c.name} has not answered for a while${v.lastError ? ' (' + v.lastError + ')' : ''}. It is left out of the aggregate until it recovers.`);
      }
    }
  }

  // ---- signals + performance tracking ---------------------------------------------------------
  _evaluateSignals(now, st) {
    const g = this.settings.signals;
    if (!g.enabled || st.btc == null) return;
    const dir = st.score >= g.bullishAbove ? 'BULLISH' : st.score <= g.bearishBelow ? 'BEARISH' : null;
    if (!dir) return;
    const last = this.db.lastSignal();
    if (last && last.direction === dir && now - last.ts < g.cooldownMin * MIN) return;
    if (last && last.direction !== dir && now - last.ts < 10 * MIN) return;
    const id = this.db.insertSignal({ ts: now, direction: dir, score: st.score, price: st.btc });
    this.emit('signal', { id, ts: now, direction: dir, score: st.score, price: st.btc });
    this._alert(now, 'signal', dir === 'BULLISH' ? 'good' : 'bad', `${dir === 'BULLISH' ? 'Bullish' : 'Bearish'} signal`,
      `Sentiment reached ${st.score.toFixed(0)} with Bitcoin at ${fmtPrice(st.btc)}. Its result is tracked after 1 and 4 hours on the Signals page.`);
  }

  _scoreSignals(now) {
    for (const sig of this.db.openSignals()) {
      const f = { ret1h: sig.ret_1h, ret4h: sig.ret_4h, hit1h: sig.hit_1h == null ? null : !!sig.hit_1h, hit4h: sig.hit_4h == null ? null : !!sig.hit_4h, status: sig.status };
      const sign = sig.direction === 'BULLISH' ? 1 : -1;
      let changed = false;
      if (f.ret1h == null && now - sig.ts >= HOUR) {
        const p = this.db.priceNear(sig.ts + HOUR);
        if (p) { f.ret1h = ((p.p - sig.price) / sig.price) * 100; f.hit1h = f.ret1h * sign > 0; f.status = 'part'; changed = true; }
      }
      if (f.ret4h == null && now - sig.ts >= 4 * HOUR) {
        const p = this.db.priceNear(sig.ts + 4 * HOUR);
        if (p) { f.ret4h = ((p.p - sig.price) / sig.price) * 100; f.hit4h = f.ret4h * sign > 0; f.status = 'done'; changed = true; }
        else if (now - sig.ts > 6 * HOUR) { f.status = 'done'; changed = true; }   // no price data (app was closed)
      }
      if (changed) this.db.updateSignal(sig.id, f);
    }
  }

  // ---- housekeeping ---------------------------------------------------------------------------
  async _housekeeping() {
    const now = Date.now();
    if (now - this.lastMaintenance < 55 * MIN) return;
    this.lastMaintenance = now;
    const r = this.db.maintain(now);
    if (this.settings.autoBackup.enabled) this.db.autoBackup(this.settings.autoBackup.keep);
    this.emit('maintenance', r);
  }

  // ---- 7-day history backfill (so charts are useful on day one) ----------------------------------
  async backfillFromBtc() {
    if (this.demo) return;
    const need = Date.now() - 7 * 24 * HOUR;
    const latest = this.db.stmt('SELECT min(ts) a FROM snapshots').get().a;
    if (latest && latest <= need + 6 * HOUR) return;
    const { getJson, HOSTS } = require('./exchanges');
    let candles;
    try {
      candles = await getJson(`${HOSTS.binance}/fapi/v1/klines?symbol=BTCUSDT&interval=1h&limit=168`, 12000);
    } catch {
      try {
        const j = await getJson(`${HOSTS.bybit}/v5/market/kline?category=linear&symbol=BTCUSDT&interval=60&limit=168`, 12000);
        candles = ((j.result && j.result.list) || []).map((r) => [Number(r[0]), r[1], r[2], r[3], r[4], r[5], 0, r[6]]).reverse();
      } catch (e) { this.log('backfill', e.message); return; }
    }
    const rows = [];
    for (let i = 14; i < candles.length; i++) {   // score from the 12-hour trend of the market's biggest coin
      const close = Number(candles[i][4]);
      const ref = Number(candles[i - 12][4]);
      if (!close || !ref) continue;
      const chg = ((close - ref) / ref) * 100;
      const sc = 50 + 50 * Math.tanh(chg / 4) * 0.7;
      rows.push({ ts: Number(candles[i][0]) + HOUR, score: sc, btc: close, comp: { momentum: Math.tanh(chg / 4) } });
    }
    const cut = this.db.stmt('SELECT min(ts) a FROM snapshots WHERE src = 0').get().a || Date.now();
    this.db.saveBackfill(rows.filter((r) => r.ts < cut));
    this.emit('backfilled', { rows: rows.length });
  }

  // ---- demo mode (no internet needed: used for first-look and tests) ----------------------------------
  _demoFast() {
    const now = Date.now();
    this.demoTick++;
    const symbols = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'ADA', 'AVAX', 'LINK', 'SUI', 'LTC', 'TON', 'PEPE', 'WIF', 'ARB', 'OP', 'APT', 'NEAR', 'INJ', 'TIA'];
    const base = { BTC: 98000, ETH: 3600, SOL: 220, XRP: 2.4, DOGE: 0.38, BNB: 640, ADA: 1.0, AVAX: 42, LINK: 24, SUI: 4.5, LTC: 110, TON: 6, PEPE: 0.00002, WIF: 2.5, ARB: 1.1, OP: 2.2, APT: 9, NEAR: 6, INJ: 25, TIA: 6 };
    const wave = Math.sin(this.demoTick / 18) * 1.6 + Math.sin(this.demoTick / 5) * 0.4;
    let k = 0;
    for (const id of Object.keys(ALL)) {
      const v = this.venues[id];
      if (!this.settings.exchanges[id].enabled) { v.status = 'off'; continue; }
      const sc = id === 'binance' ? 1 : id === 'bybit' ? 0.7 : id === 'okx' ? 0.45 : 0.3;
      const extra = Array.from({ length: 640 }, (_, j) => 'C' + String(j + 1).padStart(3, '0'));
      v.coins = symbols.concat(extra).map((s, i) => {
        if (!base[s]) base[s] = 0.5 + (i % 17);
        const vol = (5e9 / Math.pow(i + 1.5, i < 20 ? 1 : 1.35)) * sc * (1 + 0.1 * Math.sin(this.demoTick / 7 + i));
        const chg = wave * (1 + (i % 4) * 0.25) + ((i * 37 + k * 11) % 9 - 4) * 0.6 + (i % 3 === 0 ? 0.8 : -0.4);
        return { symbol: s, venueSymbol: s + 'USDT', price: base[s] * (1 + chg / 100), changePct: chg, volumeUsd: vol, funding: 0.0001 + wave * 0.00004, oiUsd: vol * 0.6 };
      });
      v.slow = {};
      for (const c of v.coins) v.slow[c.symbol] = { symbol: c.symbol, longPct: 50 + wave * 3 + (k - 1.5), takerBuy: 0.5 + wave * 0.01 };
      v.lastOk = now; v.lastSlowOk = now; v.status = 'ok'; v.latencyMs = 80 + k * 40; k++;
    }
    this.fng = { value: Math.round(50 + wave * 8), label: 'Demo' }; this.fngAt = now;
    this._publish();
  }
}

function fmtPrice(p) { return p >= 1000 ? '$' + Math.round(p).toLocaleString('en-US') : '$' + p.toFixed(2); }

module.exports = { Scanner, STALE_MS };
