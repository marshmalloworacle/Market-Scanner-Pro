'use strict';
// The app's API, shared by the PC app (server.js, over HTTP) and the Android app (called directly inside the phone).
// One place for every screen's data, so a change here reaches both.
//   ctx = { db, scanner, hooks, push(event, data), ops? }   (ctx.db may be swapped after a restore)
// Platform-specific file work (backups, exports, restore) is in "ops"; the defaults below are for the PC.

const path = require('path');
const { HOUR, DAY } = require('./db');
const exchanges = require('./exchanges');
const coinDetail = require('./coin');
const coinCache = new Map();   // 'BTC|1h' -> { at, data }

const RANGES = { '1h': [HOUR, 60e3], '24h': [DAY, 5 * 60e3], '7d': [7 * DAY, 30 * 60e3], '30d': [30 * DAY, 2 * HOUR], '90d': [90 * DAY, 6 * HOUR] };
// Any range the user types: "90m", "3h", "5d". Presets keep their tuned bucket sizes; custom ones get a sensible one.
const NICE = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440].map((m) => m * 60e3);
function parseRange(text) {
  if (text === '1d') return RANGES['24h'];
  if (RANGES[text]) return RANGES[text];
  const m = /^(\d+(?:\.\d+)?)([mhd])$/.exec(String(text || ''));
  if (!m) return RANGES['24h'];
  const span = Math.min(365 * DAY, Math.max(10 * 60e3, Number(m[1]) * { m: 60e3, h: HOUR, d: DAY }[m[2]]));
  const want = span / 240;
  return [span, NICE.find((b) => b >= want) || NICE[NICE.length - 1]];
}
const ALL_EXPORTS = ['snapshots', 'hourly', 'exchanges', 'volume', 'alerts', 'signals'];

const pcOps = {
  async info(ctx) { return ctx.db.info(); },
  async backup(ctx) { return ctx.db.manualBackup(); },
  async restore(ctx, body) {
    const { db, scanner } = ctx;
    let src = body.file;
    if (body.name) {
      const hit = db.listBackups().find((b) => b.name === path.basename(String(body.name)));
      if (!hit) throw new Error('Backup not found');
      src = hit.file;
    }
    if (!src) throw new Error('Choose a backup to restore');
    scanner.stop();
    let out;
    try { out = db.restoreFrom(src); } finally { scanner.applySettings(db.getSettings()); scanner.state = null; scanner.start(); }
    return out;
  },
  async exportCsv(ctx, kinds, since) {
    const { db } = ctx;
    const stamp = new Date().toISOString().slice(0, 10);
    const files = kinds.map((k) => db.exportCsv(k, path.join(db.exportDir, `market-scanner-${k}-${stamp}.csv`), since));
    return { files, folder: db.exportDir };
  }
};

function createApi(ctx) {
  const ops = { ...pcOps, ...(ctx.ops || {}) };
  return async function handle(method, p, qs, body) {
    const { db, scanner } = ctx;
    const ok = (b) => ({ status: 200, body: b });
    const range = parseRange(qs.get('range'));

    if (p === '/api/diagnose') return ok({ ts: Date.now(), results: await exchanges.diagnose() });
    if (p === '/api/coin') {
      const key = String(qs.get('symbol') || '').toUpperCase() + '|' + (qs.get('interval') || '1h');
      const hit = coinCache.get(key);
      if (hit && Date.now() - hit.at < 25e3) return ok(hit.data);
      const data = await coinDetail.getCoinDetail(scanner.venues || {}, qs.get('symbol'), qs.get('interval') || '1h');
      coinCache.set(key, { at: Date.now(), data });
      if (coinCache.size > 40) coinCache.delete(coinCache.keys().next().value);
      return ok(data);
    }
    if (p === '/api/state') return ok(scanner.state || { ready: false, venues: [], message: 'Connecting to the exchanges…' });
    if (p === '/api/history') return ok({ range: qs.get('range') || '24h', rows: db.history(range[0], range[1]) });
    if (p === '/api/exchange-history') return ok({ rows: db.exchangeHistory(range[0], range[1]) });
    if (p === '/api/hot') return ok({ rows: db.hotCoins(range[0], Math.min(1000, Number(qs.get('limit')) || 20)) });
    if (p === '/api/alerts') return ok({ rows: db.alerts(150), unacked: db.unackedAlerts() });
    if (p === '/api/alerts/ack' && method === 'POST') { db.ackAlerts(); return ok({ ok: true }); }
    if (p === '/api/signals') return ok({ rows: db.signals(300), stats: db.signalStats() });
    if (p === '/api/settings' && method === 'GET') return ok(db.getSettings());
    if (p === '/api/settings' && method === 'POST') {
      const next = db.saveSettings(body);
      scanner.applySettings(next);
      if (ctx.hooks && ctx.hooks.onSettings) ctx.hooks.onSettings(next);
      return ok(next);
    }
    if (p === '/api/db/info') return ok(await ops.info(ctx));
    if (p === '/api/db/backup' && method === 'POST') return ok(await ops.backup(ctx));
    if (p === '/api/db/maintain' && method === 'POST') return ok(db.maintain());
    if (p === '/api/db/compact' && method === 'POST') return ok(db.compact());
    if (p === '/api/db/restore' && method === 'POST') {
      const out = await ops.restore(ctx, body || {});
      ctx.push('refresh', {});
      return ok(out);
    }
    if (p === '/api/export' && method === 'POST') {
      const kinds = body.kind === 'all' ? ALL_EXPORTS : [body.kind];
      const since = body.days ? Date.now() - Number(body.days) * DAY : 0;
      return ok(await ops.exportCsv(ctx, kinds, since));
    }
    return { status: 404, body: { error: 'Not found' } };
  };
}

module.exports = { createApi, parseRange, RANGES, ALL_EXPORTS };
