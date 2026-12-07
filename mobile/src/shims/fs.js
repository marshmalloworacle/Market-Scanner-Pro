'use strict';
// The phone keeps no real files for the database layer (it is stored by the engine), so file calls are inert.
const isDb = (p) => /scanner\.db$/.test(String(p));
module.exports = {
  existsSync: (p) => (isDb(p) ? !!(globalThis.__MSP_DBBYTES && globalThis.__MSP_DBBYTES.length) : false),
  mkdirSync: () => {},
  readdirSync: () => [],
  statSync: (p) => { if (isDb(p)) return { size: (globalThis.__MSP_DBBYTES && globalThis.__MSP_DBBYTES.length) || 0, mtimeMs: Date.now() }; throw new Error('ENOENT'); },
  unlinkSync: () => {},
  renameSync: () => {},
  copyFileSync: () => { throw new Error('Not supported on the phone'); },
  openSync: () => { throw new Error('Not supported on the phone'); },
  writeSync: () => {},
  closeSync: () => {}
};
