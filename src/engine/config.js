'use strict';
// Default settings. Anything the user changes is stored in the SQLite "settings" table,
// so it survives updates and reinstalls. New keys added here are merged in automatically.

const DEFAULTS = {
  theme: 'auto',                 // 'auto' | 'light' | 'dark'
  refreshSec: 15,                // how often live prices/volume are pulled
  slowRefreshSec: 60,            // how often per-coin extras (long/short, taker flow, OI) are pulled
  snapshotMinutes: 1,            // how often an aggregated snapshot is saved to SQLite
  sampleCoins: 12,               // top coins (by volume) used for long/short, taker, OI and funding
  exchanges: {
    binance: { enabled: true, weight: 1 },
    bybit:   { enabled: true, weight: 1 },
    okx:     { enabled: true, weight: 1 },
    bitget:  { enabled: true, weight: 1 }
  },
  sentimentWeights: { momentum: 0.35, taker: 0.25, longShort: 0.25, fearGreed: 0.15 },
  retention: {
    rawDays: 14,                 // 1-minute snapshots and exchange readings
    hourlyDays: 730,             // hourly roll-ups kept for long history
    coinDays: 30,                // per-coin volume rows
    alertDays: 180,
    signalDays: 0                // 0 = keep signal history forever
  },
  coinSnapshotMinutes: 15,       // how often per-coin volume rows are saved
  coinSnapshotTop: 100,          // how many coins are saved per coin snapshot
  stateCoins: 700,               // how many coins the live screens can show (Top 200/300/500/600/All)
  view: {                        // the quick-pick buttons; every list can be edited in Settings
    hours: [1, 2, 3, 4, 5, 6, 12],
    days: [1, 2, 3, 5, 7, 14, 30],
    coins: [40, 80, 150, 200, 300, 500, 600]
  },
  background: { enabled: true },      // Android: keep collecting with the screen off (foreground service)
  windowVolume: { enabled: true, depth: 150, refreshMin: 5 },   // real 1h-24h traded volume per coin (measured from hourly candles)
  alerts: {
    enabled: true,
    swingPoints: 12,             // score move within 15 min that raises an alert
    fundingExtreme: 0.0005,      // |avg funding| per 8h that raises an alert (0.05%)
    divergencePoints: 30,        // exchanges disagree by this many points
    cooldownMin: 30
  },
  signals: {
    enabled: true,
    bullishAbove: 62,
    bearishBelow: 38,
    cooldownMin: 60
  },
  autoBackup: { enabled: true, keep: 7 },
  minimizeToTray: true,
  network: { secureDnsFallback: true }   // ask Cloudflare/Google DNS when the provider cannot find an exchange
};

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }

function merge(base, over) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  if (!isObj(over)) return out;
  for (const k of Object.keys(over)) {
    if (isObj(base[k]) && isObj(over[k])) out[k] = merge(base[k], over[k]);
    else if (k in base) out[k] = over[k];   // ignore unknown keys
  }
  return out;
}

function sanitize(s) {
  const n = (v, lo, hi, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
  s.refreshSec = n(s.refreshSec, 5, 300, DEFAULTS.refreshSec);
  s.slowRefreshSec = n(s.slowRefreshSec, 30, 900, DEFAULTS.slowRefreshSec);
  s.snapshotMinutes = Math.round(n(s.snapshotMinutes, 1, 60, 1));
  s.sampleCoins = Math.round(n(s.sampleCoins, 5, 30, 12));
  s.coinSnapshotMinutes = Math.round(n(s.coinSnapshotMinutes, 1, 240, 15));
  s.coinSnapshotTop = Math.round(n(s.coinSnapshotTop, 10, 1000, 100));
  s.stateCoins = Math.round(n(s.stateCoins, 100, 1500, 700));
  const list = (a, lo, hi, d) => { const out = [...new Set((Array.isArray(a) ? a : []).map(Number).filter((x) => Number.isFinite(x) && x >= lo && x <= hi).map(Math.round))].sort((x, y) => x - y).slice(0, 14); return out.length ? out : d.slice(); };
  s.view.hours = list(s.view.hours, 1, 720, DEFAULTS.view.hours);
  s.view.days = list(s.view.days, 1, 365, DEFAULTS.view.days);
  s.view.coins = list(s.view.coins, 10, 2000, DEFAULTS.view.coins);
  s.background.enabled = s.background.enabled !== false;
  s.windowVolume.enabled = s.windowVolume.enabled !== false;
  s.windowVolume.depth = Math.round(n(s.windowVolume.depth, 20, 400, 150));
  s.windowVolume.refreshMin = Math.round(n(s.windowVolume.refreshMin, 2, 60, 5));
  for (const k of Object.keys(s.retention)) s.retention[k] = Math.round(n(s.retention[k], 0, 3650, DEFAULTS.retention[k]));
  if (s.retention.rawDays < 2) s.retention.rawDays = 2;
  for (const id of Object.keys(s.exchanges)) s.exchanges[id].weight = n(s.exchanges[id].weight, 0, 10, 1);
  for (const k of Object.keys(s.sentimentWeights)) s.sentimentWeights[k] = n(s.sentimentWeights[k], 0, 1, DEFAULTS.sentimentWeights[k]);
  s.network.secureDnsFallback = s.network.secureDnsFallback !== false;
  if (!['auto', 'light', 'dark'].includes(s.theme)) s.theme = 'auto';
  return s;
}

module.exports = { DEFAULTS, merge, sanitize };
