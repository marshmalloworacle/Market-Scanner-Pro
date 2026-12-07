'use strict';
/* Market Scanner Pro - dashboard. Plain JS + hand-drawn SVG: no libraries, works fully offline. */

// ------------------------------------------------------------------ helpers
const $ = (s, r = document) => r.querySelector(s);
const el = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function usd(v, d = 2) {
  if (v == null || !Number.isFinite(v)) return '–';
  const a = Math.abs(v);
  if (a >= 1e12) return '$' + (v / 1e12).toFixed(d) + 'T';
  if (a >= 1e9) return '$' + (v / 1e9).toFixed(d) + 'B';
  if (a >= 1e6) return '$' + (v / 1e6).toFixed(d > 1 ? 1 : d) + 'M';
  if (a >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'K';
  return '$' + v.toFixed(2);
}
function price(v) {
  if (v == null) return '–';
  if (v >= 1000) return '$' + Math.round(v).toLocaleString('en-US');
  if (v >= 1) return '$' + v.toFixed(2);
  if (v >= 0.01) return '$' + v.toFixed(4);
  return '$' + v.toPrecision(3);
}
const pct = (v, d = 2, sign = true) => (v == null || !Number.isFinite(v) ? '–' : (sign && v > 0 ? '+' : '') + v.toFixed(d) + '%');
const dirClass = (v) => (v == null ? 'flat' : v > 0.05 ? 'up' : v < -0.05 ? 'down' : 'flat');
const arrow = (v) => (v == null ? '' : v > 0.05 ? '▲ ' : v < -0.05 ? '▼ ' : '');
function ago(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  return Math.round(s / 86400) + ' d ago';
}
const bytes = (n) => (n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB');
const when = (ts) => new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

async function api(path, opt) {
  const res = await fetch(path, opt && opt.body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(opt.body) } : opt);
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || 'Request failed');
  return j;
}
function toast(msg, ms = 4200) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => { t.hidden = true; }, ms);
}

// ------------------------------------------------------------------ state
const VENUE_COLORS = { binance: '--c4', bybit: '--c1', okx: '--c3', bitget: '--c2' };
const venueColor = (id) => css(VENUE_COLORS[id] || '--c1');
const VENUE_NAMES = { binance: 'Binance', bybit: 'Bybit', okx: 'OKX', bitget: 'Bitget' };
const venueName = (id) => VENUE_NAMES[id] || id;
const S = { coin: 'BTC', coinIv: '1h', coinData: null, coinSeq: 0, page: 'overview', range: '1d', volN: 80, volWin: 24, live: null, settings: null, connected: false, data: {}, unacked: 0 };
const PAGES = [
  ['overview', 'Overview', 'M3 12h4l3-8 4 16 3-8h4', 'The market mood right now, and how it got here'],
  ['volume', 'Volume', 'M4 20V10M10 20V4M16 20v-7M22 20V8', 'Where traders are putting their money'],
  ['coin', 'Coin', 'M4 19V9M9 19V5M14 19v-7M19 19V8M2 21h20', 'One coin: price, volume, long/short crowd, open interest and funding'],
  ['exchanges', 'Exchanges', 'M3 7h18M3 12h18M3 17h18', 'Each exchange on its own, side by side'],
  ['signals', 'Signals & alerts', 'M12 3a6 6 0 0 0-6 6v4l-2 3h16l-2-3V9a6 6 0 0 0-6-6zM10 20a2 2 0 0 0 4 0', 'What the scanner flagged, and whether it was right'],
  ['data', 'Data & backup', 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zm0 0v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6', 'Your saved history, backups and exports'],
  ['settings', 'Settings', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19 12l2-1-1-3-2 .5-1.5-1.5.5-2-3-1-1 2h-2l-1-2-3 1 .5 2L6 8.500 4 8l-1 3 2 1v2l-2 1 1 3 2-.5L7.500 19l-.5 2 3 1 1-2h2l1 2 3-1-.5-2 1.500-1.500 2 .5 1-3-2-1z', 'Make the scanner work your way']
];

// ------------------------------------------------------------------ theme
const ICON_SUN = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5L19 19M5 19l1.5-1.5M17.5 6.5L19 5"/></svg>';
const ICON_MOON = '<svg viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 1 1 9.500 4a6.500 6.500 0 0 0 10.500 10.500z"/></svg>';
const ICON_AUTO = '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg>';
function effectiveTheme(pref) { return pref === 'light' || pref === 'dark' ? pref : (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'); }
function applyTheme(pref) {
  document.documentElement.dataset.theme = effectiveTheme(pref);
  const b = $('#themeBtn');
  const name = pref === 'light' ? 'Day mode' : pref === 'dark' ? 'Night mode' : 'Match Windows';
  b.innerHTML = (pref === 'light' ? ICON_SUN : pref === 'dark' ? ICON_MOON : ICON_AUTO) + `<span>${name}</span>`;
  b.title = 'Click to change the theme';
  if (S.settings) redraw();
}
$('#themeBtn').addEventListener('click', async () => {
  const order = ['dark', 'light', 'auto'];
  const cur = (S.settings && S.settings.theme) || 'auto';
  const next = order[(order.indexOf(cur) + 1) % 3];
  S.settings = await api('/api/settings', { body: { theme: next } });
  applyTheme(next);
});
matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { if (S.settings && S.settings.theme === 'auto') applyTheme('auto'); });

// ------------------------------------------------------------------ tooltip
const tip = $('#tip');
function showTip(html, x, y) {
  tip.innerHTML = html; tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  tip.style.left = clamp(x + 16, 8, innerWidth - w - 8) + 'px';
  tip.style.top = clamp(y + 16, 8, innerHeight - h - 8) + 'px';
}
const hideTip = () => { tip.hidden = true; };

// ------------------------------------------------------------------ charts (SVG)
const redrawers = new Set();
function mountChart(host, draw) {
  const run = () => { if (host.isConnected) { host.innerHTML = ''; draw(host, host.clientWidth || 600); } };
  run();
  const ro = new ResizeObserver(() => run());
  ro.observe(host);
  const rec = { run, ro, host };
  redrawers.add(rec);
  return rec;
}
function clearCharts() { for (const r of redrawers) r.ro.disconnect(); redrawers.clear(); hideTip(); }
function redraw() { for (const r of redrawers) r.run(); renderLiveParts(); }

function rangeMs(r) { const m = /^(\d+(?:\.\d+)?)([mhd])$/.exec(String(r)); return m ? m[1] * { m: 6e4, h: 36e5, d: 864e5 }[m[2]] : 864e5; }
function tickFmt(range) {
  return rangeMs(range) <= 36 * 36e5
    ? (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : (t) => new Date(t).toLocaleDateString([], { weekday: 'short', day: 'numeric' });
}
const tipTime = (t) => new Date(t).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/* line chart. series: [{name,color,pts:[[t,v]]}]  opts: {min,max,height,bands,fmt,range,baseline} */
function lineChart(host, w, series, o = {}) {
  const H = o.height || 260, m = { l: 40, r: 16, t: 10, b: 24 };
  const all = series.flatMap((s) => s.pts);
  if (!all.length) { host.innerHTML = '<div class="empty">History will fill in here as the scanner collects readings.</div>'; return; }
  let t0 = Math.min(...all.map((p) => p[0])), t1 = Math.max(...all.map((p) => p[0]));
  if (t1 === t0) t1 = t0 + 60000;
  let y0 = o.min != null ? o.min : Math.min(...all.map((p) => p[1])), y1 = o.max != null ? o.max : Math.max(...all.map((p) => p[1]));
  if (y1 === y0) { y0 -= 1; y1 += 1; }
  const X = (t) => m.l + ((t - t0) / (t1 - t0)) * (w - m.l - m.r), Y = (v) => m.t + (1 - (v - y0) / (y1 - y0)) * (H - m.t - m.b);
  let g = '';
  if (o.bands) for (const b of o.bands) g += `<rect x="${m.l}" width="${w - m.l - m.r}" y="${Y(b.to)}" height="${Math.max(0, Y(b.from) - Y(b.to))}" fill="${b.color}" opacity="${b.opacity || .08}"/>`;
  const ticks = o.yTicks || [y0, (y0 + y1) / 2, y1];
  for (const v of ticks) g += `<line class="grid-l" x1="${m.l}" x2="${w - m.r}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${m.l - 8}" y="${Y(v) + 4}" text-anchor="end">${(o.fmt || ((x) => Math.round(x)))(v)}</text>`;
  const nx = Math.max(2, Math.floor((w - m.l) / 110)), tf = tickFmt(o.range);
  for (let i = 0; i <= nx; i++) { const t = t0 + ((t1 - t0) * i) / nx; g += `<text x="${X(t)}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : i === nx ? 'end' : 'middle'}">${tf(t)}</text>`; }
  g += `<line class="axis-l" x1="${m.l}" x2="${w - m.r}" y1="${H - m.b}" y2="${H - m.b}"/>`;
  if (o.baseline != null) g += `<line x1="${m.l}" x2="${w - m.r}" y1="${Y(o.baseline)}" y2="${Y(o.baseline)}" stroke="${css('--axis')}" stroke-dasharray="4 4"/>`;
  series.forEach((s, si) => {
    const pts = s.pts.map((p) => [X(p[0]), Y(p[1])]);
    const d = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join('');
    if (o.area && si === 0) g += `<path d="${d}L${pts[pts.length - 1][0]},${H - m.b}L${pts[0][0]},${H - m.b}Z" fill="${s.color}" opacity=".12"/>`;
    g += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    const last = pts[pts.length - 1];
    g += `<circle cx="${last[0]}" cy="${last[1]}" r="4" fill="${s.color}" stroke="${css('--surface')}" stroke-width="2"/>`;
  });
  const svg = el(`<svg viewBox="0 0 ${w} ${H}" height="${H}" role="img" aria-label="${esc(o.label || 'Line chart')}">${g}<line id="xh" y1="${m.t}" y2="${H - m.b}" stroke="${css('--muted')}" stroke-dasharray="3 3" style="display:none"/><rect x="${m.l}" y="0" width="${w - m.l - m.r}" height="${H}" fill="transparent"/></svg>`);
  const xh = svg.querySelector('#xh');
  svg.addEventListener('mousemove', (e) => {
    const r = svg.getBoundingClientRect(); const px = ((e.clientX - r.left) / r.width) * w;
    const t = t0 + ((px - m.l) / (w - m.l - m.r)) * (t1 - t0);
    const rows = series.map((s) => { let best = null; for (const p of s.pts) if (!best || Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p; return { s, p: best }; }).filter((x) => x.p);
    if (!rows.length) return;
    const tt = rows[0].p[0]; xh.setAttribute('x1', X(tt)); xh.setAttribute('x2', X(tt)); xh.style.display = '';
    showTip(`<b>${tipTime(tt)}</b>` + rows.map((x) => `<div class="r2"><span><i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${x.s.color};margin-right:6px"></i>${esc(x.s.name)}</span><span>${(o.tipFmt || o.fmt || ((v) => v.toFixed(1)))(x.p[1])}</span></div>`).join(''), e.clientX, e.clientY);
  });
  svg.addEventListener('mouseleave', () => { xh.style.display = 'none'; hideTip(); });
  host.appendChild(svg);
}

/* bar chart. bars: [{t,v,color,tip}] */
function barChart(host, w, bars, o = {}) {
  const H = o.height || 190, m = { l: 48, r: 16, t: 10, b: 24 };
  if (!bars.length) { host.innerHTML = '<div class="empty">Volume history will appear here as snapshots are saved.</div>'; return; }
  const t0 = bars[0].t, t1 = bars[bars.length - 1].t, span = Math.max(1, t1 - t0);
  const ymax = Math.max(...bars.map((b) => b.v)) * 1.08 || 1;
  const bw = Math.max(2, Math.min(26, ((w - m.l - m.r) / bars.length) * 0.8));
  const X = (t) => m.l + ((t - t0) / span) * (w - m.l - m.r - bw) , Y = (v) => m.t + (1 - v / ymax) * (H - m.t - m.b);
  let g = '';
  for (const v of [0, ymax / 2, ymax]) g += `<line class="grid-l" x1="${m.l}" x2="${w - m.r}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${m.l - 8}" y="${Y(v) + 4}" text-anchor="end">${o.fmt(v)}</text>`;
  const nx = Math.max(2, Math.floor((w - m.l) / 110)), tf = tickFmt(o.range);
  for (let i = 0; i <= nx; i++) { const t = t0 + (span * i) / nx; g += `<text x="${X(t) + bw / 2}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : i === nx ? 'end' : 'middle'}">${tf(t)}</text>`; }
  bars.forEach((b, i) => { g += `<rect data-i="${i}" x="${X(b.t).toFixed(1)}" y="${Y(b.v).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, H - m.b - Y(b.v)).toFixed(1)}" rx="${Math.min(3, bw / 2)}" fill="${b.color}"/>`; });
  const svg = el(`<svg viewBox="0 0 ${w} ${H}" height="${H}" role="img" aria-label="${esc(o.label || 'Bar chart')}">${g}</svg>`);
  svg.addEventListener('mousemove', (e) => { const r = e.target.closest('rect[data-i]'); if (!r) return hideTip(); const b = bars[+r.dataset.i]; showTip(`<b>${tipTime(b.t)}</b><div class="r2"><span>${o.name || 'Volume'}</span><span>${o.fmt(b.v)}</span></div>${b.tip || ''}`, e.clientX, e.clientY); });
  svg.addEventListener('mouseleave', hideTip);
  host.appendChild(svg);
}

/* squarified treemap */
function squarify(items, x, y, w, h) {
  const out = []; let rest = items.slice(); const total = rest.reduce((a, i) => a + i.v, 0); if (!total) return out;
  const scale = (w * h) / total; rest = rest.map((i) => ({ ...i, a: i.v * scale }));
  const worst = (row, side) => { const s = row.reduce((a, i) => a + i.a, 0); const mx = Math.max(...row.map((i) => i.a)), mn = Math.min(...row.map((i) => i.a)); return Math.max((side * side * mx) / (s * s), (s * s) / (side * side * mn)); };
  while (rest.length) {
    const side = Math.min(w, h); const row = [rest.shift()];
    while (rest.length && worst([...row, rest[0]], side) <= worst(row, side)) row.push(rest.shift());
    const s = row.reduce((a, i) => a + i.a, 0);
    if (w >= h) { const rw = s / h; let yy = y; for (const i of row) { const ih = i.a / rw; out.push({ ...i, x, y: yy, w: rw, h: ih }); yy += ih; } x += rw; w -= rw; }
    else { const rh = s / w; let xx = x; for (const i of row) { const iw = i.a / rh; out.push({ ...i, x: xx, y, w: iw, h: rh }); xx += iw; } y += rh; h -= rh; }
  }
  return out;
}
function heatColor(ch) {
  if (ch == null) return css('--flat');
  const k = clamp(Math.abs(ch) / 8, 0, 1), base = css('--flat'), tgt = css(ch >= 0 ? '--bull' : '--bear');
  return `color-mix(in srgb, ${tgt} ${Math.round(28 + k * 72)}%, ${base})`;
}
function drawTreemap(host, coins, n, win = '24h') {
  const list = coins.slice(0, n).filter((c) => c.volumeUsd > 0);
  const W = host.clientWidth, H = host.clientHeight;
  if (!list.length || !W) { host.innerHTML = '<div class="empty">Waiting for market data…</div>'; return; }
  const total = coins.reduce((a, c) => a + c.volumeUsd, 0);
  // Tile area follows volume^0.62: still clearly "bigger = busier", but small coins stay readable.
  const tiles = squarify(list.map((c) => ({ c, v: Math.pow(c.volumeUsd, 0.62) })), 0, 0, W, H);
  host.innerHTML = tiles.map((t, i) => {
    const c = t.c, tiny = t.w < 38 || t.h < 24, big = t.w > 110 && t.h > 70, mid = t.w > 70 && t.h > 48;
    const strong = c.changePct != null && Math.abs(c.changePct) > 1.2;
    return `<button class="tile ${big ? '' : mid ? 'md' : 'sm'}" data-i="${i}" style="left:${t.x + 1}px;top:${t.y + 1}px;width:${Math.max(0, t.w - 2)}px;height:${Math.max(0, t.h - 2)}px;background:${heatColor(c.changePct)};${strong ? '' : 'color:var(--text)'}">${tiny ? '' : `<b>${esc(c.symbol)}</b><span>${arrow(c.changePct)}${pct(c.changePct, 1)}</span><small>${usd(c.volumeUsd, 1)} · ${(c.volumeUsd / total * 100).toFixed(1)}%</small>`}</button>`;
  }).join('');
  host.onmousemove = (e) => {
    const b = e.target.closest('.tile'); if (!b) return hideTip();
    const c = tiles[+b.dataset.i].c;
    const ven = Object.entries(c.venues || {}).sort((a, z) => z[1] - a[1]).map(([id, v]) => `<div class="r2"><span>${esc(id)}</span><span>${usd(v, 1)}</span></div>`).join('');
    showTip(`<b>${esc(c.symbol)}/USDT · ${price(c.price)}</b><div class="r2"><span>${win} change</span><span class="${dirClass(c.changePct)}">${arrow(c.changePct)}${pct(c.changePct)}</span></div><div class="r2"><span>${win} volume</span><span>${usd(c.volumeUsd)}</span></div><div class="r2"><span>Share of market</span><span>${(c.volumeUsd / total * 100).toFixed(2)}%</span></div>${c.funding != null ? `<div class="r2"><span>Funding</span><span>${(c.funding * 100).toFixed(4)}%</span></div>` : ''}${ven}`, e.clientX, e.clientY);
  };
  host.onmouseleave = hideTip;
  host.onclick = (e) => { const b = e.target.closest('.tile'); if (b) openCoin(tiles[+b.dataset.i].c.symbol); };
}

// Coins shown on the Volume page: the chosen top-N, measured over the chosen window (24h = exchange total).
function coinOpts() {
  const list = ((S.settings && S.settings.view && S.settings.view.coins) || [40, 80, 150, 200, 300, 500, 600]);
  const sel = (v) => (S.volN === v ? 'selected' : '');
  return list.map((n) => `<option value="${n}" ${sel(n)}>Top ${n}</option>`).join('') + `<option value="all" ${S.volN >= 100000 ? 'selected' : ''}>All</option>` + (list.includes(S.volN) || S.volN >= 100000 ? '' : `<option value="" selected>Top ${S.volN}</option>`);
}
function volView(st) {
  const w = S.volWin, wv = st.windowVol, n = S.volN >= 100000 ? 1e9 : S.volN;
  if (w === 24 || !wv) return { coins: st.coins.slice(0, n), label: '24h', note: w !== 24 && !wv ? (st.windowVolError ? 'Hourly volume is unavailable right now: ' + st.windowVolError : 'Measuring hourly volume… this takes a few seconds.') : '' };
  const i = wv.hours.indexOf(w);
  const list = st.coins.filter((c) => wv.coins[c.symbol]).map((c) => ({ ...c, volumeUsd: wv.coins[c.symbol].v[i], changePct: wv.coins[c.symbol].c[i] != null ? wv.coins[c.symbol].c[i] : c.changePct, venues: {} }))
    .sort((a, b) => b.volumeUsd - a.volumeUsd).slice(0, n);
  const short = n > wv.depth ? ` Hourly volume is measured for the busiest ${wv.depth} coins (change this in Settings).` : '';
  return { coins: list, label: w + 'h', note: `Volume actually traded in the last ${w} hour${w === 1 ? '' : 's'}; colour is the price change over the same hours.${short}` };
}

// ------------------------------------------------------------------ gauge
function arcPath(cx, cy, r, a0, a1) {   // a in 0..100 meter units
  const f = (a) => { const th = Math.PI + (a / 100) * Math.PI; return [cx + r * Math.cos(th), cy + r * Math.sin(th)]; };
  const [x0, y0] = f(a0), [x1, y1] = f(a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 0 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}
function gaugeSvg() {
  const segs = [[0, 25, '--bear', 1], [25, 42, '--bear', .55], [42, 58, '--flat', 1], [58, 75, '--bull', .55], [75, 100, '--bull', 1]];
  const arcs = segs.map(([a, b, c, o]) => `<path d="${arcPath(150, 150, 118, a + .6, b - .6)}" fill="none" stroke="${css(c)}" stroke-opacity="${o}" stroke-width="22" stroke-linecap="butt"/>`).join('');
  let ticks = '';
  for (let v = 0; v <= 100; v += 25) { const th = Math.PI + (v / 100) * Math.PI; ticks += `<text x="${150 + 142 * Math.cos(th)}" y="${150 + 142 * Math.sin(th) + 4}" text-anchor="middle" font-size="11" fill="${css('--faint')}">${v}</text>`; }
  return `<svg class="gauge" viewBox="0 0 300 178" role="img" aria-label="Market sentiment meter">
    ${arcs}${ticks}
    <text x="28" y="172" font-size="12" fill="${css('--bear-ink')}" font-weight="600">Bearish</text>
    <text x="272" y="172" font-size="12" fill="${css('--bull-ink')}" font-weight="600" text-anchor="end">Bullish</text>
    <g class="needle" id="needle" style="transform:rotate(0deg)"><path d="M150 150L146 62L150 40L154 62Z" fill="${css('--text')}"/><circle cx="150" cy="150" r="9" fill="${css('--surface')}" stroke="${css('--text')}" stroke-width="3"/></g>
  </svg><div class="gscore num" id="gScore">–</div>`;
}
const needleAngle = (score) => (clamp(score == null ? 50 : score, 0, 100) - 50) * 1.8;

// ------------------------------------------------------------------ pages
const ICON_UP = '<svg viewBox="0 0 24 24"><path d="M12 4l9 15H3z"/></svg>';
const ICON_DOWN = '<svg viewBox="0 0 24 24"><path d="M12 20L3 5h18z"/></svg>';
const COMP_NAMES = { momentum: ['Price momentum', 'How far prices moved over 24h, weighted by volume, plus how many coins are rising'], taker: ['Buy vs sell pressure', 'Share of recent trading that was aggressive buying'], longShort: ['Long vs short traders', 'Share of accounts holding long positions'], fearGreed: ['Fear & Greed index', 'Public crowd-mood index, updated daily'] };

// Time range picker: hour buttons, day buttons (both editable in Settings) and a box for any custom length.
function rangeSwitch() {
  const v = (S.settings && S.settings.view) || { hours: [1, 2, 3, 4, 5, 6], days: [1, 2, 3, 5, 7, 14, 30] };
  const grp = (label, list, u) => `<div class="seg" role="group" aria-label="${label}">${list.map((n) => `<button type="button" data-r="${n}${u}" aria-pressed="${S.range === n + u}" title="Last ${n} ${label.toLowerCase()}">${n}${u}</button>`).join('')}</div>`;
  const m = /^(\d+(?:\.\d+)?)([hd])$/.exec(S.range);
  const isPreset = (u, list) => m && m[2] === u && list.includes(+m[1]);
  const custom = m && !isPreset('h', v.hours) && !isPreset('d', v.days);
  const b = el(`<div class="rng">${grp('Hours', v.hours, 'h')}${grp('Days', v.days, 'd')}<form class="seg cust" aria-label="Custom range"><input type="number" min="1" max="8760" step="1" inputmode="numeric" placeholder="Custom" aria-label="Custom length" value="${custom ? m[1] : ''}"><select aria-label="Unit"><option value="h" ${custom && m[2] === 'h' ? 'selected' : ''}>hours</option><option value="d" ${custom && m[2] === 'd' ? 'selected' : ''}>days</option></select><button type="submit">Show</button></form></div>`);
  const press = () => { for (const x of b.querySelectorAll('button[data-r]')) x.setAttribute('aria-pressed', x.dataset.r === S.range); };
  b.addEventListener('click', (e) => { const k = e.target.closest('button[data-r]')?.dataset.r; if (!k) return; S.range = k; b.querySelector('input').value = ''; press(); loadHistory(); });
  b.querySelector('form').addEventListener('submit', (e) => {
    e.preventDefault();
    const n = Math.round(+b.querySelector('input').value), u = b.querySelector('select').value;
    if (!(n >= 1)) return;
    S.range = Math.min(n, u === 'h' ? 8760 : 365) + u; press(); loadHistory();
  });
  return b;
}

// ------------------------------------------------------------------ one coin in detail
function candleChart(host, w, candles, o = {}) {
  if (!candles.length) { host.innerHTML = '<div class="empty">No price history for this coin from the connected exchanges.</div>'; return; }
  const H = o.height || 360, VH = 72, gap = 10, m = { l: 62, r: 10, t: 10, b: 24 };
  const PB = H - m.b - VH - gap;                       // bottom of price pane
  const n = candles.length, plotW = w - m.l - m.r, step = plotW / n, bw = Math.max(1, Math.min(14, step * 0.68));
  let lo = Math.min(...candles.map((c) => c.l)), hi = Math.max(...candles.map((c) => c.h));
  const padv = (hi - lo) * 0.06 || hi * 0.01 || 1; lo -= padv; hi += padv;
  const X = (i) => m.l + step * (i + 0.5), Y = (v) => m.t + (1 - (v - lo) / (hi - lo)) * (PB - m.t);
  const vmax = Math.max(...candles.map((c) => c.q || c.v || 0)) || 1, VY = (v) => H - m.b - (v / vmax) * (VH - 4);
  const up = css('--bull'), dn = css('--bear');
  let g = '';
  for (let i = 0; i <= 4; i++) { const v = lo + ((hi - lo) * i) / 4; g += `<line class="grid-l" x1="${m.l}" x2="${w - m.r}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${m.l - 8}" y="${Y(v) + 4}" text-anchor="end">${price(v)}</text>`; }
  const nx = Math.max(2, Math.floor(plotW / 110)), span = candles[n - 1].t - candles[0].t, tf = span <= 36 * 36e5 ? (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : (t) => new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' });
  for (let i = 0; i <= nx; i++) { const idx = Math.min(n - 1, Math.round(((n - 1) * i) / nx)); g += `<text x="${X(idx)}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : i === nx ? 'end' : 'middle'}">${tf(candles[idx].t)}</text>`; }
  candles.forEach((c, i) => {
    const col = c.c >= c.o ? up : dn, x = X(i);
    g += `<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${Y(c.h).toFixed(1)}" y2="${Y(c.l).toFixed(1)}" stroke="${col}" stroke-width="1"/>`;
    const y1 = Y(Math.max(c.o, c.c)), y2 = Y(Math.min(c.o, c.c));
    g += `<rect x="${(x - bw / 2).toFixed(1)}" y="${y1.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, y2 - y1).toFixed(1)}" fill="${col}"/>`;
    const vv = c.q || c.v || 0;
    g += `<rect x="${(x - bw / 2).toFixed(1)}" y="${VY(vv).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, H - m.b - VY(vv)).toFixed(1)}" fill="${col}" opacity=".45"/>`;
  });
  const last = candles[n - 1];
  g += `<line x1="${m.l}" x2="${w - m.r}" y1="${Y(last.c)}" y2="${Y(last.c)}" stroke="${last.c >= last.o ? up : dn}" stroke-dasharray="4 3" opacity=".8"/>`;
  g += `<text x="${w - m.r}" y="${Math.max(m.t + 10, Y(last.c) - 4)}" text-anchor="end" style="font-weight:700;fill:${last.c >= last.o ? up : dn}">${price(last.c)}</text>`;
  const svg = el(`<svg viewBox="0 0 ${w} ${H}" height="${H}" role="img" aria-label="Price candles and volume for ${esc(o.symbol || '')}" style="touch-action:pan-y">${g}<line id="cx" y1="${m.t}" y2="${H - m.b}" stroke="${css('--muted')}" stroke-dasharray="3 3" style="display:none"/><rect x="${m.l}" y="0" width="${plotW}" height="${H}" fill="transparent"/></svg>`);
  const cx = svg.querySelector('#cx');
  const hover = (e) => {
    const r = svg.getBoundingClientRect(), px = ((e.clientX - r.left) / r.width) * w;
    const i = clamp(Math.floor((px - m.l) / step), 0, n - 1), c = candles[i];
    cx.setAttribute('x1', X(i)); cx.setAttribute('x2', X(i)); cx.style.display = '';
    const ch = c.o ? (c.c / c.o - 1) * 100 : null;
    showTip(`<b>${tipTime(c.t)}</b><div class="r2"><span>Open</span><span>${price(c.o)}</span></div><div class="r2"><span>High</span><span>${price(c.h)}</span></div><div class="r2"><span>Low</span><span>${price(c.l)}</span></div><div class="r2"><span>Close</span><span>${price(c.c)}</span></div><div class="r2"><span>Change</span><span class="${dirClass(ch)}">${pct(ch)}</span></div><div class="r2"><span>Volume</span><span>${c.q ? usd(c.q, 1) : (c.v || 0).toLocaleString()}</span></div>`, e.clientX, e.clientY);
  };
  svg.addEventListener('pointermove', hover); svg.addEventListener('pointerdown', hover);
  svg.addEventListener('pointerleave', () => { cx.style.display = 'none'; hideTip(); });
  host.appendChild(svg);
}

const RATIO_SOURCES = [
  ['binance', 'Binance, all accounts', '--c1'],
  ['binanceTop', 'Binance, top traders (by position size)', '--c2'],
  ['bybit', 'Bybit, all accounts', '--c3']
];
function spanRange(pts) { if (pts.length < 2) return '24h'; return Math.max(1, Math.round((pts[pts.length - 1][0] - pts[0][0]) / 36e5)) + 'h'; }
function crowdWord(long) { return long >= 58 ? 'Mostly long' : long >= 53 ? 'Leaning long' : long <= 42 ? 'Mostly short' : long <= 47 ? 'Leaning short' : 'Balanced'; }

function renderCoinHead() {
  const host = $('#cHead'); if (!host) return;
  const st = S.live, c = st && st.coins.find((x) => x.symbol === S.coin);
  const chips = st ? st.coins.slice(0, 10).map((x) => `<button type="button" class="chip" data-coin="${esc(x.symbol)}" aria-pressed="${x.symbol === S.coin}">${esc(x.symbol)}</button>`).join('') : '';
  const ven = c ? Object.entries(c.venues || {}).sort((a, b) => b[1] - a[1]).map(([id, v]) => `<span class="vtag"><i style="background:${venueColor(id)}"></i>${esc(venueName(id))} ${usd(v, 1)}</span>`).join('') : '';
  host.innerHTML = `<div class="chead"><div class="csym">${esc(S.coin)}<small>/USDT</small></div>${c ? `<div class="cprice num">${price(c.price)}</div><div class="cchg ${dirClass(c.changePct)}">${arrow(c.changePct)}${pct(c.changePct)} <small>24h</small></div>` : '<div class="hint">Not in the live list right now, showing exchange data below.</div>'}</div>
  ${c ? `<div class="cstats"><div><span>24h volume</span><b>${usd(c.volumeUsd, 1)}</b></div><div><span>Open interest</span><b>${c.oiUsd != null ? usd(c.oiUsd, 1) : '–'}</b></div><div><span>Funding (8h)</span><b class="${dirClass(c.funding)}">${c.funding != null ? (c.funding * 100).toFixed(4) + '%' : '–'}</b></div></div><div class="vtags">${ven}</div>` : ''}
  <div class="chips" role="group" aria-label="Busiest coins">${chips}</div>`;
}

function renderCoinCharts() {
  const d = S.coinData; if (!d || d.symbol !== S.coin) return;
  mountChart($('#cCandles'), (h, w) => candleChart(h, w, d.candles, { symbol: d.symbol }));
  const have = RATIO_SOURCES.filter(([k]) => d.ratios[k] && d.ratios[k].length);
  const series = have.map(([k, name, col]) => ({ name, color: css(col), pts: d.ratios[k].map((r) => [r.t, r.long]) }));
  $('#cRatioLegend').innerHTML = have.length > 1 ? have.map(([, name, col]) => `<span class="lg-i"><i style="background:var(${col})"></i>${esc(name)}</span>`).join('') : '';
  if (series.length) {
    const vals = series.flatMap((x) => x.pts.map((p) => p[1])), mn = Math.floor(Math.min(...vals, 50) - 2), mx = Math.ceil(Math.max(...vals, 50) + 2);
    mountChart($('#cRatio'), (h, w) => lineChart(h, w, series, { height: 240, min: mn, max: mx, baseline: 50, fmt: (v) => v.toFixed(0) + '%', tipFmt: (v) => v.toFixed(1) + '% long', range: spanRange(series[0].pts), label: 'Share of traders who are long' }));
  } else $('#cRatio').innerHTML = '<div class="empty">Long/short data is not available for this coin right now.</div>';
  $('#cMeters').innerHTML = have.length ? have.map(([k, name]) => {
    const r = d.ratios[k][d.ratios[k].length - 1], first = d.ratios[k][0], lr = r.short ? r.long / r.short : null;
    return `<div class="cm-row"><span class="cm-name">${esc(name)}</span><div class="cm-bar" role="img" aria-label="${r.long.toFixed(1)}% long, ${r.short.toFixed(1)}% short"><i style="width:${r.long}%;background:var(--bull)"></i><i style="width:${r.short}%;background:var(--bear)"></i></div><span class="cm-val"><b class="up">${r.long.toFixed(1)}%</b> long · <b class="down">${r.short.toFixed(1)}%</b> short<small>${crowdWord(r.long)} · ratio ${lr ? lr.toFixed(2) : '–'} · ${r.long - first.long >= 0 ? '+' : ''}${(r.long - first.long).toFixed(1)} pts over this chart</small></span></div>`;
  }).join('') : '';
  mountChart($('#cOi'), (h, w) => d.oi.length ? lineChart(h, w, [{ name: 'Open interest', color: css('--gold'), pts: d.oi.map((r) => [r.t, r.v]) }], { height: 200, area: true, fmt: (v) => usd(v, 1), tipFmt: (v) => usd(v), range: spanRange(d.oi.map((r) => [r.t])), label: 'Open interest' }) : (h.innerHTML = '<div class="empty">Open interest history is not available for this coin right now.</div>'));
  mountChart($('#cFund'), (h, w) => d.funding.length ? lineChart(h, w, [{ name: 'Funding rate', color: css('--c4'), pts: d.funding.map((r) => [r.t, r.r * 100]) }], { height: 200, baseline: 0, fmt: (v) => v.toFixed(3) + '%', tipFmt: (v) => v.toFixed(4) + '%', range: '720h', label: 'Funding rate' }) : (h.innerHTML = '<div class="empty">Funding history is not available for this coin right now.</div>'));
  const errs = Object.entries(d.errors || {});
  const src = [d.priceSource && 'Price and volume: ' + d.priceSource, d.oiSource && 'Open interest: ' + d.oiSource].filter(Boolean).join(' · ');
  $('#cNote').innerHTML = `<div class="hint">${src ? esc(src) + '. ' : ''}Updated ${new Date(d.ts).toLocaleTimeString()}.${errs.length ? ' Some parts could not load: ' + esc(errs.map(([k, v]) => k.replace(/([A-Z])/g, ' $1').toLowerCase() + ' (' + v + ')').join('; ')) : ''}</div>`;
}

async function loadCoin(quiet) {
  if (S.page !== 'coin') return;
  const seq = ++S.coinSeq, sym = S.coin, iv = S.coinIv;
  if (!quiet) { S.coinData = null; ['cCandles', 'cRatio', 'cOi', 'cFund'].forEach((id) => { const h = $('#' + id); if (h) h.innerHTML = '<div class="empty">Loading…</div>'; }); }
  try {
    const d = await api('/api/coin?symbol=' + encodeURIComponent(sym) + '&interval=' + iv);
    if (seq !== S.coinSeq || S.page !== 'coin') return;
    S.coinData = d; renderCoinCharts();
  } catch (e) {
    if (seq !== S.coinSeq || S.page !== 'coin') return;
    ['cCandles', 'cRatio', 'cOi', 'cFund'].forEach((id) => { const h = $('#' + id); if (h) h.innerHTML = ''; });
    $('#cCandles').innerHTML = `<div class="empty">${esc(e.message)}<div class="row" style="justify-content:center;margin-top:10px"><button class="btn" id="cRetry" type="button">Try again</button></div></div>`;
    const b = $('#cRetry'); if (b) b.onclick = () => loadCoin();
  }
}
function openCoin(sym) { S.coinPicked = true; S.coin = String(sym).toUpperCase(); S.coinData = null; show('coin'); }
setInterval(() => { if (S.page === 'coin') loadCoin(true); }, 30000);

const PAGE = {
  overview: {
    mount(v) {
      $('#topRight').replaceChildren(rangeSwitch());
      v.innerHTML = `
      <div class="grid g-hero">
        <div class="card gauge-card">
          <div class="card-head" style="width:100%"><div><h2>Market sentiment</h2><div class="hint" id="gHint">Combined reading from all connected exchanges</div></div></div>
          ${gaugeSvg()}
          <div class="verdict neutral" id="verdict">Connecting…</div>
          <div class="verdict-sub" id="verdictSub"></div>
          <div class="comps" id="comps"></div>
        </div>
        <div style="display:grid;gap:16px;align-content:start;min-width:0">
          <div class="grid g-4">
            <div class="card kpi"><div class="lab">24h volume, all exchanges</div><div class="big num" id="kVol">–</div><div class="delta" id="kVolSub"></div></div>
            <div class="card kpi"><div class="lab">Bitcoin</div><div class="big num" id="kBtc">–</div><div class="delta" id="kBtcSub"></div></div>
            <div class="card kpi"><div class="lab">Coins rising (24h)</div><div class="big num" id="kUp">–</div><div class="delta" id="kUpSub"></div></div>
            <div class="card kpi"><div class="lab">Open interest</div><div class="big num" id="kOi">–</div><div class="delta" id="kOiSub"></div></div>
          </div>
          <div class="card">
            <div class="card-head"><div><h2>Sentiment over time</h2><div class="hint">Above 58 is bullish, below 42 is bearish. Shaded zones mark both.</div></div></div>
            <div class="chart" id="chSent"></div>
            <div class="card-head mt" style="margin-bottom:6px"><div><h2>Trading volume</h2><div class="hint">Green bars: market was bullish. Red: bearish.</div></div>
              <div class="legend"><span><i style="background:var(--bull)"></i>Bullish</span><span><i style="background:var(--flat)"></i>Neutral</span><span><i style="background:var(--bear)"></i>Bearish</span></div></div>
            <div class="chart" id="chVol"></div>
          </div>
        </div>
      </div>
      <div class="card mt">
        <div class="card-head"><div><h2>Where traders are putting their money</h2><div class="hint">Each block is a coin. Bigger means more trading volume, green means rising, red means falling.</div></div>
          <div class="scale"><span>−8%</span><div class="bar"></div><span>+8%</span></div></div>
        <div class="tm" id="tmOver"></div>
      </div>
      <div class="grid g-venues mt" id="venueRow"></div>`;
      loadHistory(); renderLiveParts();
      mountChart($('#tmOver'), (h) => drawTreemap(h, S.live?.coins || [], 36));
    }
  },

  volume: {
    mount(v) {
      $('#topRight').replaceChildren(rangeSwitch());
      v.innerHTML = `
      <div class="grid g-2">
        <div class="card"><div class="card-head"><div><h2>Total volume by hour</h2><div class="hint">Colour shows the market mood while that volume was traded.</div></div></div><div class="chart" id="chVol"></div></div>
        <div class="card"><div class="card-head"><div><h2>Share of volume by exchange</h2><div class="hint" id="shareHint">Right now</div></div></div><div id="shareBars"></div></div>
      </div>
      <div class="card mt">
        <div class="card-head"><div><h2>Volume heat map</h2><div class="hint" id="tmHint">Top coins by 24h volume across every connected exchange</div></div>
          <div class="row volctl"><label class="inl">Coins <select id="tmN" aria-label="How many coins">${coinOpts()}</select></label><input id="tmC" class="mini" type="number" min="5" max="2000" inputmode="numeric" placeholder="Custom" aria-label="Custom number of coins"><label class="inl">Volume over <select id="tmW" aria-label="Volume window">${[1, 2, 3, 4, 5, 6, 8, 12, 24].map((h) => `<option value="${h}" ${S.volWin === h ? 'selected' : ''}>${h === 24 ? '24 hours (exchange total)' : h + (h === 1 ? ' hour' : ' hours')}</option>`).join('')}</select></label></div></div>
        <div class="hint" id="winNote" style="margin:-4px 0 10px"></div>
        <div class="tm tall" id="tmVol"></div>
      </div>
      <div class="grid g-2 mt">
        <div class="card"><div class="card-head"><div><h2>Busiest coins right now</h2><div class="hint">Ranked by 24h volume. The bar shows which exchange the volume is on.</div></div></div><div class="hot scroll" id="hotNow"></div></div>
        <div class="card"><div class="card-head"><div><h2>Busiest coins over the period</h2><div class="hint">Average 24h volume over the time range you picked, from your saved history</div></div></div><div class="hot scroll" id="hotHist"></div></div>
      </div>`;
      loadHistory();
      const changed = () => { loadHistory(); redraw(); };
      $('#tmN').addEventListener('change', () => { S.volN = $('#tmN').value === 'all' ? 1e6 : +$('#tmN').value; $('#tmC').value = ''; changed(); });
      $('#tmC').addEventListener('change', () => { const n = Math.round(+$('#tmC').value); if (n >= 5) { S.volN = n; $('#tmN').value = ''; changed(); } });
      $('#tmW').addEventListener('change', () => { S.volWin = +$('#tmW').value; changed(); });
      for (const id of ['#hotNow', '#hotHist']) $(id).addEventListener('click', (e) => { const r = e.target.closest('.hot-row'); const sym = r && r.querySelector('.sym'); if (sym) openCoin(sym.textContent); });
      renderLiveParts();
    }
  },

  exchanges: {
    mount(v) {
      $('#topRight').replaceChildren(rangeSwitch());
      v.innerHTML = `
      <div class="card" style="margin-bottom:16px"><div class="card-head" style="margin:0"><div><h2>Connection check</h2><div class="hint">Tests the internet and each exchange from this PC and shows exactly what is failing.</div></div><button class="btn" id="bDiag" type="button">Test connection</button></div><div id="diagBox"></div></div>
      <div class="grid g-venues" id="venueRow"></div>
      <div class="grid g-2 mt">
        <div class="card"><div class="card-head"><div><h2>Sentiment by exchange</h2><div class="hint">When the lines pull apart, the exchanges disagree.</div></div><div class="legend" id="lgSent"></div></div><div class="chart" id="chExSent"></div></div>
        <div class="card"><div class="card-head"><div><h2>Funding rate by exchange</h2><div class="hint">Positive means long traders pay shorts, which signals crowding on the long side.</div></div><div class="legend" id="lgFund"></div></div><div class="chart" id="chExFund"></div></div>
      </div>
      <div class="card mt"><div class="card-head"><div><h2>How the aggregate is built</h2><div class="hint">Only exchanges that answered in the last 3 minutes count. Weights can be changed in Settings.</div></div></div><div id="howTbl"></div></div>`;
      loadHistory(); renderLiveParts();
    }
  },

  coin: {
    mount(v) {
      if (!S.coinPicked && S.live && S.live.coins && S.live.coins.length && !S.live.coins.some((c) => c.symbol === S.coin)) S.coin = S.live.coins[0].symbol;
      const intervals = ['5m', '15m', '1h', '4h', '1d'];
      $('#topRight').replaceChildren(el(`<div class="rng wrap"><div class="seg" role="group" aria-label="Candle size">${intervals.map((i) => `<button type="button" data-iv="${i}" aria-pressed="${S.coinIv === i}">${i}</button>`).join('')}</div><form class="seg cust" id="cForm"><input id="cSearch" list="cList" type="search" placeholder="Coin, e.g. SOL" autocomplete="off" autocapitalize="characters" aria-label="Search a coin"><datalist id="cList">${(S.live ? S.live.coins : []).map((c) => `<option value="${esc(c.symbol)}">`).join('')}</datalist><button type="submit">Go</button></form></div>`));
      v.innerHTML = `
      <div class="card" id="cHead"></div>
      <div class="card"><div class="card-head"><div><h2>Price and volume</h2><div class="hint">Each candle is one ${S.coinIv === '1d' ? 'day' : S.coinIv === '1h' ? 'hour' : S.coinIv === '4h' ? '4 hours' : S.coinIv.replace('m', ' minutes')}. Green closed higher, red closed lower. The bars below show money traded.</div></div></div><div class="chart" id="cCandles" style="min-height:360px"></div></div>
      <div class="grid g-2">
        <div class="card"><div class="card-head"><div><h2>Long vs short traders</h2><div class="hint">Share of traders holding long positions. Above 50% means more are long.</div></div></div>
          <div class="legend" id="cRatioLegend"></div><div class="cmeters" id="cMeters"></div><div class="chart" id="cRatio" style="min-height:240px"></div></div>
        <div style="display:grid;gap:16px;align-content:start;min-width:0">
          <div class="card"><div class="card-head"><div><h2>Open interest</h2><div class="hint">Money tied up in open futures positions</div></div></div><div class="chart" id="cOi" style="min-height:200px"></div></div>
          <div class="card"><div class="card-head"><div><h2>Funding rate</h2><div class="hint">Above zero: longs pay shorts. Below zero: shorts pay longs.</div></div></div><div class="chart" id="cFund" style="min-height:200px"></div></div>
        </div>
      </div>
      <div id="cNote"></div>`;
      renderCoinHead();
      $('#topRight').addEventListener('click', (e) => { const b = e.target.closest('button[data-iv]'); if (!b) return; S.coinIv = b.dataset.iv; show('coin'); });
      $('#cForm').addEventListener('submit', (e) => { e.preventDefault(); const t = $('#cSearch').value.toUpperCase().replace(/USDT$|[^A-Z0-9]/g, ''); if (t) openCoin(t); });
      v.addEventListener('click', (e) => { const b = e.target.closest('button[data-coin]'); if (b) openCoin(b.dataset.coin); });
      loadCoin();
    }
  },
  signals: {
    async mount(v) {
      $('#topRight').replaceChildren(...(() => { const b = el('<button class="btn" type="button">Mark alerts as read</button>'); b.onclick = async () => { await api('/api/alerts/ack', { body: {} }); S.unacked = 0; renderNav(); PAGE.signals.mount(v); }; const e = el('<button class="btn" type="button">Export signal results (CSV)</button>'); e.onclick = () => doExport('signals'); return [e, b]; })());
      v.innerHTML = '<div class="card"><div class="empty">Loading…</div></div>';
      const [sg, al] = await Promise.all([api('/api/signals'), api('/api/alerts')]);
      const a = sg.stats.all;
      const rate = (w, n) => (n ? Math.round((w / n) * 100) + '%' : '–');
      v.innerHTML = `
      <div class="grid g-4">
        <div class="card kpi"><div class="lab">Signals raised</div><div class="big num">${a.total}</div><div class="delta">Bullish above ${S.settings.signals.bullishAbove}, bearish below ${S.settings.signals.bearishBelow}</div></div>
        <div class="card kpi"><div class="lab">Right after 1 hour</div><div class="big num">${rate(a.wins1h, a.eval1h)}</div><div class="delta">${a.eval1h} judged · Bitcoin moved the predicted way</div></div>
        <div class="card kpi"><div class="lab">Right after 4 hours</div><div class="big num">${rate(a.wins4h, a.eval4h)}</div><div class="delta">${a.eval4h} judged</div></div>
        <div class="card kpi"><div class="lab">Unread alerts</div><div class="big num">${al.unacked}</div><div class="delta">${al.rows.length} in the last ${S.settings.retention.alertDays} days</div></div>
      </div>
      <div class="grid g-2 mt" style="grid-template-columns:minmax(0,1.2fr) minmax(0,1fr)">
        <div class="card"><div class="card-head"><div><h2>Signal results</h2><div class="hint">A signal is judged by Bitcoin's move 1 and 4 hours later. This is a record of the scanner's track record, not financial advice.</div></div></div>
          ${sg.rows.length ? `<table><thead><tr><th>Time</th><th>Call</th><th class="r">Score</th><th class="r">BTC then</th><th class="r">After 1h</th><th class="r">After 4h</th></tr></thead><tbody>${sg.rows.slice(0, 40).map((s) => `<tr><td>${when(s.ts)}</td><td><span class="tag ${s.direction === 'BULLISH' ? 'bull' : 'bear'}">${s.direction === 'BULLISH' ? '▲ Bullish' : '▼ Bearish'}</span></td><td class="r num">${s.score.toFixed(0)}</td><td class="r num">${price(s.price)}</td>${[['ret_1h', 'hit_1h'], ['ret_4h', 'hit_4h']].map(([r, h]) => `<td class="r num">${s[r] == null ? '<span class="flat">waiting</span>' : `<span class="${s[h] ? 'up' : 'down'}">${s[h] ? '✓' : '✗'} ${pct(s[r])}</span>`}</td>`).join('')}</tr>`).join('')}</tbody></table>` : '<div class="empty">No signals yet. One appears when the meter crosses your bullish or bearish line.</div>'}
        </div>
        <div class="card"><div class="card-head"><div><h2>Alerts</h2><div class="hint">Fast swings, crowded trades, exchange problems</div></div></div>
          ${al.rows.length ? `<table><tbody>${al.rows.slice(0, 40).map((x) => `<tr><td style="width:100%"><span class="dot-sev ${x.severity}"></span><b>${esc(x.title)}</b>${x.acked ? '' : ' <span class="tag warn">new</span>'}<div class="hint" style="margin-left:16px">${esc(x.detail)}</div></td><td class="flat" style="white-space:nowrap">${ago(x.ts)}</td></tr>`).join('')}</tbody></table>` : '<div class="empty">Nothing to report. Alerts show up here when something notable happens.</div>'}
        </div>
      </div>`;
    }
  },

  data: {
    async mount(v) {
      $('#topRight').replaceChildren();
      const d = await api('/api/db/info'); S.data.info = d;
      const r = d.rows;
      v.innerHTML = `
      <div class="card"><div class="card-head"><div><h2>Your history</h2><div class="hint">Saved on this PC automatically. Nothing to set up and nothing leaves your computer.</div></div>
        <div class="row"><button class="btn" id="bOpen" type="button">Open data folder</button></div></div>
        <div class="kv">
          <div><div class="k">Database size</div><div class="v">${bytes(d.sizeBytes)}</div></div>
          <div><div class="k">Minute snapshots</div><div class="v">${r.snapshots.toLocaleString()}</div></div>
          <div><div class="k">Hourly records</div><div class="v">${r.hourly.toLocaleString()}</div></div>
          <div><div class="k">History spans</div><div class="v">${d.oldest ? Math.max(1, Math.round((d.newest - d.oldest) / 86400000)) + ' days' : '–'}</div></div>
          <div><div class="k">Exchange readings</div><div class="v">${r.exchangeReadings.toLocaleString()}</div></div>
          <div><div class="k">Coin volume rows</div><div class="v">${r.coinVolume.toLocaleString()}</div></div>
          <div><div class="k">Alerts</div><div class="v">${r.alerts.toLocaleString()}</div></div>
          <div><div class="k">Signals</div><div class="v">${r.signals.toLocaleString()}</div></div>
        </div>
        <div class="path mt">${esc(d.file)}</div>
        ${d.recoveredFrom ? `<div class="banner mt"><b>Recovered.</b> The previous database could not be read, so a fresh one was started. The old file was kept at ${esc(d.recoveredFrom)}.</div>` : ''}
      </div>
      <div class="grid g-2 mt">
        <div class="card"><div class="card-head"><div><h2>Backup & restore</h2><div class="hint">A backup is taken automatically each day (last ${S.settings.autoBackup.keep} are kept) and before every upgrade.</div></div></div>
          <div class="row"><button class="btn primary" id="bBackup" type="button">Back up now</button>${window.desktop ? '<button class="btn" id="bSaveAs" type="button">Save a copy…</button><button class="btn" id="bRestoreFile" type="button">Restore from file…</button>' : ''}${window.MSP_ANDROID ? '<button class="btn" id="bRestoreFile" type="button">Restore from file…</button>' : '<button class="btn" id="bBackupFolder" type="button">Open backups folder</button>'}</div>
          <table class="mt"><thead><tr><th>Backup</th><th class="r">Size</th><th></th></tr></thead><tbody>${d.backups.length ? d.backups.slice(0, 12).map((b) => `<tr><td>${esc(b.name)}<div class="hint">${when(b.mtime)}</div></td><td class="r num">${bytes(b.sizeBytes)}</td><td class="r"><button class="btn danger" data-restore="${esc(b.name)}" type="button">Restore</button></td></tr>`).join('') : '<tr><td colspan="3" class="flat">No backups yet.</td></tr>'}</tbody></table>
        </div>
        <div class="card"><div class="card-head"><div><h2>Export to CSV</h2><div class="hint">Opens in Excel. Files are saved to the exports folder.</div></div></div>
          <div class="form">
            <div class="field"><label for="exKind">What to export</label><select id="exKind"><option value="snapshots">Sentiment, every minute</option><option value="hourly">Sentiment, hourly history</option><option value="exchanges">Exchange readings</option><option value="volume">Coin volume</option><option value="alerts">Alerts</option><option value="signals">Signal performance</option><option value="all">Everything</option></select></div>
            <div class="field"><label for="exDays">Period</label><select id="exDays"><option value="1">Last 24 hours</option><option value="7" selected>Last 7 days</option><option value="30">Last 30 days</option><option value="0">All saved history</option></select></div>
            <div class="row"><button class="btn primary" id="bExport" type="button">Export CSV</button><button class="btn" id="bExpFolder" type="button">Open exports folder</button></div>
          </div>
          <h2 class="mt">Housekeeping</h2><div class="hint">Old minute data is rolled up into hourly records, then removed after the retention period you choose in Settings. This runs automatically every hour.</div>
          <div class="row mt"><button class="btn" id="bMaintain" type="button">Clean up now</button><button class="btn" id="bCompact" type="button">Shrink file</button></div>
        </div>
      </div>`;
      const open = (w) => (window.desktop ? window.desktop.openFolder(w) : toast('Folder: ' + (w === 'exports' ? d.exportDir : d.file)));
      for (const [id, w] of [['bOpen', 'data'], ['bBackupFolder', 'backups'], ['bExpFolder', 'exports']]) { const b = $('#' + id); if (b) b.onclick = () => open(w); }
      $('#bBackup').onclick = async () => { const r = await api('/api/db/backup', { body: {} }); toast('Backup saved (' + bytes(r.sizeBytes) + ')'); PAGE.data.mount(v); };
      if ($('#bSaveAs')) $('#bSaveAs').onclick = async () => { const r = await window.desktop.saveBackupAs(); if (r) toast('Backup saved to ' + r.file); };
      if ($('#bRestoreFile') && window.MSP_ANDROID) $('#bRestoreFile').onclick = () => {
        const inp = document.createElement('input'); inp.type = 'file';
        inp.onchange = async () => {
          const f = inp.files[0]; if (!f) return;
          if (!confirm('Replace your current history with this backup? A safety copy of the current data is kept first.')) return;
          const u8 = new Uint8Array(await f.arrayBuffer()); let b = '';
          for (let i = 0; i < u8.length; i += 0x8000) b += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
          doRestore({ bytesBase64: btoa(b) });
        };
        inp.click();
      };
      else if ($('#bRestoreFile')) $('#bRestoreFile').onclick = async () => { const f = await window.desktop.pickBackup(); if (f && confirm('Replace your current history with this backup? A safety copy of the current data is kept first.')) doRestore({ file: f }); };
      v.querySelectorAll('[data-restore]').forEach((b) => (b.onclick = () => confirm('Replace your current history with this backup? A safety copy of the current data is kept first.') && doRestore({ name: b.dataset.restore })));
      $('#bExport').onclick = () => doExport($('#exKind').value, +$('#exDays').value);
      $('#bMaintain').onclick = async () => { const r = await api('/api/db/maintain', { body: {} }); toast('Cleaned up. Size ' + bytes(r.sizeBefore) + ' → ' + bytes(r.sizeAfter)); PAGE.data.mount(v); };
      $('#bCompact').onclick = async () => { const r = await api('/api/db/compact', { body: {} }); toast('Done. Size ' + bytes(r.sizeBefore) + ' → ' + bytes(r.sizeAfter)); PAGE.data.mount(v); };
    }
  },

  settings: {
    mount(v) {
      $('#topRight').replaceChildren();
      const s = S.settings;
      const num = (id, label, hint, val, min, max, step = 1) => `<div class="field"><label for="${id}">${label}<small>${hint}</small></label><input id="${id}" type="number" min="${min}" max="${max}" step="${step}" value="${val}"></div>`;
      const sw = (id, label, hint, on) => `<div class="field"><label for="${id}">${label}<small>${hint}</small></label><span class="switch"><input id="${id}" type="checkbox" ${on ? 'checked' : ''}><i></i></span></div>`;
      v.innerHTML = `
      <div class="grid g-2">
        <div class="card"><div class="card-head"><div><h2>Appearance & behaviour</h2></div></div><div class="form">
          <div class="field"><label for="sTheme">Theme<small>Night mode is easier on the eyes in the evening</small></label><select id="sTheme"><option value="dark">Night</option><option value="light">Day</option><option value="auto">Match Windows</option></select></div>
          ${sw('sTray', 'Keep running in the tray', 'Closing the window keeps the scanner collecting history', s.minimizeToTray)}
          ${sw('sDns', 'Backup secure DNS', 'If your provider cannot find an exchange, look it up through Cloudflare or Google instead (recommended)', s.network.secureDnsFallback)}
          ${num('sRefresh', 'Refresh every (seconds)', 'How often prices and volume update', s.refreshSec, 5, 300)}
          ${num('sSnap', 'Save a snapshot every (minutes)', 'Recorded in your history', s.snapshotMinutes, 1, 60)}
          ${num('sCoins', 'Coins used for long/short data', 'More coins is more accurate but slower', s.sampleCoins, 5, 30)}
        </div></div>
        <div class="card"><div class="card-head"><div><h2>Exchanges</h2><div class="hint">Weight 1 is normal. Higher counts the exchange more in the aggregate.</div></div></div><div class="form">
          ${Object.entries(s.exchanges).map(([id, c]) => `<div class="field"><label>${venueName(id)}</label><div class="row" style="justify-content:flex-end;flex-wrap:nowrap"><input id="xw-${id}" type="number" min="0" max="10" step="0.5" value="${c.weight}" style="width:80px" aria-label="${id} weight"><span class="switch"><input id="xe-${id}" type="checkbox" ${c.enabled ? 'checked' : ''} aria-label="Use ${id}"><i></i></span></div></div>`).join('')}
        </div></div>
        <div class="card"><div class="card-head"><div><h2>What moves the meter</h2><div class="hint">Relative importance of each ingredient</div></div></div><div class="form">
          ${Object.entries(COMP_NAMES).map(([k, [n, h]]) => num('w-' + k, n, h, s.sentimentWeights[k], 0, 1, 0.05)).join('')}
        </div></div>
        <div class="card"><div class="card-head"><div><h2>Alerts & signals</h2></div></div><div class="form">
          ${sw('aOn', 'Show alerts', 'Desktop notifications for big swings, signals and crowded trades', s.alerts.enabled)}
          ${num('aSwing', 'Swing alert (points)', 'Meter move within about 15 minutes', s.alerts.swingPoints, 3, 60)}
          ${num('aFund', 'Crowded-trade alert (funding %)', 'Average funding per 8 hours', (s.alerts.fundingExtreme * 100).toFixed(3), 0.01, 1, 0.005)}
          ${sw('gOn', 'Record signals', 'Track every bullish or bearish call and judge it later', s.signals.enabled)}
          ${num('gBull', 'Bullish above', 'Meter score', s.signals.bullishAbove, 51, 95)}
          ${num('gBear', 'Bearish below', 'Meter score', s.signals.bearishBelow, 5, 49)}
        </div></div>
        ${window.MSP_ANDROID ? `<div class="card"><div class="card-head"><div><h2>Run in the background</h2><div class="hint">Keep collecting data and sending alerts with the screen off</div></div></div><div class="form">
          ${sw('sBg', 'Keep scanning in the background', 'Shows a small notification while it runs. Uses some battery.', s.background.enabled)}
          <div class="field"><label>Battery<small id="bgStatus">Checking…</small></label><div><button class="btn" id="bBattery" type="button">Allow unrestricted battery use</button></div></div>
        </div></div>` : ''}
        <div class="card"><div class="card-head"><div><h2>Time ranges & coin lists</h2><div class="hint">Type your own quick-pick values, separated by commas.</div></div></div><div class="form">
          <div class="field"><label for="sHours">Hour buttons<small>For example 1, 2, 3, 4, 5, 6, 12</small></label><input id="sHours" type="text" inputmode="numeric" value="${s.view.hours.join(', ')}"></div>
          <div class="field"><label for="sDays">Day buttons<small>For example 1, 2, 3, 5, 7, 14, 30</small></label><input id="sDays" type="text" inputmode="numeric" value="${s.view.days.join(', ')}"></div>
          <div class="field"><label for="sCoinList">Top-coin choices<small>For example 200, 300, 500, 600</small></label><input id="sCoinList" type="text" inputmode="numeric" value="${s.view.coins.join(', ')}"></div>
          ${num('sStateCoins', 'Coins kept live', 'The most coins any screen can show (All = this many)', s.stateCoins, 100, 1500, 50)}
          ${sw('sWv', 'Hourly volume per coin', 'Lets you see volume over 1 to 12 hours, not only 24', s.windowVolume.enabled)}
          ${num('sWvDepth', 'Coins measured hourly', 'Busiest coins that get 1h to 12h volume. More is slower.', s.windowVolume.depth, 20, 400, 10)}
          ${num('sWvEvery', 'Update hourly volume every (minutes)', '', s.windowVolume.refreshMin, 2, 60)}
          ${num('sTop', 'Coins saved to history', 'Per-coin volume rows kept in the database each time', s.coinSnapshotTop, 10, 1000, 10)}
        </div></div>
        <div class="card"><div class="card-head"><div><h2>How long to keep history</h2><div class="hint">In days. Use 0 for no limit. Hourly summaries are kept much longer than minute data.</div></div></div><div class="form">
          ${num('rRaw', 'Minute snapshots', 'Detailed readings', s.retention.rawDays, 2, 365)}
          ${num('rHour', 'Hourly summaries', 'Long-term history', s.retention.hourlyDays, 0, 3650)}
          ${num('rCoin', 'Coin volume', 'Per-coin volume rows', s.retention.coinDays, 0, 365)}
          ${num('rAlert', 'Alerts', '', s.retention.alertDays, 0, 3650)}
          ${num('rSig', 'Signal results', '0 keeps them forever', s.retention.signalDays, 0, 3650)}
          ${sw('bAuto', 'Daily automatic backup', 'Keeps the last few days', s.autoBackup.enabled)}
        </div></div>
      </div>
      <div class="row mt"><button class="btn primary" id="bSave" type="button">Save changes</button><button class="btn" id="bReset" type="button">Undo changes</button></div>`;
      $('#sTheme').value = s.theme;
      if (window.MSP_ANDROID && window.MSP_NATIVE) {
        const upd = async () => { const st = await window.MSP_NATIVE.status(); const t = $('#bgStatus'); if (t) t.textContent = !window.MSP_NATIVE.available ? 'Only on the phone.' : (st.running ? 'Running. ' : 'Not running. ') + (st.unrestricted ? 'Battery use is unrestricted, so Android will not stop the scanner.' : 'Android may stop the scanner when the screen is off. Tap the button and choose Allow.'); };
        upd(); const bb = $('#bBattery'); if (bb) bb.onclick = async () => { await window.MSP_NATIVE.requestUnrestricted(); setTimeout(upd, 1500); };
      }
      if (window.MSP_ANDROID) for (const id of ['sTray', 'sDns']) { const f = $('#' + id)?.closest('.field'); if (f) f.remove(); }
      $('#bReset').onclick = () => PAGE.settings.mount(v);
      $('#bSave').onclick = async () => {
        const g = (id) => +$('#' + id).value, c = (id) => $('#' + id).checked, lst = (id) => $('#' + id).value.split(/[\s,;]+/).map(Number).filter((x) => x > 0);
        const body = {
          theme: $('#sTheme').value, minimizeToTray: c('sTray'), network: { secureDnsFallback: c('sDns') }, refreshSec: g('sRefresh'), snapshotMinutes: g('sSnap'), sampleCoins: g('sCoins'),
          exchanges: Object.fromEntries(Object.keys(s.exchanges).map((id) => [id, { enabled: c('xe-' + id), weight: g('xw-' + id) }])),
          sentimentWeights: Object.fromEntries(Object.keys(COMP_NAMES).map((k) => [k, g('w-' + k)])),
          alerts: { enabled: c('aOn'), swingPoints: g('aSwing'), fundingExtreme: g('aFund') / 100 },
          signals: { enabled: c('gOn'), bullishAbove: g('gBull'), bearishBelow: g('gBear') },
          retention: { rawDays: g('rRaw'), hourlyDays: g('rHour'), coinDays: g('rCoin'), alertDays: g('rAlert'), signalDays: g('rSig') },
          autoBackup: { enabled: c('bAuto') },
          ...(window.MSP_ANDROID ? { background: { enabled: c('sBg') } } : {}), view: { hours: lst('sHours'), days: lst('sDays'), coins: lst('sCoinList') }, stateCoins: g('sStateCoins'), coinSnapshotTop: g('sTop'),
          windowVolume: { enabled: c('sWv'), depth: g('sWvDepth'), refreshMin: g('sWvEvery') }
        };
        if (!Object.values(body.exchanges).some((x) => x.enabled)) return toast('Turn on at least one exchange.');
        S.settings = await api('/api/settings', { body });
        applyTheme(S.settings.theme); toast('Settings saved.');
      };
    }
  }
};

// ------------------------------------------------------------------ actions
async function doExport(kind, days = 7) {
  try {
    const r = await api('/api/export', { body: { kind, days } });
    const rows = r.files.reduce((a, f) => a + f.rows, 0);
    toast(`Exported ${rows.toLocaleString()} rows to ${r.folder}`, 7000);
    if (window.desktop) window.desktop.openFolder('exports');
  } catch (e) { toast(e.message); }
}
async function doRestore(body) {
  try { await api('/api/db/restore', { body }); toast('Backup restored. Your previous data was kept as a safety copy.'); S.settings = await api('/api/settings'); applyTheme(S.settings.theme); show(S.page); }
  catch (e) { toast('Could not restore: ' + e.message, 7000); }
}

// ------------------------------------------------------------------ live rendering
function verdictParts(st) {
  const k = st.label.key;
  const bull = k.includes('bull'), bear = k.includes('bear');
  return { cls: bull ? 'bull' : bear ? 'bear' : 'neutral', icon: bull ? ICON_UP : bear ? ICON_DOWN : '' };
}
function renderVenueCards() {
  const host = $('#venueRow'); if (!host || !S.live) return;
  host.innerHTML = S.live.venues.map((x) => {
    const on = x.status === 'ok';
    const pill = x.status === 'ok' ? '<span class="pill ok">Live</span>' : x.status === 'stale' ? '<span class="pill warn">Delayed</span>' : x.status === 'down' ? '<span class="pill bad">Unreachable</span>' : x.status === 'off' ? '<span class="pill">Off</span>' : '<span class="pill">Connecting</span>';
    const have = x.score != null;
    return `<div class="card venue ${x.status === 'off' ? 'off' : ''}"><div class="head"><div class="name"><i style="background:${venueColor(x.id)}"></i>${esc(x.name)}</div>${pill}</div>
      ${have ? `<div class="score num ${dirClass(x.score - 50)}">${x.score.toFixed(0)}</div><div class="vlabel ${dirClass(x.score - 50)}">${arrow(x.score - 50)}${esc(x.label.text)}</div>
      <div class="meter-mini"><u style="left:${clamp(x.score, 0, 100)}%"></u></div>
      <dl><dt>24h volume</dt><dd>${usd(x.volumeUsd)}</dd><dt>Open interest</dt><dd>${usd(x.oiUsd)}</dd><dt>Funding (8h)</dt><dd>${x.funding != null ? (x.funding * 100).toFixed(4) + '%' : '–'}</dd><dt>Traders long</dt><dd>${x.longPct != null ? x.longPct.toFixed(1) + '%' : '–'}</dd><dt>Coins rising</dt><dd>${x.coinsUp}/${x.coinsTotal}</dd><dt>Response</dt><dd>${x.latencyMs != null ? x.latencyMs + ' ms' : '–'}</dd></dl>`
        : `<div class="score num flat">–</div><div class="vlabel flat">${x.status === 'off' ? 'Turned off in Settings' : 'Waiting for data'}</div>`}
      ${x.error && !on ? `<div class="err">${esc(x.error)}</div>` : ''}</div>`;
  }).join('');
}

function diagHtml() {
  if (S.diagBusy) return '<div class="diag">Testing every connection, this takes a few seconds…</div>';
  if (!S.diag) return '';
  const rows = S.diag.results.map((r) => `<div>${r.ok ? '<span class="up">✓</span>' : '<span class="down">✗</span>'} <b>${esc(r.name)}</b> ${r.ok ? `<span class="flat">${r.ms} ms${r.route === 'secure-dns' ? ' · via backup secure DNS' : ''}</span>` : esc(r.error || 'failed')}</div>`).join('');
  const net = S.diag.results.find((r) => r.id === 'internet');
  const tip = net && !net.ok ? 'Your PC cannot reach the internet from this app. Check Wi-Fi, VPN and firewall.' : S.diag.results.some((r) => r.route === 'secure-dns') ? 'Your internet provider does not resolve some exchange addresses, so the app is using a backup secure DNS for them. Data will appear within a few seconds.' : S.diag.results.every((r) => r.ok) ? 'Everything is reachable. Data will appear within a few seconds.' : 'The internet works but some exchanges are blocked or slow. A VPN set to a different country often fixes this, and Windows Firewall or antivirus may need to allow Market Scanner Pro.';
  return `<div class="diag">${rows}<div style="margin-top:8px" class="flat">${esc(tip)}</div></div>`;
}
async function runDiagnose() {
  S.diagBusy = true; renderLiveParts();
  try { S.diag = await api('/api/diagnose'); } catch (e) { S.diag = { results: [{ id: 'app', name: 'Scanner', ok: false, error: e.message }] }; }
  S.diagBusy = false; renderLiveParts();
}
document.addEventListener('click', (e) => { if (e.target.closest('#bDiag')) runDiagnose(); });

function renderLiveParts() {
  const st = S.live;
  renderNav();
  if (S.page === 'coin') renderCoinHead();
  const conn = $('#conn');
  conn.className = 'conn ' + (!S.connected ? 'bad' : st && st.demo ? 'demo' : st && st.live ? 'ok' : '');
  conn.lastElementChild.textContent = !S.connected ? 'Scanner offline' : st && st.demo ? 'Demo data' : st && st.ready ? 'Live · ' + st.venues.filter((v) => v.status === 'ok').length + ' of ' + st.venues.filter((v) => v.status !== 'off').length + ' exchanges' : 'Connecting…';
  const banner = $('#banner');
  if (st && !st.ready) {
    banner.hidden = false;
    const errs = st.venues.filter((v) => v.error && v.status !== 'off').map((v) => `<div>• <b>${esc(v.name)}:</b> ${esc(v.error)}</div>`).join('');
    banner.innerHTML = `<b>No live data yet.</b> ${esc(st.message || '')}${errs ? '<div style="margin-top:8px">' + errs + '</div>' : ''}<div class="row" style="margin-top:10px"><button class="btn" id="bDiag" type="button">Test connection</button></div>${diagHtml()}`;
  }
  else if (st && st.demo) { banner.hidden = false; banner.innerHTML = '<b>Demo mode.</b> These numbers are simulated so you can explore the app offline. Start the app normally to see real markets.'; }
  else banner.hidden = true;
  if (!st) return;
  renderVenueCards();
  const db_ = $('#diagBox'); if (db_) db_.innerHTML = diagHtml();
  if (S.page === 'overview' && st.ready) {
    $('#gScore').textContent = st.score.toFixed(0);
    $('#needle').style.transform = `rotate(${needleAngle(st.score)}deg)`;
    const vd = verdictParts(st);
    $('#verdict').className = 'verdict ' + vd.cls; $('#verdict').innerHTML = vd.icon + esc(st.label.text);
    $('#verdictSub').textContent = `Updated ${ago(st.ts)} · ${st.venues.filter((v) => v.status === 'ok').length} exchanges agree within ${Math.max(1, Math.round(st.spread))} points`;
    $('#comps').innerHTML = ['momentum', 'taker', 'longShort', 'fearGreed'].map((k) => {
      const c = st.components[k], na = c == null, w = na ? 0 : Math.abs(c) * 50;
      return `<div class="comp ${na ? 'na' : ''}" title="${esc(COMP_NAMES[k][1])}"><span class="name">${COMP_NAMES[k][0]}</span><div class="track"><div class="fill" style="left:${c >= 0 ? 50 : 50 - w}%;width:${w}%;background:${c >= 0 ? 'var(--bull)' : 'var(--bear)'}"></div></div><span class="val ${na ? '' : c > 0.05 ? 'up' : c < -0.05 ? 'down' : 'flat'}">${na ? 'n/a' : (c > 0 ? '+' : '') + (c * 100).toFixed(0)}</span></div>`;
    }).join('');
    $('#kVol').textContent = usd(st.volumeUsd, 1); $('#kVolSub').textContent = st.totalCoins.toLocaleString() + ' coins tracked';
    $('#kBtc').textContent = price(st.btc); $('#kBtcSub').innerHTML = `<span class="${dirClass(st.btcChange)}">${arrow(st.btcChange)}${pct(st.btcChange)}</span> in 24h`;
    $('#kUp').textContent = st.bullPct != null ? st.bullPct.toFixed(0) + '%' : '–'; $('#kUpSub').textContent = `${st.coinsUp} up, ${st.coinsTotal - st.coinsUp} down`;
    $('#kOi').textContent = usd(st.oiUsd, 1); $('#kOiSub').textContent = st.funding != null ? 'Funding ' + (st.funding * 100).toFixed(4) + '% per 8h' : '';
    const tm = $('#tmOver'); if (tm) drawTreemap(tm, st.coins, 36);
  }
  if (S.page === 'volume' && st.ready) {
    const vv = volView(st), tm = $('#tmVol');
    if (tm) { tm.style.height = vv.coins.length > 400 ? '900px' : vv.coins.length > 150 ? '740px' : ''; drawTreemap(tm, vv.coins, vv.coins.length, vv.label); }
    const wn = $('#winNote'); if (wn) wn.textContent = vv.note || (S.volN > 150 ? 'Showing ' + vv.coins.length.toLocaleString() + ' coins. Hover a tile for details; the smallest tiles are unlabeled.' : '');
    const th = $('#tmHint'); if (th) th.textContent = `Top ${vv.coins.length.toLocaleString()} coins by ${vv.label} volume across every connected exchange`;
    const tot = st.volumeUsd;
    $('#shareBars').innerHTML = st.venues.filter((x) => x.volumeUsd).sort((a, b) => b.volumeUsd - a.volumeUsd).map((x) => `<div style="margin:0 0 14px"><div class="row" style="justify-content:space-between"><span><i style="display:inline-block;width:10px;height:10px;border-radius:3px;background:${venueColor(x.id)};margin-right:8px"></i>${esc(x.name)}</span><span class="num">${usd(x.volumeUsd, 1)} · ${(x.volumeUsd / tot * 100).toFixed(1)}%</span></div><div style="height:12px;background:var(--surface-2);border-radius:6px;margin-top:6px;overflow:hidden"><div style="height:100%;width:${(x.volumeUsd / tot * 100).toFixed(1)}%;background:${venueColor(x.id)};border-radius:6px"></div></div></div>`).join('');
    const hotList = vv.coins.slice(0, Math.min(vv.coins.length, 200));
    const max = hotList[0] ? hotList[0].volumeUsd : 1;
    $('#hotNow').innerHTML = `<div class="hot-row hot-head"><span></span><span>Coin</span><span>${vv.label === '24h' ? 'Exchange split' : ''}</span><span style="text-align:right">Volume</span><span style="text-align:right">${vv.label}</span></div>` + hotList.map((c, i) => `<div class="hot-row"><span class="rk">${i + 1}</span><span class="sym">${esc(c.symbol)}</span><div class="vb" style="width:${Math.max(6, c.volumeUsd / max * 100).toFixed(1)}%">${Object.entries(c.venues).sort((a, b) => b[1] - a[1]).map(([id, v]) => `<u title="${esc(id)} ${usd(v, 1)}" style="flex:${v};background:${venueColor(id)}"></u>`).join('')}</div><span class="v">${usd(c.volumeUsd, 1)}</span><span class="ch ${dirClass(c.changePct)}">${arrow(c.changePct)}${pct(c.changePct, 1)}</span></div>`).join('');
    const sh = $('#shareHint'); if (sh) sh.textContent = 'Right now · ' + usd(tot, 1) + ' in 24h';
  }
  if (S.page === 'exchanges' && st.ready) {
    const tot = st.volumeUsd;
    $('#howTbl').innerHTML = `<table><thead><tr><th>Exchange</th><th class="r">Reading</th><th class="r">Weight</th><th class="r">Volume share</th><th class="r">Long/short data</th><th class="r">Last update</th></tr></thead><tbody>${st.venues.filter((x) => x.status !== 'off').map((x) => `<tr><td>${esc(x.name)}</td><td class="r num">${x.score != null ? x.score.toFixed(0) : '–'}</td><td class="r num">${x.weight}</td><td class="r num">${x.volumeUsd ? (x.volumeUsd / tot * 100).toFixed(0) + '%' : '–'}</td><td class="r">${x.longPct != null ? '✓' : '–'}</td><td class="r">${x.lastOk ? ago(x.lastOk) : '–'}</td></tr>`).join('')}</tbody></table>`;
  }
}

function renderNav() {
  const n = $('#nav');
  n.innerHTML = PAGES.map(([id, label, d]) => `<button type="button" data-p="${id}" ${S.page === id ? 'aria-current="page"' : ''}><svg viewBox="0 0 24 24"><path d="${d}"/></svg><span class="lg">${label}</span><span class="sh">${label.split(/ (?:&|and) /)[0]}</span>${id === 'signals' && S.unacked ? `<span class="badge">${S.unacked > 99 ? '99+' : S.unacked}</span>` : ''}</button>`).join('');
}
$('#nav').addEventListener('click', (e) => { const b = e.target.closest('button[data-p]'); if (b) show(b.dataset.p); });

// ------------------------------------------------------------------ history loading
async function loadHistory() {
  if (!['overview', 'volume', 'exchanges'].includes(S.page)) return;
  const range = S.range;
  try {
    const [h, ex, hot] = await Promise.all([api('/api/history?range=' + range), S.page === 'exchanges' ? api('/api/exchange-history?range=' + range) : null, S.page === 'volume' ? api('/api/hot?range=' + range + '&limit=' + Math.min(S.volN, 200)) : null]);
    if (range !== S.range) return;
    const rows = h.rows;
    const bull = css('--bull'), bear = css('--bear'), flat = css('--flat');
    const sh = $('#chSent');
    if (sh) {
      mountChart(sh, (host, w) => lineChart(host, w, [{ name: 'Sentiment', color: css('--gold'), pts: rows.filter((r) => r.score != null).map((r) => [r.t, r.score]) }],
        { min: 0, max: 100, yTicks: [0, 25, 50, 75, 100], height: 250, range, area: true, label: 'Market sentiment over time', baseline: 50,
          bands: [{ from: 58, to: 100, color: bull, opacity: .09 }, { from: 0, to: 42, color: bear, opacity: .09 }], fmt: (v) => Math.round(v), tipFmt: (v) => v.toFixed(0) + ' · ' + (v >= 58 ? 'Bullish' : v <= 42 ? 'Bearish' : 'Neutral') }));
    }
    const vh = $('#chVol');
    if (vh) {
      const bars = rows.filter((r) => r.volume != null).map((r) => ({ t: r.t, v: r.volume, color: r.score >= 58 ? bull : r.score <= 42 ? bear : flat, tip: `<div class="r2"><span>Sentiment</span><span>${r.score != null ? r.score.toFixed(0) : '–'}</span></div>` }));
      mountChart(vh, (host, w) => barChart(host, w, bars, { fmt: (v) => usd(v, 0), range, name: '24h volume', label: 'Trading volume' }));
    }
    if (ex) {
      const ids = [...new Set(ex.rows.map((r) => r.exchange))];
      const mk = (key, fmt, el_, lg) => {
        const series = ids.map((id) => ({ name: venueName(id), color: venueColor(id), pts: ex.rows.filter((r) => r.exchange === id && r[key] != null).map((r) => [r.t, r[key]]) })).filter((s) => s.pts.length);
        $(lg).innerHTML = series.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.name)}</span>`).join('');
        mountChart($(el_), (host, w) => lineChart(host, w, series, { height: 240, range, fmt, ...(key === 'score' ? { min: 0, max: 100, yTicks: [0, 25, 50, 75, 100], baseline: 50 } : {}), label: key }));
      };
      mk('score', (v) => Math.round(v), '#chExSent', '#lgSent');
      mk('funding', (v) => (v * 100).toFixed(3) + '%', '#chExFund', '#lgFund');
    }
    if (hot && $('#hotHist')) {
      const max = hot.rows[0] ? hot.rows[0].avgVolume : 1;
      $('#hotHist').innerHTML = hot.rows.length ? `<div class="hot-row hot-head"><span></span><span>Coin</span><span></span><span style="text-align:right">Avg volume</span><span style="text-align:right">Peak</span></div>` + hot.rows.map((c, i) => `<div class="hot-row"><span class="rk">${i + 1}</span><span class="sym">${esc(c.symbol)}</span><div class="vb" style="width:${Math.max(6, c.avgVolume / max * 100).toFixed(1)}%"><u style="flex:1;background:var(--gold)"></u></div><span class="v">${usd(c.avgVolume, 1)}</span><span class="ch flat">${usd(c.maxVolume, 1)}</span></div>`).join('') : '<div class="empty">Per-coin history builds up every 15 minutes. Check back soon.</div>';
    }
  } catch (e) { /* history is optional: the live view keeps working */ }
}

// ------------------------------------------------------------------ navigation
function show(page) {
  clearCharts();
  S.page = page;
  const meta = PAGES.find((p) => p[0] === page);
  $('#pageTitle').textContent = meta[1]; $('#pageSub').textContent = meta[3];
  document.title = meta[1] + ' · Market Scanner Pro';
  const v = $('#view'); v.innerHTML = '';
  renderNav();
  PAGE[page].mount(v);
  renderLiveParts();
}

// ------------------------------------------------------------------ boot
function connect() {
  const es = new EventSource('/api/stream');
  es.addEventListener('open', () => { S.connected = true; renderLiveParts(); });
  es.addEventListener('state', (e) => { S.connected = true; S.live = JSON.parse(e.data); if (S.live.unacked != null) S.unacked = S.live.unacked; renderLiveParts(); });
  es.addEventListener('alert', (e) => { const a = JSON.parse(e.data); S.unacked++; renderNav(); if (a.type !== 'divergence') toast(a.title + '. ' + a.detail, 6500); });
  es.addEventListener('refresh', () => { loadHistory(); });
  es.addEventListener('error', () => { S.connected = false; renderLiveParts(); });
}
setInterval(() => { if (S.page === 'overview' || S.page === 'volume' || S.page === 'exchanges') loadHistory(); }, 60000);

(async function boot() {
  try { S.settings = await api('/api/settings'); } catch { S.settings = { theme: 'dark', signals: {}, alerts: {}, retention: {}, autoBackup: { keep: 7 } }; }
  applyTheme(S.settings.theme);
  try { S.live = await api('/api/state'); S.connected = true; } catch { /* stream will retry */ }
  show('overview');
  connect();
})();
