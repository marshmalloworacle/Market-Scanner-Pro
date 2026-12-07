// Market Scanner Pro on Android. The same scanner engine and API that run on the PC run here inside the phone:
// exchange data comes in through the phone's native network stack, history is a real SQLite database
// (sql.js) saved to the phone's storage, and the screens talk to the engine in-process instead of over HTTP.
import { CapacitorHttp, Capacitor, registerPlugin } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { LocalNotifications } from '@capacitor/local-notifications';
import { App } from '@capacitor/app';
import initSqlJs from 'sql.js/dist/sql-wasm.js';
import wasmBytes from 'sql.js/dist/sql-wasm.wasm';
import { kv } from './idb.js';

const { ScannerDB, LATEST } = require('../../src/engine/db');
const { Scanner } = require('../../src/engine/scanner');
const { createApi } = require('../../src/engine/api');
const { DAY } = require('../../src/engine/db');

const KeepAlive = registerPlugin('KeepAlive');
window.MSP_ANDROID = true;
document.documentElement.classList.add('android');
const origFetch = window.fetch.bind(window);
const params = new URLSearchParams(location.search);
const log = (...a) => { try { console.log('[scanner]', ...a); } catch { /* ignore */ } };

const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const fromB64 = (t) => { const s = atob(t); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };

// ---- the phone's own network stack (native HTTP: no browser CORS limits, honours Android's DNS / Private DNS) ----
globalThis.MSP_FETCH = async (url, opts = {}) => {
  const r = await CapacitorHttp.get({ url, headers: opts.headers || {}, connectTimeout: 15000, readTimeout: 20000, responseType: 'text' });
  const text = typeof r.data === 'string' ? r.data : JSON.stringify(r.data);
  return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => text, json: async () => JSON.parse(text) };
};

// ---- screens talk to the engine through these two stand-ins for fetch('/api/…') and EventSource ----
const streams = new Set();
let resolveReady; const ready = new Promise((r) => { resolveReady = r; });
let handler = null, scannerRef = null;

window.fetch = async function (input, init) {
  const url = typeof input === 'string' ? input : input.url;
  if (!url.startsWith('/api/')) return origFetch(input, init);
  await ready;
  const u = new URL(url, 'http://app.local');
  const method = (init && init.method) || 'GET';
  const body = init && init.body ? JSON.parse(init.body) : {};
  const json = (status, b) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });
  try {
    const r = await handler(method, u.pathname, u.searchParams, body);
    if (method === 'POST') dirty = true;
    return json(r.status, r.body);
  } catch (e) { return json(400, { error: e.message }); }
};

class PhoneStream {
  constructor() {
    this.l = {};
    streams.add(this);
    ready.then(() => {
      this.emit('open', {});
      if (scannerRef && scannerRef.state) this.emit('state', scannerRef.state);
    });
  }
  addEventListener(t, f) { (this.l[t] = this.l[t] || []).push(f); }
  removeEventListener(t, f) { this.l[t] = (this.l[t] || []).filter((x) => x !== f); }
  emit(t, data) { for (const f of this.l[t] || []) { try { f({ data: JSON.stringify(data) }); } catch (e) { log('listener', e.message); } } }
  close() { streams.delete(this); }
}
window.EventSource = PhoneStream;
const push = (event, data) => { for (const s of streams) s.emit(event, data); };

// ---- saving the database to the phone ----
let dirty = false, dbRef = null;
async function persist(force) {
  if (!dbRef || (!dirty && !force)) return;
  try {
    const bytes = dbRef.db.exportBytes();
    await kv.put('scanner.db', bytes);
    globalThis.__MSP_DBBYTES = bytes;
    dirty = false;
  } catch (e) { log('persist', e.message); }
}

// ---- backups live in the phone's storage, and "Back up now" also opens the share sheet ----
let bkIndex = [];
const saveIndex = () => kv.put('bk:index', bkIndex).catch(() => {});
async function writeCacheFile(name, data, isBase64) {
  const r = await Filesystem.writeFile({ path: name, data, directory: Directory.Cache, ...(isBase64 ? {} : { encoding: 'utf8' }) });
  return r.uri;
}
async function shareFiles(title, uris) {
  try { await Share.share({ title, files: uris, dialogTitle: title }); } catch (e) { if (!/cancel/i.test(e.message || '')) log('share', e.message); }
}

function patchDb(db) {
  db.backupTo = (dest) => {
    const name = String(dest).split('/').pop();
    const bytes = db.db.exportBytes();
    kv.put('bk:' + name, bytes).catch(() => {});
    bkIndex = bkIndex.filter((b) => b.name !== name);
    bkIndex.push({ name, file: name, sizeBytes: bytes.length, mtime: Date.now() });
    saveIndex();
    return { file: name, sizeBytes: bytes.length, _bytes: bytes };
  };
  db.listBackups = () => bkIndex.slice().sort((a, b) => b.mtime - a.mtime);
  db.autoBackup = (keep = 7) => {
    const day = new Date().toISOString().slice(0, 10), name = `auto-${day}.db`;
    let made = null;
    if (!bkIndex.some((b) => b.name === name)) made = db.backupTo(name);
    const autos = db.listBackups().filter((b) => b.name.startsWith('auto-'));
    for (const old of autos.slice(Math.max(1, keep))) { kv.del('bk:' + old.name).catch(() => {}); bkIndex = bkIndex.filter((b) => b.name !== old.name); }
    saveIndex();
    return made;
  };
  const baseInfo = db.info.bind(db);
  db.info = () => {
    const i = baseInfo();
    const pc = db.db.prepare('PRAGMA page_count').get().page_count, ps = db.db.prepare('PRAGMA page_size').get().page_size;
    i.sizeBytes = pc * ps; i.file = 'Stored privately on this phone';
    return i;
  };
  db.restoreBytes = (bytes) => {
    let probe;
    try {
      probe = new globalThis.__MSP_SQL.Database(bytes);
      const tables = probe.exec("SELECT name FROM sqlite_master WHERE type='table'")[0];
      const names = tables ? tables.values.map((r) => r[0]) : [];
      if (!names.includes('snapshots') || !names.includes('settings')) throw new Error('This file is not a Market Scanner Pro backup.');
      const ver = probe.exec('PRAGMA user_version')[0].values[0][0];
      if (ver > LATEST) throw new Error('This backup was made by a newer version of the app. Please update first.');
    } catch (e) {
      if (/not a database|malformed|encrypted|file is not/i.test(e.message)) throw new Error('This file is not a valid database backup.');
      throw e;
    } finally { try { probe && probe.close(); } catch { /* ignore */ } }
    const safety = db.backupTo(`before-restore-${stamp()}.db`);
    db.close();
    globalThis.__MSP_DBBYTES = bytes;
    db._open();
    dirty = true;
    return { restoredFrom: 'backup', safetyCopy: safety.file };
  };
}

const ops = {
  async backup(ctx) {
    const r = ctx.db.backupTo(`manual-${stamp()}.db`);
    const uri = await writeCacheFile(r.file, b64(r._bytes), true);
    shareFiles('Market Scanner Pro backup', [uri]);
    return { file: r.file, sizeBytes: r.sizeBytes };
  },
  async restore(ctx, body) {
    const { db, scanner } = ctx;
    let bytes;
    if (body.bytesBase64) bytes = fromB64(body.bytesBase64);
    else if (body.name) { bytes = await kv.get('bk:' + body.name); if (!bytes) throw new Error('Backup not found'); }
    else throw new Error('Choose a backup to restore');
    scanner.stop();
    let out;
    try { out = db.restoreBytes(bytes); } finally { scanner.applySettings(db.getSettings()); scanner.state = null; scanner.start(); }
    await persist(true);
    return out;
  },
  async exportCsv(ctx, kinds, since) {
    const day = new Date().toISOString().slice(0, 10);
    const files = [], uris = [];
    for (const k of kinds) {
      const { text, rows } = ctx.db.csvText(k, since);
      const name = `market-scanner-${k}-${day}.csv`;
      uris.push(await writeCacheFile(name, text, false));
      files.push({ file: name, rows });
    }
    shareFiles('Market Scanner Pro export', uris);
    return { files, folder: 'the share menu (choose Drive, Files, email…)' };
  }
};

// ---- start-up ----
async function start() {
  const SQL = await initSqlJs({ wasmBinary: wasmBytes });
  globalThis.__MSP_SQL = SQL;
  globalThis.__MSP_DBBYTES = await kv.get('scanner.db');
  try { bkIndex = (await kv.get('bk:index')) || []; } catch { bkIndex = []; }

  let db;
  try { db = new ScannerDB('/msp'); }
  catch (e) {
    // The saved file cannot be opened: keep it aside (never throw data away) and start fresh.
    if (e.code === 'DB_TOO_NEW' || !globalThis.__MSP_DBBYTES) throw e;
    await kv.put('damaged-' + Date.now(), globalThis.__MSP_DBBYTES);
    globalThis.__MSP_DBBYTES = null;
    db = new ScannerDB('/msp');
    db.recoveredFrom = 'The saved history could not be read; a copy was kept aside.';
  }
  patchDb(db); dbRef = db;

  // Background mode: a foreground service (with a notification) keeps the scanner running when the screen is off.
  const native = Capacitor.isNativePlatform();
  const bgText = (st) => (st && st.ready ? `Sentiment ${Math.round(st.score)} (${st.label && st.label.text ? st.label.text : '–'})${st.btc ? ' · Bitcoin $' + Math.round(st.btc).toLocaleString('en-US') : ''}` : 'Connecting to the exchanges…');
  async function applyBackground(settings) {
    if (!native) return;
    try {
      if (settings.background && settings.background.enabled) await KeepAlive.start({ title: 'Market Scanner Pro is watching', text: bgText(scannerRef && scannerRef.state) });
      else await KeepAlive.stop();
    } catch (e) { log('background', e.message || e); }
  }
  window.MSP_NATIVE = {
    available: native,
    status: async () => { try { return await KeepAlive.status(); } catch { return { running: false, unrestricted: false }; } },
    requestUnrestricted: async () => { try { await KeepAlive.requestUnrestricted(); } catch { /* ignore */ } }
  };
  const hooks = {
    onSettings: (next) => applyBackground(next),
    onAlert: async (a) => {
      if (document.visibilityState === 'hidden' && !window.__MSP_BG) { /* still try: the engine runs while the app is open */ }
      try { await LocalNotifications.schedule({ notifications: [{ id: Math.floor(Date.now() % 2147483000), title: a.title, body: a.detail }] }); } catch { /* notifications not allowed */ }
    }
  };
  const scanner = new Scanner(db, { demo: params.has('demo'), log });
  let lastNote = 0;
  scanner.on('state', (s) => {
    push('state', s);
    if (native && s.ready && Date.now() - lastNote > 60000) { lastNote = Date.now(); KeepAlive.update({ text: bgText(s) }).catch(() => {}); }
  });
  scanner.on('alert', (a) => { dirty = true; push('alert', a); hooks.onAlert(a); });
  scanner.on('signal', (s) => { dirty = true; push('signal', s); });
  scanner.on('saved', () => { dirty = true; });
  scanner.on('backfilled', () => { dirty = true; push('refresh', {}); });
  scannerRef = scanner;

  const ctx = { db, scanner, hooks, push, ops };
  handler = createApi(ctx);
  window.__msp = { db, scanner, ctx };      // handy for tests
  resolveReady();
  scanner.start();
  applyBackground(db.getSettings());

  setInterval(() => persist(false), 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') persist(true); });
  window.addEventListener('pagehide', () => persist(true));
  try { App.addListener('pause', () => persist(true)); } catch { /* not on a phone */ }
  try { if (Capacitor.isNativePlatform()) await LocalNotifications.requestPermissions(); } catch { /* ignore */ }
}

start().catch((e) => {
  console.error(e);
  window.addEventListener('DOMContentLoaded', () => {
    const b = document.getElementById('banner');
    if (b) { b.hidden = false; b.innerHTML = '<b>The scanner could not start.</b> ' + String(e.message || e); }
  });
});
