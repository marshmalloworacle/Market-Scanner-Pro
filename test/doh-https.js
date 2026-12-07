'use strict';
// Proves the secure-DNS route really connects: a hostname that normal DNS cannot resolve is reached by IP
// while the TLS certificate is still checked against the real hostname. Run by run-tests.js as a child process.
const https = require('https'), fs = require('fs'), path = require('path');
const D = require('../src/engine/doh');
const dir = process.argv[2];
const server = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) }, (req, res) => {
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: 1, host: req.headers.host, path: req.url }));
});
server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  D._cache.set('blocked-exchange.test', { ips: ['127.0.0.1'], exp: Date.now() + 60000 });
  try {
    const r = await D.dohFetch(`https://blocked-exchange.test:${port}/v5/market/time?x=1`, { headers: { Accept: 'application/json' } });
    const j = await r.json();
    if (!(r.ok && j.ok === 1 && j.path === '/v5/market/time?x=1' && j.host.startsWith('blocked-exchange.test'))) throw new Error('unexpected ' + JSON.stringify(j));
    // wrong certificate name must be rejected (no silent insecure connection)
    D._cache.set('other-name.test', { ips: ['127.0.0.1'], exp: Date.now() + 60000 });
    let rejected = false;
    try { await D.dohFetch(`https://other-name.test:${port}/`); } catch { rejected = true; }
    if (!rejected) throw new Error('certificate name mismatch was accepted');
    console.log('DOH_HTTPS_OK'); process.exit(0);
  } catch (e) { console.log('DOH_HTTPS_FAIL ' + e.message); process.exit(1); }
});
