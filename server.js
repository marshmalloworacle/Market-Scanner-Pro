'use strict';
// Local server: serves the dashboard and a small JSON/SSE API on 127.0.0.1 only.
// Used by the Electron app, and runnable on its own (`npm run web`, or `npm run demo` for offline demo data).

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ScannerDB, HOUR, DAY } = require('./src/engine/db');
const { Scanner } = require('./src/engine/scanner');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const RANGES = { '1h': [HOUR, 60e3], '24h': [DAY, 5 * 60e3], '7d': [7 * DAY, 30 * 60e3], '30d': [30 * DAY, 2 * HOUR], '90d': [90 * DAY, 6 * HOUR] };

function defaultDataDir() {
  if (process.env.MSP_DATA_DIR) return process.env.MSP_DATA_DIR;
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Market Scanner Pro');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Market Scanner Pro');
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'market-scanner-pro');
}

function createApp({ dataDir = defaultDataDir(), demo = false, port = 0, log = () => {}, hooks = {} } = {}) {
  const db = new ScannerDB(dataDir);
  const scanner = new Scanner(db, { demo, log });
  const clients = new Set();
  const root = path.join(__dirname, 'renderer');

  const send = (res, code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e6) { reject(new Error('Too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { reject(new Error('Bad JSON')); } });
  });
  const push = (event, data) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of clients) { try { c.write(msg); } catch { clients.delete(c); } }
  };
  scanner.on('state', (s) => push('state', s));
  scanner.on('alert', (a) => { push('alert', a); if (hooks.onAlert) hooks.onAlert(a); });
  scanner.on('signal', (s) => push('signal', s));
  scanner.on('backfilled', () => push('refresh', {}));

  async function api(req, res, url) {
    const p = url.pathname;
    const qs = url.searchParams;
    const range = RANGES[qs.get('range')] || RANGES['24h'];

    if (p === '/api/diagnose') return send(res, 200, { ts: Date.now(), results: await require('./src/engine/exchanges').diagnose() });
    if (p === '/api/state') return send(res, 200, scanner.state || { ready: false, venues: [], message: 'Connecting to the exchanges…' });
    if (p === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 3000\n\n');
      if (scanner.state) res.write(`event: state\ndata: ${JSON.stringify(scanner.state)}\n\n`);
      clients.add(res);
      const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch { /* closed */ } }, 20000);
      req.on('close', () => { clearInterval(hb); clients.delete(res); });
      return;
    }
    if (p === '/api/history') return send(res, 200, { range: qs.get('range') || '24h', rows: db.history(range[0], range[1]) });
    if (p === '/api/exchange-history') return send(res, 200, { rows: db.exchangeHistory(range[0], range[1]) });
    if (p === '/api/hot') return send(res, 200, { rows: db.hotCoins(range[0], Math.min(60, Number(qs.get('limit')) || 20)) });
    if (p === '/api/alerts') return send(res, 200, { rows: db.alerts(150), unacked: db.unackedAlerts() });
    if (p === '/api/alerts/ack' && req.method === 'POST') { db.ackAlerts(); return send(res, 200, { ok: true }); }
    if (p === '/api/signals') return send(res, 200, { rows: db.signals(300), stats: db.signalStats() });
    if (p === '/api/settings' && req.method === 'GET') return send(res, 200, db.getSettings());
    if (p === '/api/settings' && req.method === 'POST') {
      const next = db.saveSettings(await readBody(req));
      scanner.applySettings(next);
      if (hooks.onSettings) hooks.onSettings(next);
      return send(res, 200, next);
    }
    if (p === '/api/db/info') return send(res, 200, db.info());
    if (p === '/api/db/backup' && req.method === 'POST') return send(res, 200, db.manualBackup());
    if (p === '/api/db/maintain' && req.method === 'POST') return send(res, 200, db.maintain());
    if (p === '/api/db/compact' && req.method === 'POST') return send(res, 200, db.compact());
    if (p === '/api/db/restore' && req.method === 'POST') {
      const body = await readBody(req);
      let src = body.file;
      if (body.name) {
        const hit = db.listBackups().find((b) => b.name === path.basename(String(body.name)));
        if (!hit) throw new Error('Backup not found');
        src = hit.file;
      }
      if (!src) throw new Error('Choose a backup to restore');
      scanner.stop();
      let out;
      try { out = db.restoreFrom(src); } finally { scanner.settings = db.getSettings(); scanner.state = null; scanner.start(); }
      push('refresh', {});
      return send(res, 200, out);
    }
    if (p === '/api/export' && req.method === 'POST') {
      const body = await readBody(req);
      const kinds = body.kind === 'all' ? ['snapshots', 'hourly', 'exchanges', 'volume', 'alerts', 'signals'] : [body.kind];
      const since = body.days ? Date.now() - Number(body.days) * DAY : 0;
      const stamp = new Date().toISOString().slice(0, 10);
      const files = kinds.map((k) => db.exportCsv(k, path.join(db.exportDir, `market-scanner-${k}-${stamp}.csv`), since));
      return send(res, 200, { files, folder: db.exportDir });
    }
    return send(res, 404, { error: 'Not found' });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      let rel = decodeURIComponent(url.pathname);
      if (rel === '/') rel = '/index.html';
      const file = path.normalize(path.join(root, rel));
      if (!file.startsWith(root)) return send(res, 403, 'Forbidden', 'text/plain');
      fs.readFile(file, (err, buf) => {
        if (err) return send(res, 404, 'Not found', 'text/plain');
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        res.end(buf);
      });
    } catch (e) {
      log('api', e.message);
      if (!res.headersSent) send(res, 400, { error: e.message }); else res.end();
    }
  });

  const listen = () => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { scanner.start(); resolve(server.address().port); });
  });
  const close = () => new Promise((resolve) => {
    scanner.stop();
    for (const c of clients) { try { c.end(); } catch { /* ignore */ } }
    server.close(() => { db.close(); resolve(); });
    setTimeout(() => { db.close(); resolve(); }, 1500).unref();
  });

  return { db, scanner, server, listen, close, dataDir };
}

module.exports = { createApp, defaultDataDir };

if (require.main === module) {
  const demo = process.argv.includes('--demo');
  const port = Number(process.env.PORT) || 4780;
  const app = createApp({ demo, port, log: (...a) => console.log('[scanner]', ...a) });
  app.listen().then((p) => {
    console.log(`Market Scanner Pro ${demo ? '(demo data) ' : ''}running at http://127.0.0.1:${p}`);
    console.log(`Data folder: ${app.dataDir}`);
  }).catch((e) => { console.error(e.message); process.exit(1); });
  const bye = () => app.close().then(() => process.exit(0));
  process.on('SIGINT', bye); process.on('SIGTERM', bye);
}
