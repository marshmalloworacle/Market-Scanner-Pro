'use strict';
// Local server: serves the dashboard and a small JSON/SSE API on 127.0.0.1 only.
// Used by the Electron app, and runnable on its own (`npm run web`, or `npm run demo` for offline demo data).

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ScannerDB } = require('./src/engine/db');
const { createApi } = require('./src/engine/api');
const { Scanner } = require('./src/engine/scanner');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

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

  const ctx = { db, scanner, hooks, push };
  const handle = createApi(ctx);

  async function api(req, res, url) {
    const p = url.pathname;
    if (p === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 3000\n\n');
      if (scanner.state) res.write(`event: state\ndata: ${JSON.stringify(scanner.state)}\n\n`);
      clients.add(res);
      const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch { /* closed */ } }, 20000);
      req.on('close', () => { clearInterval(hb); clients.delete(res); });
      return;
    }
    const body = req.method === 'POST' ? await readBody(req) : {};
    const r = await handle(req.method, p, url.searchParams, body);
    return send(res, r.status, r.body);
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
