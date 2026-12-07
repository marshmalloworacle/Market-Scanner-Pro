'use strict';
const join = (...p) => p.filter(Boolean).join('/').replace(/\/{2,}/g, '/');
module.exports = {
  join,
  dirname: (p) => String(p).replace(/\/[^/]*$/, '') || '/',
  basename: (p) => String(p).split('/').pop(),
  normalize: (p) => String(p).replace(/\/{2,}/g, '/'),
  sep: '/'
};
