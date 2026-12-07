'use strict';
// Stand-in for Node's built-in "node:sqlite" on the phone, backed by sql.js (SQLite compiled to WebAssembly).
// It offers exactly the small API surface the app's database layer uses, so the same database code runs on
// the PC and on Android with no changes. The whole database lives in memory and is saved to the phone's
// storage by the engine (see engine-entry.js).

function norm(params) { return params.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v)); }

class StatementSync {
  constructor(owner, sql) { this.owner = owner; this.sql = sql; }
  _open(params) {
    const st = this.owner._db.prepare(this.sql);
    if (params.length) st.bind(norm(params));
    return st;
  }
  get(...params) { const st = this._open(params); try { return st.step() ? st.getAsObject() : undefined; } finally { st.free(); } }
  all(...params) { const st = this._open(params); try { const out = []; while (st.step()) out.push(st.getAsObject()); return out; } finally { st.free(); } }
  run(...params) {
    const st = this._open(params);
    try { while (st.step()) { /* run to completion */ } } finally { st.free(); }
    const changes = this.owner._db.getRowsModified();
    let last = 0;
    try { last = this.owner._db.exec('SELECT last_insert_rowid()')[0].values[0][0]; } catch { /* ignore */ }
    return { changes, lastInsertRowid: last };
  }
  *iterate(...params) { const st = this._open(params); try { while (st.step()) yield st.getAsObject(); } finally { st.free(); } }
}

class DatabaseSync {
  constructor(file) {
    const SQL = globalThis.__MSP_SQL;
    if (!SQL) throw new Error('SQLite engine is not loaded yet');
    const bytes = /scanner\.db$/.test(String(file)) ? globalThis.__MSP_DBBYTES : null;
    this._db = bytes && bytes.length ? new SQL.Database(bytes) : new SQL.Database();
  }
  exec(sql) { this._db.exec(sql); }
  prepare(sql) { return new StatementSync(this, sql); }
  close() { try { this._db.close(); } catch { /* already closed */ } }
  exportBytes() { return this._db.export(); }
}

module.exports = { DatabaseSync };
