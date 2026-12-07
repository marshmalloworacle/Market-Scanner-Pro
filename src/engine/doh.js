'use strict';
// Secure-DNS fallback (desktop). Some internet providers do not resolve certain exchange addresses
// ("cannot find address"). This looks the address up through Cloudflare / Google over encrypted HTTPS
// (DNS-over-HTTPS, reached by IP so it does not depend on the provider's DNS) and then connects normally,
// with the real hostname for the TLS certificate check - so the connection is exactly as secure as before.

const https = require('https');

const PROVIDERS = [
  { host: '1.1.1.1', path: (n) => `/dns-query?name=${n}&type=A` },
  { host: '8.8.8.8', path: (n) => `/resolve?name=${n}&type=A` },
  { host: '1.0.0.1', path: (n) => `/dns-query?name=${n}&type=A` },
  { host: '8.8.4.4', path: (n) => `/resolve?name=${n}&type=A` }
];
const cache = new Map();   // name -> { ips, exp }
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

function parseAnswer(json) {
  const a = ((json && json.Answer) || []).filter((r) => r && r.type === 1 && IPV4.test(String(r.data)));
  if (!a.length) return null;
  return { ips: a.map((r) => r.data), ttl: Math.max(30, Math.min(300, Math.min(...a.map((r) => Number(r.TTL) || 60)))) };
}

function getJsonByIp(p, name, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: p.host, path: p.path(encodeURIComponent(name)), method: 'GET', headers: { Accept: 'application/dns-json' }, timeout: timeoutMs }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(new Error('too large')); });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function resolveName(name) {
  const hit = cache.get(name);
  if (hit && hit.exp > Date.now()) return hit.ips;
  for (const p of PROVIDERS) {
    try {
      const r = parseAnswer(await getJsonByIp(p, name, 4000));
      if (r) { cache.set(name, { ips: r.ips, exp: Date.now() + r.ttl * 1000 }); return r.ips; }
    } catch { /* try the next provider */ }
  }
  const err = new Error('Secure DNS lookup failed (could not reach Cloudflare or Google DNS either)');
  err.userMessage = true; err.kind = 'dns';
  throw err;
}

// fetch-like: returns { ok, status, text(), json() }
async function dohFetch(url, { signal, headers } = {}) {
  const u = new URL(url);
  const ips = await resolveName(u.hostname);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: u.hostname, servername: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: 'GET', headers: headers || {},
      lookup: (_h, o, cb) => { const list = ips.map((address) => ({ address, family: 4 })); if (o && o.all) cb(null, list); else cb(null, list[0].address, 4); }
    }, (res) => {
      const chunks = []; let size = 0;
      res.on('data', (c) => { size += c.length; if (size > 30e6) return req.destroy(new Error('Response too large')); chunks.push(c); });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: async () => body, json: async () => JSON.parse(body) });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (signal) {
      const abort = () => { const e = new Error('Timed out'); e.name = 'AbortError'; req.destroy(e); };
      if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
    }
    req.end();
  });
}

module.exports = { dohFetch, resolveName, parseAnswer, _cache: cache };
