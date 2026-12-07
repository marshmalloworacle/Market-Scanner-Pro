'use strict';
// SQLite storage layer (Node's built-in node:sqlite - no native modules, nothing to install).
// The database is created automatically, migrated automatically, and never lives in the install folder.

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { DEFAULTS, merge, sanitize } = require('./config');

const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;

// ---------------------------------------------------------------------------
// Migrations. NEVER edit an existing entry - append a new one. user_version tracks progress,
// and a safety copy of the database is taken before any upgrade touches existing data.
// ---------------------------------------------------------------------------
const MIGRATIONS = [
  {
    v: 1,
    sql: `
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

    CREATE TABLE snapshots (
      ts INTEGER PRIMARY KEY,
      score REAL, label TEXT, bull_pct REAL,
      volume_usd REAL, oi_usd REAL, funding REAL, fng REAL,
      btc_price REAL, eth_price REAL,
      coins_up INTEGER, coins_total INTEGER,
      comp_json TEXT,
      src INTEGER NOT NULL DEFAULT 0          -- 0 = live reading, 1 = history backfill
    );

    CREATE TABLE exchange_readings (
      ts INTEGER NOT NULL, exchange TEXT NOT NULL,
      score REAL, volume_usd REAL, oi_usd REAL, funding REAL,
      long_pct REAL, taker_buy REAL,
      coins_up INTEGER, coins_total INTEGER, latency_ms INTEGER,
      PRIMARY KEY (exchange, ts)
    ) WITHOUT ROWID;
    CREATE INDEX idx_er_ts ON exchange_readings(ts);

    CREATE TABLE coin_volume (
      ts INTEGER NOT NULL, symbol TEXT NOT NULL,
      volume_usd REAL, change_pct REAL, price REAL, oi_usd REAL, funding REAL,
      PRIMARY KEY (symbol, ts)
    ) WITHOUT ROWID;
    CREATE INDEX idx_cv_ts ON coin_volume(ts);

    CREATE TABLE snapshots_hourly (
      ts INTEGER PRIMARY KEY, n INTEGER,
      score REAL, score_min REAL, score_max REAL,
      volume_usd REAL, oi_usd REAL, funding REAL, fng REAL, btc_price REAL
    );

    CREATE TABLE exchange_hourly (
      ts INTEGER NOT NULL, exchange TEXT NOT NULL,
      score REAL, volume_usd REAL, oi_usd REAL, funding REAL, long_pct REAL, taker_buy REAL,
      PRIMARY KEY (exchange, ts)
    ) WITHOUT ROWID;

    CREATE TABLE alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL, type TEXT, severity TEXT, title TEXT, detail TEXT,
      acked INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_alerts_ts ON alerts(ts);

    CREATE TABLE signals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL, direction TEXT NOT NULL, score REAL, price REAL,
      ret_1h REAL, ret_4h REAL, hit_1h INTEGER, hit_4h INTEGER,
      status TEXT NOT NULL DEFAULT 'open'
    );
    CREATE INDEX idx_signals_ts ON signals(ts);
    `
  }
  // Future example:
  // { v: 2, sql: `ALTER TABLE snapshots ADD COLUMN long_short REAL;` }
];
const LATEST = MIGRATIONS[MIGRATIONS.length - 1].v;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const int = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";

class ScannerDB {
  constructor(dir, { fileName = 'scanner.db' } = {}) {
    this.dir = dir;
    this.dataDir = path.join(dir, 'data');
    this.backupDir = path.join(dir, 'backups');
    this.exportDir = path.join(dir, 'exports');
    for (const d of [this.dataDir, this.backupDir, this.exportDir]) fs.mkdirSync(d, { recursive: true });
    this.file = path.join(this.dataDir, fileName);
    this.recoveredFrom = null;
    this.migratedFrom = null;
    this._stmts = new Map();
    this._txDepth = 0;
    this._open();
  }

  // ---- open / migrate -------------------------------------------------------
  _open() {
    this._stmts.clear();
    const existed = fs.existsSync(this.file);
    try {
      this.db = this._openRaw(this.file, existed);
    } catch (e) {
      // Only a genuinely unreadable file is set aside. A newer-version database or a failed migration
      // is reported to the user instead - the file is left exactly as it was.
      if (!existed || e.code === 'DB_TOO_NEW' || e.code === 'DB_MIGRATION') { try { this.db && this.db.close(); } catch { /* ignore */ } throw e; }
      // Damaged file: keep it aside (never delete user data) and start a fresh database.
      const aside = this.file.replace(/\.db$/, `.damaged-${Date.now()}.db`);
      try { this.db && this.db.close(); } catch { /* ignore */ }
      fs.renameSync(this.file, aside);
      for (const ext of ['-wal', '-shm']) { try { fs.renameSync(this.file + ext, aside + ext); } catch { /* none */ } }
      this.recoveredFrom = aside;
      this.db = this._openRaw(this.file, false);
    }
  }

  _openRaw(file, existed) {
    const db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout = 5000;');
    const ver = db.prepare('PRAGMA user_version').get().user_version;
    if (!existed || ver === 0) {
      const hasTables = db.prepare("SELECT count(*) c FROM sqlite_master WHERE type='table'").get().c > 0;
      if (!hasTables) db.exec('PRAGMA auto_vacuum = INCREMENTAL;');   // must be set before the first table
    }
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;');
    if (existed && ver > 0) {
      const chk = db.prepare('PRAGMA quick_check').get();
      if (!chk || Object.values(chk)[0] !== 'ok') throw new Error('Database integrity check failed');
    }
    if (ver > LATEST) {
      db.close();
      const err = new Error(`This database was created by a newer version of Market Scanner Pro (schema ${ver}, this app supports ${LATEST}). Please update the app.`);
      err.code = 'DB_TOO_NEW';
      throw err;
    }
    if (ver < LATEST) {
      if (ver > 0) {
        // Existing user data is about to be upgraded: take a safety copy first.
        try {
          const dest = path.join(this.backupDir, `pre-upgrade-v${ver}-to-v${LATEST}-${stamp()}.db`);
          db.exec(`VACUUM INTO ${q(dest)}`);
        } catch { /* a failed safety copy must not block start-up */ }
        this.migratedFrom = ver;
      }
      for (const m of MIGRATIONS) {
        if (m.v <= ver) continue;
        db.exec('BEGIN');
        try {
          db.exec(m.sql);
          db.exec(`PRAGMA user_version = ${m.v}`);
          db.exec('COMMIT');
        } catch (e) {
          try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          try { db.close(); } catch { /* ignore */ }
          const err = new Error(`Could not upgrade the database to version ${m.v}: ${e.message}. Your data was not changed.`);
          err.code = 'DB_MIGRATION';
          throw err;
        }
      }
    }
    return db;
  }

  close() { try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ } try { this.db.close(); } catch { /* ignore */ } this._stmts.clear(); }

  // ---- helpers -------------------------------------------------------------
  stmt(sql) {
    let s = this._stmts.get(sql);
    if (!s) { s = this.db.prepare(sql); this._stmts.set(sql, s); }
    return s;
  }
  tx(fn) {
    // Re-entrant: the outermost call is a real transaction, nested calls are savepoints.
    if (this._txDepth > 0) {
      const sp = 'sp' + this._txDepth;
      this._txDepth++;
      this.db.exec(`SAVEPOINT ${sp}`);
      try { const r = fn(); this.db.exec(`RELEASE ${sp}`); return r; }
      catch (e) { try { this.db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`); } catch { /* ignore */ } throw e; }
      finally { this._txDepth--; }
    }
    this._txDepth = 1;
    this.db.exec('BEGIN');
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* ignore */ } throw e; }
    finally { this._txDepth = 0; }
  }

  // ---- settings ------------------------------------------------------------
  getSettings() {
    const saved = {};
    for (const r of this.stmt('SELECT key, value FROM settings').all()) {
      try { saved[r.key] = JSON.parse(r.value); } catch { /* skip bad row */ }
    }
    return sanitize(merge(DEFAULTS, saved));
  }
  saveSettings(patch) {
    const next = sanitize(merge(this.getSettings(), patch || {}));
    const up = this.stmt('INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)');
    this.tx(() => { for (const k of Object.keys(DEFAULTS)) up.run(k, JSON.stringify(next[k])); });
    return next;
  }

  // ---- writes (all batched inside one transaction per snapshot) ----------------
  saveSnapshot(ts, snap, readings, coins) {
    ts = Math.round(ts);
    this.tx(() => {
      this.stmt(`INSERT OR REPLACE INTO snapshots
        (ts, score, label, bull_pct, volume_usd, oi_usd, funding, fng, btc_price, eth_price, coins_up, coins_total, comp_json, src)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0)`).run(
        ts, num(snap.score), snap.label || null, num(snap.bullPct), num(snap.volumeUsd), num(snap.oiUsd), num(snap.funding),
        num(snap.fng), num(snap.btc), num(snap.eth), int(snap.coinsUp), int(snap.coinsTotal), JSON.stringify(snap.components || {}));
      const ins = this.stmt(`INSERT OR REPLACE INTO exchange_readings
        (ts, exchange, score, volume_usd, oi_usd, funding, long_pct, taker_buy, coins_up, coins_total, latency_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
      for (const r of readings) {
        ins.run(ts, r.id, num(r.score), num(r.volumeUsd), num(r.oiUsd), num(r.funding), num(r.longPct), num(r.takerBuy),
          int(r.coinsUp), int(r.coinsTotal), int(r.latencyMs));
      }
      if (coins && coins.length) {
        const c = this.stmt(`INSERT OR REPLACE INTO coin_volume (ts, symbol, volume_usd, change_pct, price, oi_usd, funding)
          VALUES (?,?,?,?,?,?,?)`);
        for (const x of coins) c.run(ts, x.symbol, num(x.volumeUsd), num(x.changePct), num(x.price), num(x.oiUsd), num(x.funding));
      }
    });
  }

  saveBackfill(rows) {   // rows: [{ts, score, btc, comp}]
    const ins = this.stmt(`INSERT OR IGNORE INTO snapshots (ts, score, label, bull_pct, btc_price, comp_json, src) VALUES (?,?,?,?,?,?,1)`);
    this.tx(() => { for (const r of rows) ins.run(Math.round(r.ts), num(r.score), r.label || null, num(r.score), num(r.btc), JSON.stringify(r.comp || {})); });
  }

  insertAlert(a) {
    return this.stmt('INSERT INTO alerts(ts, type, severity, title, detail) VALUES (?,?,?,?,?)')
      .run(Math.round(a.ts), a.type, a.severity, a.title, a.detail || '').lastInsertRowid;
  }
  insertSignal(s) {
    return this.stmt('INSERT INTO signals(ts, direction, score, price) VALUES (?,?,?,?)').run(Math.round(s.ts), s.direction, num(s.score), num(s.price)).lastInsertRowid;
  }

  // ---- reads ---------------------------------------------------------------
  latestSnapshot() { return this.stmt('SELECT * FROM snapshots ORDER BY ts DESC LIMIT 1').get() || null; }
  hasLiveHistory() { return !!this.stmt('SELECT 1 x FROM snapshots LIMIT 1').get(); }

  history(rangeMs, bucketMs, now = Date.now()) {
    const b = Math.max(60000, Math.floor(bucketMs));
    const since = now - rangeMs;
    const rawFrom = now - this.getSettings().retention.rawDays * DAY;
    const rows = [];
    const rawSql = `SELECT (ts/${b})*${b} AS t, AVG(score) AS score, MIN(score) AS lo, MAX(score) AS hi,
        AVG(volume_usd) AS volume, AVG(oi_usd) AS oi, AVG(funding) AS funding, AVG(fng) AS fng, AVG(btc_price) AS btc
        FROM snapshots WHERE ts >= ? AND ts <= ? GROUP BY t ORDER BY t`;
    if (since < rawFrom) {
      const hb = Math.max(HOUR, Math.round(b / HOUR) * HOUR);
      rows.push(...this.stmt(`SELECT (ts/${hb})*${hb} AS t, AVG(score) AS score, MIN(score_min) AS lo, MAX(score_max) AS hi,
        AVG(volume_usd) AS volume, AVG(oi_usd) AS oi, AVG(funding) AS funding, AVG(fng) AS fng, AVG(btc_price) AS btc
        FROM snapshots_hourly WHERE ts >= ? AND ts < ? GROUP BY t ORDER BY t`).all(since, rawFrom));
      rows.push(...this.stmt(rawSql).all(rawFrom, now));
    } else {
      rows.push(...this.stmt(rawSql).all(since, now));
    }
    return rows;
  }

  exchangeHistory(rangeMs, bucketMs, now = Date.now()) {
    const b = Math.max(60000, Math.floor(bucketMs));
    const since = now - rangeMs;
    const rawFrom = now - this.getSettings().retention.rawDays * DAY;
    const rawSql = `SELECT (ts/${b})*${b} AS t, exchange, AVG(score) AS score, AVG(volume_usd) AS volume, AVG(oi_usd) AS oi,
        AVG(funding) AS funding, AVG(long_pct) AS longPct, AVG(taker_buy) AS takerBuy
        FROM exchange_readings WHERE ts >= ? AND ts <= ? GROUP BY t, exchange ORDER BY t`;
    const rows = [];
    if (since < rawFrom) {
      const hb = Math.max(HOUR, Math.round(b / HOUR) * HOUR);
      rows.push(...this.stmt(`SELECT (ts/${hb})*${hb} AS t, exchange, AVG(score) AS score, AVG(volume_usd) AS volume, AVG(oi_usd) AS oi,
        AVG(funding) AS funding, AVG(long_pct) AS longPct, AVG(taker_buy) AS takerBuy
        FROM exchange_hourly WHERE ts >= ? AND ts < ? GROUP BY t, exchange ORDER BY t`).all(since, rawFrom));
      rows.push(...this.stmt(rawSql).all(rawFrom, now));
    } else rows.push(...this.stmt(rawSql).all(since, now));
    return rows;
  }

  hotCoins(rangeMs, limit = 20, now = Date.now()) {
    return this.stmt(`SELECT symbol, AVG(volume_usd) AS avgVolume, MAX(volume_usd) AS maxVolume, COUNT(*) AS n
      FROM coin_volume WHERE ts >= ? GROUP BY symbol ORDER BY avgVolume DESC LIMIT ?`).all(now - rangeMs, limit);
  }

  alerts(limit = 100) { return this.stmt('SELECT * FROM alerts ORDER BY ts DESC, id DESC LIMIT ?').all(limit); }
  ackAlerts() { this.stmt('UPDATE alerts SET acked = 1 WHERE acked = 0').run(); }
  unackedAlerts() { return this.stmt('SELECT count(*) c FROM alerts WHERE acked = 0').get().c; }

  signals(limit = 200) { return this.stmt('SELECT * FROM signals ORDER BY ts DESC LIMIT ?').all(limit); }
  openSignals() { return this.stmt("SELECT * FROM signals WHERE status != 'done' ORDER BY ts").all(); }
  updateSignal(id, f) {
    this.stmt('UPDATE signals SET ret_1h = ?, ret_4h = ?, hit_1h = ?, hit_4h = ?, status = ? WHERE id = ?')
      .run(num(f.ret1h), num(f.ret4h), f.hit1h == null ? null : (f.hit1h ? 1 : 0), f.hit4h == null ? null : (f.hit4h ? 1 : 0), f.status, id);
  }
  lastSignal() { return this.stmt('SELECT * FROM signals ORDER BY ts DESC LIMIT 1').get() || null; }
  priceNear(ts, toleranceMs = 20 * MIN) {
    return this.stmt('SELECT btc_price p, ts t FROM snapshots WHERE ts >= ? AND ts <= ? AND btc_price IS NOT NULL ORDER BY ts LIMIT 1')
      .get(ts, ts + toleranceMs) || null;
  }
  signalStats() {
    const d = `CASE direction WHEN 'BULLISH' THEN 1.0 ELSE -1.0 END`;
    const rows = this.stmt(`SELECT direction, COUNT(*) AS total,
        COUNT(hit_1h) AS eval1h, SUM(hit_1h) AS wins1h, AVG(ret_1h * (${d})) AS avg1h,
        COUNT(hit_4h) AS eval4h, SUM(hit_4h) AS wins4h, AVG(ret_4h * (${d})) AS avg4h
        FROM signals GROUP BY direction`).all();
    const all = { total: 0, eval1h: 0, wins1h: 0, eval4h: 0, wins4h: 0 };
    for (const r of rows) for (const k of Object.keys(all)) all[k] += r[k] || 0;
    return { byDirection: rows, all };
  }

  // ---- info / maintenance -----------------------------------------------------
  info() {
    const count = (t) => this.stmt(`SELECT count(*) c FROM ${t}`).get().c;
    const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
    const span = this.stmt('SELECT min(ts) a, max(ts) b FROM snapshots').get();
    return {
      file: this.file, schemaVersion: LATEST, migratedFrom: this.migratedFrom, recoveredFrom: this.recoveredFrom,
      sizeBytes: size(this.file) + size(this.file + '-wal'),
      rows: {
        snapshots: count('snapshots'), exchangeReadings: count('exchange_readings'), coinVolume: count('coin_volume'),
        hourly: count('snapshots_hourly'), alerts: count('alerts'), signals: count('signals')
      },
      oldest: span.a, newest: span.b,
      backups: this.listBackups(),
      exportDir: this.exportDir
    };
  }

  rollup(now = Date.now()) {
    const upTo = Math.floor(now / HOUR) * HOUR;                    // only completed hours
    const from = (this.stmt('SELECT max(ts) m FROM snapshots_hourly').get().m || 0);
    const from2 = (this.stmt('SELECT max(ts) m FROM exchange_hourly').get().m || 0);
    this.tx(() => {
      this.stmt(`INSERT OR REPLACE INTO snapshots_hourly (ts, n, score, score_min, score_max, volume_usd, oi_usd, funding, fng, btc_price)
        SELECT (ts/3600000)*3600000, COUNT(*), AVG(score), MIN(score), MAX(score), AVG(volume_usd), AVG(oi_usd), AVG(funding), AVG(fng), AVG(btc_price)
        FROM snapshots WHERE ts >= ? AND ts < ? GROUP BY 1`).run(from, upTo);
      this.stmt(`INSERT OR REPLACE INTO exchange_hourly (ts, exchange, score, volume_usd, oi_usd, funding, long_pct, taker_buy)
        SELECT (ts/3600000)*3600000, exchange, AVG(score), AVG(volume_usd), AVG(oi_usd), AVG(funding), AVG(long_pct), AVG(taker_buy)
        FROM exchange_readings WHERE ts >= ? AND ts < ? GROUP BY 1, 2`).run(from2, upTo);
    });
  }

  maintain(now = Date.now()) {
    const s = this.getSettings().retention;
    const before = this.info().sizeBytes;
    this.rollup(now);
    const del = {};
    const cut = (days) => now - days * DAY;
    del.snapshots = this.stmt('DELETE FROM snapshots WHERE ts < ?').run(cut(s.rawDays)).changes;
    del.exchangeReadings = this.stmt('DELETE FROM exchange_readings WHERE ts < ?').run(cut(s.rawDays)).changes;
    if (s.hourlyDays > 0) {
      del.hourly = this.stmt('DELETE FROM snapshots_hourly WHERE ts < ?').run(cut(s.hourlyDays)).changes;
      this.stmt('DELETE FROM exchange_hourly WHERE ts < ?').run(cut(s.hourlyDays));
    }
    if (s.coinDays > 0) del.coinVolume = this.stmt('DELETE FROM coin_volume WHERE ts < ?').run(cut(s.coinDays)).changes;
    if (s.alertDays > 0) del.alerts = this.stmt('DELETE FROM alerts WHERE ts < ?').run(cut(s.alertDays)).changes;
    if (s.signalDays > 0) del.signals = this.stmt("DELETE FROM signals WHERE ts < ? AND status = 'done'").run(cut(s.signalDays)).changes;
    try { this.db.exec('PRAGMA incremental_vacuum(5000)'); } catch { /* ignore */ }
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); this.db.exec('PRAGMA optimize'); } catch { /* ignore */ }
    return { deleted: del, sizeBefore: before, sizeAfter: this.info().sizeBytes };
  }

  compact() {            // full VACUUM (manual "Optimise" button)
    const before = this.info().sizeBytes;
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.db.exec('VACUUM');
    return { sizeBefore: before, sizeAfter: this.info().sizeBytes };
  }

  // ---- backup / restore ------------------------------------------------------
  backupTo(dest) {
    if (fs.existsSync(dest)) fs.unlinkSync(dest);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    this.db.exec(`VACUUM INTO ${q(dest)}`);
    return { file: dest, sizeBytes: fs.statSync(dest).size };
  }
  listBackups() {
    try {
      return fs.readdirSync(this.backupDir).filter((f) => f.endsWith('.db')).map((f) => {
        const st = fs.statSync(path.join(this.backupDir, f));
        return { name: f, file: path.join(this.backupDir, f), sizeBytes: st.size, mtime: st.mtimeMs };
      }).sort((a, b) => b.mtime - a.mtime);
    } catch { return []; }
  }
  manualBackup() { return this.backupTo(path.join(this.backupDir, `manual-${stamp()}.db`)); }
  autoBackup(keep = 7) {
    const day = new Date().toISOString().slice(0, 10);
    const f = path.join(this.backupDir, `auto-${day}.db`);
    let made = null;
    if (!fs.existsSync(f)) made = this.backupTo(f);
    const autos = this.listBackups().filter((b) => b.name.startsWith('auto-'));
    for (const old of autos.slice(Math.max(1, keep))) { try { fs.unlinkSync(old.file); } catch { /* ignore */ } }
    return made;
  }
  restoreFrom(src) {
    // Validate the candidate before touching anything.
    let probe;
    try {
      probe = new DatabaseSync(src, { readOnly: true });
      const ver = probe.prepare('PRAGMA user_version').get().user_version;
      const tables = probe.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
      if (!tables.includes('snapshots') || !tables.includes('settings')) throw new Error('This file is not a Market Scanner Pro backup.');
      if (ver > LATEST) throw new Error('This backup was made by a newer version of the app. Please update first.');
      const chk = probe.prepare('PRAGMA quick_check').get();
      if (Object.values(chk)[0] !== 'ok') throw new Error('The backup file is damaged.');
    } catch (e) {
      if (/not a database|malformed|encrypted/i.test(e.message)) throw new Error('This file is not a valid database backup.');
      throw e;
    } finally { try { probe && probe.close(); } catch { /* ignore */ } }

    const safety = path.join(this.backupDir, `before-restore-${stamp()}.db`);
    this.backupTo(safety);                       // always keep what we are replacing
    this.close();
    for (const ext of ['', '-wal', '-shm']) { try { fs.unlinkSync(this.file + ext); } catch { /* none */ } }
    fs.copyFileSync(src, this.file);
    this._open();                                // re-opens and migrates if the backup is older
    return { restoredFrom: src, safetyCopy: safety };
  }

  // ---- CSV export ----------------------------------------------------------------
  _csvDef(kind) {
    const t = "strftime('%Y-%m-%d %H:%M:%S', ts/1000, 'unixepoch')";
    const defs = {
      snapshots: { sql: `SELECT ${t} AS time_utc, ts AS timestamp_ms, score, label, volume_usd, oi_usd, funding, fng, btc_price, eth_price, coins_up, coins_total FROM snapshots WHERE ts >= ? ORDER BY ts` },
      hourly: { sql: `SELECT ${t} AS time_utc, ts AS timestamp_ms, n AS samples, score, score_min, score_max, volume_usd, oi_usd, funding, fng, btc_price FROM snapshots_hourly WHERE ts >= ? ORDER BY ts` },
      exchanges: { sql: `SELECT ${t} AS time_utc, ts AS timestamp_ms, exchange, score, volume_usd, oi_usd, funding, long_pct, taker_buy, coins_up, coins_total, latency_ms FROM exchange_readings WHERE ts >= ? ORDER BY ts, exchange` },
      volume: { sql: `SELECT ${t} AS time_utc, ts AS timestamp_ms, symbol, volume_usd, change_pct, price, oi_usd, funding FROM coin_volume WHERE ts >= ? ORDER BY ts, volume_usd DESC` },
      alerts: { sql: `SELECT ${t} AS time_utc, ts AS timestamp_ms, type, severity, title, detail FROM alerts WHERE ts >= ? ORDER BY ts` },
      signals: { sql: `SELECT ${t} AS time_utc, ts AS timestamp_ms, direction, score, price AS btc_price_at_signal, ret_1h AS btc_change_1h_pct, hit_1h AS correct_1h, ret_4h AS btc_change_4h_pct, hit_4h AS correct_4h, status FROM signals WHERE ts >= ? ORDER BY ts` }
    };
    const def = defs[kind];
    if (!def) throw new Error('Unknown export: ' + kind);
    return def;
  }

  // The whole export as text (used on the phone, where there is no file handle to stream into).
  csvText(kind, sinceMs = 0) {
    const def = this._csvDef(kind);
    let out = '\ufeff', header = false, rows = 0;
    for (const r of this.db.prepare(def.sql).iterate(sinceMs)) {
      if (!header) { out += Object.keys(r).join(',') + '\r\n'; header = true; }
      out += Object.values(r).map(csvEsc).join(',') + '\r\n';
      rows++;
    }
    if (!header) out += 'no_data\r\n';
    return { text: out, rows };
  }

  exportCsv(kind, file, sinceMs = 0) {
    const def = this._csvDef(kind);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(file, 'w');
    let rows = 0, buf = '﻿', header = false;
    const esc = csvEsc;
    try {
      for (const r of this.db.prepare(def.sql).iterate(sinceMs)) {
        if (!header) { buf += Object.keys(r).join(',') + '\r\n'; header = true; }
        buf += Object.values(r).map(esc).join(',') + '\r\n';
        rows++;
        if (buf.length > 256 * 1024) { fs.writeSync(fd, buf); buf = ''; }
      }
      if (!header) buf += 'no_data\r\n';
      fs.writeSync(fd, buf);
    } finally { fs.closeSync(fd); }
    return { file, rows };
  }
}

function csvEsc(v) {
  if (v == null) return '';
  const s = typeof v === 'number' ? String(Math.round(v * 1e8) / 1e8) : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function stamp() { return new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19); }

module.exports = { ScannerDB, MIN, HOUR, DAY, LATEST };
