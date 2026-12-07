'use strict';
// Builds www/ for the Android app: the same screens as the PC app + the scanner engine bundled for the phone.
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');
const www = path.join(__dirname, 'www');
fs.rmSync(www, { recursive: true, force: true });
fs.mkdirSync(www, { recursive: true });

const shim = (f) => path.join(__dirname, 'src', 'shims', f);
const nodeShims = {
  name: 'node-shims',
  setup(b) {
    b.onResolve({ filter: /^(node:)?sqlite$/ }, () => ({ path: shim('sqlite.js') }));
    b.onResolve({ filter: /^(node:)?fs$/ }, () => ({ path: shim('fs.js') }));
    b.onResolve({ filter: /^(node:)?path$/ }, () => ({ path: shim('path.js') }));
    b.onResolve({ filter: /^events$/ }, () => ({ path: require.resolve('events/') }));
    b.onResolve({ filter: /^(node:)?(crypto|fs|path|os|worker_threads)$/, namespace: 'file' }, (a) => (a.importer.includes('sql.js') ? { path: a.path, namespace: 'empty' } : undefined));
    b.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ contents: 'module.exports = {};' }));
    b.onResolve({ filter: /[\\/]doh(\.js)?$/ }, (a) => (a.importer.includes(path.join('src', 'engine')) ? { path: shim('doh-stub.js') } : undefined));
  }
};

(async () => {
await esbuild.build({
  entryPoints: [path.join(__dirname, 'src', 'engine-entry.js')],
  bundle: true, format: 'iife', target: 'chrome100', minify: true, sourcemap: false,
  outfile: path.join(www, 'engine.js'),
  loader: { '.wasm': 'binary' },
  plugins: [nodeShims],
  banner: { js: "globalThis.process=globalThis.process||{env:{},platform:'android',nextTick:function(f){var a=[].slice.call(arguments,1);Promise.resolve().then(function(){f.apply(null,a)})}};globalThis.global=globalThis;" },
  logLevel: 'warning'
});

for (const f of ['app.js', 'styles.css']) fs.copyFileSync(path.join(root, 'renderer', f), path.join(www, f));
let html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
html = html
  .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https: http:">`)
  .replace('<meta name="viewport" content="width=device-width, initial-scale=1">', '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n<meta name="theme-color" content="#0a1014">')
  .replace('<script src="app.js"></script>', '<script src="engine.js"></script>\n<script src="app.js"></script>');
fs.writeFileSync(path.join(www, 'index.html'), html);
console.log('www built:', fs.readdirSync(www).map((f) => f + ' ' + Math.round(fs.statSync(path.join(www, f)).size / 1024) + 'KB').join(', '));
})().catch((e) => { console.error(e.message); process.exit(1); });
