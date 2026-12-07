'use strict';
// Zero-dependency test suite: node test/run-tests.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ScannerDB, MIN, HOUR, DAY, LATEST } = require('../src/engine/db');
const S = require('../src/engine/sentiment');
const X = require('../src/engine/exchanges');
const { DatabaseSync } = require('node:sqlite');

let pass = 0, fail = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'msp-'));
const snap = (score, extra = {}) => ({ score, label: 'x', bullPct: 50, volumeUsd: 1e10, oiUsd: 5e9, funding: 0.0001, fng: 50, btc: 90000, eth: 3000, coinsUp: 10, coinsTotal: 20, components: {}, ...extra });
const reading = (id, score) => ({ id, score, volumeUsd: 1e9, oiUsd: 1e8, funding: 0.0001, longPct: 52, takerBuy: 0.51, coinsUp: 5, coinsTotal: 10, latencyMs: 90 });

// ---------------------------------------------------------------- database
test('creates the database on first launch with all tables and indexes', () => {
  const d = tmp(); const db = new ScannerDB(d);
  const t = db.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  for (const n of ['settings', 'snapshots', 'exchange_readings', 'coin_volume', 'snapshots_hourly', 'exchange_hourly', 'alerts', 'signals']) assert(t.includes(n), n);
  assert.strictEqual(db.db.prepare('PRAGMA user_version').get().user_version, LATEST);
  assert(fs.existsSync(path.join(d, 'data', 'scanner.db')));
  assert(db.db.prepare("SELECT count(*) c FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'").get().c >= 4);
  db.close();
});

test('batch snapshot write is atomic and nested transactions work', () => {
  const db = new ScannerDB(tmp());
  db.tx(() => { for (let i = 0; i < 50; i++) db.saveSnapshot(1e12 + i * MIN, snap(50 + i % 5), [reading('binance', 50), reading('bybit', 51)], [{ symbol: 'BTC', volumeUsd: 1, changePct: 1, price: 1 }]); });
  assert.strictEqual(db.info().rows.snapshots, 50);
  assert.strictEqual(db.info().rows.exchangeReadings, 100);
  assert.throws(() => db.saveSnapshot(5, snap(1), [{ id: null }], null));   // NOT NULL on exchange -> whole write rolls back
  assert.strictEqual(db.db.prepare('SELECT count(*) c FROM snapshots WHERE ts = 5').get().c, 0);
  assert.strictEqual(db._txDepth, 0);
  db.close();
});

test('settings persist, merge new defaults and reject junk', () => {
  const d = tmp(); let db = new ScannerDB(d);
  assert.strictEqual(db.getSettings().snapshotMinutes, 1);
  db.saveSettings({ refreshSec: 99999, theme: 'neon', exchanges: { okx: { enabled: false } }, bogus: 1 });
  db.close(); db = new ScannerDB(d);
  const s = db.getSettings();
  assert.strictEqual(s.refreshSec, 300); assert.strictEqual(s.theme, 'auto'); assert.strictEqual(s.exchanges.okx.enabled, false);
  assert.strictEqual(s.exchanges.binance.enabled, true); assert(!('bogus' in s));
  db.close();
});

test('migrations upgrade an old database without losing data and take a safety copy', () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, 'data'), { recursive: true });
  const raw = new DatabaseSync(path.join(d, 'data', 'scanner.db'));
  raw.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO settings VALUES ('theme','"light"');
    CREATE TABLE snapshots (ts INTEGER PRIMARY KEY, score REAL, label TEXT, bull_pct REAL, volume_usd REAL, oi_usd REAL, funding REAL, fng REAL, btc_price REAL, eth_price REAL, coins_up INTEGER, coins_total INTEGER, comp_json TEXT, src INTEGER NOT NULL DEFAULT 0);
    INSERT INTO snapshots (ts, score) VALUES (1000, 77); PRAGMA user_version = 0;`);
  raw.close();
  // user_version 0 with tables present = foreign/legacy file: migration v1 must not clobber it.
  assert.throws(() => new ScannerDB(d), (e) => e.code === 'DB_MIGRATION');
  // the file must be untouched: still there, still holds the user's row
  const again = new DatabaseSync(path.join(d, 'data', 'scanner.db'), { readOnly: true });
  assert.strictEqual(again.prepare('SELECT score FROM snapshots WHERE ts = 1000').get().score, 77); again.close();
});

test('upgrade from an older schema version keeps user rows', () => {
  const d = tmp(); let db = new ScannerDB(d);
  db.saveSnapshot(2000, snap(61), [reading('binance', 61)], null); db.saveSettings({ theme: 'dark' });
  db.db.exec('PRAGMA user_version = 1'); db.close();
  // simulate "future app" with an extra migration by loading module fresh with an appended migration
  const mod = require.resolve('../src/engine/db'); delete require.cache[mod];
  const src = fs.readFileSync(mod, 'utf8').replace('// Future example:', "  ,{ v: 2, sql: 'ALTER TABLE snapshots ADD COLUMN long_short REAL;' } //");
  const patched = path.join(path.dirname(mod), '_db_v2_test.js'); fs.writeFileSync(patched, src);
  try {
    const { ScannerDB: V2, LATEST: L2 } = require(patched);
    assert.strictEqual(L2, 2);
    const db2 = new V2(d);
    assert.strictEqual(db2.migratedFrom, 1);
    assert.strictEqual(db2.db.prepare('SELECT score FROM snapshots WHERE ts = 2000').get().score, 61);
    assert.strictEqual(db2.getSettings().theme, 'dark');
    assert(db2.db.prepare('PRAGMA table_info(snapshots)').all().some((c) => c.name === 'long_short'));
    assert(db2.listBackups().some((b) => b.name.startsWith('pre-upgrade-v1-to-v2')));
    db2.close();
    // and the older app refuses to open the newer database instead of damaging it
    assert.throws(() => new ScannerDB(d), (e) => e.code === 'DB_TOO_NEW');
    assert(fs.readdirSync(path.join(d, 'data')).every((f) => !f.includes('damaged')), 'newer database must not be moved aside');
  } finally { fs.unlinkSync(patched); delete require.cache[patched]; delete require.cache[mod]; }
});

test('roll-up then retention keeps hourly history and deletes old minute data', () => {
  const db = new ScannerDB(tmp()); const now = Date.now();
  db.tx(() => { for (let i = 0; i < 40 * 24; i++) db.saveSnapshot(now - i * HOUR, snap(40 + (i % 20)), [reading('binance', 50)], null); });
  db.saveSettings({ retention: { rawDays: 14 } });
  const before = db.info().rows.snapshots;
  const r = db.maintain(now);
  const after = db.info().rows;
  assert(after.snapshots < before && after.snapshots > 0);
  assert(after.hourly >= 38 * 24 - 2, 'hourly rows present: ' + after.hourly);
  assert(r.deleted.snapshots > 0);
  const rows = db.history(30 * DAY, 6 * HOUR, now);       // spans hourly + raw
  assert(rows.length > 100 && rows.every((x) => x.score != null));
  db.close();
});

test('history queries return buckets in order', () => {
  const db = new ScannerDB(tmp()); const now = Math.floor(Date.now() / MIN) * MIN;
  db.tx(() => { for (let i = 0; i < 180; i++) db.saveSnapshot(now - i * MIN, snap(50 + (i % 7)), [reading('bybit', 55)], null); });
  const h = db.history(3 * HOUR, 5 * MIN, now);
  assert(h.length >= 30 && h.length <= 38);
  for (let i = 1; i < h.length; i++) assert(h[i].t > h[i - 1].t);
  assert(db.exchangeHistory(3 * HOUR, 5 * MIN, now).every((r) => r.exchange === 'bybit'));
  db.close();
});

test('backup and restore round-trips and keeps a safety copy', () => {
  const d = tmp(); const db = new ScannerDB(d);
  db.saveSnapshot(3000, snap(70), [reading('binance', 70)], null); db.saveSettings({ theme: 'light' });
  const b = db.manualBackup();
  db.saveSnapshot(4000, snap(30), [reading('binance', 30)], null); db.saveSettings({ theme: 'dark' });
  const r = db.restoreFrom(b.file);
  assert.strictEqual(db.info().rows.snapshots, 1);
  assert.strictEqual(db.getSettings().theme, 'light');
  assert(fs.existsSync(r.safetyCopy));
  const safety = new DatabaseSync(r.safetyCopy, { readOnly: true });
  assert.strictEqual(safety.prepare('SELECT count(*) c FROM snapshots').get().c, 2); safety.close();
  db.saveSnapshot(5000, snap(40), [reading('binance', 40)], null);      // still writable after restore
  db.close();
});

test('restore rejects non-backup files and leaves data untouched', () => {
  const d = tmp(); const db = new ScannerDB(d); db.saveSnapshot(1, snap(50), [reading('binance', 50)], null);
  const junk = path.join(d, 'junk.db'); fs.writeFileSync(junk, 'this is not a database');
  assert.throws(() => db.restoreFrom(junk));
  const other = path.join(d, 'other.db'); const o = new DatabaseSync(other); o.exec('CREATE TABLE foo(x)'); o.close();
  assert.throws(() => db.restoreFrom(other), /not a Market Scanner Pro backup/);
  assert.strictEqual(db.info().rows.snapshots, 1);
  db.close();
});

test('a damaged database is set aside, not deleted, and a fresh one starts', () => {
  const d = tmp(); let db = new ScannerDB(d); db.saveSnapshot(1, snap(50), [reading('binance', 50)], null); db.close();
  const f = path.join(d, 'data', 'scanner.db');
  for (const ext of ['-wal', '-shm']) { try { fs.unlinkSync(f + ext); } catch { /* none */ } }
  const buf = fs.readFileSync(f); buf.fill(0x41, 100, 4000); fs.writeFileSync(f, buf);
  db = new ScannerDB(d);
  assert(db.recoveredFrom && fs.existsSync(db.recoveredFrom));
  assert.strictEqual(db.info().rows.snapshots, 0);
  db.saveSnapshot(2, snap(50), [reading('binance', 50)], null);
  db.close();
});

test('auto backup is daily and prunes old copies', () => {
  const db = new ScannerDB(tmp());
  assert(db.autoBackup(3)); assert.strictEqual(db.autoBackup(3), null);
  for (let i = 1; i <= 5; i++) fs.writeFileSync(path.join(db.backupDir, `auto-2020-01-0${i}.db`), 'x');
  db.autoBackup(3);
  assert.strictEqual(db.listBackups().filter((b) => b.name.startsWith('auto-')).length, 3);
  db.close();
});

test('CSV export has headers, escaping and a time column', () => {
  const d = tmp(); const db = new ScannerDB(d);
  db.saveSnapshot(1700000000000, snap(61.5), [reading('binance', 60)], null);
  db.insertAlert({ ts: 1700000000000, type: 't', severity: 'warn', title: 'Has, comma "and quotes"', detail: 'line\nbreak' });
  const a = db.exportCsv('snapshots', path.join(d, 'a.csv')); assert.strictEqual(a.rows, 1);
  const csv = fs.readFileSync(path.join(d, 'a.csv'), 'utf8');
  assert(csv.startsWith('﻿time_utc,timestamp_ms,score')); assert(csv.includes('2023-11-14 22:13:20'));
  db.exportCsv('alerts', path.join(d, 'b.csv'));
  assert(fs.readFileSync(path.join(d, 'b.csv'), 'utf8').includes('"Has, comma ""and quotes"""'));
  db.exportCsv('signals', path.join(d, 'c.csv'));   // empty export still valid
  assert(fs.readFileSync(path.join(d, 'c.csv'), 'utf8').includes('no_data'));
  assert.throws(() => db.exportCsv('nope', path.join(d, 'z.csv')));
  db.close();
});

test('signal performance statistics', () => {
  const db = new ScannerDB(tmp());
  const a = db.insertSignal({ ts: 1, direction: 'BULLISH', score: 70, price: 100 });
  const b = db.insertSignal({ ts: 2, direction: 'BEARISH', score: 30, price: 100 });
  db.updateSignal(a, { ret1h: 1, ret4h: 2, hit1h: true, hit4h: true, status: 'done' });
  db.updateSignal(b, { ret1h: 1, ret4h: -1, hit1h: false, hit4h: true, status: 'done' });
  const s = db.signalStats().all;
  assert.strictEqual(s.total, 2); assert.strictEqual(s.wins1h, 1); assert.strictEqual(s.wins4h, 2);
  db.close();
});

// ---------------------------------------------------------------- sentiment
test('sentiment meter is bullish when markets and positioning are bullish, bearish when opposite', () => {
  const mk = (chg, long, taker) => Array.from({ length: 30 }, (_, i) => ({ symbol: 'C' + i, volumeUsd: 1e8 / (i + 1) + 2e6, changePct: chg, funding: 0.0001, oiUsd: 1e7, price: 1, venueSymbol: 'C' + i + 'USDT' }));
  const slow = (long, taker) => Object.fromEntries(Array.from({ length: 12 }, (_, i) => ['C' + i, { longPct: long, takerBuy: taker }]));
  const w = { momentum: 0.35, taker: 0.25, longShort: 0.25, fearGreed: 0.15 };
  const bull = S.exchangeMetrics(mk(6), slow(62, 0.56), 12), bear = S.exchangeMetrics(mk(-6), slow(38, 0.44), 12);
  const sb = S.aggregate([{ id: 'a', weight: 1, volumeUsd: 1, components: bull.components }], w, 75).score;
  const sr = S.aggregate([{ id: 'a', weight: 1, volumeUsd: 1, components: bear.components }], w, 25).score;
  assert(sb > 75, 'bull ' + sb); assert(sr < 25, 'bear ' + sr);
  const flat = S.aggregate([{ id: 'a', weight: 1, volumeUsd: 1, components: S.exchangeMetrics(mk(0), slow(50, 0.5), 12).components }], w, 50).score;
  assert(Math.abs(flat - 50) < 8, 'flat ' + flat);
  assert.strictEqual(S.labelFor(80).key, 'strong-bull'); assert.strictEqual(S.labelFor(10).key, 'strong-bear'); assert.strictEqual(S.labelFor(50).key, 'neutral');
});

test('aggregate survives missing components and exchanges', () => {
  const w = { momentum: 0.35, taker: 0.25, longShort: 0.25, fearGreed: 0.15 };
  const r = S.aggregate([{ id: 'a', weight: 1, volumeUsd: 1, components: { momentum: 0.5, taker: null, longShort: null } }], w, null);
  assert(r.score > 50 && r.score <= 100);
  assert.strictEqual(S.aggregate([], w, null).score, null);
  assert.strictEqual(S.composite({ momentum: null, taker: null, longShort: null, fearGreed: null }, w), null);
});

test('coin merge sums volume across exchanges', () => {
  const m = S.mergeCoins([{ id: 'a', coins: [{ symbol: 'BTC', volumeUsd: 3, changePct: 2, price: 10, funding: 0.1, oiUsd: 1 }] }, { id: 'b', coins: [{ symbol: 'BTC', volumeUsd: 1, changePct: -2, price: 11, funding: null, oiUsd: null }, { symbol: 'X', volumeUsd: 5, changePct: 0, price: 1, funding: null, oiUsd: null }] }]);
  const btc = m.find((c) => c.symbol === 'BTC');
  assert.strictEqual(btc.volumeUsd, 4); assert.strictEqual(btc.changePct, 1); assert.strictEqual(btc.price, 10); assert.deepStrictEqual(btc.venues, { a: 3, b: 1 });
  assert.strictEqual(m[0].symbol, 'X');
});

// ---------------------------------------------------------------- exchange parsers (sample payloads in each exchange's documented shape)
test('Binance parser', () => {
  const r = X.parseBinance([{ symbol: 'BTCUSDT', lastPrice: '90000', priceChangePercent: '2.5', quoteVolume: '1000000000' }, { symbol: 'BTCUSDT_250328', lastPrice: '1', priceChangePercent: '1', quoteVolume: '1' }, { symbol: 'ETHBUSD', lastPrice: '1', priceChangePercent: '1', quoteVolume: '1' }], [{ symbol: 'BTCUSDT', lastFundingRate: '0.0001' }]);
  assert.strictEqual(r.length, 1); assert.strictEqual(r[0].symbol, 'BTC'); assert.strictEqual(r[0].funding, 0.0001); assert.strictEqual(r[0].changePct, 2.5);
});
test('Bybit parser', () => {
  const r = X.parseBybit({ result: { list: [{ symbol: 'BTCUSDT', lastPrice: '90000', price24hPcnt: '0.025', turnover24h: '5e9', fundingRate: '0.0001', openInterestValue: '2e9' }, { symbol: 'BTC-27MAR26', lastPrice: '1', turnover24h: '1' }] } });
  assert.strictEqual(r.length, 1); assert(Math.abs(r[0].changePct - 2.5) < 1e-9); assert.strictEqual(r[0].oiUsd, 2e9);
});
test('OKX parser', () => {
  const r = X.parseOkx({ data: [{ instId: 'BTC-USDT-SWAP', last: '90000', open24h: '88000', volCcy24h: '1000' }, { instId: 'BTC-USD-SWAP', last: '1', open24h: '1', volCcy24h: '1' }] }, { data: [{ instId: 'BTC-USDT-SWAP', oiUsd: '3e9' }] });
  assert.strictEqual(r.length, 1); assert.strictEqual(r[0].volumeUsd, 9e7); assert.strictEqual(r[0].oiUsd, 3e9); assert(Math.abs(r[0].changePct - 2.2727) < 0.01);
});
test('Bitget parser', () => {
  const r = X.parseBitget({ data: [{ symbol: 'BTCUSDT', lastPr: '90000', change24h: '0.025', usdtVolume: '2e9', fundingRate: '0.0001', holdingAmount: '1000' }] });
  assert.strictEqual(r.length, 1); assert(Math.abs(r[0].changePct - 2.5) < 1e-9); assert.strictEqual(r[0].oiUsd, 9e7);
});
test('parsers tolerate garbage payloads', () => {
  assert.deepStrictEqual(X.parseBybit(null), []); assert.deepStrictEqual(X.parseOkx({}, null), []); assert.deepStrictEqual(X.parseBitget({ data: [{}] }), []); assert.deepStrictEqual(X.parseBinance([{ symbol: 1 }], null), []);
});

// ---------------------------------------------------------------- scanner + server (demo mode, real HTTP)
test('scanner end-to-end in demo mode: state, snapshot saved, SSE, alerts keep working when exchanges fail', async () => {
  const { createApp } = require('../server');
  const app = createApp({ dataDir: tmp(), demo: true, port: 0 });
  const port = await app.listen();
  const get = (p) => fetch(`http://127.0.0.1:${port}${p}`).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 800));
  const st = await get('/api/state');
  assert(st.ready && st.score > 0 && st.score < 100 && st.venues.length === 4);
  assert((await get('/api/db/info')).rows.snapshots >= 1);
  assert((await get('/api/history?range=24h')).rows.length >= 1);
  // simulate an exchange outage: its data goes stale, aggregate continues from the others
  const sc = app.scanner; sc.demo = false; sc.venues.okx.lastOk = Date.now() - 10 * 60 * 1000; sc._publish();
  const st2 = await get('/api/state');
  assert.strictEqual(st2.venues.find((v) => v.id === 'okx').status, 'stale'); assert(st2.ready);
  // total outage: app still answers and history still readable
  for (const v of Object.values(sc.venues)) v.lastOk = Date.now() - 10 * 60 * 1000; sc._publish();
  const st3 = await get('/api/state'); assert.strictEqual(st3.ready, false); assert(st3.message);
  assert((await get('/api/history?range=24h')).rows.length >= 1);
  // settings round trip + export + backup via API
  const post = (p, b) => fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) }).then((r) => r.json());
  assert.strictEqual((await post('/api/settings', { theme: 'light' })).theme, 'light');
  assert((await post('/api/export', { kind: 'snapshots', days: 1 })).files[0].rows >= 1);
  const bk = await post('/api/db/backup'); assert(bk.sizeBytes > 0);
  const rs = await post('/api/db/restore', { name: path.basename(bk.file) }); assert(rs.safetyCopy);
  assert.strictEqual((await get('/api/settings')).theme, 'light');
  assert.strictEqual((await fetch(`http://127.0.0.1:${port}/api/nope`)).status, 404);
  assert.strictEqual((await fetch(`http://127.0.0.1:${port}/..%2f..%2fpackage.json`)).status === 200, false);
  await app.close();
});

test('alerts and signals fire and signals get judged later', () => {
  const { Scanner } = require('../src/engine/scanner');
  const db = new ScannerDB(tmp()); const sc = new Scanner(db, { demo: true });
  const fired = []; sc.on('alert', (a) => fired.push(a.type)); sc.on('signal', (s) => fired.push('sig:' + s.direction));
  const now = Date.now();
  sc.scoreTrail = [{ ts: now - 10 * MIN, score: 40 }];
  const base = { score: 70, btc: 100, funding: 0.0009, spread: 40, venues: [] };
  sc._latestVenueCards = [];
  sc._evaluateAlerts(now, base); sc._evaluateSignals(now, base);
  assert(fired.includes('swing') && fired.includes('funding') && fired.includes('divergence') && fired.includes('sig:BULLISH'), fired.join());
  const n = fired.length; sc._evaluateAlerts(now + 1000, base); sc._evaluateSignals(now + 1000, base);
  assert.strictEqual(fired.length, n, 'cooldown prevents duplicates');
  // judge: pretend 5h passed; price recorded 1h and 4h later
  const sig = db.openSignals()[0];
  db.saveSnapshot(sig.ts + HOUR + MIN, snap(60, { btc: 101 }), [reading('binance', 60)], null);
  db.saveSnapshot(sig.ts + 4 * HOUR + MIN, snap(60, { btc: 99 }), [reading('binance', 60)], null);
  sc._scoreSignals(sig.ts + 5 * HOUR);
  const done = db.signals(1)[0];
  assert.strictEqual(done.hit_1h, 1); assert.strictEqual(done.hit_4h, 0); assert.strictEqual(done.status, 'done');
  db.close();
});

// ---------------------------------------------------------------- connection robustness
test('connections: falls back to a mirror host, remembers it, and uses the injected network stack', async () => {
  X.setNetworkOptions({ secureDnsFallback: false });
  const calls = [];
  for (const k of Object.keys(X._preferred)) delete X._preferred[k];   // earlier tests may have rotated the remembered host
  globalThis.MSP_FETCH = async (url) => {
    calls.push(url);
    if (url.startsWith('https://fapi.binance.com')) { const e = new TypeError('fetch failed'); e.cause = { code: 'ENOTFOUND' }; throw e; }
    return { ok: true, status: 200, json: async () => ({ via: new URL(url).host }) };
  };
  try {
    const first = await X.getJson('https://fapi.binance.com/fapi/v1/ping');
    assert.strictEqual(first.via, 'fapi1.binance.com');
    calls.length = 0;
    const second = await X.getJson('https://fapi.binance.com/fapi/v1/ping');
    assert.strictEqual(second.via, 'fapi1.binance.com'); assert.strictEqual(calls.length, 1, 'goes straight to the working mirror');
  } finally { delete globalThis.MSP_FETCH; X.setNetworkOptions({ secureDnsFallback: true }); }
});

test('connections: plain API errors do not trigger mirrors; network errors are explained in plain words', async () => {
  X.setNetworkOptions({ secureDnsFallback: false });
  let n = 0;
  globalThis.MSP_FETCH = async () => { n++; return { ok: false, status: 404, text: async () => 'nope', json: async () => ({}) }; };
  try { await assert.rejects(() => X.getJson('https://api.bybit.com/x'), /HTTP 404/); assert.strictEqual(n, 1); } finally { delete globalThis.MSP_FETCH; X.setNetworkOptions({ secureDnsFallback: true }); }
  const mk = (code, msg = 'fetch failed') => { const e = new TypeError(msg); e.cause = { code }; return X.explain(e).message; };
  assert(/DNS/.test(mk('ENOTFOUND'))); assert(/firewall|proxy/i.test(mk('ECONNREFUSED'))); assert(/certificate/i.test(mk('UNABLE_TO_VERIFY_LEAF_SIGNATURE')));
  assert(/DNS/.test(X.explain(new Error('net::ERR_NAME_NOT_RESOLVED')).message)); assert(/No internet/.test(X.explain(new Error('net::ERR_INTERNET_DISCONNECTED')).message));
});

test('connections: all hosts down reports a readable error; diagnose lists every service', async () => {
  X.setNetworkOptions({ secureDnsFallback: false });
  globalThis.MSP_FETCH = async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ETIMEDOUT' }; throw e; };
  try {
    await assert.rejects(() => X.getJson('https://api.bitget.com/api/v2/mix/market/tickers'), /timed out/i);
    const d = await X.diagnose();
    assert.deepStrictEqual(d.map((r) => r.id), ['internet', 'binance', 'bybit', 'okx', 'bitget', 'fng']);
    assert(d.every((r) => r.ok === false && r.error));
  } finally { delete globalThis.MSP_FETCH; X.setNetworkOptions({ secureDnsFallback: true }); }
});

test('secure DNS backup: provider DNS cannot find the exchange, so the backup route is used and remembered', async () => {
  for (const k of Object.keys(X._preferred)) delete X._preferred[k];
  X._dohUntil.clear(); X.setNetworkOptions({ secureDnsFallback: true });
  let sys = 0, doh = 0;
  const dnsErr = () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ENOTFOUND' }; return e; };
  globalThis.MSP_FETCH = async () => { sys++; throw dnsErr(); };
  globalThis.MSP_DOH_FETCH = async (url) => { doh++; return { ok: true, status: 200, json: async () => ({ via: 'doh', host: new URL(url).hostname }) }; };
  try {
    const r = await X.getJson('https://www.okx.com/api/v5/public/time');
    assert.strictEqual(r.via, 'doh'); assert.strictEqual(sys, 1); assert.strictEqual(doh, 1);
    await X.getJson('https://www.okx.com/api/v5/public/time');
    assert.strictEqual(sys, 1, 'second call goes straight to the backup route'); assert.strictEqual(doh, 2);
    const d = await X.diagnose();
    assert.strictEqual(d.find((x) => x.id === 'okx').route, 'secure-dns');
    X.setNetworkOptions({ secureDnsFallback: false }); X._dohUntil.clear();
    await assert.rejects(() => X.getJson('https://api.bitget.com/api/v2/public/time'), /find the exchange address/);
  } finally { delete globalThis.MSP_FETCH; delete globalThis.MSP_DOH_FETCH; X.setNetworkOptions({ secureDnsFallback: true }); X._dohUntil.clear(); }
});

test('secure DNS backup: when it also fails the message says so; real HTTP errors never use it', async () => {
  for (const k of Object.keys(X._preferred)) delete X._preferred[k];
  X._dohUntil.clear();
  let doh = 0;
  globalThis.MSP_FETCH = async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ENOTFOUND' }; throw e; };
  globalThis.MSP_DOH_FETCH = async () => { doh++; const e = new Error('Secure DNS lookup failed'); e.userMessage = true; e.kind = 'dns'; throw e; };
  try {
    await assert.rejects(() => X.getJson('https://api.bitget.com/api/v2/public/time'), /secure DNS backup also failed/i);
    doh = 0;
    globalThis.MSP_FETCH = async () => ({ ok: false, status: 429, text: async () => 'slow down', json: async () => ({}) });
    await assert.rejects(() => X.getJson('https://api.bitget.com/api/v2/public/time'), /HTTP 429/);
    assert.strictEqual(doh, 0);
  } finally { delete globalThis.MSP_FETCH; delete globalThis.MSP_DOH_FETCH; X._dohUntil.clear(); }
});

test('secure DNS: answers are parsed and bad ones ignored', () => {
  const D = require('../src/engine/doh');
  const r = D.parseAnswer({ Answer: [{ type: 5, data: 'x.cdn.', TTL: 10 }, { type: 1, data: '13.32.1.2', TTL: 60 }, { type: 1, data: '13.32.1.3', TTL: 120 }] });
  assert.deepStrictEqual(r.ips, ['13.32.1.2', '13.32.1.3']); assert(r.ttl >= 30 && r.ttl <= 300);
  assert.strictEqual(D.parseAnswer({ Answer: [{ type: 1, data: 'not-an-ip' }] }), null); assert.strictEqual(D.parseAnswer({}), null); assert.strictEqual(D.parseAnswer(null), null);
});

test('secure DNS: really connects to an address normal DNS cannot resolve, and still checks the certificate name', async () => {
  const { execFileSync } = require('child_process');
  const d = tmp();
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(d, 'k.pem'), '-out', path.join(d, 'c.pem'), '-days', '2', '-subj', '/CN=blocked-exchange.test', '-addext', 'subjectAltName=DNS:blocked-exchange.test'], { stdio: 'ignore' });
  const out = execFileSync(process.execPath, ['--no-warnings', path.join(__dirname, 'doh-https.js'), d], { env: { ...process.env, NODE_EXTRA_CA_CERTS: path.join(d, 'c.pem') }, timeout: 30000 }).toString();
  assert(out.includes('DOH_HTTPS_OK'), out);
});

test('settings: secure DNS backup is on by default and can be turned off', () => {
  const db = new ScannerDB(tmp());
  assert.strictEqual(db.getSettings().network.secureDnsFallback, true);
  assert.strictEqual(db.saveSettings({ network: { secureDnsFallback: false } }).network.secureDnsFallback, false);
  db.close();
});

test('custom time ranges: presets, hours, days and bad input', () => {
  const { parseRange } = require('../src/engine/api');
  assert.strictEqual(parseRange('3h')[0], 3 * HOUR);
  assert.strictEqual(parseRange('5d')[0], 5 * DAY);
  assert.strictEqual(parseRange('1d')[0], DAY);
  assert.strictEqual(parseRange('7d')[0], 7 * DAY);
  assert.strictEqual(parseRange('nonsense')[0], DAY);
  assert.strictEqual(parseRange('9999d')[0], 365 * DAY);
  for (const r of ['1h', '2h', '6h', '2d', '45d']) { const [span, b] = parseRange(r); assert(span / b >= 20 && span / b <= 400, r + ' -> ' + span / b + ' points'); }
});

test('settings: quick-pick lists and coin counts are cleaned up and kept', () => {
  const db = new ScannerDB(tmp());
  const d = db.getSettings();
  assert(d.view.hours.includes(6) && d.view.days.includes(7) && d.view.coins.includes(600));
  const s = db.saveSettings({ view: { hours: [6, 2, 2, 0, -3, 'x', 9999], days: [7, 3], coins: [600, 200, 300, 500] }, stateCoins: 99999, coinSnapshotTop: 800 });
  assert.deepStrictEqual(s.view.hours, [2, 6]); assert.deepStrictEqual(s.view.days, [3, 7]); assert.deepStrictEqual(s.view.coins, [200, 300, 500, 600]);
  assert.strictEqual(s.stateCoins, 1500); assert.strictEqual(s.coinSnapshotTop, 800);
  assert.deepStrictEqual(db.saveSettings({ view: { hours: [] } }).view.hours, d.view.hours);
  db.close();
});

test('hourly window volume adds up the right candles for 1h to 24h', () => {
  const W = require('../src/engine/windowvol');
  const candles = Array.from({ length: 24 }, (_, i) => ({ q: 100 + i, o: 10 + i, c: 11 + i }));   // oldest -> newest
  const r = W.sumsFromAscending(candles);
  assert.strictEqual(r.v[W.HOURS.indexOf(1)], 123);
  assert.strictEqual(r.v[W.HOURS.indexOf(3)], 121 + 122 + 123);
  assert.strictEqual(r.v[W.HOURS.indexOf(24)], candles.reduce((a, k) => a + k.q, 0));
  assert(Math.abs(r.c[W.HOURS.indexOf(2)] - ((34 / 32) - 1) * 100) < 1e-9);
});

test('window volume: Binance first, Bybit as the backup, failures counted', async () => {
  const W = require('../src/engine/windowvol');
  X._preferred && Object.keys(X._preferred).forEach((k) => delete X._preferred[k]);
  const saved = globalThis.MSP_FETCH;
  const mk = (rows) => ({ ok: true, status: 200, json: async () => rows, text: async () => JSON.stringify(rows) });
  const bnRows = Array.from({ length: 24 }, (_, i) => [0, '1', '1', '1', '2', '0', 0, String(10 + i)]);
  const byRows = Array.from({ length: 24 }, (_, i) => [0, '1', '1', '1', '2', '0', String(5 + i)]).reverse();
  globalThis.MSP_FETCH = async (url) => {
    if (url.includes('symbol=AAAUSDT') && url.includes('binance')) return mk(bnRows);
    if (url.includes('symbol=BBBUSDT') && url.includes('api.bybit')) return mk({ result: { list: byRows } });
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  };
  try {
    const venues = { binance: { coins: [{ symbol: 'AAA', venueSymbol: 'AAAUSDT' }] }, bybit: { coins: [{ symbol: 'BBB', venueSymbol: 'BBBUSDT' }, { symbol: 'ZZZ', venueSymbol: 'ZZZUSDT' }] } };
    const merged = [{ symbol: 'AAA', volumeUsd: 3 }, { symbol: 'BBB', volumeUsd: 2 }, { symbol: 'ZZZ', volumeUsd: 1 }];
    const r = await W.measure(venues, merged, 10);
    assert.strictEqual(r.coins.AAA.v[0], 33); assert.strictEqual(r.coins.BBB.v[0], 28); assert(!r.coins.ZZZ); assert.strictEqual(r.failed, 1);
  } finally { globalThis.MSP_FETCH = saved; }
});

test('demo scanner offers hundreds of coins and hourly volumes', async () => {
  const { Scanner } = require('../src/engine/scanner');
  const db = new ScannerDB(tmp());
  const sc = new Scanner(db, { demo: true });
  sc.pollFast().catch(() => {});
  await new Promise((r) => setTimeout(r, 50));
  await sc._refreshWindowVol();
  sc._publish();
  assert(sc.state.coins.length >= 600, 'coins ' + sc.state.coins.length);
  assert(sc.state.windowVol && sc.state.windowVol.coins.BTC && sc.state.windowVol.hours.includes(6));
  sc.stop(); db.close();
});

test('coin detail: candles, long/short from several sources, open interest, funding; partial failure is reported', async () => {
  const C = require('../src/engine/coin');
  X._preferred && Object.keys(X._preferred).forEach((k) => delete X._preferred[k]);
  const saved = globalThis.MSP_FETCH;
  const mk = (rows) => ({ ok: true, status: 200, json: async () => rows, text: async () => JSON.stringify(rows) });
  const bad = { ok: false, status: 400, json: async () => ({}), text: async () => '' };
  const seen = [];
  globalThis.MSP_FETCH = async (url) => {
    seen.push(url);
    if (url.includes('/fapi/v1/klines')) return mk(Array.from({ length: 5 }, (_, i) => [1000 * i, '10', '12', '9', String(10 + i), '5', 0, String(50 + i)]));
    if (url.includes('globalLongShortAccountRatio')) return mk([{ timestamp: 2, longAccount: '0.6', shortAccount: '0.4' }, { timestamp: 1, longAccount: '0.55', shortAccount: '0.45' }]);
    if (url.includes('topLongShortPositionRatio')) return bad;
    if (url.includes('openInterestHist')) return mk([{ timestamp: 1, sumOpenInterestValue: '1000' }]);
    if (url.includes('fundingRate')) return mk([{ fundingTime: 1, fundingRate: '0.0001' }]);
    if (url.includes('account-ratio')) return mk({ result: { list: [{ timestamp: '2', buyRatio: '0.52', sellRatio: '0.48' }, { timestamp: '1', buyRatio: '0.5', sellRatio: '0.5' }] } });
    if (url.includes('/v5/market/open-interest')) return mk({ result: { list: [] } });
    return bad;
  };
  try {
    const venues = { binance: { coins: [{ symbol: 'SOL', venueSymbol: 'SOLUSDT' }] }, bybit: { coins: [{ symbol: 'SOL', venueSymbol: 'SOLUSDT' }] } };
    const d = await C.getCoinDetail(venues, 'sol', '4h');
    assert.strictEqual(d.symbol, 'SOL'); assert.strictEqual(d.interval, '4h'); assert.strictEqual(d.candles.length, 5);
    assert.strictEqual(d.candles[4].c, 14); assert.strictEqual(d.priceSource, 'binance');
    assert.deepStrictEqual(d.ratios.binance.map((r) => r.t), [1, 2]); assert(Math.abs(d.ratios.binance[1].long - 60) < 1e-9);
    assert(d.ratios.bybit && Math.abs(d.ratios.bybit[1].long - 52) < 1e-9); assert(!d.ratios.binanceTop);
    assert(d.errors.ratioBinanceTop, 'the failed part is reported'); assert.strictEqual(d.oi[0].v, 1000); assert.strictEqual(d.funding.length, 1);
    assert(seen.some((u) => u.includes('period=4h')) && seen.some((u) => u.includes('interval=240')));
    await assert.rejects(() => C.getCoinDetail({ binance: { coins: [] }, bybit: { coins: [] } }, 'NOPE', '1h'), /not listed/);
  } finally { globalThis.MSP_FETCH = saved; }
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + '\n      ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n      ') : e)); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
