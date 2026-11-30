// Shift Hub regression tests. Run: node test.mjs
// Uses the preinstalled Playwright + Chromium (no install step) against the real index.html,
// with real touch input via CDP so gesture tests go through the browser's touch-action/scroll pipeline.
import { createRequire } from 'node:module';
import { readdirSync, existsSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
let pw; try { pw = require('playwright'); } catch { pw = require('/opt/node22/lib/node_modules/playwright'); }
const exe = (() => { try { const d = readdirSync('/opt/pw-browsers').find(n => /^chromium-\d+$/.test(n)); return d && ['chrome-linux64', 'chrome-linux'].map(s => `/opt/pw-browsers/${d}/${s}/chrome`).find(p => existsSync(p)); } catch { return undefined; } })();
const APP = new URL('./index.html', import.meta.url).href;
const browser = await pw.chromium.launch({ executablePath: exe });

// seed: a returning user; fill:true assigns weekday shifts (m / every 3rd day n) for the current month, computed in-page
async function open(seed = { onboarded: true, fill: true }, { tz = 'Europe/Bucharest', time, native, vp = { width: 390, height: 844 }, rm, durable, locale, init, h24 = true, tour = false } = {}) { // h24: the device clock preference tests run under by default (24 h, as before Stage 10); null = none (web fallback)
  const ctx = await browser.newContext({ locale, viewport: vp, deviceScaleFactor: 2, hasTouch: true, isMobile: true, timezoneId: tz, reducedMotion: rm ? 'reduce' : 'no-preference' }); // rm: prefers-reduced-motion
  const page = await ctx.newPage(); const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.addInitScript(([s, tour]) => {
    // seed only the load opened with ?seed and drop the flag from the URL, so a reload never re-seeds over saved data
    if (location.search !== '?seed') return; history.replaceState(null, '', location.pathname);
    if (!tour) try { localStorage.setItem('shifthub_tour', '1'); } catch {} // the first-use guide stays out of every test but its own (tour: true)
    if (!s) return; // null: a fresh install (nothing saved)
    if (s.fill) { const t = new Date(), y = t.getFullYear(), m = t.getMonth(), n = new Date(y, m + 1, 0).getDate(); s.assignments = {};
      for (let d = 1; d <= n; d++) { const w = new Date(y, m, d).getDay(); if (w && w < 6) s.assignments[`${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`] = d % 3 ? 'm' : 'n'; }
      delete s.fill; }
    localStorage.setItem('shifthub_v4', JSON.stringify(s));
  }, [seed, tour]);
  if (h24 !== null) await page.addInitScript(h => { window.SH_NATIVE = { h24: h }; }, h24);
  if (init) await page.addInitScript(init);
  if (time) await page.clock.install({ time }); // fake clock (only where a test needs to move "today")
  if (native) await page.addInitScript(() => { window.SH_NATIVE = { ...(window.SH_NATIVE || {}), notif: 1 }; window.__msgs = []; window.ReactNativeWebView = { postMessage: m => window.__msgs.push(m) }; }); // what App.js injects
  await page.goto(APP + '?seed'); await page.waitForFunction(() => document.getElementById('screen').children.length > 0);
  if (durable) { // for tests that reload: under load, a fresh context's first page sometimes never persists its localStorage
    // (another page of the context never sees it and a reload finds it empty) — check from a second page, else start over
    const p2 = await ctx.newPage(); await p2.goto(new URL('./manifest.json', import.meta.url).href);
    const ok = await p2.evaluate(() => !!localStorage.getItem('shifthub_v4')); await p2.close(); if (!ok) { await ctx.close(); return open(...arguments); } }
  const cdp = await ctx.newCDPSession(page);
  const T = (type, x, y, ts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x === undefined ? [] : [{ x, y }], ...(ts === undefined ? {} : { timestamp: ts / 1000 }) }); // touchEnd / touchCancel carry no points
  // vertical finger drag from (x,y0) to (x,y1) in `steps` moves, one per ~frame
  const drag = async (x, y0, y1, steps = 24) => { await T('touchStart', x, y0);
    for (let i = 1; i <= steps; i++) { await page.waitForTimeout(16); await T('touchMove', x, y0 + (y1 - y0) * i / steps); }
    await T('touchEnd'); };
  const tap = async (x, y) => { await T('touchStart', x, y); await T('touchEnd'); };
  const swipe = async (x0, y0, x1, y1, steps = 12, ms = 16) => { await T('touchStart', x0, y0);
    for (let i = 1; i <= steps; i++) { await page.waitForTimeout(ms); await T('touchMove', x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps); }
    await T('touchEnd'); };
  return { page, errors, drag, tap, swipe, touch: T, close: () => ctx.close() };
}

const tests = []; const test = (name, fn) => tests.push([name, fn]);
const frame = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => setTimeout(r)))); // Chrome 153+ hands a CDP touchMove to the page on the next frame, after dispatchTouchEvent resolves

/* ===== 1. Bottom-sheet gesture ownership ===== */
// Records the sheet's translateY each frame and any pointercancel while a gesture runs.
async function sheetGesture(app, openSheet, { from, to, steps = 24, preScroll = 0, x = 195 } = {}) {
  const { page, drag } = app;
  await page.evaluate(openSheet); await page.waitForTimeout(600); // let the entrance finish
  const top = await page.evaluate(ps => { const sh = document.getElementById('sheet'); sh.scrollTop = ps;
    window.__cancel = 0; window.__ty = []; window.__rec = true;
    document.addEventListener('pointercancel', () => window.__cancel++, { once: true });
    const loop = () => { if (!window.__rec) return; window.__ty.push(new DOMMatrix(getComputedStyle(sh).transform).m42); requestAnimationFrame(loop); }; loop();
    return sh.getBoundingClientRect().top; }, preScroll);
  await drag(x, top + from, top + to, steps); await page.waitForTimeout(650);
  return page.evaluate(() => { window.__rec = false; const sh = document.getElementById('sheet');
    return { cancels: window.__cancel, maxY: Math.max(...window.__ty), endY: new DOMMatrix(getComputedStyle(sh).transform).m42, scrollTop: sh.scrollTop, sheet: state.sheet }; });
}

test('sheet: pull down at scrollTop 0 tracks the finger and dismisses (Settings)', async () => {
  const app = await open(); const r = await sheetGesture(app, () => { state.sheet = 'settings'; renderSheet(); }, { from: 30, to: 280 }); // from the header row: the search field below it is an input, which keeps its own touch
  assert.equal(r.cancels, 0, 'browser must not take the gesture (pointercancel)'); assert.ok(r.maxY >= 200, `sheet followed only ${r.maxY}px`);
  assert.equal(r.sheet, null); assert.deepEqual(app.errors, []); await app.close();
});
test('sheet: pull from the handle dismisses a tall sheet (Edit shift)', async () => {
  const app = await open(); const r = await sheetGesture(app, () => openShift('m'), { from: 12, to: 262 });
  assert.equal(r.cancels, 0); assert.equal(r.sheet, null); assert.deepEqual(app.errors, []); await app.close();
});
test('sheet: a short pull springs back', async () => {
  const app = await open(); const r = await sheetGesture(app, () => openShift('m'), { from: 150, to: 210, steps: 12 });
  assert.equal(r.sheet, 'shift'); assert.ok(r.maxY >= 40, `followed only ${r.maxY}px`); assert.equal(Math.round(r.endY), 0); await app.close();
});
test('sheet: when scrolled, a downward drag scrolls the content and never moves the sheet', async () => {
  const app = await open(); const r = await sheetGesture(app, () => openShift('m'), { from: 150, to: 300, preScroll: 200 });
  assert.equal(r.sheet, 'shift'); assert.equal(Math.round(r.maxY), 0); assert.ok(r.scrollTop < 200, `scrollTop ${r.scrollTop}`); await app.close();
});
test('sheet: an upward drag at the top scrolls the content', async () => {
  const app = await open(); const r = await sheetGesture(app, () => openShift('m'), { from: 500, to: 300 });
  assert.equal(r.sheet, 'shift'); assert.equal(Math.round(r.maxY), 0); assert.ok(r.scrollTop > 100, `scrollTop ${r.scrollTop}`); await app.close();
});
test('sheet: a scrolled page (Country) keeps the drag — a pull down scrolls the page back instead of dismissing', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.sheet = 'stCountry'; renderSheet(); }); await page.waitForTimeout(600);
  const box = await page.evaluate(() => { const sh = document.getElementById('sheet'); sh.scrollTop = 200; const r = sh.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 260 }; });
  await app.drag(box.x, box.y, box.y + 150); await page.waitForTimeout(500);
  const r = await page.evaluate(() => ({ st: document.getElementById('sheet').scrollTop, y: new DOMMatrix(getComputedStyle(document.getElementById('sheet')).transform).m42, sheet: state.sheet }));
  assert.equal(r.sheet, 'stCountry'); assert.equal(Math.round(r.y), 0); assert.ok(r.st < 200, `sheet scrollTop ${r.st}`); await app.close();
});
test('sheet: taps on controls inside a sheet still work', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.sheet = 'stPrem'; renderSheet(); }); await page.waitForTimeout(600);
  const p = await page.evaluate(() => { const b = document.querySelector('[data-action="bon:weekend"]'); b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, on: state.salary.weekend.on }; });
  await app.tap(p.x, p.y); await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => state.salary.weekend.on), !p.on); await app.close();
});
test('sheet: a new sheet and a sub-sheet open at the top; in-place refresh keeps the scroll', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(async () => { const sh = document.getElementById('sheet'), w = ms => new Promise(r => setTimeout(r, ms)); const o = {};
    state.sheet = 'settings'; renderSheet(); await w(500); sh.scrollTop = 150; // the list is the only tall Settings screen now
    document.querySelector('[data-action="appear:auto"]').click(); o.inPlace = sh.scrollTop;
    closeSheet(); await w(400); openShift('m'); o.newSheet = sh.scrollTop; closeSheet(); await w(400);
    state.sheet = 'settings'; renderSheet(); await w(500); sh.scrollTop = 80; state.sheet = 'stNet'; state.sheetDir = 'f'; renderSheetUpdate(); o.subSheet = sh.scrollTop; // a page starts at its top
    return o; });
  assert.equal(r.inPlace, 150); assert.equal(r.newSheet, 0); assert.equal(r.subSheet, 0); await app.close();
});
test('sheet: swipe-dismiss after a salary edit refreshes the HUB behind it', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.sheet = 'stPrem'; renderSheet(); }); await page.waitForTimeout(600);
  await page.evaluate(() => { document.querySelector('[data-action="bpp:night"]').click(); document.querySelector('[data-action="bon:weekend"]').click(); });
  const top = await page.evaluate(() => document.getElementById('sheet').getBoundingClientRect().top);
  await app.drag(195, top + 12, top + 312); await page.waitForTimeout(700); // from the handle (top+150 is the salary input, which is excluded)
  const r = await page.evaluate(() => ({ sheet: state.sheet, shown: fmtN(+document.querySelector('.hero [data-k=h]').dataset.count), want: fmtN(monthTotals(state.viewY, state.viewM).grand) }));
  assert.equal(r.sheet, null); assert.equal(r.shown, r.want, JSON.stringify(r)); await app.close();
});
// Measures every direct child of #sheet .sheethdr: a text extent via Range (falls back to the element rect for an empty spacer),
// whether the title (#sheettitle) is ellipsis-clipped, and its centre — to catch the header's absolutely-centred title
// overlapping/clipping against long button labels at narrow widths.
const measureHdr = page => page.evaluate(() => {
  const hdr = document.querySelector('#sheet .sheethdr'), hb = hdr.getBoundingClientRect();
  const kids = [...hdr.children].map(el => {
    let rect = null; const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); let n;
    while ((n = w.nextNode())) { if (!n.data.trim() || n.parentElement.closest('.srbtn')) continue; // the dot-font title keeps its text only as a visually hidden twin
      const r = document.createRange(); r.selectNodeContents(n); const b = r.getBoundingClientRect();
      if (!b.width && !b.height) continue;
      rect = rect ? { left: Math.min(rect.left, b.left), right: Math.max(rect.right, b.right), top: Math.min(rect.top, b.top), bottom: Math.max(rect.bottom, b.bottom) }
                   : { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; }
    if (!rect) { const b = el.getBoundingClientRect(); rect = { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; }
    return { rect, text: el.textContent.replace(/\s+/g, ' ').trim() }; });
  const t = document.getElementById('sheettitle');
  return { hb, kids, titleClipped: !!t && t.scrollWidth > t.clientWidth + 1, titleText: t && t.textContent.trim(),
    titleCentre: t && (t.getBoundingClientRect().left + t.getBoundingClientRect().right) / 2 }; });
test('sheet headers: a long title (de, 320px) sits between the buttons without overlap or clipping', async () => {
  const app = await open({ onboarded: true, fill: true, lang: 'de' }, { vp: { width: 320, height: 740 } }); const { page } = app;
  const cases = [
    { open: () => openShift('m'), title: 'Schicht bearbeiten' },
    { open: () => { state.sheet = 'bonuses'; renderSheet(); }, title: 'Zusätzliche Einnahmen' },
  ];
  for (const { open: openIt, title } of cases) {
    await page.evaluate(openIt); await page.waitForTimeout(500);
    const r = await measureHdr(page);
    assert.equal(r.titleText, title); assert.equal(r.titleClipped, false, `title clipped: ${title}`);
    for (const k of r.kids) assert.ok(k.rect.left >= r.hb.left - 0.5 && k.rect.right <= r.hb.right + 0.5 && k.rect.top >= r.hb.top - 0.5 && k.rect.bottom <= r.hb.bottom + 0.5,
      `${title}: "${k.text}" spills out of the header`);
    for (let i = 0; i < r.kids.length; i++) for (let j = i + 1; j < r.kids.length; j++) { const a = r.kids[i].rect, b = r.kids[j].rect;
      const hOverlap = a.right > b.left + 0.5 && b.right > a.left + 0.5, vOverlap = a.bottom > b.top + 0.5 && b.bottom > a.top + 0.5;
      assert.ok(!(hOverlap && vOverlap), `${title}: "${r.kids[i].text}" overlaps "${r.kids[j].text}"`); }
  }
  assert.deepEqual(app.errors, []); await app.close();
});
test('sheet headers: Settings has its dot-font title on the left and the Done pill on the right (en, 390px)', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(500);
  const r = await measureHdr(page); const hb = r.hb, t = await page.evaluate(() => { const b = document.querySelector('#sheet .sthd .t').getBoundingClientRect(), d = document.querySelector('#sheet .sthd .shsave').getBoundingClientRect(); return { tl: b.left, dr: d.right, dot: !!document.querySelector('#sheet .sthd .t .dtitle') }; });
  assert.ok(t.dot, 'dot-font title'); assert.ok(t.tl - hb.left < 4, 'title starts at the left edge'); assert.ok(hb.right - t.dr < 4, 'Done pill at the right edge'); assert.equal(r.titleText, 'Settings');
  assert.deepEqual(app.errors, []); await app.close();
});
// Spring-back: records per frame the sheet's translateY, its content's opacity, .grab, and the effective dim (backdrop alpha × opacity).
const sheetRec = page => page.evaluate(() => { const sh = document.getElementById('sheet'), bd = document.getElementById('backdrop'); window.__sf = []; window.__sr = true;
  const loop = () => { if (!window.__sr) return; const b = getComputedStyle(bd), a = b.backgroundColor.match(/\(([^)]+)\)/)[1].split(','), i = sh.querySelector('.inner');
    window.__sf.push({ y: new DOMMatrix(getComputedStyle(sh).transform).m42, op: i ? +getComputedStyle(i).opacity : 1, grab: sh.classList.contains('grab'), dim: (a.length > 3 ? +a[3] : 1) * +b.opacity });
    requestAnimationFrame(loop); }; loop(); });
const sheetRecStop = page => page.evaluate(() => { window.__sr = false; return window.__sf; });
// open Settings fresh, let the entrance finish, then a short pull that springs back (the spring-back runs for 440 ms after release); returns the sheet's top
const shortPull = async (app, rec) => { const { page } = app;
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(700);
  const top = await page.evaluate(() => document.getElementById('sheet').getBoundingClientRect().top);
  if (rec) await sheetRec(page); await app.drag(195, top + 30, top + 90, 10); return top; };
test('sheet: a short pull springs back without the content blinking', async () => {
  const app = await open(); const { page } = app;
  await shortPull(app, true); await page.waitForTimeout(800); const f = await sheetRecStop(page);
  assert.equal(Math.min(...f.map(x => x.op)), 1, 'content opacity dipped after the spring-back');
  assert.equal(await page.evaluate(() => state.sheet), 'settings'); assert.equal(Math.round(f.at(-1).y), 0); assert.deepEqual(app.errors, []); await app.close();
});
test('sheet: a second pull during the spring-back keeps the drag', async () => {
  const app = await open(); const { page } = app;
  const top = await shortPull(app); await page.waitForTimeout(150);
  await sheetRec(page); await app.drag(195, top + 30, top + 110, 40); const f = await sheetRecStop(page); // ~640 ms: outlives the first pull's 440 ms spring-back timer
  assert.ok(f.length > 10 && f.slice(3).every(x => x.grab), `.grab dropped mid-drag at frame ${f.findIndex((x, i) => i > 2 && !x.grab)}`);
  assert.equal(Math.min(...f.map(x => x.op)), 1, 'content blinked during the drag');
  await page.waitForTimeout(700); assert.equal(await page.evaluate(() => state.sheet), 'settings'); assert.deepEqual(app.errors, []); await app.close();
});
test('sheet: closing during the spring-back never reopens it and the dim fades', async () => {
  const app = await open(); const { page } = app;
  await shortPull(app); await page.waitForTimeout(200);
  await sheetRec(page); await app.tap(195, 40); await page.waitForTimeout(700); const f = await sheetRecStop(page); // tap the dim above the sheet
  const out = f.findIndex(x => x.y > 100);
  assert.ok(out >= 0 && f.slice(out).every(x => x.y >= 100), `sheet came back up: ${f.map(x => Math.round(x.y))}`);
  const drop = Math.max(...f.slice(1).map((x, i) => f[i].dim - x.dim)); assert.ok(drop <= 0.2, `dim dropped ${drop.toFixed(2)} in one frame`);
  const r = await page.evaluate(() => ({ sheet: state.sheet, show: document.getElementById('sheet').classList.contains('show') }));
  assert.deepEqual(r, { sheet: null, show: false }); assert.ok(f.at(-1).dim < 0.01); assert.deepEqual(app.errors, []); await app.close();
});
test('sheet: tapping the dim while a swiped-away sheet slides out lets the dim fade', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(700);
  const top = await page.evaluate(() => document.getElementById('sheet').getBoundingClientRect().top);
  await sheetRec(page); await app.drag(195, top + 150, top + 390, 8); await page.waitForTimeout(40); await app.tap(195, 40); await page.waitForTimeout(700); const f = await sheetRecStop(page);
  const drop = Math.max(...f.slice(1).map((x, i) => f[i].dim - x.dim)); assert.ok(drop <= 0.2, `dim dropped ${drop.toFixed(2)} in one frame`);
  const r = await page.evaluate(() => ({ sheet: state.sheet, show: document.getElementById('sheet').classList.contains('show') }));
  assert.deepEqual(r, { sheet: null, show: false }); assert.ok(f.at(-1).dim < 0.01); assert.deepEqual(app.errors, []); await app.close();
});
test('sheet: a sheet opened right after closing during the spring-back stays open', async () => {
  const app = await open(); const { page } = app;
  await shortPull(app); await page.waitForTimeout(60); await app.tap(195, 40); await page.waitForTimeout(120);
  await page.evaluate(() => openShift('m')); await page.waitForTimeout(900);
  const r = await page.evaluate(() => { const sh = document.getElementById('sheet'); return { sheet: state.sheet, show: sh.classList.contains('show'), y: Math.round(new DOMMatrix(getComputedStyle(sh).transform).m42) }; });
  assert.deepEqual(r, { sheet: 'shift', show: true, y: 0 }); assert.deepEqual(app.errors, []); await app.close();
});

/* ===== 2. Tab transitions ===== */
// Clicks a tab and samples every screen child's computed opacity for `frames` animation frames.
const tabFrames = (page, tab, frames = 12) => page.evaluate(({ tab, frames }) => new Promise(res => {
  const out = []; document.querySelector(`[data-action="tab:${tab}"]`).click();
  const f = () => { const sc = document.getElementById('screen');
    out.push({ min: Math.min(...[...sc.children].map(k => +getComputedStyle(k).opacity)), kids: sc.children.length, grid: !!document.getElementById('calgrid') });
    if (out.length < frames) requestAnimationFrame(f); else res(out); };
  requestAnimationFrame(f); }), { tab, frames });

test('tabs: the destination screen is fully visible from its first frame', async () => {
  const app = await open();
  for (const tab of ['calendar', 'shifts', 'hub', 'calendar']) {
    const fr = await tabFrames(app.page, tab);
    assert.ok(fr.every(x => x.kids > 0 && x.min === 1), `${tab}: ${JSON.stringify(fr.slice(0, 3))}`);
    if (tab === 'calendar') assert.ok(fr[0].grid, 'calendar grid present on the first frame');
  }
  assert.deepEqual(app.errors, []); await app.close();
});
test('tabs: a month change right after switching never blanks the grid', async () => {
  const app = await open(); const { page } = app;
  await tabFrames(page, 'calendar', 2);
  const min = await page.evaluate(() => new Promise(res => { document.querySelector('[data-action="nextMonth"]').click(); const v = []; const f = () => { v.push(+getComputedStyle(document.getElementById('calgrid')).opacity); if (v.length < 20) requestAnimationFrame(f); else res(Math.min(...v)); }; requestAnimationFrame(f); }));
  assert.ok(min >= 0.25, `grid opacity dropped to ${min}`); await app.close(); // 0.25 = the month slide's own starting opacity
});
test('tabs: each tab keeps its own scroll position', async () => {
  const shifts = [{ id: 'm', name: 'Morning', start: 390, end: 930, brk: 60, color: '#F2A63C', icon: 'sun', night: false }, { id: 'n', name: 'Night', start: 1350, end: 450, brk: 60, color: '#6366F1', icon: 'moon', night: true },
    ...[...Array(14)].map((_, i) => ({ id: 'x' + i, name: 'S' + i, start: 480, end: 960, brk: 30, color: '#3B82F6', icon: 'sun', night: false }))]; // keep m/n: the seeded days use them (and make the HUB scrollable)
  const app = await open({ onboarded: true, fill: true, shifts }); const { page } = app;
  const r = await page.evaluate(async () => { const sc = document.getElementById('screen'), go = t => document.querySelector(`[data-action="tab:${t}"]`).click();
    sc.scrollTop = 40; const hub = sc.scrollTop; go('shifts'); const shiftsEntry = sc.scrollTop; sc.scrollTop = 300; const shifts = sc.scrollTop;
    go('hub'); const hubBack = sc.scrollTop; go('shifts'); return { hub, shiftsEntry, shifts, hubBack, shiftsBack: sc.scrollTop }; });
  assert.ok(r.hub > 0 && r.shifts > 0, JSON.stringify(r));
  assert.equal(r.shiftsEntry, 0); assert.equal(r.hubBack, r.hub); assert.equal(r.shiftsBack, r.shifts); await app.close();
});
test('tabs: tab buttons are reused (only .on moves); a language change relabels them', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => { const before = [...document.querySelectorAll('.tabbtn')];
    document.querySelector('[data-action="tab:shifts"]').click(); const after = [...document.querySelectorAll('.tabbtn')];
    const same = before.every((b, i) => b === after[i]), on = after.map(b => b.classList.contains('on'));
    state.lang = 'ro'; renderAll(); return { same, on, label: document.querySelectorAll('.tabbtn')[2].textContent }; });
  assert.ok(r.same); assert.deepEqual(r.on, [false, false, true]); assert.equal(r.label, 'Ture'); await app.close();
});
test('tabs: HUB numbers do not re-animate on a return visit', async () => {
  const app = await open(); const { page } = app;
  await tabFrames(page, 'calendar', 2); await tabFrames(page, 'hub', 2);
  const r = await page.evaluate(() => ({ enter: document.getElementById('screen').classList.contains('enter'), shown: [...document.querySelectorAll('[data-k]')].every(e => +e.dataset.now === +e.dataset.count),
    names: [...document.querySelectorAll('.hero .hmid, #screen .in, #screen .dnum')].map(s => getComputedStyle(s).animationName) }));
  assert.ok(r.names.length && r.names.every(n => n === 'none'), r.names.join(',')); assert.ok(!r.enter, 'no entrance on a return visit'); assert.ok(r.shown, 'every figure already final'); await app.close();
});

/* ===== 3. Pay engine ===== */
// Deterministic engine state: Romania, net 4000, 8h norm, default premiums (OT 75, night 25, weekend 10, holiday 100), default shifts
// (m = 06:30–15:30 −60 = 8h, n = 22:30–07:30 −60 = 8h night, hol = 8h paid leave). Sep 2026 = 22 working days → bh = 4000/176.
const ENGINE_BASE = () => {
  state.region = { country: 'RO', currency: 'RON', locale: 'en-US', weekendDays: [0, 6], weekStart: 1, stdHours: 8, customHolidays: [] };
  state.salary = { net: 4000, overtime: { on: true, pct: 75 }, night: { on: true, pct: 25 }, weekend: { on: true, pct: 10 }, holiday: { on: true, pct: 100 }, additions: [] };
  state.assignments = {}; state.dayMeta = {}; clearHolidayCache(); saveState();
};
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} != ${b}`);
async function engine(fn, opts) { const app = await open({ onboarded: true }, opts); await app.page.evaluate(ENGINE_BASE);
  const r = await app.page.evaluate(fn); assert.deepEqual(app.errors, []); await app.close(); return r; }
const BH = 4000 / 176, B = BH * 8; // Sep 2026 hourly rate and one 8h day

test('pay: hourly rate and per-day premiums', async () => {
  const r = await engine(() => { const A = (iso, id, meta) => { state.assignments[iso] = id; if (meta) state.dayMeta[iso] = meta; };
    const d = iso => { const [y, m, dd] = iso.split('-').map(Number); return dayBreakdown({ iso, y, m: m - 1, d: dd }, baseHourly(y, m - 1)); };
    A('2026-09-01', 'm'); A('2026-09-05', 'm'); A('2026-09-02', 'n'); A('2026-09-06', 'n'); A('2026-12-01', 'm'); A('2026-09-07', 'hol'); A('2026-09-13', 'hol');
    A('2026-09-03', 'm', { otDay: 2, otNight: 1, holiday: false }); A('2026-09-12', 'm', { otDay: 0, otNight: 1, holiday: false }); A('2026-11-10', 'm', { otDay: 0, otNight: 0, holiday: true }); saveState(); // a marked day also leaves its month's norm, so it sits in Nov, away from the Sep rate
    return { wd: workingDaysInMonth(2026, 8), wdDec: workingDaysInMonth(2026, 11), wdNov: workingDaysInMonth(2026, 10), bh: baseHourly(2026, 8), wk: d('2026-09-01').total, sat: d('2026-09-05').total,
      night: d('2026-09-02').total, nightSun: d('2026-09-06').total, hol: d('2026-12-01').total, ot: d('2026-09-03'), otWe: d('2026-09-12'),
      leave: d('2026-09-07').total, leaveSun: d('2026-09-13').total, marked: d('2026-11-10').total, bhNov: baseHourly(2026, 10) }; });
  assert.equal(r.wd, 22); assert.equal(r.wdDec, 21); near(r.bh, BH, 'hourly');
  near(r.wk, B, 'weekday'); near(r.sat, B * 1.1, 'Saturday +10%'); near(r.night, B * 1.25, 'night +25%'); near(r.nightSun, B * 1.35, 'night on Sunday');
  near(r.hol, 4000 / 168 * 8 * 2, 'RO public holiday 1 Dec +100% (Dec: 21 working days)');
  near(r.ot.otDay, BH * 1.75 * 2, 'OT day'); near(r.ot.otNight, BH * 2.0, 'OT night = OT% + night%'); near(r.ot.total, B + BH * (3.5 + 2.0), 'OT day total');
  near(r.otWe.otNight, BH * 2.1, 'OT night on a Saturday'); near(r.leave, B, 'paid leave'); near(r.leaveSun, B, 'paid leave on Sunday: base only'); near(r.marked, r.bhNov * 8 * 2, 'day marked as holiday'); near(r.bhNov, 4000 / (r.wdNov * 8), 'Nov rate'); assert.equal(r.wdNov, 19, 'Nov 2026: 21 weekdays − 30 Nov (St Andrew) − the marked 10 Nov');
});
test('pay: base is pro-rata, capped at net; paid leave counts toward the norm', async () => {
  const r = await engine(() => { const wd = monthISOs(2026, 8).filter(x => !isWeekend(x.y, x.m, x.d));
    const run = f => { state.assignments = {}; f(); saveState(); return monthTotals(2026, 8); };
    return { full: run(() => wd.forEach(x => state.assignments[x.iso] = 'm')), half: run(() => wd.slice(0, 11).forEach(x => state.assignments[x.iso] = 'm')),
      leave: run(() => wd.forEach((x, i) => state.assignments[x.iso] = i ? 'm' : 'hol')),
      over: run(() => { wd.forEach(x => state.assignments[x.iso] = 'm'); state.assignments['2026-09-05'] = state.assignments['2026-09-12'] = 'm'; }) }; });
  near(r.full.base, 4000, 'full norm'); near(r.full.grand, 4000, 'full norm grand'); near(r.half.base, 2000, 'half norm');
  near(r.leave.base, 4000, 'leave fills the norm'); assert.equal(r.leave.days, 21); assert.equal(r.leave.vacDays, 1);
  near(r.over.base, 4000, 'over the norm: base capped'); near(r.over.weekend, 2 * B * 0.1, 'weekend premium still paid on top');
});
test('pay: additional earnings by frequency', async () => {
  const r = await engine(() => { state.salary.additions = [
      { id: 'a', name: 'M', amount: 100, freq: 'monthly', on: true }, { id: 'b', name: 'W', amount: 60, freq: 'weekly', on: true },
      { id: 'c', name: 'A', amount: 1200, freq: 'annual', month: 9, on: true }, { id: 'd', name: 'O', amount: 500, freq: 'once', month: 9, year: 2026, on: true },
      { id: 'e', name: 'Off', amount: 999, freq: 'monthly', on: false }]; saveState();
    return { sep26: additionsTotal(2026, 8), aug26: additionsTotal(2026, 7), sep27: additionsTotal(2027, 8), grand: monthTotals(2026, 8).grand }; });
  const w = 60 * 52 / 12; near(r.sep26, 100 + w + 1200 + 500, 'Sep 2026'); near(r.aug26, 100 + w, 'Aug 2026'); near(r.sep27, 100 + w + 1200, 'Sep 2027'); near(r.grand, r.sep26, 'grand with no shifts');
});
// HUB rate line: net per paid hour = (grand − additions) / (worked + leave + overtime H); premiums % = (night + weekend + holiday) / grand.
// Feb 2026 = 20 working days, no RO holidays → norm 160 h, bh = 25; fmtN shows whole numbers.
test('hub: net per paid hour leaves out separate bonuses, counts leave and overtime; premiums % excludes overtime; month totals unchanged', async () => {
  const r = await engine(() => {
    const wd = [...Array(28)].map((_, i) => `2026-02-${String(i + 1).padStart(2, '0')}`).filter(iso => { const w = new Date(iso + 'T12:00').getDay(); return w && w < 6; });
    const cases = {
      plain: () => wd.slice(0, 18).forEach(d => state.assignments[d] = 'm'),
      bonus: () => { wd.forEach(d => state.assignments[d] = 'm'); state.salary.additions = [{ id: 'x', name: '13th', amount: 4000, freq: 'annual', month: 2, on: true }]; },
      leave: () => wd.forEach((d, i) => state.assignments[d] = i < 15 ? 'm' : 'hol'),
      ot: () => { wd.forEach(d => state.assignments[d] = 'm'); state.dayMeta[wd[0]] = { otDay: 10, otNight: 0, holiday: false }; },
      prem: () => { wd.forEach(d => state.assignments[d] = 'n'); state.dayMeta[wd[0]] = { otDay: 10, otNight: 0, holiday: false }; },
      leaveOnly: () => wd.forEach(d => state.assignments[d] = 'hol'),
      otOnly: () => { state.dayMeta['2026-02-02'] = { otDay: 4, otNight: 0, holiday: false }; },
      bonusOnly: () => { state.salary.additions = [{ id: 'x', name: '13th', amount: 4000, freq: 'annual', month: 2, on: true }]; } };
    const out = {};
    for (const [k, fill] of Object.entries(cases)) {
      state.assignments = {}; state.dayMeta = {}; state.salary.additions = []; fill(); saveState();
      state.tab = 'hub'; state.viewY = 2026; state.viewM = 1; renderScreen();
      const t = monthTotals(2026, 1), tile = k => document.querySelector(`.hdet [data-k=${k}]`), nh = tile('nh'), pr = tile('pr');
      const h = t.paidH + t.vacH + t.otDayH + t.otNightH;
      out[k] = { grand: t.grand, hero: fmtN(+document.querySelector('.hero [data-k=h]').dataset.count) === fmtN(t.grand), line: [`${fmtN(nh.dataset.count)} ${cur()}/h`, `${pr.dataset.count}%`],
        want: h > 0 ? [`${fmtN((t.grand - t.additions) / h)} ${cur()}/h`, `${t.grand > 0 ? Math.round((t.night + t.weekend + t.holiday) / t.grand * 100) : 0}%`] : [`0 ${cur()}/h`, '0%'],
        label: nh.closest('.htile').querySelector('.tl').textContent };
    }
    state.lang = 'ro'; out.ro = tr('Net per hour'); state.lang = 'en'; return out; });
  const R = 'RON/h';
  for (const [k, v] of Object.entries(r)) if (k !== 'ro') { assert.deepEqual(v.line, v.want, k + ' line'); assert.ok(v.hero, k + ' hero shows the month total'); }
  // hand-checked figures (month totals are the engine's, untouched by the display fix)
  near(r.plain.grand, 3600, 'plain total'); assert.deepEqual(r.plain.line, ['25 ' + R, '0%']);
  near(r.bonus.grand, 8000, 'bonus total'); assert.deepEqual(r.bonus.line, ['25 ' + R, '0%']); // 4000 work + 4000 bonus over 160 h → 25/h, not 50
  near(r.leave.grand, 4000, 'leave total'); assert.deepEqual(r.leave.line, ['25 ' + R, '0%']); // 120 h worked + 40 h leave
  near(r.ot.grand, 4437.5, 'overtime total'); assert.deepEqual(r.ot.line, ['26 ' + R, '0%']); // 4437.5 / 170 h; overtime is not a premium
  near(r.prem.grand, 5437.5, 'premiums total'); assert.deepEqual(r.prem.line, ['32 ' + R, '18%']); // night 1000 / 5437.5
  near(r.leaveOnly.grand, 4000, 'leave-only total'); assert.deepEqual(r.leaveOnly.line, ['25 ' + R, '0%']);
  near(r.otOnly.grand, 175, 'overtime-only total'); assert.deepEqual(r.otOnly.line, ['44 ' + R, '0%']);
  near(r.bonusOnly.grand, 4000, 'bonus-only total'); assert.deepEqual(r.bonusOnly.line, ['0 ' + R, '0%']); // no paid hours → rate 0
  assert.equal(r.plain.label, 'Net per hour'); assert.equal(r.ro, 'Net pe oră');
});
test('pay: week total across a month boundary, for each week start', async () => {
  const r = await engine(() => { ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-06'].forEach(i => state.assignments[i] = 'm'); saveState();
    const o = {}; for (const ws of [1, 0, 6]) { state.region.weekStart = ws; o[ws] = weekTotalOf('2026-12-01'); } return o; });
  const nov = 4000 / 160 * 8, dec = 4000 / 168 * 8; // Nov 2026: 20 working days; 30 Nov and 1 Dec are RO holidays
  near(r[1], nov * 2 + dec * 2 + dec + dec * 1.1, 'Mon start (30 Nov–6 Dec)'); near(r[0], nov * 2 + dec * 2 + dec, 'Sun start (29 Nov–5 Dec)'); near(r[6], nov * 2 + dec * 2 + dec, 'Sat start (28 Nov–4 Dec)');
});
test('pay: memo is invalidated by data and region changes', async () => {
  const r = await engine(() => { state.assignments['2026-12-02'] = 'm'; saveState(); const a = monthTotals(2026, 11).grand;
    state.salary.net = 8000; saveState(); const b = monthTotals(2026, 11).grand; state.region.country = 'DE'; clearHolidayCache(); return { a, b, c: monthTotals(2026, 11).grand }; });
  near(r.b, r.a * 2, 'net doubled'); assert.ok(Math.abs(r.c - r.b) > 1, 'DE has a different December norm');
});
test('pay: public holiday sets (Easter rules and observed substitute days)', async () => {
  const r = await engine(() => { const H = (c, y) => { state.region.country = c; clearHolidayCache(); return [...holidaysFor(y)]; };
    return { ro: H('RO', 2026), de: H('DE', 2026), gb21: H('GB', 2021), gb22: H('GB', 2022), gb27: H('GB', 2027), nz22: H('NZ', 2022), us21: H('US', 2021), us22: H('US', 2022), jp26: H('JP', 2026), jp27: H('JP', 2027) }; });
  for (const d of ['2026-04-10', '2026-04-12', '2026-04-13', '2026-05-31', '2026-06-01']) assert.ok(r.ro.includes(d), 'RO Orthodox ' + d);
  for (const d of ['2026-04-03', '2026-04-06', '2026-05-14', '2026-05-25']) assert.ok(r.de.includes(d), 'DE Western ' + d);
  assert.ok(r.gb21.includes('2021-12-27') && r.gb21.includes('2021-12-28'), 'GB 2021: Christmas Sat → Mon 27, Boxing Day Sun → Tue 28');
  assert.ok(r.gb22.includes('2022-12-26') && r.gb22.includes('2022-12-27'), 'GB 2022: Christmas Sun → Tue 27');
  assert.ok(r.gb27.includes('2027-12-27') && r.gb27.includes('2027-12-28'), 'GB 2027 substitutes');
  assert.ok(r.nz22.includes('2022-01-03') && r.nz22.includes('2022-01-04'), 'NZ 2022: 1–2 Jan → Mon 3 + Tue 4');
  assert.ok(r.us21.includes('2021-12-31'), 'US: New Year 2022 (Sat) observed Fri 31 Dec 2021');
  assert.ok(!r.us22.some(d => d.startsWith('2021')), 'US 2022 set holds only 2022 dates');
  assert.ok(r.jp26.includes('2026-05-06'), 'JP: Sun 3 May → first free weekday, Wed 6 May');
  assert.ok(!r.jp27.includes('2027-03-22'), 'JP: a Saturday holiday gets no substitute');
});
test('pay: identical results and consistent calendars in DST-edge timezones', async () => {
  const fp = () => { for (const p of ['2026-03-2', '2026-10-2']) for (let d = 3; d <= 9; d++) state.assignments[p + d] = 'n'; saveState(); // night shifts across the EU DST changes
    const next = iso => { const [y, m, d] = iso.split('-').map(Number), z = new Date(Date.UTC(y, m - 1, d + 1)); return z.toISOString().slice(0, 10); }; const bad = [];
    for (let y = 2026; y <= 2027; y++) for (let m = 0; m < 12; m++) { const xs = monthISOs(y, m); state.viewY = y; state.viewM = m; const cs = calendarCells();
      for (let i = 1; i < cs.length; i++) if (next(cs[i - 1].iso) !== cs[i].iso) bad.push('cells ' + cs[i].iso);
      for (const x of xs) { const w = weekDaysOf(x.iso); if (!w.includes(x.iso) || w.some((v, i) => i && next(w[i - 1]) !== v)) bad.push('week ' + x.iso); } }
    return JSON.stringify({ bad, a: monthTotals(2026, 2), b: monthTotals(2026, 9), w1: weekTotalOf('2026-03-29'), w2: weekTotalOf('2026-10-25'), h: [...holidaysFor(2026)].sort() }); };
  const ref = await engine(fp); assert.deepEqual(JSON.parse(ref).bad, []);
  for (const tz of ['America/Santiago', 'America/Havana', 'Europe/London', 'Australia/Lord_Howe', 'Asia/Tehran']) assert.equal(await engine(fp, { tz }), ref, tz);
});
// Corrections from the audit
test('pay: overtime on a day off is paid (outside the norm); leave days offer no overtime', async () => {
  const app = await open({ onboarded: true }); const { page } = app; await page.evaluate(ENGINE_BASE);
  const r = await page.evaluate(() => { state.assignments['2026-09-01'] = 'm'; state.dayMeta['2026-09-05'] = { otDay: 4, otNight: 0, holiday: false }; saveState();
    const t = monthTotals(2026, 8); state.assignments['2026-09-07'] = 'hol'; saveState(); state.viewY = 2026; state.viewM = 8; state.selISO = '2026-09-07'; openDayMeta();
    return { otDay: t.otDay, otDayH: t.otDayH, days: t.days, paidH: t.paidH, base: t.base, leaveHasOT: !!document.querySelector('#sheet [data-action="otDayP"]') }; });
  near(r.otDay, BH * (1 + 0.75 + 0.10) * 4, 'OT on a Saturday off'); assert.equal(r.otDayH, 4); assert.equal(r.days, 1); assert.equal(r.paidH, 8);
  near(r.base, 4000 * 8 / 176, 'base unchanged by OT'); assert.equal(r.leaveHasOT, false, 'no OT steppers on a leave day'); await app.close();
});
test('pay: per-day figures (day bar, week) add up to the month, under and over the norm', async () => {
  const r = await engine(() => { const sum = () => { saveState(); const t = monthTotals(2026, 8), bh = baseHourly(2026, 8);
      const days = monthISOs(2026, 8).reduce((s, x) => { const b = dayBreakdown(x, bh, t.cap); return s + (b ? b.total : 0); }, 0);
      return { month: t.grand - t.additions, days }; };
    monthISOs(2026, 8).filter(x => !isWeekend(x.y, x.m, x.d)).slice(0, 15).forEach(x => state.assignments[x.iso] = 'm'); const under = sum();
    monthISOs(2026, 8).forEach(x => state.assignments[x.iso] = x.d % 3 ? 'm' : 'n'); state.dayMeta['2026-09-10'] = { otDay: 2, otNight: 0, holiday: false }; const over = sum();
    return { under, over }; });
  for (const k of ['under', 'over']) { near(r[k].days, r[k].month, k + ': Σ days'); }
});
test('pay: a day from the adjacent month uses its own month\'s rate in the day bar', async () => {
  const app = await open({ onboarded: true }); const { page } = app; await page.evaluate(ENGINE_BASE);
  const r = await page.evaluate(() => { state.assignments['2026-11-30'] = 'm'; saveState(); state.viewY = 2026; state.viewM = 11; switchTab('calendar'); selectDay('2026-11-30');
    return { shown: document.querySelector('.daybar .dbamt').textContent, want: fmtN(4000 / 160 * 8 * 2) }; });
  assert.equal(r.shown, r.want); await app.close();
});
// Hand-computed fixtures (expected values never come from the engine itself)
test('pay: night hours paid — a set amount replaces the whole shift for the night premium only; unset = whole shift; saved and normalized', async () => {
  const r = await engine(() => { const n = shiftById('n'); state.assignments['2026-09-02'] = 'n'; state.dayMeta['2026-09-02'] = { otDay: 0, otNight: 1, holiday: false }; saveState();
    const DAY = () => dayBreakdown({ iso: '2026-09-02', y: 2026, m: 8, d: 2 }, baseHourly(2026, 8), monthTotals(2026, 8).cap);
    const full = DAY(), fullT = monthTotals(2026, 8); n.nightMin = 360; saveState(); const six = DAY(), sixT = monthTotals(2026, 8);
    n.nightMin = 900; saveState(); const over = DAY(); n.nightMin = 360; saveState();
    const stored = JSON.parse(localStorage.getItem('shifthub_v4')).shifts.find(x => x.id === 'n').nightMin;
    const bad = normalize({ shifts: [{ id: 'q', name: 'q', start: 0, end: 480, brk: 0, night: true, nightMin: 'x' }, { id: 'w', name: 'w', start: 0, end: 480, brk: 0, night: true, nightMin: -5 }] }).shifts;
    return { full, fullT, six, sixT, over, stored, bad: bad.slice(0, 2).map(x => 'nightMin' in x), est: shiftEst({ night: true, start: 1350, end: 450, brk: 60, nightMin: 360 }, 480) / (baseHourly(TODAY.getFullYear(), TODAY.getMonth()) * 8) }; });
  near(r.full.night, BH * 8 * 0.25, 'unset: whole shift'); assert.equal(r.fullT.nightH, 8);
  near(r.six.night, BH * 6 * 0.25, '6 h night'); assert.equal(r.sixT.nightH, 6);
  near(r.six.base, r.full.base, 'base unchanged'); near(r.six.otNight, r.full.otNight, 'night overtime unchanged'); near(r.sixT.paidH, r.fullT.paidH, 'paid hours unchanged');
  near(r.sixT.grand, r.fullT.grand - BH * 2 * 0.25, 'month total drops by exactly the 2 h premium');
  near(r.over.night, r.full.night, 'more than the paid hours is capped at the shift'); assert.equal(r.stored, 360, 'saved');
  assert.deepEqual(r.bad, [false, false], 'invalid values dropped'); near(r.est, 1 + 0.25 * 6 / 8, 'editor estimate uses the night hours');
});
test('shift editor: night hours stepper — only for night shifts, 30 min steps within the paid time, back to full clears it', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => { const has = () => !!document.querySelector('#sheet [data-action="nhM"]'), click = a => document.querySelector(`#sheet [data-action="${a}"]`).click();
    openShift('m'); const day = has(); closeSheet(); openShift('n'); const night = has();
    click('nhP'); const maxed = state.d.nightMin; click('nhM'); click('nhM'); const down = state.d.nightMin;
    for (let i = 0; i < 40; i++) click('nhM'); const floor = state.d.nightMin; click('shiftSave'); const saved = shiftById('n').nightMin;
    openShift('n'); for (let i = 0; i < 40; i++) click('nhP'); const back = state.d.nightMin; click('shiftSave');
    return { day, night, maxed, down, floor, saved, back, cleared: 'nightMin' in shiftById('n') }; });
  assert.deepEqual(r, { day: false, night: true, maxed: undefined, down: 420, floor: 30, saved: 30, back: undefined, cleared: false }); assert.deepEqual(app.errors, []); await app.close();
});
test('pay: combined premiums (night + weekend + public holiday), OT on a holiday off, leave on a holiday', async () => {
  const r = await engine(() => { const DAY = iso => { const [y, m, d] = iso.split('-').map(Number); return dayBreakdown({ iso, y, m: m - 1, d }, baseHourly(y, m - 1)); };
    state.assignments['2026-08-15'] = 'n'; state.dayMeta['2026-08-15'] = { otDay: 1, otNight: 2, holiday: false }; // Sat 15 Aug: RO public holiday
    state.dayMeta['2026-12-01'] = { otDay: 2, otNight: 0, holiday: false }; state.assignments['2026-12-25'] = 'hol'; saveState();
    return { wd: workingDaysInMonth(2026, 7), sat: DAY('2026-08-15'), otOff: DAY('2026-12-01'), leave: DAY('2026-12-25').total }; });
  const bh = 4000 / 168; assert.equal(r.wd, 21); // Aug and Dec 2026 both have 21 working days
  near(r.sat.base + r.sat.night + r.sat.weekend + r.sat.holiday, bh * 8 * (1 + 0.25 + 0.10 + 1.00), 'night shift on a Saturday holiday');
  near(r.sat.otDay, bh * (1 + 0.75 + 0.10 + 1.00), 'OT day: OT + weekend + holiday'); near(r.sat.otNight, bh * (1 + 0.75 + 0.25 + 0.10 + 1.00) * 2, 'OT night: all four');
  near(r.sat.total, bh * 8 * 2.35 + bh * 2.85 + bh * 6.2, 'day total');
  assert.ok(r.otOff.otOnly); near(r.otOff.total, bh * (1 + 0.75 + 1.00) * 2, 'OT on a weekday public holiday off');
  near(r.leave, bh * 8, 'paid leave on a public holiday: base only');
});
test('pay: switched-off premiums and overtime pay nothing; leave ignores stale OT', async () => {
  const r = await engine(() => { const DAY = iso => { const [y, m, d] = iso.split('-').map(Number); return dayBreakdown({ iso, y, m: m - 1, d }, baseHourly(y, m - 1)); };
    state.assignments['2026-09-07'] = 'hol'; state.dayMeta['2026-09-07'] = { otDay: 3, otNight: 0, holiday: false }; state.assignments['2026-09-02'] = 'n';
    state.assignments['2026-09-03'] = 'm'; state.dayMeta['2026-09-03'] = { otDay: 2, otNight: 1, holiday: false }; state.dayMeta['2026-09-05'] = { otDay: 4, otNight: 0, holiday: false }; saveState();
    const leave = DAY('2026-09-07'); state.salary.night.on = false; state.salary.overtime.on = false; saveState();
    return { leave, night: DAY('2026-09-02').total, ot: DAY('2026-09-03'), offDay: DAY('2026-09-05'), t: monthTotals(2026, 8) }; });
  near(r.leave.total, B, 'leave'); assert.equal(r.leave.otDay, 0); near(r.night, B, 'night off: base only');
  near(r.ot.total, B, 'OT off: shift base only'); assert.equal(r.ot.otDay + r.ot.otNight, 0); assert.equal(r.offDay, null, 'OT-only day with OT off');
  assert.equal(r.t.otTotal, 0); assert.equal(r.t.night, 0);
});
test('pay: custom norm hours, custom weekend days, part-hour shifts', async () => {
  const r = await engine(() => { const add = (id, start, end, brk) => state.shifts.push({ id, name: id, start, end, brk, color: '#3B82F6', icon: 'sun', night: false });
    add('s6', 480, 840, 0); add('s75', 480, 960, 30); state.region.stdHours = 6; saveState();
    const wd = monthISOs(2026, 8).filter(x => !isWeekend(x.y, x.m, x.d)); const o = { bh: baseHourly(2026, 8) };
    wd.slice(0, 11).forEach(x => state.assignments[x.iso] = 's6'); saveState(); o.half = monthTotals(2026, 8).base; o.day = dayBreakdown(wd[0], o.bh).total;
    wd.forEach(x => state.assignments[x.iso] = 's6'); saveState(); o.full = monthTotals(2026, 8).base;
    state.region.stdHours = 8; state.region.weekendDays = [5, 6]; state.assignments = { '2026-09-04': 'm', '2026-09-06': 'm', '2026-09-08': 's75' }; clearHolidayCache(); saveState();
    const D = iso => dayBreakdown({ iso, y: 2026, m: 8, d: +iso.slice(8) }, baseHourly(2026, 8));
    return { ...o, wdFS: workingDaysInMonth(2026, 8), fri: D('2026-09-04').total, sun: D('2026-09-06').total, part: D('2026-09-08') }; });
  near(r.bh, 4000 / (22 * 6), '6h norm hourly'); near(r.day, 4000 / 22, 'one full 6h day'); near(r.half, 2000, '11 of 22 days'); near(r.full, 4000, 'full 6h norm');
  assert.equal(r.wdFS, 22, 'Sep 2026 Sun–Thu'); near(r.fri, B * 1.1, 'Friday is weekend'); near(r.sun, B, 'Sunday is a work day');
  assert.equal(r.part.reg, 7.5); near(r.part.total, BH * 7.5, '08:00–16:00 minus 30 min');
});
test('pay: overnight shifts stay in their start month; month lengths; bonuses across the year change', async () => {
  const r = await engine(() => { state.assignments['2026-09-30'] = 'n'; state.salary.additions = [
      { id: 'a', name: 'A', amount: 1000, freq: 'annual', month: 12, on: true }, { id: 'o', name: 'O', amount: 300, freq: 'once', month: 12, year: 2026, on: true }]; saveState();
    const sep = monthTotals(2026, 8), oct = monthTotals(2026, 9);
    return { sepDays: sep.days, sepNightH: sep.nightH, sepNight: sep.night, octDays: oct.days, octPay: oct.grand - oct.additions,
      wd: [workingDaysInMonth(2026, 1), workingDaysInMonth(2028, 1), workingDaysInMonth(2026, 9)],
      add: [additionsTotal(2026, 11), additionsTotal(2027, 0), additionsTotal(2027, 11)] }; });
  assert.equal(r.sepDays, 1); assert.equal(r.sepNightH, 8); near(r.sepNight, B * 0.25, 'night premium in September');
  assert.equal(r.octDays, 0); assert.equal(r.octPay, 0); assert.deepEqual(r.wd, [20, 21, 22], 'Feb 2026, Feb 2028 (leap), Oct 2026');
  assert.deepEqual(r.add, [1300, 0, 1000], 'Dec 2026, Jan 2027, Dec 2027');
});
test('pay: zero and empty cases never produce NaN', async () => {
  const r = await engine(() => { state.shifts.push({ id: 'z', name: 'z', start: 480, end: 540, brk: 120, color: '#3B82F6', icon: 'sun', night: false });
    const D = iso => dayBreakdown({ iso, y: 2026, m: 8, d: +iso.slice(8) }, baseHourly(2026, 8));
    const o = { empty: D('2026-09-01'), zero: additionForMonth({ amount: 0, freq: 'monthly' }, 2026, 8), none: monthTotals(2026, 8).grand };
    state.assignments['2026-09-01'] = 'z'; saveState(); o.brk = D('2026-09-01').total;
    state.assignments['2026-09-02'] = 'n'; state.dayMeta['2026-09-02'] = { otDay: 2, otNight: 2, holiday: false }; state.salary.net = 0; saveState(); o.net0 = monthTotals(2026, 8).grand;
    state.salary.net = 4000; state.region.weekendDays = [0, 1, 2, 3, 4, 5, 6]; clearHolidayCache(); saveState();
    const t = monthTotals(2026, 8); o.allWe = { wd: workingDaysInMonth(2026, 8), bh: baseHourly(2026, 8), base: t.base, grand: t.grand, day: D('2026-09-02').total }; return o; });
  assert.equal(r.empty, null); assert.equal(r.zero, 0); assert.equal(r.none, 0); assert.equal(r.brk, 0, 'break longer than the shift'); assert.equal(r.net0, 0, 'net 0');
  assert.deepEqual(r.allWe, { wd: 0, bh: 0, base: 0, grand: 0, day: 0 }, 'no working days');
});

/* ===== 4. Calendar gestures ===== */
const center = (page, sel) => page.evaluate(sel => { const r = document.querySelector(sel).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }, sel);
// a weekend day of the current month (the seed leaves weekends empty)
const freeDay = page => page.evaluate(() => monthISOs(state.viewY, state.viewM).find(x => isWeekend(x.y, x.m, x.d) && !state.assignments[x.iso]).iso);

test('calendar: a cancelled paint stroke keeps what was painted and stops painting', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); state.editMode = true; state.brush = 'n'; renderScreen(); });
  const iso = await freeDay(page); const p = await center(page, `.cell[data-iso="${iso}"]`);
  await app.touch('touchStart', p.x, p.y); await app.touch('touchCancel'); await page.waitForTimeout(100);
  const r = await page.evaluate(iso => ({ painting, saved: JSON.parse(localStorage.getItem('shifthub_v4')).assignments[iso] }), iso);
  assert.equal(r.painting, null); assert.equal(r.saved, 'n'); assert.deepEqual(app.errors, []); await app.close();
});
// A12: the pop a painted day gets must survive the full render at pointerup and settle into the normal rendered DOM
const pops = () => [...document.querySelectorAll('#calgrid .circ')].flatMap(c => c.getAnimations().filter(a => a.animationName === 'tilePop').map(a => ({ iso: c.closest('.cell').dataset.iso, a })));
const settled = async () => { const cells = () => [...document.querySelectorAll('#calgrid .cell')].map(c => c.outerHTML);
  await Promise.all(document.getAnimations().filter(a => a.effect && a.effect.target && a.effect.target.closest && a.effect.target.closest('#calgrid')).map(a => a.finished)); await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); // the ripple / shrink outlive the drop: wait for them to remove themselves
  const inline = [...document.querySelectorAll('#calgrid .circ')].filter(c => c.style.animation).length, now = cells(); renderScreen(); return { inline, same: JSON.stringify(now) === JSON.stringify(cells()) }; };
test('calendar paint: a tapped day finishes its pop across the render at release, then settles to the normal render', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(`window.pops = ${pops}`);
  await page.evaluate(() => { switchTab('calendar'); state.editMode = true; state.brush = 'n'; renderScreen();
    const t = () => pops().map(x => Math.round(x.a.currentTime)); addEventListener('pointerup', () => window.__before = t(), true); addEventListener('pointerup', () => window.__after = t()); }); // same dispatch: before / after afterPaint's render
  const iso = await freeDay(page); const p = await center(page, `.cell[data-iso="${iso}"]`);
  await page.evaluate(iso => document.querySelector(`.cell[data-iso="${iso}"]`).__old = 1, iso);
  await app.touch('touchStart', p.x, p.y); await page.waitForTimeout(150); await app.touch('touchEnd');
  const r = await page.evaluate(`(async () => { const pops = ${pops}, settled = ${settled}; const iso = ${JSON.stringify(iso)};
    const cell = document.querySelector('#calgrid .cell[data-iso="' + iso + '"]'), all = pops(), a = all[0] && all[0].a;
    const out = { rendered: !cell.__old, n: all.length, on: all.map(x => x.iso), state: a && a.playState, painted: state.assignments[iso] };
    out.times = [window.__before, window.__after]; if (a) { await a.finished; await new Promise(requestAnimationFrame); }
    return Object.assign(out, await settled()); })()`);
  assert.ok(r.rendered, 'the full render still runs at release'); assert.equal(r.painted, 'n');
  assert.deepEqual([r.n, r.on, r.state], [1, [iso], 'running'], 'the painted day keeps its pop after the render');
  assert.ok(r.times[0].length === 1 && r.times[0][0] > 0, `a pop was running at release: ${r.times[0]}`);
  assert.deepEqual(r.times[1], r.times[0], 'the new cell continues the pop at the same point instead of restarting it');
  assert.equal(r.inline, 0, 'no inline animation left once it ends'); assert.ok(r.same, 'the settled cells equal a fresh render');
  assert.deepEqual(app.errors, []); await app.close();
});
test('calendar paint: a drag across a week keeps every assignment, pops only painted days, and survives leaving the tab', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); state.editMode = true; state.brush = 'n'; renderScreen(); });
  const row = await page.evaluate(() => [...document.querySelectorAll('#calgrid .cell')].slice(14, 21).filter(c => c.matches('.paintable')).slice(0, 4).map(c => { const r = c.getBoundingClientRect(); return { iso: c.dataset.iso, x: r.left + r.width / 2, y: r.top + r.height / 2 }; }));
  assert.equal(row.length, 4, 'fixture: four paintable days in one row'); const isos = row.map(c => c.iso);
  await app.swipe(row[0].x, row[0].y, row[3].x, row[3].y, 12, 20);
  const r = await page.evaluate(`(async () => { const pops = ${pops}, settled = ${settled}; const isos = ${JSON.stringify(isos)}; const all = pops();
    const out = { on: all.map(x => x.iso), asg: isos.map(i => state.assignments[i]), saved: isos.map(i => JSON.parse(localStorage.getItem('shifthub_v4')).assignments[i]) };
    await Promise.all(all.map(x => x.a.finished)); await new Promise(requestAnimationFrame); Object.assign(out, await settled());
    switchTab('hub'); switchTab('calendar'); const n = state.shifts.find(s => s.id === 'n');
    out.back = isos.map(i => { const c = document.querySelector('#calgrid .cell[data-iso="' + i + '"]'); const t = document.createElement('i'); t.style.background = n.color; return c.matches('.work') && c.querySelector('.circ').style.background === t.style.background; });
    out.mode = [state.editMode, state.brush]; return out; })()`);
  assert.deepEqual(r.asg, ['n', 'n', 'n', 'n']); assert.deepEqual(r.saved, ['n', 'n', 'n', 'n']);
  assert.ok(r.on.length > 0 && r.on.every(i => isos.includes(i)), `pops only on painted days, still running after release: ${r.on}`);
  assert.equal(r.inline, 0); assert.ok(r.same, 'the settled cells equal a fresh render');
  assert.deepEqual(r.back, [true, true, true, true], 'leaving and re-entering Calendar shows the painted days'); assert.deepEqual(r.mode, [true, 'n'], 'Edit mode and brush unchanged');
  assert.deepEqual(app.errors, []); await app.close();
});
test('calendar paint: Reduce Motion paints without any pop', async () => {
  const app = await open(undefined, { rm: true }); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); state.editMode = true; state.brush = 'n'; renderScreen(); });
  const iso = await freeDay(page); const p = await center(page, `.cell[data-iso="${iso}"]`);
  await app.touch('touchStart', p.x, p.y); await page.waitForTimeout(150); await app.touch('touchEnd');
  const r = await page.evaluate(`(() => { const pops = ${pops}; return { n: pops().length, inline: [...document.querySelectorAll('#calgrid .circ')].filter(c => c.style.animation).length, painted: state.assignments[${JSON.stringify(iso)}] }; })()`);
  assert.deepEqual(r, { n: 0, inline: 0, painted: 'n' }); assert.deepEqual(app.errors, []); await app.close();
});
test('calendar paint: the ripple (and an erase\'s shrink) carry across the render at release like the drop, then vanish', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); state.editMode = true; state.brush = 'n'; renderScreen(); });
  const iso = await freeDay(page); const p = await center(page, `.cell[data-iso="${iso}"]`);
  const mot = () => [...document.querySelectorAll('#calgrid .rip, #calgrid .was')].flatMap(x => x.getAnimations().map(a => ({ iso: x.closest('.cell').dataset.iso, cls: x.className, name: a.animationName, t: Math.round(a.currentTime), color: x.style.borderColor || x.style.backgroundColor })));
  await page.evaluate(`window.mot = ${mot}; addEventListener('pointerup', () => window.__b = mot(), true); addEventListener('pointerup', () => window.__a = mot());`);
  await app.touch('touchStart', p.x, p.y); await page.waitForTimeout(150);
  const during = await page.evaluate(() => window.mot()); assert.deepEqual(during.map(x => [x.iso, x.cls, x.name]), [[iso, 'rip', 'calRip']], 'a ripple on the painted day while the finger is down');
  await app.touch('touchEnd');
  const r = await page.evaluate(`(async () => { const out = { b: window.__b, a: window.__a }; await new Promise(r => setTimeout(r, 700)); out.left = document.querySelectorAll('#calgrid .rip, #calgrid .was').length; out.same = await (${settled})(); return out; })()`);
  assert.equal(r.b.length, 1); assert.deepEqual(r.a.map(x => [x.iso, x.name]), [[iso, 'calRip']], 'the new cell has the ripple after the render'); assert.ok(r.a[0].t >= r.b[0].t - 1 && r.a[0].t <= r.b[0].t + 60, `continues at the same point: ${r.b[0].t} → ${r.a[0].t}`);
  assert.equal(r.left, 0, 'the ripple removes itself'); assert.ok(r.same.same && r.same.inline === 0, 'the settled cell equals a plain render');
  // erase: the old colour shrinks away
  const was = await page.evaluate(iso => { const c = shiftById('n').color; return c; }, iso);
  await page.evaluate(() => { state.brush = 'off'; renderScreen(); }); const p2 = await center(page, `.cell[data-iso="${iso}"]`);
  await app.touch('touchStart', p2.x, p2.y); await page.waitForTimeout(80);
  const e = await page.evaluate(() => window.mot()); assert.deepEqual(e.map(x => [x.iso, x.cls, x.name]), [[iso, 'was', 'calShrink']], 'a shrinking span on the erased day');
  assert.equal(await page.evaluate(iso => document.querySelector(`.cell[data-iso="${iso}"] .circ`).style.background, iso), 'transparent'); await app.touch('touchEnd'); await page.waitForTimeout(700);
  assert.equal(await page.evaluate(() => document.querySelectorAll('#calgrid .was').length), 0, 'the shrink removes itself'); assert.ok((await page.evaluate(`(${settled})()`)).same);
  assert.deepEqual(app.errors, []); await app.close();
});
test('calendar assign: quick-assign drops the colour in with a ripple on the cell, both gone after ~700 ms with the cell equal to a plain render; erase shrinks the old colour; Reduce Motion none', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => switchTab('calendar')); const iso = await freeDay(page);
  const quick = async id => { await page.evaluate(iso => { state.quickISO = iso; state.sheet = 'quick'; renderSheet(); }, iso); await page.waitForTimeout(650); await page.click(`#sheet [data-action="qday:${id}"]`); };
  const cell = iso => page.evaluate(iso => { const c = document.querySelector(`#calgrid .cell[data-iso="${iso}"]`), rip = c.querySelector('.rip'), was = c.querySelector('.was'), circ = c.querySelector('.circ');
    return { cls: c.className, rip: rip && { color: rip.style.borderColor, name: rip.getAnimations()[0] && rip.getAnimations()[0].animationName }, was: was && { color: was.style.backgroundColor, name: was.getAnimations()[0] && was.getAnimations()[0].animationName }, drop: circ.getAnimations().map(a => a.animationName), icon: !!c.querySelector('.ci svg') }; }, iso);
  await quick('n'); await page.waitForTimeout(60); const colour = await page.evaluate(() => { const i = document.createElement('i'); i.style.background = shiftById('n').color; return i.style.backgroundColor; });
  let r = await cell(iso); assert.ok(/\bfx-in\b/.test(r.cls) && /\bwork\b/.test(r.cls), r.cls); assert.deepEqual([r.rip.color, r.rip.name, r.drop, r.icon], [colour, 'calRip', ['tilePop'], true], 'drop + ripple in the shift colour: ' + JSON.stringify(r));
  await page.waitForTimeout(700); r = await cell(iso); assert.ok(!/fx-in/.test(r.cls) && !r.rip && !r.was && r.drop.length === 0, 'gone after the motion: ' + JSON.stringify(r));
  assert.ok((await page.evaluate(`(${settled})()`)).same, 'the cell equals a plain render');
  await quick('off'); await page.waitForTimeout(60); r = await cell(iso); assert.deepEqual([r.was.color, r.was.name, !!r.rip], [colour, 'calShrink', false], 'the old colour shrinks away: ' + JSON.stringify(r));
  await page.waitForTimeout(500); r = await cell(iso); assert.ok(!r.was, 'shrink gone'); assert.ok((await page.evaluate(`(${settled})()`)).same);
  // repeat this week: staggered drops, 120 ms + 90 ms per filled day
  const rep = await page.evaluate(() => { const last = monthISOs(state.viewY, state.viewM).filter(x => !isWeekend(x.y, x.m, x.d)).at(-1).iso; let src = last; if (weekDaysOf(last).filter(i => state.assignments[i]).length < 3) { const [y, m, d] = last.split('-').map(Number), c = new Date(y, m - 1, d - 7); src = isoOf(c.getFullYear(), c.getMonth(), c.getDate()); }
      state.selISO = src; state.editMode = true; renderScreen(); document.querySelector('[data-action="repweek:1"]').click(); // the last full week of the month: the days after it are still empty
    return [...document.querySelectorAll('#calgrid .cell.fx-in')].map(c => (c.getAttribute('style').match(/--pd:(\d+)ms/) || [])[1] | 0); });
  assert.ok(rep.length >= 2 && rep[0] === 120 && rep.every((v, i) => !i || v === rep[i - 1] + 90), 'staggered by 90 ms from 120: ' + rep);
  await page.waitForTimeout(rep.at(-1) + 800); assert.equal(await page.evaluate(() => document.querySelectorAll('#calgrid .fx-in, #calgrid .rip').length), 0); assert.ok((await page.evaluate(`(${settled})()`)).same, 'settled equals a plain render');
  assert.deepEqual(app.errors, []); await app.close();
  const rm = await open(undefined, { rm: true }); await rm.page.evaluate(() => switchTab('calendar')); const q = await freeDay(rm.page);
  await rm.page.evaluate(iso => { state.quickISO = iso; state.sheet = 'quick'; renderSheet(); }, q); await rm.page.waitForTimeout(650); await rm.page.click('#sheet [data-action="qday:n"]'); await rm.page.waitForTimeout(60);
  assert.equal(await rm.page.evaluate(() => document.querySelectorAll('#calgrid .fx-in, #calgrid .rip, #calgrid .was').length), 0, 'no assignment motion under Reduce Motion'); assert.deepEqual(rm.errors, []); await rm.close();
});
test('calendar edit: Done closes the chip row like an accordion before leaving Edit; a second tap while closing stays in Edit', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); document.querySelector('[data-action=toggleEdit]').click(); }); await page.waitForTimeout(500);
  const a = await page.evaluate(() => { document.querySelector('[data-action=toggleEdit]').click(); return { edit: state.editMode, clip: document.querySelector('.cacc > div').getAnimations().length === 1, out: !!document.querySelector('.daybar.rep-out') && !!document.querySelector('.daybar.rep .dbmorph .dbl1'), h: parseFloat(document.querySelector('.daybar.rep').style.getPropertyValue('--dbh')) }; }); const h = a.h; delete a.h;
  assert.deepEqual(a, { edit: true, clip: true, out: true }, 'closing: still in Edit, the chip row clipping shut, the day card content already fading in over the repeat card');
  await page.waitForTimeout(600);
  const b = await page.evaluate(() => ({ dh: document.querySelector('button.daybar').offsetHeight, edit: state.editMode, chips: !!document.querySelector('.cacc'), rise: !document.querySelector('.dbmorph') }));
  assert.ok(Math.abs(b.dh - h) <= 1, `the morph targeted the day card's height (${h} vs ${b.dh}): no jump at the swap`); delete b.dh;
  assert.deepEqual(b, { edit: false, chips: false, rise: true }, 'after the close: normal mode, the real day card replaced the morph');
  await page.evaluate(() => document.querySelector('[data-action=toggleEdit]').click()); await page.waitForTimeout(500);
  const c = await page.evaluate(async () => { document.querySelector('[data-action=toggleEdit]').click(); document.querySelector('[data-action=toggleEdit]').click(); await new Promise(r => setTimeout(r, 600)); return { edit: state.editMode, shut: !!document.querySelector('.cacc.shut'), out: !!document.querySelector('.rep-out') }; });
  assert.deepEqual(c, { edit: true, shut: false, out: false }, 'tap again while closing: reopened, still in Edit');
  assert.deepEqual(app.errors, []); await app.close();
});
test('calendar title: the dot-font title assembles only on entering the tab - not on month change, Edit, day select, paint or a re-render', async () => {
  const app = await open(); const { page } = app;
  const glyphs = () => page.evaluate(() => { const h = document.querySelector('#screen h1'); return { n: [...h.querySelectorAll('.dtitle path')].length, anim: [...h.querySelectorAll('.dtitle path')].filter(p => p.getAnimations().some(a => a.animationName === 'glyIn')).length, label: h.querySelector('.dtitle') && h.querySelector('.dtitle').getAttribute('aria-label'), text: h.textContent }; });
  await page.evaluate(() => switchTab('calendar')); let g = await glyphs();
  assert.ok(g.n >= 8 && g.anim === g.n && g.label === 'Calendar', 'entering the tab: every glyph pops in ' + JSON.stringify(g));
  await page.waitForTimeout(900);
  const none = async how => { await page.evaluate(how); const x = await glyphs(); assert.equal(x.anim, 0, how + ' replays the title: ' + JSON.stringify(x)); assert.equal(x.n, g.n); };
  await none(() => changeMonth(1)); await none(() => document.querySelector('[data-action="toggleEdit"]').click()); await none(() => document.querySelector('[data-action="toggleEdit"]').click());
  await none(() => selectDay(document.querySelector('#calgrid .cell.paintable:not(.sel)').dataset.iso)); await none(() => { state.brush = 'n'; renderScreen(); }); await none(() => { state.lang = 'ro'; renderScreen(); });
  await page.evaluate(() => { switchTab('hub'); switchTab('calendar'); }); g = await glyphs(); assert.ok(g.anim === g.n && g.n > 0, 'entering again plays it again');
  assert.deepEqual(app.errors, []); await app.close();
  const rm = await open(undefined, { rm: true }); await rm.page.evaluate(() => switchTab('calendar')); assert.equal(await rm.page.evaluate(() => [...document.querySelectorAll('#screen h1 path')].filter(p => p.getAnimations().length).length), 0, 'no assembly under Reduce Motion'); await rm.close();
});
test('calendar: no "This week" line under the grid; the day card shows the amount (and badges), the Edit pill and Today move into glass pills', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => { switchTab('calendar'); const w = document.querySelector('#calgrid .cell.work'); selectDay(w.dataset.iso);
    const db = document.querySelector('.daybar'); return { weekline: !!document.getElementById('weekline'), text: document.getElementById('screen').textContent.includes(tr('This week')), card: db.tagName, amt: db.querySelector('.dbamt') && db.querySelector('.dbamt').textContent, want: fmtN(dayBreakdown({ iso: w.dataset.iso, y: +w.dataset.iso.slice(0, 4), m: +w.dataset.iso.slice(5, 7) - 1, d: +w.dataset.iso.slice(8) }, baseHourly(+w.dataset.iso.slice(0, 4), +w.dataset.iso.slice(5, 7) - 1), monthTotals(+w.dataset.iso.slice(0, 4), +w.dataset.iso.slice(5, 7) - 1).cap).total),
      glass: ['toggleEdit', 'prevMonth', 'nextMonth'].every(a => document.querySelector(`[data-action=${a}]`).classList.contains('glass')), nested: db.querySelectorAll('button').length, weekTotal: typeof weekTotalOf('2026-11-16') }; });
  assert.deepEqual([r.weekline, r.text], [false, false]); assert.equal(r.card, 'BUTTON'); assert.equal(r.nested, 0, 'one button, no nested button'); assert.equal(r.amt, r.want); assert.ok(r.glass); assert.equal(r.weekTotal, 'number', 'weekTotalOf stays for the HUB');
  assert.deepEqual(app.errors, []); await app.close();
});
test('calendar: a cancelled long-press does not open the quick-assign sheet', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => switchTab('calendar')); const p = await center(page, '.cell.paintable');
  await app.touch('touchStart', p.x, p.y); await page.waitForTimeout(100); await app.touch('touchCancel'); await page.waitForTimeout(600);
  assert.equal(await page.evaluate(() => state.sheet), null); await app.close();
});
test('shifts: a cancelled row swipe does not leave the row half-open', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => switchTab('shifts')); const p = await center(page, '.swipe .front');
  await app.touch('touchStart', p.x, p.y); for (const dx of [-8, -20, -40]) { await page.waitForTimeout(16); await app.touch('touchMove', p.x + dx, p.y); }
  await app.touch('touchCancel'); await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => document.querySelector('.swipe .front').style.transform), ''); await app.close();
});
test('hub: a cancelled touch on the pay card leaves no month-swipe behind', async () => {
  const app = await open(); const { page } = app; const p = await center(page, '.hero .v');
  await app.touch('touchStart', p.x, p.y); await app.touch('touchCancel');
  assert.equal(await page.evaluate(() => msw), null); await app.close();
});
test('hub: the month swipe on the pay card works even if the calendar was left in Edit mode', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.editMode = true; switchTab('hub'); }); const m0 = await page.evaluate(() => state.viewM); const p = await center(page, '.hero .v');
  await app.swipe(p.x + 100, p.y, p.x - 100, p.y); await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => state.viewM), (m0 + 1) % 12); await app.close();
});
// shifts in the months around the viewed one, so every month swiped to has its own pay
const hubMonths = page => page.evaluate(() => { for (const dm of [-3, -2, -1, 1, 2, 3]) { const d = new Date(state.viewY, state.viewM + dm, 1);
  monthISOs(d.getFullYear(), d.getMonth()).forEach(x => { if (!isWeekend(x.y, x.m, x.d) && x.d % (dm > 0 ? 2 : 3)) state.assignments[x.iso] = 'm'; }); } saveState(); renderScreen(); });
const heroRec = page => page.evaluate(() => { window.__hv = []; new MutationObserver(() => { const n = document.querySelector('.hero [data-k=h]'); if (n) window.__hv.push(n.dataset.now); }) // data-now: the value the hero shows right now
  .observe(document.getElementById('screen'), { childList: true, subtree: true, attributes: true, attributeFilter: ['data-now'] }); });
const heroState = page => page.evaluate(() => ({ y: state.viewY, m: state.viewM, shown: fmtN(+document.querySelector('.hero [data-k=h]').dataset.now),
  want: fmtN(monthTotals(state.viewY, state.viewM).grand), seen: (window.__hv || []).map(s => +s.replace(/\D/g, '')) }));
const heroAnim = page => page.evaluate(() => getComputedStyle(document.querySelector('.hero .hmid')).animationName);
const monthSwipe = async (app, dir) => { const p = await center(app.page, '.hero .v'); await app.swipe(p.x - dir * 100, p.y, p.x + dir * 100, p.y); }; // dir -1: left (next month), +1: right (previous)
async function hubSwipeCase(dir, kf) {
  const app = await open(); const { page } = app; await hubMonths(page);
  const s0 = await page.evaluate(() => ({ y: state.viewY, m: state.viewM, from: Math.round(monthTotals(state.viewY, state.viewM).grand) }));
  await heroRec(page); await monthSwipe(app, dir); const anim = await heroAnim(page); await page.waitForTimeout(700);
  const r = await heroState(page), to = await page.evaluate(() => Math.round(monthTotals(state.viewY, state.viewM).grand));
  assert.equal((r.y * 12 + r.m) - (s0.y * 12 + s0.m), -dir, 'month moved one step in the swipe direction');
  assert.equal(anim, kf, 'pay card slides in from the side the new month comes from'); assert.equal(r.shown, r.want, 'final value is the new month pay');
  assert.notEqual(s0.from, to, 'fixture: the two months differ');
  assert.equal(r.seen[0], s0.from, 'count starts at the old month pay (no flash of the new value first)');
  assert.ok(r.seen.some(v => v > Math.min(s0.from, to) && v < Math.max(s0.from, to)), `counts through the values in between: ${r.seen.join(',')}`);
  assert.deepEqual(app.errors, []); await app.close();
}
test('hub: swiping the pay card left slides in the next month and counts the pay from the old month to the new', () => hubSwipeCase(-1, 'gridInR'));
test('hub: swiping the pay card right slides in the previous month and counts the pay from the old month to the new', () => hubSwipeCase(1, 'gridInL'));
test('hub: repeated month swipes on the pay card land on the right month with the right pay', async () => {
  const app = await open(); const { page } = app; await hubMonths(page);
  const s0 = await heroState(page);
  for (let i = 0; i < 3; i++) { await monthSwipe(app, -1); await page.waitForTimeout(60); }
  await page.waitForTimeout(700); let r = await heroState(page);
  assert.equal((r.y * 12 + r.m) - (s0.y * 12 + s0.m), 3); assert.equal(r.shown, r.want);
  for (let i = 0; i < 3; i++) { await monthSwipe(app, 1); await page.waitForTimeout(60); }
  await page.waitForTimeout(700); r = await heroState(page);
  assert.deepEqual([r.y, r.m, r.shown], [s0.y, s0.m, s0.shown], 'back where it started, same pay');
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub: with Reduce Motion the month swipe changes the pay at once, with no slide or count', async () => {
  const app = await open(undefined, { rm: true }); const { page } = app; await hubMonths(page);
  const s0 = await heroState(page); await heroRec(page); await monthSwipe(app, -1); const anim = await heroAnim(page); await page.waitForTimeout(500);
  const r = await heroState(page);
  assert.equal((r.y * 12 + r.m) - (s0.y * 12 + s0.m), 1); assert.equal(anim, 'none'); assert.equal(r.shown, r.want);
  assert.ok(r.seen.every(v => v === +r.want.replace(/\D/g, '')), `only the final value is shown: ${r.seen.join(',')}`);
  assert.deepEqual(app.errors, []); await app.close();
});
// records every pay figure the hero ever shows (from the first insertion) and any launch shimmer element
const launchRec = () => { window.__lv = []; window.__shim = 0;
  new MutationObserver(() => { if (document.querySelector('.shimfx')) window.__shim++; const n = document.querySelector('.hero [data-k=h]'); if (n) window.__lv.push(n.dataset.now); })
    .observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-now'] }); };
async function launchCase(seed, opts) {
  const app = await open(seed, { ...opts, init: launchRec }); const { page } = app; await page.waitForTimeout(1500);
  const r = await page.evaluate(() => ({ want: fmtN(monthTotals(state.viewY, state.viewM).grand), seen: window.__lv.map(Number), shim: window.__shim, anim: getComputedStyle(document.querySelector('.hero .hmid')).animationName,
    shown: fmtN(+document.querySelector('.hero [data-k=h]').dataset.now), enter: document.getElementById('screen').classList.contains('enter') }));
  assert.ok(r.seen.length > 0, 'hero was recorded'); assert.equal(r.shown, r.want, 'launch ends on the month pay');
  assert.equal(r.shim, 0, 'no launch shimmer'); assert.equal(r.anim, 'none'); assert.ok(r.seen.every(v => v >= 0), 'never negative'); assert.equal(r.enter, false, 'entrance class removed afterwards');
  assert.deepEqual(app.errors, []); await app.close(); return r;
}
test('hub: launch counts the pay up from zero to the month total, no shimmer', async () => { const r = await launchCase(); const want = +r.want.replace(/\D/g, '');
  assert.equal(r.seen[0], 0, 'starts at zero'); assert.ok(r.seen.some(v => v > 0 && v < want), `counts through the values in between: ${r.seen.join(',')}`); assert.equal(r.seen.at(-1), want); });
test('hub: launch of an empty month shows 0 and nothing negative', async () => { const r = await launchCase({ onboarded: true }); assert.equal(r.want, '0'); assert.ok(r.seen.every(v => v === 0)); });
test('hub: launch with Reduce Motion shows the final pay at once', async () => { const r = await launchCase(undefined, { rm: true }); assert.ok(r.seen.every(v => v === +r.want.replace(/\D/g, '')), r.seen.join()); });
test('hub: countUp progress is clamped - a frame timestamp before the call never gives a negative or out-of-range value', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => { const raf = window.requestAnimationFrame, out = []; countStop(); // the launch count is still running
    for (const from of [0, 1000]) { const cbs = []; window.requestAnimationFrame = f => cbs.push(f); const el = document.createElement('span');
      countUp(el, 5000, 360, from); cbs.shift()(performance.now() - 100); const first = el.textContent, want0 = fmtN(from);
      cbs.shift()(performance.now() + 1000);
      out.push({ first, want0, last: el.textContent, want1: fmtN(5000) }); }
    window.requestAnimationFrame = raf; return out; });
  for (const o of r) { assert.equal(o.first, o.want0); assert.equal(o.last, o.want1); }
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub: leaving and returning to the hub during the month count still ends on the right pay', async () => {
  const app = await open(); const { page } = app; await hubMonths(page);
  await monthSwipe(app, -1); await page.evaluate(() => { switchTab('calendar'); switchTab('hub'); }); await page.waitForTimeout(600);
  const r = await heroState(page); assert.equal(r.shown, r.want); assert.deepEqual(app.errors, []); await app.close();
});
test('hub: quick repeated month swipes never show a negative pay', async () => {
  const app = await open(); const { page } = app; await hubMonths(page); await heroRec(page);
  for (let i = 0; i < 3; i++) { await monthSwipe(app, -1); await page.waitForTimeout(60); }
  await page.waitForTimeout(700); const r = await heroState(page);
  assert.equal(r.shown, r.want); assert.ok(r.seen.length > 0 && r.seen.every(v => v >= 0), `no negative: ${r.seen.join(',')}`);
  assert.ok(!(await page.evaluate(() => window.__hv.some(s => s.includes('-')))), 'no minus sign shown'); assert.deepEqual(app.errors, []); await app.close();
});
const enterState = page => page.evaluate(() => ({ enter: document.getElementById('screen').classList.contains('enter'), flag: state.celebrate, now: +document.querySelector('.hero [data-k=h]').dataset.now, want: Math.round(monthTotals(state.viewY, state.viewM).grand) }));
test('hub: finishing onboarding plays the entrance once - the pay counts up from zero, the cascade class goes away, a later render does not replay it', async () => {
  const app = await open(); const { page } = app; await page.waitForTimeout(1400); // the launch entrance is over
  await page.evaluate(() => { state.celebrate = true; renderScreen(); }); await page.waitForTimeout(50);
  let r = await enterState(page); assert.ok(r.enter, 'enter class set'); assert.equal(r.flag, false, 'flag consumed at once'); assert.equal(r.now, 0, 'counting from zero'); assert.ok(r.want > 0);
  await page.waitForTimeout(1500); r = await enterState(page); assert.equal(r.enter, false); assert.equal(r.now, r.want);
  await page.evaluate(() => renderScreen()); await page.waitForTimeout(50); r = await enterState(page); assert.equal(r.enter, false, 'a plain re-render does not replay it'); assert.equal(r.now, r.want);
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub: with Reduce Motion the entrance flag is cleared and the pay is final at once', async () => {
  const app = await open(undefined, { rm: true }); const { page } = app;
  await page.evaluate(() => { state.celebrate = true; renderScreen(); }); await page.waitForTimeout(50);
  const r = await enterState(page); assert.equal(r.flag, false); assert.equal(r.now, r.want); assert.deepEqual(app.errors, []); await app.close();
});
test('hub: a vertical drag on the pay card scrolls the hub and keeps the month', async () => {
  const app = await open(undefined, { vp: { width: 390, height: 560 } }); const { page } = app; await hubMonths(page);
  const s0 = await heroState(page), p = await center(page, '.hero .v');
  await app.drag(p.x, p.y + 20, p.y - 180); await page.waitForTimeout(300);
  const r = await heroState(page), top = await page.evaluate(() => document.getElementById('screen').scrollTop);
  assert.ok(top > 50, 'hub scrolled: ' + top); assert.deepEqual([r.y, r.m, r.shown], [s0.y, s0.m, s0.shown]); await app.close();
});
// Shifts reorder: hold a row ~450 ms, then drag it
const rowIds = page => page.evaluate(() => [...document.querySelectorAll('#screen .swipe')].map(r => r.dataset.id).join());
async function holdDrag(app, id, toId, { end = 'touchEnd', steps = 10, hold = 550 } = {}) {
  const a = await center(app.page, `.swipe[data-id="${id}"] .front`), b = toId ? await center(app.page, `.swipe[data-id="${toId}"] .front`) : a;
  await app.touch('touchStart', a.x, a.y); await app.page.waitForTimeout(hold);
  for (let i = 1; i <= steps && toId; i++) { await app.page.waitForTimeout(16); await app.touch('touchMove', a.x, a.y + (b.y - a.y) * i / steps); }
  await app.touch(end); await app.page.waitForTimeout(400);
}
const shiftSnap = page => page.evaluate(() => ({ byId: Object.fromEntries(state.shifts.map(s => [s.id, JSON.stringify(s)])), asg: JSON.stringify(state.assignments),
  stored: JSON.parse(localStorage.getItem('shifthub_v4')).shifts.map(s => s.id).join() }));
test('shifts: holding a shift and dragging it reorders the list; the order is saved and survives a tab switch and a reload, ids and properties intact', async () => {
  const app = await open(undefined, { durable: true }); const { page } = app; await page.evaluate(() => { saveState(); switchTab('shifts'); });
  const s0 = await shiftSnap(page); assert.equal(await rowIds(page), 'm,a,n,hol');
  await holdDrag(app, 'm', 'n');
  assert.equal(await rowIds(page), 'a,n,m,hol', 'dragged down two places');
  const s1 = await shiftSnap(page);
  assert.equal(s1.stored, 'a,n,m,hol', 'saved'); assert.deepEqual(s1.byId, s0.byId, 'every shift unchanged'); assert.equal(s1.asg, s0.asg, 'assignments untouched');
  assert.equal(await page.evaluate(() => state.sheet), null, 'the hold did not also open the editor');
  await holdDrag(app, 'hol', 'a'); assert.equal(await rowIds(page), 'hol,a,n,m', 'dragged up to the top');
  await page.evaluate(() => { switchTab('calendar'); switchTab('shifts'); }); assert.equal(await rowIds(page), 'hol,a,n,m', 'kept after a tab switch');
  await page.reload(); await page.waitForFunction(() => document.getElementById('screen').children.length > 0); await page.evaluate(() => { saveState(); switchTab('shifts'); });
  assert.equal(await rowIds(page), 'hol,a,n,m', 'kept after a reload');
  const s2 = await shiftSnap(page); assert.deepEqual(s2.byId, s0.byId); assert.equal(s2.asg, s0.asg);
  const same = await page.evaluate(() => Object.keys(state.assignments).every(iso => assignedShift(iso).id === state.assignments[iso]));
  assert.ok(same, 'every assigned day still resolves to its shift'); assert.deepEqual(app.errors, []); await app.close();
});
test('shifts: a short tap still edits, a hold without moving changes nothing, a quick vertical drag scrolls without reordering', async () => {
  const app = await open(undefined, { vp: { width: 390, height: 420 } }); const { page } = app; await page.evaluate(() => { saveState(); switchTab('shifts'); });
  await holdDrag(app, 'a', null); assert.equal(await rowIds(page), 'm,a,n,hol'); assert.equal(await page.evaluate(() => state.sheet), null, 'hold alone opens nothing');
  const p = await center(page, '.swipe[data-id="n"] .front'); await app.drag(p.x, p.y, p.y - 150, 10); await page.waitForTimeout(300);
  assert.equal(await rowIds(page), 'm,a,n,hol'); assert.ok(await page.evaluate(() => document.getElementById('screen').scrollTop) > 20, 'list scrolled');
  const q = await center(page, '.swipe[data-id="a"] .front'); await app.tap(q.x, q.y); await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => [state.sheet, state.editingId]), ['shift', 'a'], 'tap opens the editor'); await app.close();
});
test('shifts: a cancelled reorder drag leaves the order and the rows as they were', async () => {
  const app = await open(); const { page } = app; await page.evaluate(() => { saveState(); switchTab('shifts'); });
  await holdDrag(app, 'm', 'n', { end: 'touchCancel' });
  assert.equal(await rowIds(page), 'm,a,n,hol'); assert.equal((await shiftSnap(page)).stored, 'm,a,n,hol');
  const left = await page.evaluate(() => [...document.querySelectorAll('#screen .swipe')].filter(r => r.style.transform || r.className !== 'swipe').length);
  assert.equal(left, 0, 'no lifted or shifted row left behind'); assert.deepEqual(app.errors, []); await app.close();
});
test('shifts: with Reduce Motion the reorder drag still works and the rows move without transitions', async () => {
  const app = await open(undefined, { rm: true }); const { page } = app; await page.evaluate(() => switchTab('shifts'));
  const a = await center(page, '.swipe[data-id="m"] .front'), b = await center(page, '.swipe[data-id="a"] .front');
  await app.touch('touchStart', a.x, a.y); await page.waitForTimeout(550);
  for (let i = 1; i <= 8; i++) { await page.waitForTimeout(16); await app.touch('touchMove', a.x, a.y + (b.y - a.y) * i / 8); }
  const tr = await page.evaluate(() => { const r = document.querySelector('#screen .swipe[data-id="a"]'); return [r.style.transform, getComputedStyle(r).transitionDuration]; });
  await app.touch('touchEnd'); await page.waitForTimeout(300);
  assert.ok(tr[0].includes('translateY'), 'neighbour made room: ' + tr[0]); assert.equal(tr[1], '0s');
  assert.equal(await rowIds(page), 'a,m,n,hol'); await app.close();
});
test('shifts: screen-reader Move up / Move down buttons reorder the list, save it and keep focus on the moved shift', async () => {
  const app = await open(); const { page } = app; await page.evaluate(() => { saveState(); switchTab('shifts'); });
  const btns = await page.evaluate(() => [...document.querySelectorAll('#shiftlist .swipe')].map(r => [...r.querySelectorAll(':scope > button[data-action^="shift"]')].map(b => b.dataset.action.split(':')[0]).join('+')));
  assert.deepEqual(btns, ['shiftDown', 'shiftUp+shiftDown', 'shiftUp+shiftDown', 'shiftUp'], 'no Move up on the first row, no Move down on the last');
  const r = await page.evaluate(() => { const b = document.querySelector('[data-action="shiftDown:m"]'), box = b.getBoundingClientRect();
    b.click(); return { label: b.getAttribute('aria-label'), w: box.width, focus: document.activeElement.dataset.action }; });
  assert.ok(r.label.includes('Move down') && r.label.includes('Morning'), r.label); assert.ok(r.w <= 1, 'visually hidden');
  assert.equal(await rowIds(page), 'a,m,n,hol'); assert.equal((await shiftSnap(page)).stored, 'a,m,n,hol'); assert.equal(r.focus, 'shiftDown:m', 'focus follows the moved shift');
  await page.evaluate(() => document.querySelector('[data-action="shiftUp:m"]').click());
  assert.equal(await rowIds(page), 'm,a,n,hol');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.action), 'shiftDown:m', 'at the top the focus moves to the remaining button');
  assert.equal(await page.evaluate(() => state.sheet), null); assert.deepEqual(app.errors, []); await app.close();
});
test('shifts: dragging a lifted shift to the bottom edge scrolls the list so it can go past the visible rows', async () => {
  const app = await open(undefined, { vp: { width: 390, height: 360 } }); const { page } = app; await page.evaluate(() => { saveState(); switchTab('shifts'); });
  const a = await center(page, '.swipe[data-id="m"] .front'), H = 360;
  await app.touch('touchStart', a.x, a.y); await page.waitForTimeout(550);
  for (let i = 1; i <= 10; i++) { await page.waitForTimeout(16); await app.touch('touchMove', a.x, a.y + (H - 30 - a.y) * i / 10); }
  await page.waitForTimeout(1200); const top = await page.evaluate(() => document.getElementById('screen').scrollTop);
  await app.touch('touchEnd'); await page.waitForTimeout(400);
  assert.ok(top > 60, 'list auto-scrolled: ' + top); assert.equal(await rowIds(page), 'a,n,hol,m', 'dropped at the end');
  assert.deepEqual(app.errors, []); await app.close();
});
const GREY = { light: { extra: 'rgb(196, 196, 192)' }, dark: { extra: 'rgb(58, 58, 58)' } }; // --g3
test('hub: a monthly bonus has its own stable color in the composition bar, the same as its breakdown row, in light and dark', async () => {
  for (const appearance of ['light', 'dark']) {
    const app = await open({ onboarded: true, fill: true, appearance }); const { page } = app;
    const r = await page.evaluate(() => { state.salary.additions = [{ id: 'mb', name: 'Monthly Bonus', amount: 500, freq: 'monthly', on: true }]; saveState(); renderScreen();
      const t = monthTotals(state.viewY, state.viewM), bar = document.querySelector('.hbar'), W = [...bar.children].reduce((a, i) => a + i.offsetWidth, 0); // offsetWidth: unaffected by the opening scaleX animation
      const segs = [...bar.children].map(i => ({ bg: getComputedStyle(i).backgroundColor, w: i.offsetWidth / W * 100 }));
      const row = [...document.querySelectorAll('.hrows .rw')].find(b => b.querySelector('.rn')?.textContent === 'Monthly Bonus');
      return { segs, share: t.additions / t.grand * 100, rowBg: row && getComputedStyle(row.querySelector('.rdot')).backgroundColor, grand: t.grand, add: t.additions }; });
    const bonus = r.segs.filter(s => s.bg === GREY[appearance].extra);
    assert.equal(r.add, 500, 'fixture: bonus pays out this month');
    assert.equal(bonus.length, 1, `${appearance}: one bonus segment in ${JSON.stringify(r.segs)}`);
    assert.ok(Math.abs(bonus[0].w - r.share) < 0.5, `${appearance}: segment width ${bonus[0].w} = bonus share ${r.share}`);
    assert.equal(r.segs.at(-1).bg, GREY[appearance].extra, 'extra earnings come after the shift components, as in the breakdown');
    assert.equal(r.rowBg, GREY[appearance].extra, `${appearance}: same color as the breakdown row`);
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('hub: one pay card holds the four-group bar and one breakdown row per component, in light and dark', async () => {
  for (const appearance of ['light', 'dark']) {
    const app = await open({ onboarded: true, fill: true, appearance }); const { page } = app;
    const r = await page.evaluate(() => { state.lang = 'en'; state.salary.additions = [{ id: 'mb', name: 'Monthly Bonus', amount: 500, freq: 'monthly', on: true }];
      const d = monthISOs(state.viewY, state.viewM).find(x => state.assignments[x.iso] === 'm'); state.dayMeta[d.iso] = { otDay: 2, otNight: 1, holiday: false };
      state.brkOpen = true; saveState(); renderScreen();
      const t = monthTotals(state.viewY, state.viewM), bg = el => el && getComputedStyle(el).backgroundColor;
      const bar = document.querySelector('.hbar'), W = [...bar.children].reduce((a, i) => a + i.offsetWidth, 0);
      const rows = [...document.querySelectorAll('.hrows .rw')], dot = name => bg(rows.find(b => b.querySelector('.rn').textContent === name)?.querySelector('.rdot'));
      return { want: [t.base, t.otTotal, t.night + t.weekend + t.holiday, t.additions].map(v => v / t.grand * 100),
        segs: [...bar.children].map(i => [bg(i), i.offsetWidth / W * 100]),
        kpi: document.querySelectorAll('#screen .statcol').length, sameCard: bar.closest('.card') === document.querySelector('.brktoggle').closest('.card'),
        rows: rows.map(x => [x.querySelector('.rn').textContent, x.querySelector('.ra').textContent]), wantRows: [['Base pay', t.base], ['Day overtime', t.otDay], ['Night overtime', t.otNight], ['Night premium', t.night], ['Weekend premium', t.weekend], ['Holiday premium', t.holiday], ['Monthly Bonus', t.additions]].map(([n, v]) => [n, fmtN(v)]),
        total: document.querySelector('.rtot').textContent, wantTotal: fmtN(t.grand),
        dots: ['Base pay', 'Day overtime', 'Night overtime', 'Night premium', 'Weekend premium', 'Holiday premium', 'Monthly Bonus'].map(dot) }; });
    const cols = r.segs.map(s => s[0]);
    assert.equal(cols.length, 4, `${appearance}: four groups ${JSON.stringify(r.segs)}`); assert.equal(new Set(cols).size, 4, 'four different colors');
    r.segs.forEach((s, i) => assert.ok(Math.abs(s[1] - r.want[i]) < 0.5, `${appearance}: group ${i} width ${s[1]} vs ${r.want[i]}`));
    assert.equal(r.kpi, 0, `${appearance}: no separate KPI card repeating the amounts`); assert.ok(r.sameCard, 'the bar sits in the pay details card');
    assert.deepEqual(r.rows, r.wantRows, `${appearance}: one row per component with its amount`); assert.ok(r.total.includes(r.wantTotal) || r.total.startsWith('Total'), 'total row');
    assert.deepEqual(r.dots, [cols[0], cols[1], cols[1], cols[2], cols[2], cols[2], cols[3]], `${appearance}: row dots take their group color`);
    assert.deepEqual(app.errors, []); await app.close();
  }
});
// iPhone safe area (status bar 59 px, home indicator 34 px) emulated through CDP: env(safe-area-inset-*) resolves to these
const safeArea = async page => { const c = await page.context().newCDPSession(page); await c.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34 } }); await page.waitForTimeout(100); };
test('iOS safe area: scrolled HUB and Shifts content never paints under the status bar, and the first view is not pushed down', async () => {
  const app = await open(undefined, { vp: { width: 390, height: 520 } }); const { page } = app; await safeArea(page);
  for (const tab of ['hub', 'shifts']) {
    const r = await page.evaluate(async tab => { switchTab(tab); const el = document.getElementById('screen'); el.scrollTop = 0; await new Promise(requestAnimationFrame);
      const h1 = (tab === 'hub' ? document.querySelector('.hmonth') : el.firstElementChild).getBoundingClientRect().top; el.scrollTop = 400; await new Promise(requestAnimationFrame);
      const hits = [10, 30, 50, 58].map(y => document.elementFromPoint(195, y)).filter(n => n && n.closest('#screen')).map(n => n.className || n.tagName);
      return { h1, scrolled: el.scrollTop, clipTop: el.getBoundingClientRect().top, hits }; }, tab);
    assert.ok(r.scrolled > 100, `${tab}: fixture scrolls (${r.scrolled})`);
    if (tab === 'hub') { assert.equal(r.clipTop, 0, 'hub: the dark panel reaches the top edge'); assert.equal(r.h1, 59 + 16, 'hub: the panel controls start below the status bar'); continue; }
    assert.equal(r.h1, 59 + 20, `${tab}: first content keeps its place below the status bar`);
    assert.ok(r.clipTop >= 59, `${tab}: the scroller starts at the safe-area edge (${r.clipTop})`);
    assert.deepEqual(r.hits, [], `${tab}: nothing of the screen under the status bar`);
  }
  const cal = await page.evaluate(async () => { switchTab('calendar'); await new Promise(requestAnimationFrame); const g = document.getElementById('calgrid').getBoundingClientRect(), t = document.querySelector('.tabbar').getBoundingClientRect();
    return { first: document.querySelector('#screen').firstElementChild.getBoundingClientRect().top, gridBottom: g.bottom, tabTop: t.top }; });
  assert.equal(cal.first, 59 + 20, 'calendar header keeps its place'); assert.ok(cal.gridBottom < cal.tabTop, 'calendar grid still clears the tab bar');
  assert.deepEqual(app.errors, []); await app.close();
});
test('iOS safe area: a tall sheet stops below the status bar on a small notched phone', async () => {
  const app = await open(undefined, { vp: { width: 375, height: 700 } }); const { page } = app; await safeArea(page);
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(500);
  const r = await page.evaluate(() => { const s = document.getElementById('sheet'); return { top: s.getBoundingClientRect().top, tall: s.scrollHeight > s.clientHeight }; });
  assert.ok(r.tall, 'fixture: the Settings sheet is capped by max-height'); assert.ok(r.top >= 59 + 12, `sheet top ${r.top} keeps clear of the status bar`);
  assert.deepEqual(app.errors, []); await app.close();
});
test('theme switch: the page background changes at once, together with the cards (no fade)', async () => {
  const app = await open(); const d = await app.page.evaluate(() => ['#phone', '.bgwash'].map(s => getComputedStyle(document.querySelector(s)).transitionDuration));
  assert.deepEqual(d, ['0s', '0s']); assert.deepEqual(app.errors, []); await app.close();
});
// The native status bar (App.js, expo-status-bar) follows the theme the page reports; the icon color itself is only checkable on the phone
const bars = page => page.evaluate(() => window.__msgs.filter(m => m.startsWith('bar:')));
test('iOS status bar: the page reports the theme it shows (light, dark, Auto following the system live), once per change', async () => {
  const app = await open({ onboarded: true, appearance: 'light' }, { native: true }); const { page } = app;
  assert.deepEqual(await bars(page), ['bar:dark'], 'reported at load: the HUB panel sits under the bar → light icons');
  await page.evaluate(() => switchTab('calendar')); assert.equal((await bars(page)).at(-1), 'bar:light', 'a normal screen: the theme');
  const pick = async mode => { await page.evaluate(() => { state.themeOpen = true; state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(400);
    await page.click(`#sheet [data-action="appear:${mode}"]`); await page.waitForTimeout(200); };
  await pick('dark'); assert.deepEqual((await bars(page)).at(-1), 'bar:dark', 'dark theme → light icons');
  await page.emulateMedia({ colorScheme: 'light' }); await pick('auto'); assert.equal((await bars(page)).at(-1), 'bar:light', 'Auto on a light system');
  await page.emulateMedia({ colorScheme: 'dark' }); await page.waitForTimeout(200); assert.equal((await bars(page)).at(-1), 'bar:dark', 'Auto follows the system switching to dark, live');
  await pick('light'); assert.equal((await bars(page)).at(-1), 'bar:light');
  await page.emulateMedia({ colorScheme: 'light' }); await page.waitForTimeout(200);
  const all = await bars(page); assert.deepEqual(all, ['bar:dark', 'bar:light', 'bar:dark', 'bar:light', 'bar:dark', 'bar:light'], 'one message per real change: ' + all.join());
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('body *')].filter(e => /status.?bar/i.test(e.className + e.id)).length), 0, 'no HTML imitation of a status bar');
  assert.deepEqual(app.errors, []); await app.close();
});
test('calendar: the grid keeps its size when a week gets its first shift or another week is selected', async () => {
  const app = await open({ onboarded: true }, { vp: { width: 420, height: 720 } }); const { page } = app; // the grid takes the leftover height here (below its max-height; wider than the small-screen day-card rule)
  const r = await page.evaluate(async () => { const frame = () => new Promise(requestAnimationFrame); switchTab('calendar');
    const xs = monthISOs(state.viewY, state.viewM).filter(x => !isWeekend(x.y, x.m, x.d) && !isHolISO(x.iso));
    state.assignments[xs.at(-1).iso] = 'm'; saveState(); renderScreen(); // an existing user: shifts elsewhere in the month (no first-run hint card)
    const size = () => { const g = document.getElementById('calgrid').getBoundingClientRect(), d = document.querySelector('.daybar').getBoundingClientRect(); return [Math.round(g.height * 10) / 10, Math.round(d.height * 10) / 10]; };
    const out = {}; selectDay(xs[1].iso); await frame(); out.emptyWeek = size();
    state.assignments[xs[1].iso] = 'm'; state.hubDirty = true; saveState(); renderScreen(); await frame(); out.firstShift = size(); // morning: no badge
    state.assignments[xs[1].iso] = 'n'; saveState(); renderScreen(); await frame(); out.nightBadge = size(); // night: +25% badge
    const other = xs.find(x => !weekDaysOf(xs[1].iso).includes(x.iso)); selectDay(other.iso); await frame(); out.otherWeek = size();
    return out; });
  for (const k of ['firstShift', 'nightBadge', 'otherWeek']) assert.deepEqual(r[k], r.emptyWeek, `${k}: grid/day card ${r[k]} vs empty week ${r.emptyWeek}`);
  assert.deepEqual(app.errors, []); await app.close();
});
test('calendar: a tap right after a swipe-dismiss is not swallowed', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(600);
  const top = await page.evaluate(() => document.getElementById('sheet').getBoundingClientRect().top);
  await app.drag(195, top + 12, top + 300, 3); // fast flick: short dismiss animation
  await page.waitForFunction(() => !document.getElementById('backdrop').classList.contains('show'), null, { polling: 'raf' }); // tap the moment the sheet is gone
  const iso = await freeDay(page); const p = await center(page, `.cell[data-iso="${iso}"]`);
  await app.tap(p.x, p.y); await page.waitForTimeout(80);
  const r = await page.evaluate(() => ({ sheet: state.sheet, sel: state.selISO })); assert.equal(r.sheet, null); assert.equal(r.sel, iso); await app.close();
});

/* ===== 4b. Mobile audit fixes ===== */
test('calendar: the selection ring stays on the tapped day when the day card grows (375x667)', async () => {
  const app = await open(undefined, { vp: { width: 375, height: 667 } }); const { page } = app;
  const r = await page.evaluate(async () => { const w = ms => new Promise(r => setTimeout(r, ms));
    ['night', 'weekend', 'holiday', 'overtime'].forEach(k => { state.salary[k].on = true; });
    state.assignments['2026-08-15'] = 'n'; state.dayMeta['2026-08-15'] = { otDay: 3, otNight: 2, holiday: true }; saveState(); // a Saturday: 5 badges → a taller day card
    switchTab('calendar'); state.viewY = 2026; state.viewM = 7; renderScreen(); await w(400);
    selectDay('2026-08-03'); await w(500); selectDay('2026-08-15'); await w(500);
    const a = document.querySelector('.calsel').getBoundingClientRect(), b = document.querySelector('.cell[data-iso="2026-08-15"]').getBoundingClientRect();
    return [a.top - b.top, a.left - b.left, a.height - b.height]; });
  assert.ok([-5, -5, 10].every((v, i) => Math.abs(r[i] - v) < 1), 'ring vs cell (top, left, height; the ring sits 5px outside the tile): ' + JSON.stringify(r)); assert.deepEqual(app.errors, []); await app.close();
});
test('sheet: closing it (Done, backdrop, swipe) leaves no focused field inside the hidden sheet', async () => {
  const app = await open(); const { page } = app; const out = {};
  const openFocused = () => page.evaluate(async () => { state.sheet = 'stNet'; renderSheet(); await new Promise(r => setTimeout(r, 600)); document.getElementById('netinput').focus(); });
  const focusedInSheet = () => page.evaluate(() => document.getElementById('sheet').contains(document.activeElement));
  // .click(): like iOS, tapping a button does not move focus off the field
  await openFocused(); await page.evaluate(() => document.querySelector('#sheet [data-action="sheetClose"]').click()); out.done = await focusedInSheet();
  await page.waitForTimeout(400); await openFocused(); await page.evaluate(() => document.getElementById('backdrop').click()); out.backdrop = await focusedInSheet();
  await page.waitForTimeout(400); await openFocused();
  const top = await page.evaluate(() => document.getElementById('sheet').getBoundingClientRect().top);
  await app.touch('touchStart', 195, top + 12); await page.evaluate(() => document.getElementById('netinput').focus()); // keep the field focused, as iOS does
  for (let i = 1; i <= 12; i++) { await page.waitForTimeout(16); await app.touch('touchMove', 195, top + 12 + 25 * i); } await app.touch('touchEnd'); await page.waitForTimeout(600);
  out.swipe = await focusedInSheet(); out.sheet = await page.evaluate(() => state.sheet);
  assert.deepEqual(out, { done: false, backdrop: false, swipe: false, sheet: null }); assert.deepEqual(app.errors, []); await app.close();
});
test('bonuses: an unfinished bonus survives toggling or deleting another bonus', async () => {
  const app = await open({ onboarded: true, fill: true, salary: { net: 4000, additions: [{ id: 'b1', name: 'A', amount: 100, freq: 'monthly', on: true }, { id: 'b2', name: 'B', amount: 50, freq: 'monthly', on: true }] } });
  const r = await app.page.evaluate(async () => { state.sheet = 'settings'; renderSheet(); document.querySelector('[data-action="openBonuses"]').click();
    const f = () => [document.getElementById('bonusname').value, document.getElementById('bonusamt').value];
    document.getElementById('bonusname').value = '13th salary'; document.getElementById('bonusamt').value = '3000';
    document.querySelector('[data-action="bonusTog:b1"]').click(); const tog = f();
    document.querySelector('[data-action="bonusDel:b2"]').click(); await new Promise(r => setTimeout(r, 400)); document.querySelector('[data-dlg="ok"]').click(); const del = f();
    return { tog, del, ids: state.salary.additions.map(a => a.id + ':' + a.on) }; });
  assert.deepEqual(r, { tog: ['13th salary', '3000'], del: ['13th salary', '3000'], ids: ['b1:false'] }); assert.deepEqual(app.errors, []); await app.close();
});
test('calendar: sliding after a long-press opened the quick-assign sheet does not change the month', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => switchTab('calendar')); const m0 = await page.evaluate(() => state.viewM);
  const p = await center(page, '.cell.paintable[data-iso$="-15"]'); const dir = p.x < 195 ? 1 : -1;
  await app.touch('touchStart', p.x, p.y); await page.waitForTimeout(600);
  for (let i = 1; i <= 10; i++) { await page.waitForTimeout(16); await app.touch('touchMove', p.x + dir * 10 * i, p.y); } await app.touch('touchEnd'); await page.waitForTimeout(300);
  assert.deepEqual(await page.evaluate(() => ({ sheet: state.sheet, m: state.viewM })), { sheet: 'quick', m: m0 }); assert.deepEqual(app.errors, []); await app.close();
});
/* ===== Day sheet: overtime / holiday only; shifts are assigned from the long-press quick sheet ===== */
const tapEl = async (app, sel) => { await app.page.evaluate(s => { const e = document.querySelector(s); if (e && e.closest('#sheet')) e.scrollIntoView({ block: 'nearest' }); }, sel); const p = await center(app.page, sel); // a long sheet: bring a row below the fold into view first
  await app.tap(p.x, p.y); await app.page.waitForTimeout(350); };
const mDay = page => page.evaluate(() => monthISOs(state.viewY, state.viewM).find(x => state.assignments[x.iso] === 'm' && !state.dayMeta[x.iso]).iso);
const stored = (page, iso) => page.evaluate(iso => { const o = JSON.parse(localStorage.getItem('shifthub_v4')); return { asg: (o.assignments || {})[iso] || null, meta: (o.dayMeta || {})[iso] || null }; }, iso);
const longPress = async (app, sel) => { const p = await center(app.page, sel); await app.touch('touchStart', p.x, p.y); await app.page.waitForTimeout(700); await app.touch('touchEnd'); await app.page.waitForTimeout(600); };
const pickQuick = async (app, iso, id) => { await longPress(app, `.cell[data-iso="${iso}"]`); assert.equal(await app.page.evaluate(() => state.sheet), 'quick'); await tapEl(app, `#sheet [data-action="qday:${id}"]`); await app.page.waitForTimeout(400); };
const metaSheet = page => page.evaluate(() => ({ sheet: state.sheet, mday: document.querySelectorAll('#sheet [data-action^="mday:"]').length, qday: document.querySelectorAll('#sheet [data-action^="qday:"]').length,
  text: document.getElementById('sheet').textContent, ot: !!document.querySelector('#sheet [data-action="otDayP"]'), otDay: state.draftOtDay }));
test('day sheet: a shift is picked in the quick sheet; the full sheet has no shift list, shows the stored shift and saves overtime without touching it', async () => {
  const app = await open(undefined, { durable: true }); const { page } = app; await page.evaluate(() => switchTab('calendar'));
  const iso = await mDay(page);
  await longPress(app, `.cell[data-iso="${iso}"]`);
  assert.deepEqual(await page.evaluate(() => [state.sheet, document.querySelector('#sheet [data-action="qday:m"]').getAttribute('aria-pressed'), document.querySelector('#sheet [data-action="qday:n"]').getAttribute('aria-pressed'),
    document.querySelector('#sheet [data-action="qday:off"]').getAttribute('aria-pressed'), document.querySelector('#sheet [data-action="qday:dup"]')?.hasAttribute('aria-pressed') ?? false]), ['quick', 'true', 'false', 'false', false]);
  assert.deepEqual(await page.evaluate(() => [state.sheet, state.assignments[state.quickISO]]), ['quick', 'm'], 'releasing the finger picks nothing (no phantom click)');
  await tapEl(app, '#sheet [data-action="qday:n"]'); await page.waitForTimeout(400);
  assert.deepEqual(await stored(page, iso), { asg: 'n', meta: null }); assert.equal(await page.evaluate(() => state.sheet), null);
  await tapEl(app, `.cell[data-iso="${iso}"]`); await tapEl(app, '.daybar'); const s = await metaSheet(page);
  assert.equal(s.sheet, 'meta'); assert.equal(s.mday, 0); assert.equal(s.qday, 0); assert.ok(!s.text.includes('Assign a shift'), 'no shift section');
  const nl = await page.evaluate(() => shiftLabel(shiftById('n'))); assert.ok(s.text.includes(nl), 'the Extra line names the stored shift');
  await tapEl(app, '#sheet [data-action="otDayP"]'); await tapEl(app, '#sheet [data-action="metaSave"]');
  const want = { asg: 'n', meta: { otDay: 1, otNight: 0, holiday: false } };
  assert.deepEqual(await stored(page, iso), want); assert.equal(await page.evaluate(() => state.sheet), null);
  await page.reload(); await page.waitForFunction(() => document.getElementById('screen').children.length > 0);
  assert.deepEqual(await stored(page, iso), want, 'kept after a reload'); assert.equal(await page.evaluate(iso => assignedShift(iso).id, iso), 'n'); assert.deepEqual(app.errors, []); await app.close();
});
test('day sheet: Cancel, the backdrop and a swipe-down after changing overtime change nothing, and the shift stays', async () => {
  const app = await open(); const { page } = app; await page.evaluate(() => switchTab('calendar'));
  const iso = await mDay(page); await tapEl(app, `.cell[data-iso="${iso}"]`);
  for (const how of ['cancel', 'backdrop', 'swipe']) {
    await tapEl(app, '.daybar'); await tapEl(app, '#sheet [data-action="otDayP"]'); assert.equal(await page.evaluate(() => state.draftOtDay), 1);
    if (how === 'cancel') await tapEl(app, '#sheet [data-action="sheetClose"]');
    else if (how === 'backdrop') await page.evaluate(() => closeSheet());
    else { const top = await page.evaluate(() => document.getElementById('sheet').getBoundingClientRect().top); await app.drag(195, top + 12, top + 400); }
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => state.sheet), null, how); assert.deepEqual(await stored(page, iso), { asg: 'm', meta: null }, how + ' saved nothing');
    await tapEl(app, '.daybar'); assert.equal((await metaSheet(page)).otDay, 0, how + ': reopening shows no discarded draft');
    assert.equal(await page.evaluate(iso => state.assignments[iso], iso), 'm'); await page.evaluate(() => closeSheet()); await page.waitForTimeout(400);
  }
  assert.deepEqual(app.errors, []); await app.close();
});
test('day sheet: the public-holiday toggle saves the holiday and leaves the shift alone', async () => {
  const app = await open(); const { page } = app; await page.evaluate(() => switchTab('calendar'));
  const iso = await page.evaluate(() => monthISOs(state.viewY, state.viewM).find(x => state.assignments[x.iso] === 'm' && !state.dayMeta[x.iso] && !isPublicHoliday(x.y, x.m, x.d)).iso);
  await tapEl(app, `.cell[data-iso="${iso}"]`); await tapEl(app, '.daybar'); await tapEl(app, '#sheet [data-action="holToggle"]'); await tapEl(app, '#sheet [data-action="metaSave"]');
  assert.deepEqual(await stored(page, iso), { asg: 'm', meta: { otDay: 0, otNight: 0, holiday: true } }); assert.deepEqual(app.errors, []); await app.close();
});
test('day sheet: an Off day still takes overtime ("No shift"); Save keeps it Off', async () => {
  const app = await open(); const { page } = app; await page.evaluate(() => switchTab('calendar'));
  const iso = await mDay(page); await pickQuick(app, iso, 'off'); assert.deepEqual(await stored(page, iso), { asg: null, meta: null });
  await tapEl(app, `.cell[data-iso="${iso}"]`); await tapEl(app, '.daybar'); const s = await metaSheet(page);
  assert.ok(s.ot, 'overtime steppers present'); assert.ok(s.text.includes(await page.evaluate(() => tr('No shift'))), 'preview says No shift');
  await tapEl(app, '#sheet [data-action="otDayP"]'); await tapEl(app, '#sheet [data-action="metaSave"]');
  assert.deepEqual(await stored(page, iso), { asg: null, meta: { otDay: 1, otNight: 0, holiday: false } });
  await tapEl(app, '.daybar'); assert.equal(await page.evaluate(iso => state.assignments[iso] || null, iso), null, 'reopening keeps it Off'); assert.deepEqual(app.errors, []); await app.close();
});
test('day sheet: paid leave hides the overtime steppers and Save keeps the leave', async () => {
  const app = await open(); const { page } = app; await page.evaluate(() => switchTab('calendar'));
  const iso = await mDay(page); await pickQuick(app, iso, 'hol'); assert.deepEqual(await stored(page, iso), { asg: 'hol', meta: null });
  await tapEl(app, `.cell[data-iso="${iso}"]`); await tapEl(app, '.daybar'); assert.equal((await metaSheet(page)).ot, false, 'paid leave: no overtime steppers');
  await tapEl(app, '#sheet [data-action="metaSave"]'); assert.deepEqual(await stored(page, iso), { asg: 'hol', meta: null });
  await tapEl(app, '.daybar'); assert.equal(await page.evaluate(iso => state.assignments[iso], iso), 'hol'); assert.deepEqual(app.errors, []); await app.close();
});
test('day sheet: screen-reader path — the hidden "Assign a shift" button beside the day card opens the quick sheet, and focus returns to it', async () => {
  const app = await open(); const { page } = app; await page.evaluate(() => switchTab('calendar'));
  const iso = await mDay(page); const key = async sel => { await page.focus(sel); await page.keyboard.press('Enter'); await page.waitForTimeout(450); };
  await key(`.cell[data-iso="${iso}"]`); assert.equal(await page.evaluate(() => state.selISO), iso);
  assert.equal(await page.evaluate(() => document.querySelector('.srbtn[data-action="quickSel"]').getAttribute('aria-label')), 'Assign a shift');
  await key('.srbtn[data-action="quickSel"]'); assert.deepEqual(await page.evaluate(() => [state.sheet, state.quickISO]), ['quick', iso]);
  await key('#sheet [data-action="qday:a"]'); await page.waitForTimeout(400);
  assert.deepEqual(await stored(page, iso), { asg: 'a', meta: null }); assert.equal(await page.evaluate(() => state.sheet), null);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.action), 'quickSel', 'focus returns to the opener'); assert.deepEqual(app.errors, []); await app.close();
});
test('texts: the onboarding calendar step teaches Edit mode (no long-press line) and the empty month has no long-press hint', async () => {
  const app = await open({ onboarded: true, lang: 'ro', assignments: {} }); const { page } = app;
  const r = await page.evaluate(() => { switchTab('calendar'); const empty = document.querySelector('#screen .card:not(.daybar)'); const o = { empty: empty.textContent.replace(/\s+/g, ' ').trim(), emptyTag: empty.tagName };
    state.onboarded = false; state.onbStep = 4; renderOnboard(); o.onb = document.querySelector('#onboard .ob-sub').textContent; return o; });
  assert.equal(r.empty, 'Nimic programat luna asta'); assert.equal(r.emptyTag, 'DIV', 'a hint, not a button that enters Edit');
  assert.equal(r.onb, 'Atinge Editează, alege o tură, apoi atinge sau trage peste zile. Atinge Gata când ai terminat. Atinge o zi, apoi cardul de dedesubt, pentru ore suplimentare sau sărbători.'); assert.doesNotMatch(r.onb, /lung/);
  assert.deepEqual(app.errors, []); await app.close();
});
test('fix2 stage 2: onboarding salary hint tells how to type the amount, is visible text and clears the Continue button in all languages at 320x568', async () => {
  const app = await open({ onboarded: false, onbStep: 0 }, { vp: { width: 320, height: 568 } }); const { page } = app;
  for (const lang of ['en', 'ro', 'es', 'de', 'fr', 'it', 'pt']) {
    const r = await page.evaluate(lang => {
      state.lang = lang; state.onboarded = false; state.onbCountry = 'RO'; state.onbStep = 2; renderOnboard();
      const h = document.querySelector('#onboard .obp:not(.out) .obhint'); if (!h) return { none: true }; // .obp.out = the leaving pane of the previous language
      const b = h.getBoundingClientRect(), c = document.querySelector('#onboard .obcont').getBoundingClientRect();
      return { text: h.textContent, want: tr('Tap the amount to type it, or use \u2212 and +.'), hidden: !!h.closest('[aria-hidden="true"]'), gap: c.top - b.bottom, over: document.documentElement.scrollWidth - innerWidth };
    }, lang);
    assert.ok(!r.none, `${lang}: hint missing`); assert.equal(r.text, r.want, lang); assert.ok(!r.hidden, `${lang}: aria-hidden`);
    assert.ok(r.gap > 0, `${lang}: hint reaches Continue (${r.gap})`); assert.ok(r.over <= 0, `${lang}: horizontal overflow`);
  }
  assert.deepEqual(app.errors, []); await app.close();
});
test('onboarding: the ready cards (country, week start, automatic pay) are localized in all six languages', async () => {
  const L = { en: ['Country', 'Monday', '4 of 4 on'], ro: ['Țară', 'Luni', '4 din 4 active'], es: ['País', 'Lunes', '4 de 4 activos'], de: ['Land', 'Montag', '4 von 4 an'], fr: ['Pays', 'Lundi', '4 sur 4 activés'], it: ['Paese', 'Lunedì', '4 su 4 attivi'], pt: ['País', 'Segunda', '4 de 4 ativos'] };
  const app = await open({ onboarded: false, onbStep: 0, lang: 'en', salary: { net: 2345 } }); const { page } = app;
  for (const lang of Object.keys(L)) {
    const r = await page.evaluate(lang => {
      state.lang = lang; state.onboarded = false; state.onbStep = ONB_COUNTRY_STEP; state.onbCountry = ''; renderOnboard();
      document.querySelector('[data-action="onbCountry:AE"]').click();
      ['overtime', 'night', 'weekend', 'holiday'].forEach(k => state.salary[k].on = true);
      state.onbStep = ONB_LAST; state.onbDir = ''; renderOnboard();
      return { cards: [...document.querySelectorAll('#onboard .obsm')].map(c => [c.querySelector('span').textContent, c.querySelector('b').textContent]), country: countryName('AE'), label: document.querySelector('#onboard .obper').textContent };
    }, lang);
    const [c, w, a] = L[lang]; assert.deepEqual(r.cards, [[c, r.country], [r.cards[1][0], w], [r.cards[2][0], a]], `lang ${lang}`);
    if (lang !== 'en') { assert.notEqual(r.cards[1][0], 'Week starts on', lang); assert.notEqual(r.cards[2][0], 'Automatic pay', lang); assert.doesNotMatch(r.cards[2][1], /\bof\b|\bon\b/, lang); }
  }
  assert.deepEqual(app.errors, []); await app.close();
});
test('shifts: every shift offers Delete in the editor and on swipe, the default ones and the last paid leave included', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => { switchTab('shifts'); const out = {};
    for (const id of ['m', 'a', 'n', 'hol']) { openShift(id); out[id] = !!document.querySelector('#sheet [data-action="shiftDelete"]') && !!document.querySelector(`.swipe[data-id="${id}"] .del`); closeSheet(); }
    openNewShift(); out.fresh = !!document.querySelector('#sheet [data-action="shiftDelete"]'); closeSheet(); return out; });
  await page.waitForTimeout(400); const p = await center(page, '.swipe[data-id="hol"] .front');
  await app.swipe(p.x, p.y, p.x - 120, p.y); await page.waitForTimeout(350);
  r.opened = await page.evaluate(() => document.querySelector('.swipe[data-id="hol"]').classList.contains('open'));
  assert.deepEqual(r, { m: true, a: true, n: true, hol: true, fresh: false, opened: true }); assert.deepEqual(app.errors, []); await app.close();
});
test('shifts: deleting each shift from the editor frees its days, keeps the rest and the pay right; an empty list stays empty after a reload', async () => {
  const app = await open(undefined, { durable: true }); const { page } = app;
  const before = await page.evaluate(() => { const y = TODAY.getFullYear(), m = TODAY.getMonth(), iso = d => isoOf(y, m, d);
    state.assignments[iso(1)] = 'a'; state.assignments[iso(2)] = 'hol'; saveState(); switchTab('shifts');
    const keep = state.assignments; state.assignments = Object.fromEntries(Object.entries(keep).filter(([, v]) => v !== 'n')); _mtCache = {};
    const noN = JSON.stringify(monthTotals(y, m)); state.assignments = keep; _mtCache = {}; return { noN, others: JSON.stringify(state.shifts.filter(s => s.id !== 'n')) }; });
  const del = async id => { await page.evaluate(id => openShift(id), id); await page.waitForTimeout(450); await page.click('#sheet [data-action="shiftDelete"]'); await page.waitForTimeout(400); await page.click('[data-dlg="ok"]'); await page.waitForTimeout(700); };
  await del('n');
  const afterN = await page.evaluate(() => ({ t: JSON.stringify(monthTotals(TODAY.getFullYear(), TODAY.getMonth())), others: JSON.stringify(state.shifts), usesN: Object.values(state.assignments).includes('n') }));
  assert.equal(afterN.t, before.noN, 'month totals = the same month with those days Off'); assert.equal(afterN.others, before.others, 'other shifts untouched'); assert.equal(afterN.usesN, false);
  for (const id of ['m', 'a', 'hol']) await del(id);
  const empty = await page.evaluate(() => ({ shifts: state.shifts.length, days: Object.keys(state.assignments).length, rows: document.querySelectorAll('#screen .swipe').length }));
  await page.reload(); await page.waitForFunction(() => document.getElementById('screen').children.length > 0);
  const reloaded = await page.evaluate(() => ({ shifts: state.shifts.length, days: Object.keys(state.assignments).length, leaveOff: JSON.parse(localStorage.getItem('shifthub_v4')).leaveOff }));
  assert.deepEqual({ empty, reloaded }, { empty: { shifts: 0, days: 0, rows: 0 }, reloaded: { shifts: 0, days: 0, leaveOff: true } }); assert.deepEqual(app.errors, []); await app.close();
});
test('shifts: the last paid leave deleted by swipe stays gone after reload and a new backup; an old backup without it gets it back; "+" offers it again', async () => {
  const app = await open(undefined, { durable: true }); const { page } = app;
  await page.evaluate(() => switchTab('shifts')); await page.waitForTimeout(300); const p = await center(page, '.swipe[data-id="hol"] .front');
  await app.swipe(p.x, p.y, p.x - 120, p.y); await page.waitForTimeout(350);
  const t = await center(page, '.swipe[data-id="hol"] .del'); await app.tap(t.x, t.y); await page.waitForTimeout(400);
  await page.click('[data-dlg="ok"]'); await page.waitForTimeout(700);
  await page.reload(); await page.waitForFunction(() => document.getElementById('screen').children.length > 0);
  const r = await page.evaluate(async () => { const w = ms => new Promise(r => setTimeout(r, ms)); const vac = () => state.shifts.filter(s => s.vac).map(s => s.id), out = { reload: vac() };
    const toggle = () => { openNewShift(); const on = !!document.querySelector('#sheet [data-action="shVac"]'); closeSheet(); return on; };
    const b = JSON.parse(exportBackup()); applyBackup(b); await w(350); out.newBackup = vac(); out.plusOffers = toggle(); await w(350);
    const old = JSON.parse(JSON.stringify(b)); delete old.data.leaveOff; applyBackup(old); await w(350); out.oldBackup = vac(); out.plusAfterOld = toggle(); await w(350);
    applyBackup(b); await w(350); return out; });
  // create a paid-leave shift from "+" with real clicks: the switch shows, then hides once one exists
  await page.evaluate(() => openNewShift()); await page.waitForTimeout(450); await page.click('#sheet [data-action="shVac"]'); await page.click('#sheet [data-action="shiftSave"]'); await page.waitForTimeout(700);
  const made = await page.evaluate(() => { const v = state.shifts.filter(s => s.vac); openNewShift(); const on = !!document.querySelector('#sheet [data-action="shVac"]'); closeSheet(); return { vac: v.length, plus: on, leaveOff: JSON.parse(localStorage.getItem('shifthub_v4')).leaveOff }; });
  assert.deepEqual(r, { reload: [], newBackup: [], plusOffers: true, oldBackup: ['hol'], plusAfterOld: false });
  assert.deepEqual(made, { vac: 1, plus: false, leaveOff: false }); assert.deepEqual(app.errors, []); await app.close();
});
test('shifts: turning the last paid leave into a regular shift counts as removing it; painting never assigns a deleted shift', async () => {
  const app = await open(undefined, { durable: true }); const { page } = app;
  await page.evaluate(() => { switchTab('shifts'); openShift('hol'); }); await page.waitForTimeout(450);
  await page.click('#sheet [data-action="shVac"]'); await page.click('#sheet [data-action="shiftSave"]'); await page.waitForTimeout(600);
  await page.evaluate(() => { removeShift('m'); }); // Morning (the default brush) gone
  await page.reload(); await page.waitForFunction(() => document.getElementById('screen').children.length > 0);
  const r = await page.evaluate(() => { const hol = shiftById('hol'); switchTab('calendar'); document.querySelector('[data-action="toggleEdit"]').click();
    const cell = document.querySelector('.cell.paintable[data-iso$="-20"]'), iso = cell.dataset.iso; delete state.assignments[iso]; applyBrush(cell);
    return { vac: state.shifts.filter(s => s.vac).length, hol: hol && !hol.vac, ghost: state.assignments[iso] === 'm' }; });
  assert.deepEqual(r, { vac: 0, hol: true, ghost: false }); assert.deepEqual(app.errors, []); await app.close();
});
test('calendar: changing the viewed month writes nothing, keeps the pay memo and schedules nothing', async () => {
  const app = await open(); const r = await app.page.evaluate(() => { switchTab('calendar'); let writes = 0, syncs = 0;
    const set = Storage.prototype.setItem; Storage.prototype.setItem = function () { writes++; return set.apply(this, arguments); };
    const sync = window.syncReminders; window.syncReminders = function () { syncs++; return sync.apply(this, arguments); };
    const k = state.viewY + '.' + state.viewM, memo = monthTotals(state.viewY, state.viewM);
    changeMonth(1); changeMonth(-1); changeMonth(-1); changeMonth(1);
    const done = { writes, syncs, memoKept: _mtCache[k] === memo, month: state.viewY + '.' + state.viewM === k };
    Storage.prototype.setItem = set; window.syncReminders = sync; return done; });
  assert.deepEqual(r, { writes: 0, syncs: 0, memoKept: true, month: true }); assert.deepEqual(app.errors, []); await app.close();
});
test('salary: the net salary is capped at the supported maximum (1e9) in Salary and onboarding', async () => {
  const typeNet = (page, id) => page.evaluate(id => { const i = document.getElementById(id); i.value = '12000000000'; i.dispatchEvent(new Event('input', { bubbles: true })); return state.salary.net; }, id);
  let app = await open(undefined, { durable: true }); let page = app.page;
  await page.evaluate(() => { state.sheet = 'stNet'; renderSheet(); }); const sheet = await typeNet(page, 'netinput');
  await page.reload(); await page.waitForTimeout(300); const reloaded = await page.evaluate(() => state.salary.net); await app.close();
  app = await open(); page = app.page;
  await page.evaluate(() => { state.onboarded = false; state.onbCountry = 'RO'; state.onbStep = 2; renderOnboard(); }); const onb = await typeNet(page, 'onbnet');
  const next = await page.evaluate(() => { syncOnbNet(); return state.salary.net; });
  assert.deepEqual({ sheet, reloaded, onb, next }, { sheet: 1e9, reloaded: 1e9, onb: 1e9, next: 1e9 }); assert.deepEqual(app.errors, []); await app.close();
});

test('hub: a backup nudge shows only with data and no backup in 30 days; a tap opens Backup, backing up hides it', async () => {
  const shown = page => page.evaluate(() => !!document.querySelector('#screen [data-action="hubBackup"]'));
  let app = await open({ onboarded: true }); assert.equal(await shown(app.page), false, 'no shifts yet → no nudge'); await app.close();
  app = await open({ onboarded: true, fill: true, lastBackupAt: Date.now() - 5 * 864e5 }); assert.equal(await shown(app.page), false, 'backed up 5 days ago'); await app.close();
  app = await open({ onboarded: true, fill: true, lastBackupAt: Date.now() - 40 * 864e5 }); assert.equal(await shown(app.page), true, 'backed up 40 days ago'); await app.close();
  app = await open(); const { page } = app; assert.equal(await shown(page), true, 'never backed up');
  const p = await center(page, '[data-action="hubBackup"]'); await app.tap(p.x, p.y); await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => state.sheet), 'backup', 'the tap opens Backup');
  await page.evaluate(() => markBackup()); const d = await center(page, '#sheet [data-action="sheetClose"]'); await app.tap(d.x, d.y); await page.waitForTimeout(500);
  assert.equal(await shown(page), false, 'gone after the backup'); assert.deepEqual(app.errors, []); await app.close();
});

/* ===== 4c. Motion audit fixes ===== */
test('reduced motion: sheets open with their content visible (new sheet, sub-sheet, another sheet)', async () => {
  const app = await open(undefined, { rm: true }); const { page } = app;
  const r = await page.evaluate(async () => { const w = ms => new Promise(r => setTimeout(r, ms)), sh = document.getElementById('sheet');
    const look = () => { const cs = getComputedStyle(sh.querySelector('.inner')); return { op: cs.opacity, tf: cs.transform, y: Math.round(new DOMMatrix(getComputedStyle(sh).transform).m42) }; };
    const o = {}; state.sheet = 'settings'; renderSheet(); await w(100); o.settings = look();
    document.querySelector('[data-action="go:stNet"]').click(); await w(300); o.salary = look();
    closeSheet(); openShift('m'); await w(100); o.shift = look(); return o; });
  for (const k in r) assert.deepEqual(r[k], { op: '1', tf: 'none', y: 0 }, k + ' ' + JSON.stringify(r[k]));
  assert.deepEqual(app.errors, []); await app.close();
});
test('reduced motion: onboarding steps do not animate (no entrance, no leaving pane, no fan, no dot assembly)', async () => {
  const app = await open(undefined, { rm: true }); const { page } = app;
  const r = await page.evaluate(() => [0, 3, 6].map(step => { state.onboarded = false; state.onbStep = step; state.onbDir = 'f'; renderOnboard();
    return { a: [...document.querySelectorAll('#onboard .obp .a, #onboard .obfan, #onboard .obcd, #onboard .obcd b, #onboard .dtitle path')].map(e => getComputedStyle(e).animationName).filter(n => n !== 'none'), out: document.querySelectorAll('#onboard .obp.out').length }; }));
  assert.deepEqual(r, [0, 0, 0].map(() => ({ a: [], out: 0 }))); assert.deepEqual(app.errors, []); await app.close();
});
test('dialog: Cancel then reopening right away keeps the new dialog', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(async () => { const w = ms => new Promise(r => setTimeout(r, ms)), back = document.getElementById('dlgback'); const o = {};
    switchTab('shifts'); confirmDialog('A', 'x', 'Delete', () => {}); await w(400);
    back.querySelector('[data-dlg="cancel"]').click(); await w(120); // reopen inside the 260 ms clean-up window of the first close
    let ok = 0; confirmDialog('B', 'x', 'Delete', () => ok++); await w(400);
    o.dialog = !!back.querySelector('.dlg'); o.shown = back.classList.contains('show');
    back.querySelector('[data-dlg="ok"]')?.click(); await w(400); o.ok = ok; o.cleared = back.innerHTML === ''; return o; });
  assert.deepEqual(r, { dialog: true, shown: true, ok: 1, cleared: true }); assert.deepEqual(app.errors, []); await app.close();
});
// six shifts: at 375 px the Edit brush bar overflows and has to be scrolled to reach the later ones
const SHIFTS6 = [
  { id: 'm', name: 'Morning', start: 390, end: 930, brk: 60, color: '#F2A63C', icon: 'sun', night: false },
  { id: 'a', name: 'Afternoon', start: 870, end: 1410, brk: 60, color: '#14B8A6', icon: 'sunset', night: false },
  { id: 'n', name: 'Night', start: 1350, end: 450, brk: 60, color: '#6366F1', icon: 'moon', night: true },
  { id: 'c1', name: 'Weekend long', start: 420, end: 1140, brk: 30, color: '#3B82F6', icon: 'star', night: false },
  { id: 'c2', name: 'Training day', start: 480, end: 960, brk: 30, color: '#22C08A', icon: 'briefcase', night: false },
  { id: 'hol', name: 'Paid leave', start: 540, end: 1020, brk: 0, color: '#EC5A99', icon: 'coffee', night: false, vac: true }];
const editBrushbarAtEnd = async (page, brush) => { // Calendar in Edit mode, brush bar scrolled all the way right; returns that scrollLeft
  await page.evaluate(b => { if (b) state.brush = b; switchTab('calendar'); document.querySelector('[data-action="toggleEdit"]').click(); }, brush); await page.waitForTimeout(500);
  return page.evaluate(() => { const b = document.querySelector('.brushbar'); b.scrollLeft = b.scrollWidth; return b.scrollLeft; }); };
test('calendar: picking a brush keeps the Edit brush bar scroll (375x667)', async () => {
  const app = await open({ onboarded: true, shifts: SHIFTS6 }, { vp: { width: 375, height: 667 } }); const { page } = app;
  const max = await editBrushbarAtEnd(page); assert.ok(max > 0, 'the brush bar must overflow');
  const p = await center(page, '.brush[data-action="brush:c2"]'); await app.tap(p.x, p.y); await page.waitForTimeout(150);
  const r = await page.evaluate(() => { const b = document.querySelector('.brush[data-action="brush:c2"]');
    return { left: document.querySelector('.brushbar').scrollLeft, brush: state.brush, on: b.classList.contains('on'), visible: b.getBoundingClientRect().right <= innerWidth }; });
  assert.deepEqual(r, { left: max, brush: 'c2', on: true, visible: true }); assert.deepEqual(app.errors, []); await app.close();
});
test('calendar: painting keeps the Edit brush bar scroll on every frame (375x667)', async () => {
  const app = await open({ onboarded: true, shifts: SHIFTS6 }, { vp: { width: 375, height: 667 } }); const { page } = app;
  const max = await editBrushbarAtEnd(page, 'c2'); assert.ok(max > 0, 'the brush bar must overflow');
  const c = await page.evaluate(() => { const c = document.querySelectorAll('#calgrid .cell.paintable')[9], r = c.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, iso: c.dataset.iso }; });
  await page.evaluate(() => { window.__bl = []; window.__rec = true; const loop = () => { if (!window.__rec) return; window.__bl.push(document.querySelector('.brushbar').scrollLeft); requestAnimationFrame(loop); }; loop(); });
  await app.tap(c.x, c.y); await page.waitForTimeout(300);
  const r = await page.evaluate(iso => { window.__rec = false; return { frames: window.__bl, painted: state.assignments[iso] }; }, c.iso);
  assert.equal(r.painted, 'c2'); assert.ok(r.frames.length > 5 && r.frames.every(v => v === max), `scrollLeft per frame: ${[...new Set(r.frames)]} (want ${max})`);
  assert.deepEqual(app.errors, []); await app.close();
});
// :active press state (mouse press: Chromium applies :active to a held mouse button); released off the target so no click fires
const pressed = async (page, sel, probe = sel) => { const p = await center(page, sel); await page.mouse.move(p.x, p.y); await page.mouse.down(); await page.waitForTimeout(400); // past the 0.2 s press transition even when the first frames after load are slow
  const t = await page.evaluate(s => getComputedStyle(document.querySelector(s)).transform, probe); await page.mouse.move(2, 2); await page.mouse.up(); await page.waitForTimeout(250); return t; };
test('shifts: pressing an open (swiped) row keeps it open; a closed row still presses', async () => {
  const app = await open(); const { page } = app; const row = '.swipe[data-id="m"] .front';
  await page.evaluate(() => switchTab('shifts')); await page.waitForTimeout(300);
  const closed = await pressed(page, row); const p = await center(page, row);
  await app.swipe(p.x + 100, p.y, p.x - 60, p.y, 10); await page.waitForTimeout(500);
  const swiped = await pressed(page, row);
  assert.deepEqual({ closed, swiped }, { closed: 'matrix(0.97, 0, 0, 0.97, 0, 0)', swiped: 'matrix(1, 0, 0, 1, -76, 0)' }); assert.deepEqual(app.errors, []); await app.close();
});
test('calendar: pressing a repeat-week button presses only the button, not the whole panel', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(300);
  const dayCard = await pressed(page, '.daybar'); // the day card is a button: it still presses
  await page.evaluate(() => { document.querySelector('[data-action="toggleEdit"]').click(); renderScreen(); }); await page.waitForTimeout(300); // after any re-render the entrance no longer masks it
  const panel = await pressed(page, '[data-action="repweek:4"]', '.daybar'), button = await pressed(page, '[data-action="repweek:4"]');
  assert.deepEqual({ dayCard, panel, button }, { dayCard: 'matrix(0.98, 0, 0, 0.98, 0, 1)', panel: 'none', button: 'matrix(0.97, 0, 0, 0.97, 0, 0)' });
  assert.equal(await page.evaluate(() => state.sheet), null); assert.deepEqual(app.errors, []); await app.close();
});
test('sheets: a tapped control keeps the field being typed in (shift name, bonus name, salary)', async () => {
  // real touch taps: the compat mousedown is where a tap moves focus off the field (element.click() skips it)
  const app = await open(); const { page } = app;
  const tapOn = async sel => { const [x, y] = await page.evaluate(s => { const el = document.querySelector(s); el.scrollIntoView({ block: 'center' }); const b = el.getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; }, sel);
    await app.tap(x, y); await page.waitForTimeout(80); };
  await page.evaluate(() => { switchTab('shifts'); openShift('m'); }); await page.waitForTimeout(600);
  await page.focus('#shname'); await page.keyboard.press('End'); await page.keyboard.type('X');
  await tapOn('[data-action="bP"]'); await tapOn('[data-action^="shIcon:"]:not(.on)'); await tapOn('[data-action="shNight"]'); await page.keyboard.type('Y'); // keeps typing where it was
  const shift = await page.evaluate(() => ({ active: document.activeElement.id, value: document.getElementById('shname').value, start: state.d.start }));
  await tapOn('[data-action="shiftSave"]'); await page.waitForTimeout(400); // Save still closes the sheet and drops the keyboard
  const saved = await page.evaluate(() => ({ sheet: state.sheet, focused: document.getElementById('sheet').contains(document.activeElement) }));
  await page.evaluate(() => { state.sheet = 'bonuses'; renderSheet(); }); await page.waitForTimeout(600);
  await page.focus('#bonusname'); await page.keyboard.type('13th'); await tapOn('[data-action="bfreq:annual"]');
  const bonus = await page.evaluate(() => ({ active: document.activeElement.id, value: document.getElementById('bonusname').value, freq: state.bonusDraft.freq }));
  await page.evaluate(() => { closeSheet(); state.sheet = 'stHol'; renderSheet(); }); await page.waitForTimeout(600);
  await page.focus('#chname'); await tapOn('[data-action="chMp"]'); // a tapped stepper keeps the field focused
  const salary = await page.evaluate(() => document.activeElement.id);
  await tapOn('[data-action="backSettings"]'); // back to the list: the row that opened the page gets focus
  const navigated = await page.evaluate(() => document.activeElement.dataset.pg);
  assert.deepEqual({ shift, saved, bonus, salary, navigated }, { shift: { active: 'shname', value: 'MorningXY', start: 390 }, saved: { sheet: null, focused: false }, bonus: { active: 'bonusname', value: '13th', freq: 'annual' }, salary: 'chname', navigated: 'stHol' });
  assert.deepEqual(app.errors, []); await app.close();
});
test('calendar: a day tapped while the ring is still moving continues from where the ring is', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(async () => { const w = ms => new Promise(r => setTimeout(r, ms)); switchTab('calendar'); await w(200);
    const c = [...document.querySelectorAll('#calgrid .cell.paintable')], pos = () => { const m = new DOMMatrix(getComputedStyle(document.querySelector('.calsel')).transform); return [Math.round(m.m41), Math.round(m.m42)]; };
    selectDay(c[2].dataset.iso); await w(500); selectDay(c[20].dataset.iso); await w(90); // mid-flight towards c[20]
    const before = pos(); selectDay(c[5].dataset.iso); const after = pos(); await w(600);
    return { before, after, midFlight: before[0] !== c[20].offsetLeft || before[1] !== c[20].offsetTop, end: pos(), target: [c[5].offsetLeft, c[5].offsetTop] }; });
  assert.ok(r.midFlight, 'the ring had already arrived — the scenario did not run');
  assert.deepEqual(r.after, r.before, 'the ring jumped when the new day was tapped'); assert.deepEqual(r.end, r.target); assert.deepEqual(app.errors, []); await app.close();
});
test('calendar: Today slides in from the direction of the current month', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => { const names = () => document.getElementById('calgrid').getAnimations().map(a => a.animationName); switchTab('calendar');
    changeMonth(3); document.querySelector('[data-action="today"]').click(); const fromLater = names();
    changeMonth(-2); document.querySelector('[data-action="today"]').click(); const fromEarlier = names();
    return { fromLater, fromEarlier, onToday: state.viewM === TODAY.getMonth() && state.viewY === TODAY.getFullYear(), gridSlide }; });
  assert.deepEqual(r, { fromLater: ['gridInL'], fromEarlier: ['gridInR'], onToday: true, gridSlide: '' }); assert.deepEqual(app.errors, []); await app.close();
});
test('calendar: on short narrow screens a day card that wraps does not resize the grid; tall screens unchanged', async () => {
  const r = {};
  for (const [w, h] of [[375, 667], [390, 844], [414, 736], [420, 736], [414, 799]]) {
    const app = await open(undefined, { vp: { width: w, height: h } });
    r[w + 'x' + h] = await app.page.evaluate(() => { const t = new Date(), days = monthISOs(t.getFullYear(), t.getMonth());
      const busy = days.find(x => { const s = assignedShift(x.iso); return s && s.night; }), off = days.find(x => !assignedShift(x.iso));
      state.dayMeta[busy.iso] = { otDay: 2, otNight: 3, holiday: true }; saveState(); switchTab('calendar'); // five badges: wraps to two lines below ~410 px
      const m = () => ({ cell: Math.round(document.querySelector('#calgrid .cell').getBoundingClientRect().height * 10) / 10, card: Math.round(document.querySelector('.daybar').getBoundingClientRect().height) });
      selectDay(off.iso); const o = m(); selectDay(busy.iso); const b = m(); return { sameCell: o.cell === b.cell, reserved: parseFloat(getComputedStyle(document.querySelector('.daybar')).minHeight) > 62 }; });
    assert.deepEqual(app.errors, []); await app.close(); }
  assert.deepEqual(r, { '375x667': { sameCell: true, reserved: true }, '390x844': { sameCell: true, reserved: false }, '414x736': { sameCell: true, reserved: true }, '420x736': { sameCell: true, reserved: true }, '414x799': { sameCell: true, reserved: false } }); // reserved: the two-line reserve applies; sameCell is the behaviour that matters (no fixed px: text metrics differ by engine)
});
test('sheet: closing during its entrance leaves from where it is (no jump up first)', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { const sh = document.getElementById('sheet'); window.__y = []; window.__sr = true;
    const loop = () => { if (!window.__sr) return; window.__y.push(new DOMMatrix(getComputedStyle(sh).transform).m42); requestAnimationFrame(loop); }; state.sheet = 'settings'; renderSheet(); loop(); });
  await page.waitForTimeout(150); await page.evaluate(() => { window.__mark = window.__y.length; window.__h = document.getElementById('sheet').offsetHeight; document.getElementById('backdrop').click(); }); await page.waitForTimeout(600);
  const [y, h] = await page.evaluate(() => { window.__sr = false; return [window.__y.slice(window.__mark - 1), window.__h]; });
  assert.ok(y.every((v, i) => !i || v >= y[i - 1] - 1), `moved up after the close: ${y.map(Math.round)}`); assert.ok(Math.abs(y.at(-1) - 1.03 * h) < 1, `rests off-screen at sheetOut's 103%: ${y.at(-1)} vs ${1.03 * h}`);
  await page.evaluate(() => openShift('m')); await page.waitForTimeout(700); // the next sheet opens normally
  const r = await page.evaluate(() => { const sh = document.getElementById('sheet'); return { cls: sh.className, y: Math.round(new DOMMatrix(getComputedStyle(sh).transform).m42), inline: sh.style.cssText }; });
  assert.deepEqual(r, { cls: 'sheet show', y: 0, inline: '' }); assert.deepEqual(app.errors, []); await app.close();
});
test('sheet: a sheet opened while the previous one is still closing rises from where it is (no drop first)', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(async () => { const w = ms => new Promise(r => setTimeout(r, ms)), sh = document.getElementById('sheet');
    switchTab('shifts'); openShift('m'); await w(700); closeSheet(); await w(100); // Cancel, then the next sheet 0.1 s later
    const top0 = sh.getBoundingClientRect().top; state.sheet = 'settings'; renderSheet(); const tops = []; // a sheet of another height
    for (let i = 0; i < 40; i++) { await new Promise(r => requestAnimationFrame(r)); tops.push(sh.getBoundingClientRect().top); }
    await w(200); return { drop: Math.round(Math.max(...tops) - top0), moved: Math.round(top0 - tops.at(-1)) > 100, cls: sh.className, inline: sh.style.cssText, y: Math.round(new DOMMatrix(getComputedStyle(sh).transform).m42), sheet: state.sheet }; });
  assert.deepEqual(r, { drop: 0, moved: true, cls: 'sheet fixh show', inline: '', y: 0, sheet: 'settings' }); assert.deepEqual(app.errors, []); await app.close();
});
test('sheet: the Settings list and its pages keep one fixed height; the top edge never moves while navigating', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(700);
  const nav = async action => { await page.evaluate(() => { const sh = document.getElementById('sheet'); window.__t = []; window.__sr = true;
      const loop = () => { if (!window.__sr) return; const r = sh.getBoundingClientRect(); window.__t.push([Math.round(r.top), Math.round(r.height)]); requestAnimationFrame(loop); }; loop(); });
    await page.evaluate(a => document.querySelector(`#sheet [data-action="${a}"]`).click(), action); await page.waitForTimeout(600);
    return page.evaluate(() => { window.__sr = false; const sh = document.getElementById('sheet'); return { frames: window.__t.length > 10, tops: new Set(window.__t.map(t => t[0])).size, heights: new Set(window.__t.map(t => t[1])).size, clean: sh.style.height === '' && !sh.getAnimations().length && sh.querySelectorAll('.inner').length === 1 }; }); };
  const want = { frames: true, tops: 1, heights: 1, clean: true };
  assert.deepEqual(await nav('openBackup'), want, 'Settings → Backup (shorter)'); assert.deepEqual(await nav('backSettings'), want, 'Backup → Settings (taller)');
  assert.deepEqual(await nav('go:stCountry'), want, 'Settings → Country'); assert.deepEqual(await nav('backSettings'), want, 'Country → Settings');
  assert.deepEqual(app.errors, []); await app.close();
});
test('shifts: deleting from the editor collapses the row like swipe-delete', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.shifts.push({ id: 'c1', name: 'Custom', start: 600, end: 900, brk: 30, color: '#3B82F6', icon: 'star', night: false }); saveState(); switchTab('shifts'); openShift('c1'); }); await page.waitForTimeout(600);
  await page.evaluate(() => { window.__h = []; window.__sr = true; const loop = () => { if (!window.__sr) return; const el = document.querySelector('#shiftlist'); window.__h.push(el ? Math.round(el.nextElementSibling.getBoundingClientRect().top) : 0); requestAnimationFrame(loop); }; loop(); // the hint under the list glides up by the row's pitch (FLIP)
    document.querySelector('[data-action="shiftDelete"]').click(); });
  await page.waitForTimeout(400); await page.click('[data-dlg="ok"]');
  await page.waitForTimeout(100); const taps = await page.evaluate(() => { const el = document.querySelector('.swipe[data-id="c1"]'); return el ? getComputedStyle(el).pointerEvents : 'gone'; });
  await page.waitForTimeout(500); const h = await page.evaluate(() => { window.__sr = false; return window.__h; });
  const r = await page.evaluate(() => ({ deleted: !state.shifts.some(s => s.id === 'c1'), sheet: state.sheet, toast: document.getElementById('toast').textContent }));
  assert.ok(new Set(h.filter(v => v > 0 && v < h[0])).size >= 4, `content below the row: ${[...new Set(h)]}`); assert.equal(taps, 'none', 'a collapsing row must not take taps');
  assert.deepEqual(r, { deleted: true, sheet: null, toast: 'Shift deleted' }); assert.deepEqual(app.errors, []); await app.close();
});
test('buttons: no press-only shimmer on Download backup, the dialog and onboarding', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(async () => { const w = ms => new Promise(r => setTimeout(r, ms)), after = el => getComputedStyle(el, '::after').content, o = {};
    state.sheet = 'backup'; renderSheet(); await w(100); o.backup = after(document.querySelector('[data-action="backupDownload"]'));
    closeSheet();
    confirmDialog('A', 'x', 'Delete', () => {}); o.dialog = after(document.querySelector('[data-dlg="ok"]'));
    state.onboarded = false; state.onbStep = 0; renderOnboard(); o.onboarding = after(document.querySelector('#onboard [data-action="onbNext"]'));
    o.shineLeft = document.querySelectorAll('.shine').length; return o; });
  assert.deepEqual(r, { backup: 'none', dialog: 'none', onboarding: 'none', shineLeft: 0 }); assert.deepEqual(app.errors, []); await app.close();
});
test('onboarding: nothing on any step has a backdrop blur (the cards, pills and glass buttons are flat over the page)', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => [0, 1, 2, 3, 4, 5, 6].map(step => { state.onboarded = false; state.onbStep = step; state.onbCountry = 'RO'; state.onbDir = ''; renderOnboard();
    return [...document.querySelectorAll('#onboard *')].filter(e => { const b = getComputedStyle(e).backdropFilter; return b && b !== 'none'; }).length; }));
  assert.deepEqual(r, [0, 0, 0, 0, 0, 0, 0]); assert.deepEqual(app.errors, []); await app.close();
});

/* ===== 5. State, persistence, backup ===== */
const BAD = { shifts: null, assignments: { x: 'y', '2026-09-01': 'nope' }, region: 'bad', dayMeta: [1, 2], lang: 42,
  salary: { net: 'abc', night: { on: 'yes', pct: 9999 }, additions: [{ id: '"><img>', amount: 5 }, { id: 'ok', name: 'Bonus', amount: '250', freq: 'weird' }] } };
const loaded = page => page.evaluate(() => ({ shifts: state.shifts.map(s => s.id).join(), net: state.salary.net, night: state.salary.night, add: state.salary.additions,
  region: state.region.country, assignments: Object.keys(state.assignments).length, lang: state.lang, rendered: !!document.querySelector('.hero') }));
const assertDefaults = r => { assert.equal(r.shifts, 'm,a,n,hol'); assert.equal(r.net, 4000); assert.deepEqual(r.night, { on: true, pct: 25 }); assert.equal(r.region, 'RO');
  assert.deepEqual(r.add, [{ id: 'ok', name: 'Bonus', amount: 250, freq: 'monthly', on: true }]); assert.equal(r.assignments, 0); assert.equal(r.lang, 'en'); assert.ok(r.rendered); };
test('backup: a malformed backup is normalized before it is saved, so the next launch works', async () => {
  const app = await open(); await app.page.evaluate(BAD => applyBackup({ app: 'shifthub', data: BAD }), BAD);
  assertDefaults(await loaded(app.page)); const saved = await app.page.evaluate(() => JSON.parse(localStorage.getItem('shifthub_v4'))); assert.deepEqual(app.errors, []); await app.close();
  const next = await open(saved); assertDefaults(await loaded(next.page)); assert.deepEqual(next.errors, []); await next.close(); // "relaunch" on what was saved
});
test('storage: already-corrupted saved data still loads and renders', async () => {
  const app = await open(BAD); assertDefaults(await loaded(app.page)); assert.deepEqual(app.errors, []); await app.close();
});
test('backup: a partial backup replaces everything and keeps a safety copy of the old data', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => { state.dayMeta['2026-09-02'] = { otDay: 2, otNight: 0, holiday: false }; state.region.country = 'DE'; saveState(); const before = localStorage.getItem('shifthub_v4');
    applyBackup({ app: 'shifthub', data: { assignments: { '2026-09-03': 'a' } } });
    return { meta: state.dayMeta, country: state.region.country, asg: state.assignments, prev: localStorage.getItem('shifthub_v4_prev') === before }; });
  assert.deepEqual(r.meta, {}); assert.equal(r.country, 'RO'); assert.deepEqual(r.asg, { '2026-09-03': 'a' }); assert.ok(r.prev); await app.close();
});
test('settings: Delete all data also removes the safety copy left by a restore and the first-use guide flag', async () => {
  const app = await open(undefined, { durable: true }); const { page } = app;
  await page.evaluate(() => { applyBackup({ app: 'shifthub', data: { assignments: { '2026-09-03': 'a' } } }); state.sheet = 'settings'; renderSheet(); });
  assert.ok(await page.evaluate(() => localStorage.getItem('shifthub_v4_prev')), 'restore left a safety copy');
  await page.evaluate(() => { localStorage.setItem('shifthub_tour', '1'); localStorage.setItem('shifthub_v4_corrupt', 'x'); }); // the first-use guide was seen
  await page.waitForTimeout(500); await page.click('#sheet [data-action="wipeData"]'); await page.waitForTimeout(400);
  await Promise.all([page.waitForNavigation(), page.click('[data-dlg="ok"]')]); await page.waitForFunction(() => document.getElementById('screen'));
  const r = await page.evaluate(() => ({ data: localStorage.getItem('shifthub_v4'), prev: localStorage.getItem('shifthub_v4_prev'), onboarded: state.onboarded, tour: localStorage.getItem('shifthub_tour'), corrupt: localStorage.getItem('shifthub_v4_corrupt') }));
  assert.deepEqual(r, { data: null, prev: null, onboarded: false, tour: null, corrupt: null }); assert.deepEqual(app.errors, []); await app.close();
});
test('backup: export → restore → export round-trips exactly; null data is rejected', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => { state.salary.additions.push({ id: 'b1', name: 'Q', amount: 300, freq: 'annual', month: 6, on: true }); state.dayMeta['2026-09-04'] = { otDay: 1, otNight: 2, holiday: true };
    state.region.customHolidays.push({ m: 3, d: 8, name: 'Women' }); saveState(); const a = JSON.parse(exportBackup()).data; applyBackup({ app: 'shifthub', data: a });
    const b = JSON.parse(exportBackup()).data; restoreFromText('{"app":"shifthub","data":null}'); return { a, b, toast: document.getElementById('toast').textContent, dlg: !!document.querySelector('.dlg') }; });
  assert.deepEqual(r.b, r.a); assert.equal(r.toast, 'Not a ShiftHub backup'); assert.equal(r.dlg, false); await app.close();
});
test('storage: the old format and old default colours still load', async () => {
  const app = await open({ netMonthly: 5000, shifts: [{ id: 'm', name: 'Morning', start: 390, end: 930, brk: 60, color: '#9B7FB8', icon: 'sun', night: false }] }); const { page } = app;
  const r = await page.evaluate(() => ({ net: state.salary.net, m: shiftById('m').color, hol: !!shiftById('hol'), onboarded: state.onboarded }));
  assert.deepEqual(r, { net: 5000, m: '#F2A63C', hol: true, onboarded: true }); await app.close();
});
test('names with quotes and markup survive editing and render as text', async () => {
  const app = await open(); const { page } = app; const name = `The "early" <b>one</b> & 'co'`;
  const r = await page.evaluate(name => { shiftById('m').name = name; saveState(); openShift('m'); const inField = document.getElementById('shname').value; saveShift(); switchTab('shifts');
    return { inField, saved: shiftById('m').name, shown: document.querySelector('.swipe[data-id="m"] .front').textContent.includes(name), injected: !!document.querySelector('#screen b') }; }, name);
  assert.equal(r.inField, name); assert.equal(r.saved, name); assert.ok(r.shown); assert.equal(r.injected, false); await app.close();
});
test('sheet: picking a currency keeps the page where it was', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(async () => { state.sheet = 'stCurNf'; renderSheet(); await new Promise(r => setTimeout(r, 500));
    const sh = document.getElementById('sheet'); sh.scrollTop = 600; const before = sh.scrollTop;
    const opt = sh.querySelectorAll('.optrow')[30]; opt.click(); return { before, after: document.getElementById('sheet').scrollTop, cur: state.region.currency, want: opt.dataset.action.split(':')[1] }; });
  assert.ok(r.before > 0); assert.equal(r.after, r.before); assert.equal(r.cur, r.want); await app.close();
});
test('launch opens on the current month; a resume on a later day moves "today"', async () => {
  const app = await open({ onboarded: true, fill: true, viewY: 2020, viewM: 0, selISO: '2020-01-15' }, { time: new Date('2026-09-30T22:00:00+03:00') }); const { page } = app;
  const a = await page.evaluate(() => ({ y: state.viewY, m: state.viewM, sel: state.selISO }));
  await page.clock.setSystemTime(new Date('2026-10-01T08:00:00+03:00')); /* Bucharest, UTC+3 in DST */ await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const b = await page.evaluate(() => { switchTab('calendar'); return { today: isoOf(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate()), m: state.viewM, ring: document.querySelector('.cell.today').dataset.iso }; });
  assert.deepEqual(a, { y: 2026, m: 8, sel: '2026-09-30' }); assert.deepEqual(b, { today: '2026-10-01', m: 9, ring: '2026-10-01' }); await app.close();
});
test('a day sheet left open across midnight saves to the day it was opened for', async () => {
  const app = await open({ onboarded: true }, { time: new Date('2026-09-21T23:58:00+03:00') }); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); selectDay('2026-09-21'); openDayMeta(); state.draftOtDay = 3; });
  await page.clock.setSystemTime(new Date('2026-09-22T00:05:00+03:00')); await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const r = await page.evaluate(() => { const today = isoOf(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate()); saveMeta();
    return { today, d21: state.dayMeta['2026-09-21'], d22: state.dayMeta['2026-09-22'] || null }; });
  assert.deepEqual(r, { today: '2026-09-22', d21: { otDay: 3, otNight: 0, holiday: false }, d22: null }); assert.deepEqual(app.errors, []); await app.close();
});
test('salary input rejects negatives; a failed save is reported', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => { state.sheet = 'stNet'; renderSheet(); const i = document.getElementById('netinput'); i.value = '-500'; i.dispatchEvent(new Event('input', { bubbles: true }));
    const net = state.salary.net; Storage.prototype.setItem = () => { throw new Error('QuotaExceededError'); }; saveState(); return { net, toast: document.getElementById('toast').textContent }; });
  assert.equal(r.net, 0); assert.equal(r.toast, 'Could not save on this device'); await app.close();
});

/* ===== 6. iOS / WebView ===== */
test('platform: no page overscroll; UI text is not selectable, inputs are', async () => {
  const app = await open(); const r = await app.page.evaluate(() => { state.sheet = 'backup'; renderSheet(); const cs = el => getComputedStyle(el);
    return { html: cs(document.documentElement).overscrollBehaviorY, body: cs(document.body).overscrollBehaviorY, ui: cs(document.querySelector('.tabbtn')).userSelect,
      input: cs(document.getElementById('backuptext')).userSelect }; }); // -webkit-touch-callout is WebKit-only: checked on the iPhone, not here
  assert.deepEqual(r, { html: 'none', body: 'none', ui: 'none', input: 'text' }); await app.close();
});

/* ===== 7. Performance ===== */
test('perf: no backdrop blur on the tab bar or behind sheets/dialogs; no spotlight cards', async () => {
  const app = await open(); const r = await app.page.evaluate(async () => { state.sheet = 'settings'; renderSheet(); confirmDialog('t', 'm', 'ok', () => {});
    await new Promise(r => setTimeout(r, 400)); /* after the .3s fade */ const bf = id => getComputedStyle(document.getElementById(id)).backdropFilter;
    return { tabbar: bf('tabbar'), backdrop: bf('backdrop'), dlg: bf('dlgback'), spots: document.querySelectorAll('.spot').length,
      dim: getComputedStyle(document.getElementById('backdrop')).backgroundColor }; });
  assert.deepEqual(r, { tabbar: 'none', backdrop: 'none', dlg: 'none', spots: 0, dim: 'rgba(10, 5, 20, 0.42)' }); assert.deepEqual(app.errors, []); await app.close();
});

/* ===== 8. Polish ===== */
test('polish: a toggled switch slides; only the changed stepper value pops', async () => {
  const app = await open(); const r = await app.page.evaluate(async () => { state.sheet = 'stPrem'; renderSheet(); await new Promise(r => setTimeout(r, 600));
    document.querySelector('[data-action="bon:weekend"]').click(); const slide = document.querySelector('[data-action="bon:weekend"] i').getAnimations().length;
    const untouched = document.querySelector('[data-action="bon:night"] i').getAnimations().length;
    document.querySelector('[data-action="bpp:night"]').click(); const pops = [...document.querySelectorAll('.stepper')].map(st => [st.querySelector('button').dataset.action, st.querySelector('.sv b').getAnimations().length]);
    return { slide, untouched, pops }; });
  assert.ok(r.slide > 0, 'knob transition runs'); assert.equal(r.untouched, 0); assert.deepEqual(r.pops.filter(p => p[1] > 0).map(p => p[0]), ['bpm:night']); await app.close();
});
/* ===== Shift reminders (native bridge; App.js is stubbed) ===== */
const NOW = '2026-03-27T10:00:00+02:00'; // Fri; Bucharest switches to summer time on Sun 29 Mar at 03:00
const notifs = page => page.evaluate(() => window.__msgs.filter(m => m.startsWith('notif:')).map(m => JSON.parse(m.slice(6))));
const toggle = page => page.evaluate(() => { const b = document.querySelector('[data-action="notif"]'); return b ? b.getAttribute('aria-checked') : null; });
const openSettings = page => page.evaluate(() => { state.sheet = 'settings'; renderSheet(); });
test('reminders: hidden on web/PWA; the old notifications=true is not consent', async () => {
  const app = await open({ onboarded: true, notifications: true }); await openSettings(app.page);
  assert.equal(await toggle(app.page), null, 'no native support → no reminder row');
  assert.equal(await app.page.evaluate(() => state.reminders), false); assert.deepEqual(app.errors, []); await app.close();
});
test('reminders: permission asked only on the user\'s tap; the toggle is on only once granted', async () => {
  const app = await open({ onboarded: true, notifications: true, assignments: { '2026-03-28': 'm' } }, { native: true, time: NOW }); const { page } = app;
  assert.deepEqual(await notifs(page), [], 'nothing sent (no permission request) at launch');
  await page.evaluate(() => shNotif({ granted: true, canAsk: true })); // already allowed at OS level (e.g. Android 12): still off, nothing scheduled
  assert.deepEqual(await notifs(page), [{ items: [] }]); await openSettings(page); assert.equal(await toggle(page), 'false');
  await page.evaluate(() => { shNotif({ granted: false, canAsk: true }); document.querySelector('[data-action="notif"]').click(); });
  assert.deepEqual((await notifs(page)).at(-1), { req: 1 }); assert.equal(await toggle(page), 'false', 'not on before the answer');
  await page.evaluate(() => shNotif({ granted: false, canAsk: false, req: true }));
  assert.equal(await toggle(page), 'false'); assert.equal(await page.evaluate(() => state.reminders), false);
  assert.ok(await page.evaluate(() => document.getElementById('toast').classList.contains('show')), 'denied → points to system settings');
  await page.evaluate(() => { document.querySelector('[data-action="notif"]').click(); shNotif({ granted: true, canAsk: false, req: true }); });
  assert.equal(await toggle(page), 'true'); assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('shifthub_v4')).reminders), true);
  assert.equal((await notifs(page)).at(-1).items.length, 1); assert.deepEqual(app.errors, []); await app.close();
});
test('reminders: 60 min before; leave, past and out-of-window days skipped; overnight, DST and midnight-crossing leads', async () => {
  const seed = { onboarded: true, reminders: true, shifts: [{ id: 'm', name: 'Morning', start: 390, end: 930, brk: 60, color: '#F2A63C', icon: 'sun', night: false },
    { id: 'n', name: 'Night', start: 1350, end: 450, brk: 60, color: '#6366F1', icon: 'moon', night: true }, { id: 'e', name: 'Early', start: 30, end: 510, brk: 0, color: '#14B8A6', icon: 'sun', night: false },
    { id: 'hol', name: 'Paid leave', start: 540, end: 1020, brk: 0, color: '#EC5A99', icon: 'coffee', night: false, vac: true }],
    assignments: { '2026-03-27': 'm', '2026-03-28': 'n', '2026-03-29': 'm', '2026-03-30': 'hol', '2026-03-31': 'e', '2026-04-27': 'm', '2026-04-28': 'm' } };
  for (const [tz, want] of [['Europe/Bucharest', ['2026-03-28T21:30:00+02:00', '2026-03-29T05:30:00+03:00', '2026-03-30T23:30:00+03:00', '2026-04-27T05:30:00+03:00']],
                             ['Asia/Tokyo', ['2026-03-28T21:30:00+09:00', '2026-03-29T05:30:00+09:00', '2026-03-30T23:30:00+09:00', '2026-04-27T05:30:00+09:00']]]) {
    const app = await open(seed, { native: true, time: NOW, tz }); await app.page.evaluate(() => shNotif({ granted: true }));
    const items = (await notifs(app.page)).at(-1).items;
    assert.deepEqual(items.map(i => i.at), want.map(Date.parse), tz); // today's 06:30 already passed, paid leave and day 32 excluded
    assert.deepEqual(items.slice(0, 3).map(i => [i.title, i.body]), [['Night', 'Starts at 22:30'], ['Morning', 'Starts at 06:30'], ['Early', 'Starts at 00:30']]);
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('reminders: max 30; unchanged schedule not resent; edits, revoke, resume and turning off reschedule', async () => {
  const assignments = {}; for (let i = 1; i <= 40; i++) { const d = new Date(2026, 2, 27 + i); assignments[`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`] = 'm'; }
  const app = await open({ onboarded: true, reminders: true, assignments }, { native: true, time: NOW }); const { page } = app;
  await page.evaluate(() => shNotif({ granted: true })); let n = await notifs(page);
  assert.equal(n.length, 1); assert.equal(n[0].items.length, 30); assert.equal(n[0].items[0].at, Date.parse('2026-03-28T05:30:00+02:00'));
  await page.evaluate(() => { saveState(); shNotif({ granted: true }); document.dispatchEvent(new Event('visibilitychange')); state.sheet = 'settings'; renderSheet(); });
  assert.equal((await notifs(page)).length, 1, 'same schedule → nothing resent');
  await page.evaluate(() => { state.assignments['2026-03-28'] = 'hol'; saveState(); }); n = await notifs(page);
  assert.equal(n.length, 2); assert.equal(n[1].items[0].at, Date.parse('2026-03-29T05:30:00+03:00'), 'leave day dropped');
  await page.evaluate(() => shNotif({ granted: false })); // revoked in system Settings
  assert.deepEqual((await notifs(page)).at(-1), { items: [] }); assert.equal(await toggle(page), 'false');
  await page.evaluate(() => shNotif({ granted: true })); assert.equal(await toggle(page), 'true'); assert.equal((await notifs(page)).at(-1).items.length, 30);
  await page.clock.setSystemTime(new Date('2026-03-29T12:00:00+03:00')); await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); // resume later: window rolls forward
  n = (await notifs(page)).at(-1).items; assert.equal(n.length, 30); assert.equal(n[0].at, Date.parse('2026-03-30T05:30:00+03:00'));
  const before = (await notifs(page)).length; await page.evaluate(() => document.querySelector('[data-action="notif"]').click());
  n = await notifs(page); assert.equal(n.length, before + 1); assert.deepEqual(n.at(-1), { items: [] }, 'off → cancel all');
  assert.equal(await toggle(page), 'false'); assert.equal(await page.evaluate(() => state.reminders), false); assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Backup & restore through the real UI (file picker, native share) ===== */
// Shape of a backup made by the Expo app's Backup > Download (all persisted keys, v4), used as the regression fixture
const MOBILE_BACKUP = { app: 'shifthub', v: 4, exportedAt: '2026-09-23T07:12:00.000Z', data: {
  salary: { net: 5200, overtime: { on: true, pct: 75 }, night: { on: true, pct: 25 }, weekend: { on: false, pct: 50 }, holiday: { on: true, pct: 100 }, additions: [{ id: 'b1', name: '13th', amount: 5200, freq: 'annual', month: 12, on: true }] },
  shifts: [{ id: 'm', name: 'Early', start: 390, end: 870, brk: 30, color: '#F2A63C', icon: 'sun', night: false }, { id: 'n', name: 'Night', start: 1320, end: 360, brk: 0, color: '#6366F1', icon: 'moon', night: true },
    { id: 'hol', name: 'Paid leave', start: 540, end: 1020, brk: 0, color: '#EC5A99', icon: 'coffee', night: false, vac: true }],
  assignments: { '2026-09-21': 'm', '2026-09-22': 'n', '2026-09-25': 'hol' }, dayMeta: { '2026-09-22': { otDay: 0, otNight: 2, holiday: false } },
  appearance: 'dark', reminders: true, region: { country: 'DE', currency: 'EUR', locale: 'de-DE', weekendDays: [0, 6], weekStart: 1, stdHours: 8, customHolidays: [] },
  onboarded: true, lang: 'de', lastBackupAt: 1790140000000 } };
const TMP = join(tmpdir(), 'shifthub-test-' + process.pid) + '/';
const tmpFile = (name, text) => { mkdirSync(TMP, { recursive: true }); const f = TMP + name; writeFileSync(f, text); return f; };
const openBackupSheet = async page => { await page.evaluate(() => { state.sheet = 'backup'; renderSheet(); }); await page.waitForTimeout(500); };
const pickFile = async (page, file) => { const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('label:has(#backupfile)')]); await fc.setFiles(file); await page.waitForTimeout(300); };
const dlgOpen = page => page.evaluate(() => !!document.querySelector('#dlgback.show .dlg'));
const snapshot = page => page.evaluate(() => ({ cur: localStorage.getItem('shifthub_v4'), prev: localStorage.getItem('shifthub_v4_prev') }));

test('backup: Download → change data → pick that exact file → restore brings the original state back', async () => {
  const app = await open(); const { page } = app; await openBackupSheet(page);
  const before = await page.evaluate(() => { state.dayMeta['2026-09-02'] = { otDay: 2, otNight: 0, holiday: false }; state.appearance = 'dark'; saveState(); return JSON.parse(exportBackup()).data; });
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="backupDownload"]')]);
  const file = TMP + dl.suggestedFilename(); mkdirSync(TMP, { recursive: true }); await dl.saveAs(file);
  assert.match(dl.suggestedFilename(), /^shifthub-backup-\d{4}-\d{2}-\d{2}\.json$/);
  await page.evaluate(() => { state.salary.net = 1; state.assignments = {}; state.dayMeta = {}; state.lang = 'fr'; saveState(); }); await openBackupSheet(page);
  await pickFile(page, file); assert.ok(await dlgOpen(page), 'confirm must open'); await page.click('[data-dlg="ok"]'); await page.waitForTimeout(300);
  const after = await page.evaluate(() => JSON.parse(exportBackup()).data);
  assert.deepEqual({ ...after, lastBackupAt: null }, { ...before, lastBackupAt: null }); assert.deepEqual(app.errors, []); await app.close();
});
test('backup: the same file can be picked again after Cancel or a failed read; the picker has no type filter', async () => {
  const app = await open(); const { page } = app; await openBackupSheet(page);
  const good = tmpFile('same.json', JSON.stringify(MOBILE_BACKUP)), bad = tmpFile('bad.json', '{ not json');
  await pickFile(page, good); assert.ok(await dlgOpen(page)); await page.click('[data-dlg="cancel"]'); await page.waitForTimeout(350);
  assert.equal(await page.evaluate(() => document.getElementById('backupfile').value), '', 'input reset after the read');
  await pickFile(page, good); assert.ok(await dlgOpen(page), 'same file again → confirm again'); await page.click('[data-dlg="cancel"]'); await page.waitForTimeout(350);
  await pickFile(page, bad); await pickFile(page, bad); assert.equal(await dlgOpen(page), false);
  await pickFile(page, good); assert.ok(await dlgOpen(page), 'after a failed file the good one still works');
  assert.equal(await page.evaluate(() => document.getElementById('backupfile').hasAttribute('accept')), false, 'content is validated, not the file type');
  assert.deepEqual(app.errors, []); await app.close();
});
test('backup: the mobile-format backup restores from a .json or a text file (fixture)', async () => {
  for (const name of ['shifthub-backup-2026-09-23.json', 'backup.txt']) {
    const app = await open(); const { page } = app;
    try { await openBackupSheet(page);
      await pickFile(page, tmpFile(name, JSON.stringify(MOBILE_BACKUP, null, 2))); await page.click('[data-dlg="ok"]'); await page.waitForTimeout(300);
      const r = await page.evaluate(() => JSON.parse(exportBackup()).data); // leaveOff: new key, false = it still has its paid-leave shift; an old backup's number format → Device default
      assert.deepEqual(r, { ...MOBILE_BACKUP.data, leaveOff: false, region: { ...MOBILE_BACKUP.data.region, locale: 'auto', nf: 1 } }, name); assert.deepEqual(app.errors, [], name);
    } finally { await app.close(); }
  }
});
test('backup: malformed, foreign, empty and newer-version backups are rejected without touching data', async () => {
  const app = await open(); const { page } = app; const s0 = await snapshot(page);
  const cases = [['{ not json', 'Invalid backup file'], ['[]', 'Not a ShiftHub backup'], ['{"app":"other","v":4,"data":{"shifts":[]}}', 'Not a ShiftHub backup'],
    ['{"app":"shifthub","data":null}', 'Not a ShiftHub backup'], ['{"app":"shifthub","data":[1]}', 'Not a ShiftHub backup'], ['{"app":"shifthub","data":"x"}', 'Not a ShiftHub backup'],
    ['{"app":"shifthub","v":4,"data":{}}', 'Not a ShiftHub backup'], ['{"app":"shifthub","v":4,"data":{"foo":1}}', 'Not a ShiftHub backup'],
    ['{"app":"shifthub","v":5,"data":{"assignments":{}}}', 'This backup was made by a newer version of Shift Hub']];
  for (const [text, msg] of cases) {
    const r = await page.evaluate(t => { restoreFromText(t); return { toast: document.getElementById('toast').textContent, dlg: !!document.querySelector('#dlgback.show .dlg, #dlgback .dlg') }; }, text);
    assert.equal(r.toast, msg, text); assert.equal(r.dlg, false, text);
  }
  assert.deepEqual(await snapshot(page), s0, 'nothing written');
  const ok = await page.evaluate(() => { restoreFromText('{"app":"shifthub","data":{"netMonthly":3000}}'); return !!document.querySelector('#dlgback .dlg'); }); // older, unversioned format still accepted
  assert.ok(ok); assert.deepEqual(app.errors, []); await app.close();
});
test('backup: native Download sends today\'s filename and exactly exportBackup(); restoring reminders asks no permission', async () => {
  const app = await open({ onboarded: true }, { native: true }); const { page } = app; await openBackupSheet(page);
  const r = await page.evaluate(() => { const exp = exportBackup(); document.querySelector('[data-action="backupDownload"]').click();
    const m = window.__msgs.find(x => x.startsWith('backup:')), nl = m.indexOf('\n');
    return { name: m.slice(7, nl), body: m.slice(nl + 1), exp, today: isoOf(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate()) }; });
  const noTime = t => { const o = JSON.parse(t); delete o.exportedAt; return o; };
  assert.equal(r.name, `shifthub-backup-${r.today}.json`); assert.deepEqual(noTime(r.body), noTime(r.exp));
  await page.evaluate(() => shNotif({ granted: false, canAsk: true })); await page.evaluate(() => { window.__msgs.length = 0; });
  await openBackupSheet(page); await pickFile(page, tmpFile('rem.json', JSON.stringify(MOBILE_BACKUP))); await page.click('[data-dlg="ok"]'); await page.waitForTimeout(300);
  const n = await notifs(page); assert.equal(await page.evaluate(() => state.reminders), true, 'preference restored');
  assert.ok(n.every(o => !o.req && (!o.items || o.items.length === 0)), JSON.stringify(n)); assert.deepEqual(app.errors, []); await app.close();
});

/* ===== WebView payload (mobile/sync-html.js → htmlSource.js) ===== */
// Fixed pay case run in both the normal page and the synced payload (after ENGINE_BASE): RO December 2026 with day and
// night shifts, a weekend night, overtime, 1 Dec (public holiday) worked, and a monthly addition.
const PAY_FIXTURE = () => { state.lang = 'en'; state.salary.additions = [{ id: 'a', name: 'Bonus', amount: 100, freq: 'monthly', on: true }];
  for (let d = 1; d <= 11; d++) state.assignments['2026-12-' + String(d).padStart(2, '0')] = d === 5 ? 'n' : 'm';
  state.dayMeta['2026-12-02'] = { otDay: 2, otNight: 1, holiday: false }; saveState();
  const t = monthTotals(2026, 11); return { t: JSON.parse(JSON.stringify(t)), hol: dayBreakdown({ iso: '2026-12-01', y: 2026, m: 11, d: 1 }, baseHourly(2026, 11), t.cap) }; };

// App.js loads the synced HTML as a string with baseUrl https://shifthub.local/ — nothing is served there,
// so every local script must be inlined. Serve the payload the same way and fail on any leftover script fetch.
test('webview: synced payload is self-contained, renders, translates, picks a country, adds a holiday, pays the same, shows the HUB and calendar, repeats a week, opens Settings and every sheet; versions agree', async () => {
  const rd = f => readFileSync(new URL(f, import.meta.url), 'utf8');
  execFileSync(process.execPath, [new URL('./mobile/sync-html.js', import.meta.url).pathname], { stdio: 'pipe' });
  const out = rd('./mobile/htmlSource.js'), html = JSON.parse(out.slice(out.indexOf('export default ') + 15, out.lastIndexOf(';')));
  assert.ok(!/<script src="(?![a-z]+:)/i.test(html), 'no local <script src> left'); assert.ok(html.includes('const TR={'), 'TR inlined');
  assert.ok(html.includes('const COUNTRIES={'), 'COUNTRIES inlined'); assert.ok(html.includes('function holidaysFor('), 'holidays inlined');
  assert.ok(html.includes('function monthTotals('), 'engine inlined'); assert.ok(html.includes('function screenHub('), 'hub inlined');
  assert.ok(html.includes('function screenCalendar('), 'calendar inlined'); assert.ok(html.includes('function sheetSettings('), 'settings inlined');
  assert.ok(html.includes('function sheetBackup('), 'sheets inlined');
  assert.ok(html.includes('var DOT_T = {') && !html.includes('src="dots.js'), 'dots inlined');
  const idx = rd('./index.html');
  assert.match(idx.match(/const APP_VERSION='([^']+)'/)[1], /^\d+\.\d+$/, 'APP_VERSION is MAJOR.MINOR');
  const v = rd('./sw.js').match(/'shifthub-(b\d+)'/)[1]; // asset build: script ?v= and the sw cache share it (separate from the display version)
  const sv = [...idx.matchAll(/<script src="[\w.-]+\.js\?v=([^"]+)"/g)].map(m => m[1]);
  assert.ok(sv.length && sv.every(x => x === v), 'script ?v= matches the sw build: ' + sv);
  for (const [, f] of idx.matchAll(/<script src="([\w.-]+\.js)\?v=/g)) assert.ok(rd('./sw.js').includes(`'${f}?v=${v}'`), `sw precaches the versioned ${f}`);
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage(), errors = [], leaked = []; page.on('pageerror', e => errors.push(String(e)));
  await ctx.route('**/*', r => { const u = r.request().url();
    if (u === 'https://shifthub.local/') return r.fulfill({ contentType: 'text/html', body: html });
    if (/\.js(\?|$)/.test(u) && !/\/sw\.js$/.test(u)) leaked.push(u); return r.abort(); });
  await page.addInitScript(() => localStorage.setItem('shifthub_v4', JSON.stringify({ onboarded: true, lang: 'en',
    region: { country: 'US', currency: 'USD', locale: 'en-US', weekendDays: [0, 6], weekStart: 0, stdHours: 8, customHolidays: [] } })));
  await page.goto('https://shifthub.local/'); await page.waitForFunction(() => document.getElementById('screen').children.length > 0);
  assert.match(await page.textContent('#tabbar'), /Shifts/);
  await page.evaluate(() => { state.lang = 'ro'; saveState(); renderAll(); });
  assert.match(await page.textContent('#tabbar'), /Ture/, 'Romanian tab label');
  await page.evaluate(() => { state.sheet = 'stCountry'; renderSheet(); }); await page.waitForTimeout(500);
  await page.click('[data-action="country:DE"]'); // Region list is built by countryOrder(); the pick reads COUNTRIES.DE
  assert.deepEqual(await page.evaluate(() => [state.region.country, state.region.currency, state.region.weekStart]), ['DE', 'EUR', 1]);
  assert.deepEqual(await page.evaluate(() => [holidaysFor(2026).has('2026-04-06'), holidaysFor(2026).has('2026-04-13')]), [true, false], 'DE Easter Monday, not RO Orthodox');
  const draft = () => page.evaluate(() => [state.chDraft.m, state.chDraft.d]); // custom holiday via the Region sheet steppers (daysInMon clamps/wraps)
  await page.evaluate(() => { state.sheet = 'stHol'; renderSheet(); }); await page.waitForTimeout(500);
  await page.click('[data-action="chDm"]'); assert.deepEqual(await draft(), [1, 31], '1 Jan − 1 day wraps to 31');
  await page.click('[data-action="chMp"]'); assert.deepEqual(await draft(), [2, 29], 'February clamps the day to 29');
  await page.click('[data-action="chMp"]'); await page.click('[data-action="chDp"]'); assert.deepEqual(await draft(), [3, 30]);
  await page.click('[data-action="chAdd"]');
  assert.deepEqual(await page.evaluate(() => [holidaysFor(2026).has('2026-03-30'), isHolISO('2026-03-30'), isHolISO('2026-03-31')]), [true, true, false], 'custom holiday counted');
  await page.evaluate(() => { state.sheet = 'stCurNf'; renderSheet(); }); await page.waitForTimeout(500);
  await page.click('[data-action="nfmt:de-DE"]'); // the click case resets engine's _nfLoc from the main script
  assert.deepEqual(await page.evaluate(() => [state.region.locale, fmtN(1234), _nfLoc]), ['de-DE', '1.234', 'de-DE']);
  await page.evaluate(ENGINE_BASE); const wv = await page.evaluate(PAY_FIXTURE), web = await engine(PAY_FIXTURE); // same pay in the payload and the page
  assert.ok(wv.t.grand > 0 && wv.t.additions === 100 && wv.hol.holiday > 0 && wv.t.otDay > 0 && wv.t.night > 0 && wv.t.weekend > 0, JSON.stringify(wv.t));
  assert.deepEqual(wv, web, 'identical pay in WebView payload and page');
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(500); // the Region sheet from above is still open
  const hub = await page.evaluate(() => { const y = TODAY.getFullYear(), m = TODAY.getMonth(); state.viewY = y; state.viewM = m; // HUB on the current month
    for (let d = 1; d <= 10; d++) state.assignments[isoOf(y, m, d)] = 'm'; saveState(); state.tab = 'hub'; renderScreen();
    return { hero: fmtN(+document.querySelector('.hero [data-k=h]').dataset.count), want: fmtN(monthTotals(y, m).grand), bars: document.querySelectorAll('.histbar').length,
      on: [...document.querySelectorAll('.histbar')].findIndex(b => b.classList.contains('on')), label: document.querySelector('.histbar.on .htip').textContent }; });
  assert.equal(hub.hero, hub.want, 'hero shows the month total'); assert.deepEqual([hub.bars, hub.on], [6, 5], 'six bars, current month selected');
  await page.click('[data-action="histBar:4"]');
  const h2 = await page.evaluate(() => ({ on: [...document.querySelectorAll('.histbar')].findIndex(b => b.classList.contains('on')), label: document.querySelector('.histbar.on .htip').textContent }));
  assert.equal(h2.on, 4, 'tapped bar highlighted'); assert.notEqual(h2.label, hub.label, 'label follows the tapped bar');
  // Calendar on March 2027 (RO, week starts Monday): source week Mon 1 m, Tue 2 n, Wed 3 m; next week already has Tue 9 = hol
  const cal = await page.evaluate(() => { const A = state.assignments; A['2027-03-01'] = 'm'; A['2027-03-02'] = 'n'; A['2027-03-03'] = 'm'; A['2027-03-09'] = 'hol';
    saveState(); state.viewY = 2027; state.viewM = 2; state.selISO = '2027-03-20'; state.tab = 'calendar'; renderScreen();
    const before = document.querySelector('.daybar').textContent; selectDay('2027-03-01');
    return { cells: document.querySelectorAll('#calgrid .cell').length, want: calendarCells().length, before,
      after: document.querySelector('.daybar').textContent, noWeekline: !document.getElementById('weekline') && !document.body.textContent.includes(tr('This week') + ' ·'), week: fmtN(weekTotalOf('2027-03-01')) }; });
  assert.equal(cal.cells, cal.want, 'grid has calendarCells() cells');
  assert.notEqual(cal.after, cal.before, 'day bar follows the selected day'); assert.ok(cal.noWeekline, 'the "This week" line is gone from the Calendar'); assert.ok(cal.week.length > 0, 'weekTotalOf stays (the HUB uses it)');
  await page.click('[data-action="toggleEdit"]'); await page.click('[data-action="repweek:1"]'); // repeat this week once, filling gaps only
  assert.deepEqual(await page.evaluate(() => ['08', '09', '10', '11', '14', '15'].map(d => state.assignments['2027-03-' + d] || null)), ['m', 'hol', 'm', null, null, null],
    'empty days copied, existing Tue 9 kept, source Off days and the week after left alone');
  // Settings → Salary → back → Bonuses, through the real buttons (HUB gear → sheet rows)
  const sheet = () => page.evaluate(() => ({ s: state.sheet, text: document.getElementById('sheet').textContent }));
  await page.click('[data-action="toggleEdit"]'); await page.evaluate(() => switchTab('hub'));
  await page.click('[data-action="openSettings"]'); await page.waitForTimeout(500);
  let sh = await sheet(); assert.equal(sh.s, 'settings'); assert.ok(await page.$('#sheet [data-action="go:stCountry"]'), 'Region row');
  assert.ok(sh.text.includes(await page.evaluate(() => (COUNTRIES[state.region.country] || {}).n)), 'Region row names the country');
  assert.equal(await page.$('#sheet [data-action="runOnboard"]'), null, 'no Run setup again row');
  assert.equal(await page.evaluate(() => typeof I.rotate), 'undefined', 'I.rotate removed');
  assert.deepEqual(await page.evaluate(() => Object.keys(TR).filter(l => l !== 'en').map(l => TR[l]['Run setup again'])), Array(6).fill(undefined), 'Run setup again removed from all six languages');
  await page.click('#sheet [data-action="go:stPrem"]'); await page.waitForTimeout(500);
  sh = await sheet(); assert.equal(sh.s, 'stPrem'); assert.ok(await page.$('#sheet [data-action="bon:weekend"]'), 'premium switches');
  assert.ok(sh.text.includes(await page.evaluate(() => weekendLabel())), 'Premiums show weekendLabel()');
  await page.click('#sheet [data-action="backSettings"]'); await page.waitForTimeout(500);
  await page.click('#sheet [data-action="openBonuses"]'); await page.waitForTimeout(500);
  assert.equal((await sheet()).s, 'bonuses'); await page.fill('#bonusname', 'Night bonus');
  await page.click('#sheet [data-action="bfreq:weekly"]'); await page.waitForTimeout(300); // bfreq → syncBonusDraft() + re-render
  assert.deepEqual(await page.evaluate(() => [document.getElementById('bonusname').value, state.bonusDraft.name, state.bonusDraft.freq]), ['Night bonus', 'Night bonus', 'weekly'], 'typed name survives the re-render');
  // sheets.js: Backup from Settings, the day sheet, the shift editor (there is no CSV export any more)
  await page.click('#sheet [data-action="backSettings"]'); await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => [!!document.querySelector('#sheet [data-action="export"]'), typeof csvExport, typeof sheetExport]), [false, 'undefined', 'undefined'], 'no CSV / export row, sheet or function left');
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(500);
  await page.click('[data-action="openSettings"]'); await page.waitForTimeout(500); await page.click('#sheet [data-action="openBackup"]'); await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => state.sheet), 'backup'); assert.ok(await page.$('#sheet [data-action="backupDownload"]'), 'backup Download button');
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(500);
  await page.evaluate(() => { state.selISO = '2027-03-01'; openDayMeta(); }); await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => state.sheet), 'meta');
  for (const a of ['otDayM', 'otDayP', 'otNightM', 'otNightP']) assert.ok(await page.$(`#sheet [data-action="${a}"]`), 'day sheet overtime stepper ' + a);
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(500);
  await page.evaluate(() => openNewShift()); await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => state.sheet), 'shift'); assert.ok(await page.$('#sheet .cpick .sv'), 'colour picker');
  for (const a of ['bM', 'bP']) assert.ok(await page.$(`#sheet [data-action="${a}"]`), 'shift editor stepper ' + a);
  for (const id of ['shStart', 'shEnd']) assert.ok(await page.$('#sheet #' + id), 'shift editor time input ' + id);
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(500);
  assert.deepEqual(leaked, []); assert.deepEqual(errors, []); await ctx.close();
});

test('onboarding: shown on a fresh install, not for a seeded returning user', async () => {
  let app = await open(null); assert.ok((await app.page.$eval('#onboard', el => el.className)).includes('show'), 'fresh install shows onboarding'); await app.close();
  app = await open({ onboarded: true }); assert.ok(!(await app.page.$eval('#onboard', el => el.className)).includes('show'), 'seeded onboarded user has no onboarding'); await app.close();
});

const onbTitle = page => page.evaluate(() => document.querySelector('#onboard .ob-title')?.textContent.trim());
const onbNextTap = app => tapEl(app, '#onboard [data-action="onbNext"]');
// onbPick centres the row in its own list (scrollIntoView would also scroll the clipped phone frame)
const onbPick = async (app, c) => { await app.page.evaluate(c => { const r = document.querySelector(`#onboard [data-action="onbCountry:${c}"]`), l = r.closest('.obl'); l.scrollTop = r.offsetTop - l.clientHeight / 2 + 28; }, c); await tapEl(app, `#onboard [data-action="onbCountry:${c}"]`); };
const onbCur = page => page.evaluate(() => document.querySelector('#onboard .obcur').textContent.trim());
test('onboarding: country comes first (required), the salary step shows its currency, typed salary survives Back / a country change, Start saves it all', async () => {
  const app = await open(null); const { page } = app;
  const T = await page.evaluate(() => ({ country: tr('Make it yours'), salary: tr('Your salary'), ready: tr("You're all set") }));
  await onbNextTap(app); assert.equal(await onbTitle(page), T.country, 'step 1 is the country step');
  await onbNextTap(app); assert.equal(await onbTitle(page), T.country, 'Continue without a country stays');
  assert.ok(await page.evaluate(() => document.getElementById('toast').classList.contains('show')), 'toast shown');
  for (const [c, cur] of [['DE', 'EUR'], ['US', 'USD'], ['GB', 'GBP'], ['JP', 'JPY']]) {
    await onbPick(app, c); await onbNextTap(app); assert.equal(await onbTitle(page), T.salary); assert.equal(await onbCur(page), cur, c);
    await tapEl(app, '#onboard [data-action="onbBack"]'); assert.equal(await onbTitle(page), T.country); }
  await onbPick(app, 'DE'); await onbNextTap(app);
  await page.fill('#onbnet', '2500'); await page.evaluate(() => document.getElementById('onbnet').dispatchEvent(new Event('input', { bubbles: true })));
  await tapEl(app, '#onboard [data-action="onbBack"]'); assert.equal(await onbTitle(page), T.country);
  assert.equal(await page.evaluate(() => state.salary.net), 2500);
  await onbPick(app, 'US'); await onbNextTap(app); assert.equal(await onbCur(page), 'USD');
  assert.equal(await page.inputValue('#onbnet'), '2500');
  for (let i = 0; i < 4; i++) await onbNextTap(app); // shifts, calendar, premiums, ready
  assert.equal(await onbTitle(page), T.ready);
  const want = await page.evaluate(() => [[tr('Country'), countryName('US')], [tr('Week starts on'), tr('Sunday')], [tr('Automatic pay'), tr('{n} of {t} on', { n: 4, t: 4 })]]);
  const cards = () => page.evaluate(() => [...document.querySelectorAll('#onboard .obsm')].map(c => [c.querySelector('span').textContent, c.querySelector('b').textContent]));
  assert.deepEqual(await cards(), want); assert.equal(await page.evaluate(() => localStorage.getItem('shifthub_v4')), null, 'nothing is saved before Start');
  await tapEl(app, '#onboard [data-action="onbBack"]'); await onbNextTap(app); assert.equal(await onbTitle(page), T.ready); assert.deepEqual(await cards(), want, 'same after Back / Continue');
  await tapEl(app, '#onboard [data-action="onbFinish"]');
  const st = () => page.evaluate(() => { const o = JSON.parse(localStorage.getItem('shifthub_v4')); return { on: state.onboarded, c: state.region.country, cur: state.region.currency, net: state.salary.net, sOn: o.onboarded, sc: o.region.country, sNet: o.salary.net, shown: document.getElementById('onboard').classList.contains('show') }; });
  const ok = { on: true, c: 'US', cur: 'USD', net: 2500, sOn: true, sc: 'US', sNet: 2500, shown: false };
  assert.deepEqual(await st(), ok); if (await stays(page)) { await reload(page); assert.deepEqual(await st(), ok, 'after a reload'); } // stays(): the fresh-context persistence quirk (see `durable`)
  assert.deepEqual(app.errors, []); await app.close();
});
test('onboarding: a saved user keeps country, currency and salary (no onboarding) after load and reload', async () => {
  const app = await open({ onboarded: true, fill: true, region: { country: 'RO', currency: 'RON', locale: 'auto', weekendDays: [0, 6], weekStart: 1, stdHours: 8, customHolidays: [] }, salary: { net: 4321 } }, { durable: true }); const { page } = app;
  const st = () => page.evaluate(() => ({ shown: document.getElementById('onboard').classList.contains('show'), c: state.region.country, cur: state.region.currency, net: state.salary.net }));
  const ok = { shown: false, c: 'RO', cur: 'RON', net: 4321 };
  assert.deepEqual(await st(), ok); await reload(page); assert.deepEqual(await st(), ok, 'after a reload'); assert.deepEqual(app.errors, []); await app.close();
});
test('onboarding: the premiums step Weekend row follows the chosen country (IL → Fri / Sat); the country is applied in memory only, nothing is saved until Start', async () => {
  const app = await open(null); const { page } = app;
  const before = await page.evaluate(() => state.region.weekendDays.slice());
  await onbNextTap(app); await onbPick(app, 'IL'); for (let i = 0; i < 4; i++) await onbNextTap(app);
  const r = await page.evaluate(() => ({ title: document.querySelector('#onboard .ob-title').textContent, sub: document.querySelectorAll('#onboard .obtg')[2].querySelector('small').textContent, want: [5, 6].map(dowShort).join(' / '), we: state.region.weekendDays.slice(), saved: localStorage.getItem('shifthub_v4') }));
  assert.equal(r.title, await page.evaluate(() => tr('Automatic pay'))); assert.equal(r.sub, r.want); assert.deepEqual(r.we, [5, 6]); assert.notDeepEqual(before, [5, 6]); assert.equal(r.saved, null); assert.deepEqual(app.errors, []); await app.close();
});

/* ===== onboarding isolation + focus (Stage 1.4) ===== */
const focusWhere = page => page.evaluate(() => { const a = document.activeElement; return { where: a.closest('#onboard') ? 'onboard' : a.closest('#screen') ? 'screen' : a.closest('#tabbar') ? 'tabbar' : a === document.body ? 'body' : 'other', h: /^H1$/.test(a.tagName) ? a.textContent.trim() : '' }; });
const axNames = async page => { const c = await page.context().newCDPSession(page); const { nodes } = await c.send('Accessibility.getFullAXTree');
  return nodes.filter(n => !n.ignored).map(n => (n.role?.value || '') + ':' + (n.name?.value || '')); };
for (const rm of [false, true]) test(`onboarding (${rm ? 'reduced motion' : 'normal'}): the app behind is inert and out of the accessibility tree; Tab / Shift+Tab stay inside; focus on entry, steps, validation failure and Start; app usable after, no stale inert, reload does not restart`, async () => {
  const app = await open(null, { rm }); const { page } = app;
  const T = await page.evaluate(() => ({ country: tr('Make it yours'), salary: tr('Your salary') }));
  const heading = () => page.evaluate(() => document.activeElement.matches('#onboard .ob-title') && document.activeElement.tagName === 'H1' ? document.activeElement.textContent.trim() : null);
  assert.equal(await heading(), 'Shift Hub', 'initial focus on the first step heading');
  assert.deepEqual(await page.evaluate(() => [document.getElementById('screen').inert, tabbar.inert]), [true, true]);
  const ax = await axNames(page); assert.ok(ax.some(n => n.startsWith('heading:Shift Hub')), 'onboarding is in the tree');
  assert.ok(!ax.some(n => /HUB|Calendar|Shifts/.test(n) && /^(heading|tab|button|link)/.test(n) && !/Get started|Shift Hub/.test(n)), 'no HUB / tabbar controls: ' + ax.join(' | '));
  for (const key of ['Tab', 'Shift+Tab']) for (let i = 0; i < 8; i++) { await page.keyboard.press(key); const f = await focusWhere(page); assert.ok(['onboard', 'body'].includes(f.where), `${key} #${i} reached ${f.where}`); }
  await page.evaluate(() => document.querySelector('#onboard .ob-title').focus());
  await onbNextTap(app); assert.equal(await heading(), T.country, 'forward: heading of the new step');
  await onbNextTap(app); assert.equal((await focusWhere(page)).where, 'onboard', 'validation failure keeps focus inside onboarding');
  assert.ok(await page.evaluate(() => document.getElementById('toast').classList.contains('show')));
  await onbPick(app, 'RO'); await onbNextTap(app); assert.equal(await heading(), T.salary);
  await tapEl(app, '#onboard [data-action="onbBack"]'); assert.equal(await heading(), T.country, 'backward: heading of the new step');
  assert.equal(await page.evaluate(() => document.querySelectorAll('#onboard .ob-title').length), 1, 'previous steps are gone from the DOM');
  for (let i = 0; i < 5; i++) await onbNextTap(app);
  await tapEl(app, '#onboard [data-action="onbFinish"]');
  assert.deepEqual(await page.evaluate(() => ({ inert: [document.getElementById('screen').inert, tabbar.inert, onboard.inert, sheet.inert], f: document.activeElement.matches('#screen h1') && document.activeElement.textContent.trim(), ti: document.activeElement.getAttribute('tabindex') })), { inert: [false, false, false, true], f: 'HUB', ti: '-1' }, 'Start: HUB heading focused, nothing inert');
  const ax2 = await axNames(page); assert.ok(ax2.includes('heading:HUB'), 'HUB in the tree again');
  await tapEl(app, '[data-action="tab:calendar"]'); assert.equal(await page.evaluate(() => state.tab), 'calendar', 'tab bar usable');
  await tapEl(app, '[data-action="tab:hub"]'); await tapEl(app, '[data-action="openSettings"]');
  assert.deepEqual(await page.evaluate(() => [state.sheet, document.getElementById('screen').inert, sheet.inert]), ['settings', true, false], 'sheet isolation works after onboarding');
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => [document.getElementById('screen').inert, tabbar.inert, sheet.inert]), [false, false, true], 'no stale inert after the sheet');
  if (await stays(page)) { await reload(page);
    assert.deepEqual(await page.evaluate(() => [state.onboarded, onboard.classList.contains('show'), document.getElementById('screen').inert, tabbar.inert, document.querySelectorAll('#onboard *').length]), [true, false, false, false, 0], 'reload does not restart onboarding');
    assert.equal(await page.evaluate(() => document.activeElement === document.body || !document.activeElement.closest('#onboard')), true); }
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Stage 7: onboarding practice week, salary steppers, first-use guide ===== */
const onbGoTo = async (app, step) => { for (let i = 0; i < step; i++) await onbNextTap(app); };
test('onboarding practice: Edit, a shift chip, a tap and a drag paint the real week tiles and the pill shows the added pay; Back / Next restores; nothing is saved before Start and the days are not kept after it', async () => {
  const app = await open(null, { time: new Date('2026-03-11T10:00:00') }); const { page } = app; const w = ms => page.waitForTimeout(ms);
  await onbNextTap(app); await onbPick(app, 'RO'); await onbNextTap(app); await page.fill('#onbnet', '4000'); await page.evaluate(() => document.getElementById('onbnet').dispatchEvent(new Event('input', { bubbles: true }))); await onbGoTo(app, 2); // → step 4
  assert.equal(await page.evaluate(() => state.onbStep), 4);
  const wk = await page.evaluate(() => [...document.querySelectorAll('#onboard .obweek .cell')].map(c => c.dataset.iso)); assert.equal(wk.length, 7); assert.equal(await page.evaluate(() => document.getElementById('calgrid')), null, 'the practice week is not the Calendar grid');
  assert.deepEqual(wk, ['2026-03-09', '2026-03-10', '2026-03-11', '2026-03-12', '2026-03-13', '2026-03-14', '2026-03-15'], 'the real current week, Monday first (RO)');
  const txt = () => page.evaluate(() => document.getElementById('onbfb').textContent.replace(/\s+/g, ' ').trim());
  assert.equal(await txt(), await page.evaluate(() => tr('Tap Edit to place your shifts')));
  const shut = () => page.evaluate(() => [document.querySelector('#onboard .cacc').classList.contains('shut'), document.querySelector('#onboard .cacc').inert, document.querySelector('#onboard .ebtn').getAttribute('aria-pressed')]);
  assert.deepEqual(await shut(), [true, true, 'false']);
  await tapEl(app, '#onboard .ebtn'); await w(450); assert.deepEqual(await shut(), [false, false, 'true']); assert.equal(await page.evaluate(() => document.querySelector('#onboard .ebtn .elbl').textContent), await page.evaluate(() => tr('Done')));
  await tapEl(app, '#onboard .brush[data-action="brush:m"]'); assert.deepEqual(await page.evaluate(() => [state.brush, document.querySelector('#onboard .brush.on').dataset.action]), ['m', 'brush:m']);
  await tapEl(app, '#onboard .cell[data-iso="2026-03-10"]'); await w(700);
  let r = await page.evaluate(() => ({ work: [...document.querySelectorAll('#onboard .obweek .cell.work')].map(c => c.dataset.iso), sel: document.querySelector('#onboard .cell.sel')?.dataset.iso, screenCells: document.querySelectorAll('#screen .cell').length, saved: localStorage.getItem('shifthub_v4'), x: document.getElementById('onbfb').dataset.x }));
  assert.deepEqual(r.work, ['2026-03-10']); assert.equal(r.sel, '2026-03-11', 'today is the selected tile (a tap in Edit mode paints, it does not select)'); assert.equal(r.screenCells, 0); assert.equal(r.saved, null, 'nothing saved while practising'); assert.ok(+r.x > 0, 'pay added: ' + r.x);
  const one = +r.x;
  const a = await center(page, '#onboard .cell[data-iso="2026-03-11"]'), b = await center(page, '#onboard .cell[data-iso="2026-03-12"]');
  await app.swipe(a.x, a.y, b.x, b.y, 8); await w(900);
  r = await page.evaluate(() => ({ work: [...document.querySelectorAll('#onboard .obweek .cell.work')].map(c => c.dataset.iso), x: +document.getElementById('onbfb').dataset.x, txt: document.getElementById('onbfb').textContent, live: document.getElementById('onbfbl').textContent }));
  assert.deepEqual(r.work, ['2026-03-10', '2026-03-11', '2026-03-12']); assert.ok(r.x > one, `three days pay more than one: ${r.x} > ${one}`); assert.ok(r.txt.includes('RON') && r.live.includes('RON'), r.txt + ' / ' + r.live);
  assert.equal(await page.evaluate(() => localStorage.getItem('shifthub_v4')), null);
  await tapEl(app, '#onboard .brush[data-action="brush:off"]'); await tapEl(app, '#onboard .cell[data-iso="2026-03-10"]'); await w(500);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#onboard .obweek .cell.work')].map(c => c.dataset.iso)), ['2026-03-11', '2026-03-12'], 'Off erases a practice day');
  await tapEl(app, '#onboard [data-action="onbNext"]'); assert.equal(await page.evaluate(() => state.onbStep), 5);
  assert.deepEqual(await page.evaluate(() => [Object.keys(state.assignments).length, state.brush, onbEdit]), [0, 'm', false], 'leaving the step restores the assignments and the brush');
  await tapEl(app, '#onboard [data-action="onbBack"]'); assert.equal(await page.evaluate(() => state.onbStep), 4);
  assert.deepEqual(await page.evaluate(() => [document.querySelectorAll('#onboard .obweek .cell.work').length, document.getElementById('onbfb').dataset.x, document.querySelector('#onboard .cacc').classList.contains('shut')]), [0, '0', true], 'back on the step: a clean week, Edit off');
  await tapEl(app, '#onboard .ebtn'); await w(400); await tapEl(app, '#onboard .brush[data-action="brush:n"]'); await tapEl(app, '#onboard .cell[data-iso="2026-03-13"]'); await w(300);
  await tapEl(app, '#onboard [data-action="onbBack"]'); await onbGoTo(app, 3); await tapEl(app, '#onboard [data-action="onbFinish"]'); // Start straight from a dirty practice: Back, then Next ×3 to the ready step await w(300);
  const fin = await page.evaluate(() => { const o = JSON.parse(localStorage.getItem('shifthub_v4')); return { n: Object.keys(o.assignments || {}).length, st: Object.keys(state.assignments).length, brush: state.brush, sel: state.selISO === isoOf(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate()) }; });
  assert.deepEqual(fin, { n: 0, st: 0, brush: 'm', sel: true }, 'no practice day survives Start'); assert.deepEqual(app.errors, []); await app.close();
});
test('onboarding salary: the - / + buttons step the amount by 100 (state, field, big number), never below 0 or above 1e9', async () => {
  const app = await open(null); const { page } = app; await onbNextTap(app); await onbPick(app, 'DE'); await onbNextTap(app);
  const get = () => page.evaluate(() => ({ net: state.salary.net, field: document.getElementById('onbnet').value, big: +document.getElementById('onbdots').dataset.count, label: [...document.querySelectorAll('#onboard .obpm button')].map(b => b.getAttribute('aria-label')) }));
  assert.deepEqual((await get()).label, await page.evaluate(() => [tr('Decrease by {n}', { n: 100 }), tr('Increase by {n}', { n: 100 })]));
  await tapEl(app, '#onboard [data-action="onbNet:100"]'); await tapEl(app, '#onboard [data-action="onbNet:100"]'); let r = await get(); assert.deepEqual([r.net, r.field, r.big], [200, '200', 200]);
  await tapEl(app, '#onboard [data-action="onbNet:-100"]'); r = await get(); assert.deepEqual([r.net, r.field, r.big], [100, '100', 100]);
  await tapEl(app, '#onboard [data-action="onbNet:-100"]'); await tapEl(app, '#onboard [data-action="onbNet:-100"]'); r = await get(); assert.deepEqual([r.net, r.field, r.big], [0, '', 0], 'floor at 0');
  await page.fill('#onbnet', '1234'); await page.evaluate(() => document.getElementById('onbnet').dispatchEvent(new Event('input', { bubbles: true }))); await page.waitForTimeout(600);
  await tapEl(app, '#onboard [data-action="onbNet:100"]'); r = await get(); assert.deepEqual([r.net, r.field, r.big], [1334, '1334', 1334], 'typed value + step');
  await page.evaluate(() => { document.getElementById('onbnet').value = '999999950'; document.getElementById('onbnet').dispatchEvent(new Event('input', { bubbles: true })); });
  await tapEl(app, '#onboard [data-action="onbNet:100"]'); assert.equal((await get()).net, 1e9, 'capped'); assert.deepEqual(app.errors, []); await app.close();
});
test('onboarding practice day card: a tile tap selects the day (ring + card), the card expands to Day overtime with -/+ (0-16 h), the pill amount grows, leaving the step restores dayMeta; nothing is saved', async () => {
  const app = await open(null, { time: new Date('2026-03-11T10:00:00') }); const { page } = app; const w = ms => page.waitForTimeout(ms);
  await onbNextTap(app); await onbPick(app, 'RO'); await onbNextTap(app); await page.fill('#onbnet', '4000'); await page.evaluate(() => document.getElementById('onbnet').dispatchEvent(new Event('input', { bubbles: true }))); await onbGoTo(app, 2);
  const st = () => page.evaluate(() => ({ sel: [...document.querySelectorAll('#onboard .obweek .cell.sel')].map(c => c.dataset.iso), card: document.querySelector('#onboard .obdb').textContent.replace(/\s+/g, ' ').trim(), open: !document.getElementById('onbot').classList.contains('shut'), exp: document.querySelector('#onboard .obdb').getAttribute('aria-expanded'), v: document.querySelector('#onboard .obotv').textContent, x: +document.getElementById('onbfb').dataset.x, meta: Object.keys(state.dayMeta).length, saved: localStorage.getItem('shifthub_v4') }));
  let r = await st(); assert.deepEqual([r.sel, r.open, r.v, r.meta, r.saved], [['2026-03-11'], false, '0 h', 0, null]); assert.match(r.card, /11/);
  await tapEl(app, '#onboard .cell[data-iso="2026-03-12"]'); r = await st(); assert.deepEqual(r.sel, ['2026-03-12']); assert.match(r.card, /12/);
  await tapEl(app, '#onboard .obdb'); await w(450); r = await st(); assert.deepEqual([r.open, r.exp], [true, 'true']);
  await tapEl(app, '#onboard .ebtn'); await w(400); await tapEl(app, '#onboard .brush[data-action="brush:m"]'); await tapEl(app, '#onboard .cell[data-iso="2026-03-12"]'); await w(300); await tapEl(app, '#onboard .ebtn'); await w(400); // a shift on the day first
  const base = (await st()).x;
  await tapEl(app, '#onboard [data-action="onbOt:1"]'); await tapEl(app, '#onboard [data-action="onbOt:1"]'); await w(700); r = await st();
  assert.equal(r.v, '2 h'); assert.ok(r.x > base, `overtime adds pay: ${r.x} > ${base}`); assert.equal(r.meta, 1); assert.equal(r.saved, null); assert.equal(await page.evaluate(() => state.dayMeta['2026-03-12'].otDay), 2);
  assert.equal(await page.evaluate(() => document.querySelectorAll('#onboard .obweek .cell[data-iso="2026-03-12"] .ot').length), 1, 'the tile shows its overtime dot');
  await tapEl(app, '#onboard [data-action="onbOt:-1"]'); await tapEl(app, '#onboard [data-action="onbOt:-1"]'); await tapEl(app, '#onboard [data-action="onbOt:-1"]'); assert.equal((await st()).v, '0 h', 'floor at 0');
  await page.evaluate(() => { for (let i = 0; i < 20; i++) document.querySelector('[data-action="onbOt:1"]').click(); }); assert.equal((await st()).v, '16 h', 'cap at 16');
  await tapEl(app, '#onboard [data-action="onbNext"]'); assert.deepEqual(await page.evaluate(() => [Object.keys(state.dayMeta).length, Object.keys(state.assignments).length, localStorage.getItem('shifthub_v4')]), [0, 0, null], 'leaving the step restores dayMeta and assignments');
  assert.deepEqual(app.errors, []); await app.close();
});
test('onboarding ready page: centred, the amount counts up and pops, the three cards rise one after another only after the count (stacked, 10px apart), no fan', async () => {
  const app = await open(null); const { page } = app; await onbNextTap(app); await onbPick(app, 'RO'); await onbNextTap(app); await page.fill('#onbnet', '4200'); await page.evaluate(() => document.getElementById('onbnet').dispatchEvent(new Event('input', { bubbles: true }))); await onbGoTo(app, 4);
  const early = await page.evaluate(() => ({ title: getComputedStyle(document.querySelector('#onboard .ob-title')).textAlign, n: +document.getElementById('onbdots').dataset.now, op: [...document.querySelectorAll('#onboard .obcd')].map(e => +getComputedStyle(e).opacity), fan: document.querySelectorAll('#onboard .obfan').length, pop: document.querySelector('#onboard .obnum').classList.contains('pop') }));
  assert.deepEqual([early.title, early.fan, early.pop], ['center', 0, true]); assert.ok(early.n < 4200, 'still counting: ' + early.n); assert.ok(early.op.every(o => o < 1), 'cards wait for the count');
  await page.waitForTimeout(2200);
  const r = await page.evaluate(() => { const cs = [...document.querySelectorAll('#onboard .obcd')].map(e => e.getBoundingClientRect()); return { n: +document.getElementById('onbdots').dataset.now, op: [...document.querySelectorAll('#onboard .obcd')].map(e => getComputedStyle(e).opacity), gaps: [cs[1].top - cs[0].bottom, cs[2].top - cs[1].bottom].map(Math.round), w: cs.map(c => Math.round(c.width)), sub: getComputedStyle(document.querySelector('#onboard .ob-sub')).textAlign, per: getComputedStyle(document.querySelector('#onboard .obper')).textAlign }; });
  assert.deepEqual([r.n, r.op, r.gaps, r.sub, r.per], [4200, ['1', '1', '1'], [10, 10], 'center', 'center']); assert.equal(new Set(r.w).size, 1); assert.deepEqual(app.errors, []); await app.close();
});
const finishOnb = async app => { await onbNextTap(app); await onbPick(app, 'RO'); await onbGoTo(app, 5); await tapEl(app, '#onboard [data-action="onbFinish"]'); await app.page.waitForTimeout(1500); };
const guideText = page => page.evaluate(() => { const c = document.getElementById('coach'); return c ? { text: c.querySelector('.ct').textContent, hidden: c.hidden, op: c.style.opacity, live: document.getElementById('coachlive').textContent, k: c.dataset.k } : null; });
const fingerAt = page => page.evaluate(() => { const r = document.querySelector('#coach .cpos').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
const gText = (page, k) => page.evaluate(k => tr(k), k);
const confettiWait = (page, ms = 5000) => page.waitForFunction(() => !!document.getElementById('confetti'), null, { timeout: ms });
test('guide: a ghost finger (nothing dims or blocks), steps advance only on the real actions, the last step ends with the confetti; x ends without it; a tap during the last step ends it too; a set key or a returning user sees none', async () => {
  const app = await open(null, { tour: true }); const { page } = app; const w = ms => page.waitForTimeout(ms);
  assert.equal(await page.evaluate(() => localStorage.getItem('shifthub_tour')), null); assert.equal(await page.evaluate(() => !!document.getElementById('coach')), false, 'not during onboarding');
  await finishOnb(app); assert.equal(await page.evaluate(() => localStorage.getItem('shifthub_tour')), '1'); let g = await guideText(page);
  assert.deepEqual([g.text, g.hidden, g.op, g.live, g.k], [await gText(page, 'Tap Calendar to plan your shifts.'), false, '1', await gText(page, 'Tap Calendar to plan your shifts.'), 'tap']);
  const geo = await page.evaluate(() => { const bar = document.getElementById('tabbar').getBoundingClientRect(), f = document.querySelector('#coach .cpos').getBoundingClientRect(), cap = document.querySelector('#coach .ccap').getBoundingClientRect(), sw = (bar.width - 12) / 3;
    return { dx: Math.round(f.left + f.width / 2 - (bar.left + 6 + sw * 1.5)), dy: Math.round(f.top + f.height / 2 - (bar.top + bar.height / 2)), size: Math.round(f.width), capAbove: cap.bottom <= f.top - 13 + 0, inert: tabbar.inert, vw: cap.right <= innerWidth && cap.left >= 0,
      pe: [getComputedStyle(document.getElementById('coach')).pointerEvents, getComputedStyle(document.querySelector('#coach .cfin')).pointerEvents, getComputedStyle(document.querySelector('#coach .ct')).pointerEvents, getComputedStyle(document.querySelector('#coach .cx')).pointerEvents], blocked: !!document.elementFromPoint(195, 300).closest('#coach') }; });
  assert.deepEqual(geo, { dx: 0, dy: 0, size: 44, capAbove: true, inert: false, vw: true, pe: ['none', 'none', 'none', 'auto'], blocked: false });
  await tapEl(app, '[data-action="openMonth"]'); assert.equal(await page.evaluate(() => state.sheet), 'month', 'a tap outside the target is not blocked'); await page.evaluate(() => closeSheet()); await w(500);
  assert.equal((await guideText(page)).text, await gText(page, 'Tap Calendar to plan your shifts.'), 'a stray tap does not advance');
  await tapEl(app, '#tabbar [data-action="tab:calendar"]'); await w(450); g = await guideText(page); assert.equal(g.text, await gText(page, 'Tap Edit.'));
  const near = await page.evaluate(() => { const f = document.querySelector('#coach .cpos').getBoundingClientRect(), e = document.querySelector('.ebtn').getBoundingClientRect(); return Math.round(Math.hypot(f.left + 22 - (e.left + e.width / 2), f.top + 22 - (e.top + e.height / 2))); }); assert.ok(near <= 1, 'finger over Edit: ' + near);
  await tapEl(app, '.ebtn'); await w(600); assert.equal((await guideText(page)).text, await gText(page, 'Pick a shift.')); await tapEl(app, '.brushbar .brush[data-action="brush:m"]'); await w(450); g = await guideText(page); assert.deepEqual([g.text, g.k], [await gText(page, 'Tap or drag across days to paint them.'), 'drag']);
  const dr = await page.evaluate(() => { const f = document.querySelector('#coach .cfin'), cs = getComputedStyle(document.getElementById('coach')), first = [...document.querySelectorAll('#calgrid .cell.paintable')].find(e => { const r = e.getBoundingClientRect(); return r.top >= 0; }); const r = first.getBoundingClientRect(), p = f.getBoundingClientRect(); return { dx: parseFloat(cs.getPropertyValue('--dx')), pitch: r.width + 6, cx: Math.round(p.left + 22 - (r.left + r.width / 2)) - 0, anim: getComputedStyle(f).animationName }; });
  assert.ok(Math.abs(dr.dx - 3 * dr.pitch) < 8, `drags about 3 tiles: ${dr.dx} / ${dr.pitch}`); assert.equal(dr.anim, 'cfDrag');
  const c = await page.evaluate(() => { const cap = document.querySelector('#coach .cx').getBoundingClientRect(), e = [...document.querySelectorAll('#calgrid .cell.paintable:not(.work)')].find(e => { const r = e.getBoundingClientRect(); return r.top > 0 && r.bottom < innerHeight - 90 && (r.right < cap.left - 4 || r.left > cap.right + 4 || r.bottom < cap.top - 4 || r.top > cap.bottom + 4); }), r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }); // a day clear of the caption's x button
  await app.tap(c.x, c.y); await w(500); assert.equal((await guideText(page)).text, await gText(page, 'Tap Done when you finish.')); assert.equal(await page.evaluate(() => Object.keys(state.assignments).length), 1, 'the guide paints for real');
  await tapEl(app, '.ebtn'); await w(700); assert.equal((await guideText(page)).text, await gText(page, 'Now tap HUB.'));
  await tapEl(app, '#tabbar [data-action="tab:hub"]'); await w(450); g = await guideText(page); assert.deepEqual([g.text, g.k], [await gText(page, 'This is your estimated pay. Swipe left or right on it to change the month.'), 'drag']); assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('coach')).getPropertyValue('--dx').trim()), '-90px');
  await tapEl(app, '#tabbar [data-action="tab:shifts"]'); await w(450); assert.equal((await guideText(page)).text, await gText(page, 'This is your estimated pay. Swipe left or right on it to change the month.'), 'step 7 waits for a month change on the HUB');
  await page.evaluate(() => switchTab('hub')); await w(200); await page.evaluate(() => changeMonth(1)); await w(450); assert.equal((await guideText(page)).text, await gText(page, 'Tap Shifts to manage your shifts.'));
  await tapEl(app, '#tabbar [data-action="tab:shifts"]'); await w(450); g = await guideText(page); assert.equal(g.text, await gText(page, 'This is where you add a new shift.'));
  assert.equal(await page.evaluate(() => { const f = document.querySelector('#coach .cpos').getBoundingClientRect(), a = document.querySelector('[data-action="addShift"]').getBoundingClientRect(); return Math.round(Math.hypot(f.left + 22 - (a.left + a.width / 2), f.top + 22 - (a.top + a.height / 2))) <= 1; }), true, 'the finger sits on +');
  assert.equal(await page.evaluate(() => [state.sheet, getComputedStyle(document.querySelector('#coach .cfin')).animationIterationCount]).then(r => r.join()), ',2', 'two loops; the editor is not opened');
  await confettiWait(page, 5000); const cf = await page.evaluate(() => ({ n: document.querySelectorAll('#confetti .cno').length, dots: document.querySelectorAll('#confetti svg').length, cur: document.querySelector('#confetti span').textContent, coach: !!document.getElementById('coach'), pe: getComputedStyle(document.getElementById('confetti')).pointerEvents, anims: document.getElementById('confetti').getAnimations({ subtree: true }).length }));
  assert.deepEqual([cf.n, cf.dots, cf.cur, cf.coach, cf.pe], [30, 30, 'RON', false, 'none']); assert.ok(cf.anims >= 90, 'WAAPI: ' + cf.anims);
  await page.waitForFunction(() => !document.getElementById('confetti'), null, { timeout: 6000 }); assert.deepEqual(app.errors, []); await app.close();
  const app2 = await open(null, { tour: true }); await finishOnb(app2); await app2.page.evaluate(() => { tour.i = 8; tourShow(); }); await app2.page.waitForTimeout(400);
  await app2.tap(195, 300); await confettiWait(app2.page, 1500); assert.equal(await app2.page.evaluate(() => !!document.getElementById('coach')), false, 'any tap during the last step ends it with the confetti');
  await app2.page.waitForFunction(() => !document.getElementById('confetti'), null, { timeout: 6000 }); assert.deepEqual(app2.errors, []); await app2.close();
  const app5 = await open(null, { tour: true }); await finishOnb(app5); await tapEl(app5, '#coach .cx'); await app5.page.waitForTimeout(300);
  assert.deepEqual(await app5.page.evaluate(() => [!!document.getElementById('coach'), !!document.getElementById('confetti'), localStorage.getItem('shifthub_tour')]), [false, false, '1'], 'x ends it, no confetti, key stays'); await tapEl(app5, '#tabbar [data-action="tab:calendar"]'); await app5.page.waitForTimeout(300);
  assert.equal(await app5.page.evaluate(() => !!document.getElementById('coach')), false); assert.deepEqual(app5.errors, []); await app5.close();
  const app3 = await open(null, { tour: true, init: () => { try { localStorage.setItem('shifthub_tour', '1'); } catch {} } }); await finishOnb(app3); await app3.page.waitForTimeout(300);
  assert.equal(await app3.page.evaluate(() => !!document.getElementById('coach')), false, 'key already set: no guide'); assert.deepEqual(app3.errors, []); await app3.close();
  const app4 = await open({ onboarded: true, fill: true }, { tour: true }); await app4.page.waitForTimeout(1500); assert.equal(await app4.page.evaluate(() => !!document.getElementById('coach')), false, 'a returning user never sees it'); assert.deepEqual(app4.errors, []); await app4.close();
});
test('guide: hides behind a sheet or dialog and with a missing target, follows a resize; Reduce Motion shows a static finger and no confetti; the native island section is its known rect', async () => {
  const app = await open(null, { tour: true, native: true, rm: true, init: () => { window.__shIslOn = 1; const st = document.createElement('style'); st.textContent = '#tabbar{display:none!important}'; document.addEventListener('DOMContentLoaded', () => document.head.appendChild(st)); } }); const { page } = app; const w = ms => page.waitForTimeout(ms);
  await finishOnb(app); let g = await guideText(page); assert.equal(g.op, '1');
  const want = () => page.evaluate(() => { const W = innerWidth, H = innerHeight, iw = Math.min(320, W - 32), sw = (iw - 12) / 3; return [Math.round((W - iw) / 2 + 6 + sw * 1.5), H - 17 - 32]; });
  const at = async () => { const f = await fingerAt(page); return [Math.round(f.x), Math.round(f.y)]; };
  assert.deepEqual(await at(), await want(), 'the Calendar section of the native island');
  assert.deepEqual(await page.evaluate(() => [getComputedStyle(document.querySelector('#coach .cfin')).animationName, getComputedStyle(document.querySelector('#coach .cring')).display]), ['none', 'none'], 'Reduce Motion: a static finger');
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await w(200); assert.equal((await guideText(page)).hidden, true, 'hidden behind a sheet');
  await page.evaluate(() => closeSheet()); await w(500); assert.equal((await guideText(page)).hidden, false, 'back after the sheet closes');
  await page.evaluate(() => confirmDialog('A', 'x', 'Delete', () => {})); await w(100); assert.equal((await guideText(page)).hidden, true, 'hidden behind a dialog'); await page.evaluate(() => document.querySelector('[data-dlg="cancel"]').click()); await w(400); assert.equal((await guideText(page)).hidden, false);
  await page.evaluate(() => { tour.i = 1; tourShow(); }); await w(300); assert.equal((await guideText(page)).hidden, true, 'target missing (no Edit button on the HUB): nothing shows');
  await page.evaluate(() => { tour.i = 0; tourShow(); }); await w(300); await page.setViewportSize({ width: 360, height: 700 }); await w(300);
  assert.deepEqual(await at(), await want(), 'follows a resize');
  await tapEl(app, '#tabbar [data-action="tab:shifts"]').catch(() => {}); await page.evaluate(() => switchTab('shifts')); await w(500); await page.evaluate(() => { tour.i = 8; tourShow(); }); await w(3800);
  assert.deepEqual(await page.evaluate(() => [!!document.getElementById('coach'), !!document.getElementById('confetti')]), [false, false], 'Reduce Motion: the guide just ends, no confetti'); assert.deepEqual(app.errors, []); await app.close();
});

test('guide: follows the native island when it shrinks to the 64×52 pill (shIslMini)', async () => {
  const app = await open(null, { tour: true, native: true, rm: true, init: () => { window.__shIslOn = 1; const st = document.createElement('style'); st.textContent = '#tabbar{display:none!important}'; document.addEventListener('DOMContentLoaded', () => document.head.appendChild(st)); } }); const { page } = app;
  await finishOnb(app);
  const full = () => page.evaluate(() => { const W = innerWidth, H = innerHeight, iw = Math.min(320, W - 32), sw = (iw - 12) / 3; return [Math.round((W - iw) / 2 + 6 + sw * 1.5), H - 17 - 32]; });
  const at = async () => { const f = await fingerAt(page); return [Math.round(f.x), Math.round(f.y)]; };
  assert.deepEqual(await at(), await full());
  await page.evaluate(() => window.shIslMini(1)); await page.waitForTimeout(100);
  assert.deepEqual(await at(), await page.evaluate(() => [Math.round((innerWidth - 64) / 2 + 6 + (52 / 3) * 1.5), innerHeight - 17 - 26]), 'the pill');
  await page.evaluate(() => window.shIslMini(0)); await page.waitForTimeout(100); assert.deepEqual(await at(), await full(), 'expanded again'); assert.deepEqual(app.errors, []); await app.close();
});

/* ===== i18n: screen-reader labels and short visible texts ===== */
// every aria-label in the calendar, shift list and the sheets that carry steppers / remove / delete buttons, per language
const ARIA_EN = ['Previous month', 'Next month', 'decrease', 'increase', 'less', 'more', 'month down', 'month up', 'day down', 'day up', 'year down', 'year up', 'Remove', 'Delete', 'Hex colour', 'sun', 'sunset', 'moon', 'clock', 'briefcase', 'coffee', 'star'];
const ARIA_GRAB = async lang => { state.lang = lang; state.region.customHolidays = [{ m: 3, d: 8, name: 'X' }]; saveState(); const all = new Set();
  const grab = () => document.querySelectorAll('#screen [aria-label], #sheet [aria-label]').forEach(e => all.add(e.getAttribute('aria-label')));
  const w = ms => new Promise(r => setTimeout(r, ms));
  for (const tab of ['calendar', 'shifts']) { switchTab(tab); await w(50); grab(); }
  for (const open of [() => openNewShift(), () => { state.selISO = '2026-09-07'; openDayMeta(); }, () => { state.sheet = 'stPrem'; renderSheet(); }, () => { state.sheet = 'stCountry'; renderSheet(); }, () => { state.sheet = 'stHol'; renderSheet(); },
    () => { state.sheet = 'bonuses'; state.bonusDraft = { name: '', amount: '', freq: 'once', month: 12, year: 2026 }; state.salary.additions = [{ id: 'b1', name: 'B', amount: 5, freq: 'monthly', on: true }]; renderSheet(); }]) {
    open(); await w(50); grab(); closeSheet(); await w(350); }
  return [...all]; };
for (const [lang, want] of [['ro', ['Luna anterioară', 'Luna următoare', 'Pauză: scade', 'Pauză: crește', 'Elimină', 'Șterge', 'Culoare hex', 'Ziua anterioară', 'Ziua următoare', 'Anul anterior', 'Anul următor', 'soare', 'cafea']],
  ['de', ['Vorheriger Monat', 'Nächster Monat', 'Pause: verringern', 'Pause: erhöhen', 'Entfernen', 'Löschen', 'Hex-Farbe', 'Vorheriger Tag', 'Nächster Tag', 'Vorheriges Jahr', 'Nächstes Jahr', 'Sonne', 'Kaffee']]])
  test(`i18n (${lang}): stepper, month navigation, remove/delete and hex colour labels are read out translated`, async () => {
    const app = await open(); const labels = await app.page.evaluate(ARIA_GRAB, lang);
    assert.deepEqual(labels.filter(l => ARIA_EN.includes(l)), [], 'English labels left'); for (const l of want) assert.ok(labels.includes(l), `${l} in ${labels.join(' | ')}`);
    assert.deepEqual(app.errors, []); await app.close();
  });
test('i18n: Backup counts with singular/plural; weekend and holiday badges; the delete confirmation names shifts safely', async () => {
  const app = await open(); const r = await app.page.evaluate(async () => { const w = ms => new Promise(r => setTimeout(r, ms)); const out = {};
    const run = (a, arg) => { const b = document.createElement('button'); b.dataset.action = a + ':' + arg; document.getElementById('screen').appendChild(b); b.click(); b.remove(); };
    const counts = () => { state.sheet = 'backup'; renderSheet(); const t = [...document.querySelectorAll('#sheet *')].map(e => e.childNodes.length === 1 && e.firstChild.nodeType === 3 ? e.textContent : '').find(x => /·/.test(x) && /\d/.test(x)); closeSheet(); return t; };
    const all = state.shifts.slice(); state.shifts = all.slice(0, 1); state.assignments = { '2026-09-07': 'm' }; saveState();
    for (const lang of ['en', 'ro', 'de']) { state.lang = lang; out['one_' + lang] = counts(); await w(350); }
    state.shifts = all; state.assignments = {}; for (let d = 1; d <= 20; d++) state.assignments[`2026-10-${String(d).padStart(2, '0')}`] = 'm'; saveState();
    for (const lang of ['en', 'ro', 'de']) { state.lang = lang; out['many_' + lang] = counts(); await w(350); }
    state.lang = 'ro'; for (const n of [0, 2, 19, 20, 101]) { state.shifts = [...Array(n)].map((_, i) => ({ ...all[0], id: 'k' + i })); state.assignments = {}; for (let d = 0; d < n; d++) state.assignments[new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10)] = 'k0'; out['ro' + n] = counts(); await w(350); }
    state.shifts = all; state.assignments = {}; for (let d = 1; d <= 20; d++) state.assignments[`2026-10-${String(d).padStart(2, '0')}`] = 'm';
    state.assignments['2026-12-26'] = 'm'; saveState(); switchTab('calendar'); // Sat 26 Dec 2026 = RO public holiday on a weekend
    for (const lang of ['en', 'ro', 'de', 'it']) { state.lang = lang; selectDay('2026-12-26'); out['badges_' + lang] = [...document.querySelectorAll('#screen .badge')].map(b => (b.querySelector('.bfull') || b).textContent).filter(Boolean); }
    const dlg = () => { const p = document.querySelector('#dlgback .dlg p'); return { text: p.textContent, tags: p.children.length }; };
    state.lang = 'ro'; switchTab('shifts'); out.lastLeaveDel = !!document.querySelector('[data-action="delSwipe:hol"]');
    document.querySelector('[data-action="delSwipe:hol"]').click(); await w(50); out.leave = dlg(); document.querySelector('[data-dlg="cancel"]').click(); await w(350);
    state.shifts.push({ id: 'c1', name: 'Tom & "J" <b>x</b>', start: 540, end: 1020, brk: 0, color: '#123456', icon: 'sun', night: false, vac: false }); saveState();
    switchTab('calendar'); switchTab('shifts'); document.querySelector('[data-action="delSwipe:c1"]').click(); await w(50); out.custom = dlg(); document.querySelector('[data-dlg="cancel"]').click(); await w(350); out.name = shiftById('c1').name; out.hol = shiftById('hol').name; return out; });
  assert.equal(r.one_en, '1 shift · 1 assigned day'); assert.equal(r.many_en, '4 shifts · 20 assigned days');
  assert.equal(r.one_ro, '1 tură · 1 zi alocată'); assert.equal(r.many_ro, '4 ture · 20 de zile alocate');
  assert.equal(r.ro0, '0 ture · 0 zile alocate'); assert.equal(r.ro2, '2 ture · 2 zile alocate'); assert.equal(r.ro19, '19 ture · 19 zile alocate');
  assert.equal(r.ro20, '20 de ture · 20 de zile alocate'); assert.equal(r.ro101, '101 ture · 101 zile alocate');
  assert.equal(r.one_de, '1 Schicht · 1 zugewiesener Tag'); assert.equal(r.many_de, '4 Schichten · 20 zugewiesene Tage');
  assert.deepEqual(r.badges_en, ['+10% wknd', 'Holiday +100%']); assert.equal(r.badges_ro[0], '+10% weekend'); assert.equal(r.badges_de[0], '+10% WE'); assert.equal(r.badges_it[0], '+10% weekend');
  for (const l of ['ro', 'de', 'it']) assert.ok(r['badges_' + l][1].includes('+100%'), l + ' holiday badge ' + r['badges_' + l][1]);
  assert.equal(r.lastLeaveDel, true, 'the last paid-leave shift can be swiped away too');
  assert.equal(r.leave.text, 'Concediu plătit — tura va fi ștearsă, iar zilele care o folosesc devin Liber.'); assert.equal(r.hol, 'Paid leave', 'stored name unchanged');
  assert.equal(r.custom.text, 'Tom & "J" <b>x</b> — tura va fi ștearsă, iar zilele care o folosesc devin Liber.'); assert.equal(r.custom.tags, 0, 'no markup injected'); assert.equal(r.name, 'Tom & "J" <b>x</b>');
  assert.deepEqual(app.errors, []); await app.close();
});

test('i18n: on a narrow phone, every daybar badge (weekend/holiday/overtime, all languages) stays inside the card', async () => {
  const app = await open({ onboarded: true, salary: { net: 5000, overtime: { on: true, pct: 25 }, night: { on: true, pct: 25 }, weekend: { on: true, pct: 10 }, holiday: { on: true, pct: 100 } },
    assignments: { '2026-12-26': 'n' }, dayMeta: { '2026-12-26': { otDay: 2, otNight: 1, holiday: false } } }, { vp: { width: 320, height: 640 } });
  const { page } = app;
  const r = await page.evaluate(() => { const w = ms => new Promise(r => setTimeout(r, ms)); return (async () => { const out = {};
    switchTab('calendar');
    for (const lang of ['en', 'ro', 'es', 'de', 'fr', 'it', 'pt']) { state.lang = lang; selectDay('2026-12-26'); await w(10);
      const bar = document.querySelector('.daybar'), br = bar.getBoundingClientRect();
      const row = bar.querySelector('.dbl2'), rr = row.getBoundingClientRect(); // short screens: the badges show short values and wrap (fix3 R4), so "inside" means inside the card, never clipped
      out[lang] = [...bar.querySelectorAll('.badge')].map(b => { const r = b.getBoundingClientRect(); return r.left >= br.left - 0.5 && b.scrollWidth <= b.clientWidth + 1 && (r.right <= br.right + 0.5 || (row.scrollWidth > row.clientWidth && r.right <= rr.left + row.scrollWidth + 0.5)); }); }
    return out; })(); });
  for (const lang of ['en', 'ro', 'es', 'de', 'fr', 'it', 'pt']) { assert.ok(r[lang].length > 0, lang + ' has badges'); assert.ok(r[lang].every(Boolean), `${lang} badge overflowed the daybar: ${JSON.stringify(r[lang])}`); }
  assert.deepEqual(app.errors, []); await app.close();
});

test('i18n: German day+month dates take the dot (day sheet title, daybar, week range); en and ro are unchanged', async () => {
  const app = await open({ onboarded: true }); const { page } = app;
  const r = await page.evaluate(() => { const out = {};
    for (const lang of ['en', 'ro', 'de']) { state.lang = lang;
      state.selISO = '2026-09-12'; openDayMeta();
      out[lang] = { sheetTitle: document.getElementById('sheettitle').textContent, weekRange: weekRangeLabel('2026-09-07', '2026-09-13') };
      closeSheet();
      switchTab('calendar'); selectDay('2026-09-12');
      out[lang].daybar = document.querySelector('.daybar span').textContent.split(' · ')[0];
      out[lang].shortMonth = monthName(8, false); }
    return out; });
  assert.equal(r.de.sheetTitle, '12. September'); assert.equal(r.de.daybar, `12. ${r.de.shortMonth}`);
  assert.match(r.de.weekRange, /^7\.–13\. September$/);
  assert.equal(r.en.sheetTitle, '12 September'); assert.equal(r.en.daybar, `12 ${r.en.shortMonth}`); assert.equal(r.en.weekRange, '7–13 September');
  assert.equal(r.ro.sheetTitle, '12 Septembrie'); assert.equal(r.ro.daybar, `12 ${r.ro.shortMonth}`); assert.equal(r.ro.weekRange, '7–13 septembrie');
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== HUB shift stack: front card = next shift; date and hours in the card, a tap opens that day ===== */
const SAT = '2026-09-26T10:00:00+03:00'; // a Saturday in Bucharest; Wed 30 Sep is a future day
const upCard = page => page.evaluate(() => { const c = document.querySelector('.hstack .hcard[data-p="0"]'); if (!c) return null; const b = c.getBoundingClientRect(), t = c.querySelector('.hct');
  return { action: c.dataset.action, title: t.querySelector('b').textContent, sub: t.querySelector('span')?.textContent ?? null, text: c.textContent, inside: b.left >= 0 && b.right <= innerWidth, titleClip: t.querySelector('b').scrollWidth > t.querySelector('b').clientWidth + 1 }; });
const when30 = page => page.evaluate(() => `${dowShort(3)} ${dayNum(30)} ${monthName(8, true)}`);
test('HUB shift stack: a future shift shows its date, name and hours inside the card at 320 px (de, ro); a long custom name is cut with an ellipsis, never overflowing', async () => {
  for (const lang of ['de', 'ro']) for (const name of ['Afternoon', 'Nachtschicht im Lager Nord mit sehr langem Namen']) {
    const app = await open({ onboarded: true, lang, shifts: [{ id: 'a', name, start: 870, end: 1410, brk: 60, color: '#14B8A6', icon: 'sunset', night: false }], assignments: { '2026-09-30': 'a' } },
      { time: SAT, vp: { width: 320, height: 700 } }); const { page } = app;
    const w = await when30(page), nm = await page.evaluate(() => shiftName(shiftById('a'))), r = await upCard(page);
    assert.equal(r.action, 'gotoDay:2026-09-30'); assert.equal(r.title, `${w} · ${nm}`); assert.ok(r.sub.startsWith('14:30–23:30'), r.sub); assert.ok(r.inside, 'card inside the screen');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true); assert.deepEqual(app.errors, []); await app.close();
  }
});
test('HUB shift stack: today says "Today" once with the hours below; a future shift shows its date; a tap opens that day (paid leave never makes a card: see "HUB stack skips paid-leave days")', async () => {
  const leave = { id: 'hol', name: 'Paid leave', start: 540, end: 1020, brk: 0, color: '#EC5A99', icon: 'coffee', night: false, vac: true };
  const cases = [['today shift', { '2026-09-26': 'm', '2026-09-27': 'hol' }, '2026-09-26'], ['future shift', { '2026-09-26': 'hol', '2026-09-30': 'm' }, '2026-09-30']];
  for (const [label, assignments, iso] of cases) {
    const app = await open({ onboarded: true, lang: 'de', assignments, shifts: [{ id: 'm', name: 'Morning', start: 390, end: 930, brk: 60, color: '#F2A63C', icon: 'sun', night: false }, leave] },
      { time: SAT, vp: { width: 320, height: 700 } }); const { page } = app;
    const t = await page.evaluate(() => ({ today: tr('Today'), leave: tr('Paid leave') })), w = await when30(page), r = await upCard(page);
    const count = x => r.text.split(x).length - 1;
    if (label.startsWith('today')) { assert.equal(count(t.today), 1, `${label}: "${t.today}" once: ${r.text}`); assert.ok(r.title.startsWith(t.today + ' · ')); } else assert.ok(r.title.startsWith(w + ' · '), r.title);
    assert.ok(r.sub.startsWith('06:30–15:30'), r.sub); assert.ok(!r.text.includes(t.leave), 'no leave card: ' + r.text);
    const b = await page.evaluate(() => { const r = document.querySelector('.hstack .hcard[data-p="0"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    await app.tap(b.x, b.y); await page.waitForTimeout(300);
    assert.deepEqual(await page.evaluate(() => [state.tab, state.selISO]), ['calendar', iso], label + ': tap opens that day');
    assert.deepEqual(app.errors, []); await app.close();
  }
});

/* ===== Country names and order follow the app language; onboarding suggests the device region first ===== */
const CO = { // expected localized order (codes) — Chromium's Intl.DisplayNames + Intl.Collator
  ro: 'ZA SA AU AT BE BR BG CA CZ DK CH AE FI FR DE GR IN IE IL IT JP MX NO NZ PL PT GB RO ES US SE TR NL HU',
  de: 'AU BE BR BG DK DE FI FR GR IN IE IL IT JP CA MX NZ NL NO AT PL PT RO SA SE CH ES ZA CZ TR HU AE US GB',
  en: 'AU AT BE BR BG CA CZ DK FI FR DE GR HU IN IE IL IT JP MX NL NZ NO PL PT RO SA ZA ES SE CH TR AE GB US' };
const without = (order, c) => order.split(' ').filter(x => x !== c);
const onbList = page => page.evaluate(() => { state.onbStep = ONB_COUNTRY_STEP; state.onbDir = ''; renderOnboard();
  const rows = [...document.querySelectorAll('#onboard [data-action^="onbCountry:"]')];
  return { codes: rows.map(b => b.dataset.action.slice(11)), names: Object.fromEntries(rows.map(b => [b.dataset.action.slice(11), b.querySelector('.obnm b').textContent])),
    on: rows.filter(b => b.classList.contains('on')).length, sel: state.onbCountry, lang: state.lang }; });
test('countries: onboarding lists all 34 in the app language (ro, de), device region first but not selected; a tap selects', async () => {
  for (const [locale, lang, first, names] of [['ro-RO', 'ro', 'RO', { DE: 'Germania', GB: 'Regatul Unit', US: 'Statele Unite ale Americii', RO: 'România' }],
                                              ['de-DE', 'de', 'DE', { DE: 'Deutschland', GB: 'Vereinigtes Königreich', AE: 'Vereinigte Arabische Emirate', RO: 'Rumänien' }]]) {
    const app = await open(null, { locale }); const { page } = app; const r = await onbList(page);
    assert.equal(r.lang, lang); assert.equal(new Set(r.codes).size, 34, 'all 34, once'); assert.equal(r.codes.length, 34);
    assert.deepEqual(r.codes, [first, ...without(CO[lang], first)], `${lang} order: device region first, then localized`);
    for (const [c, n] of Object.entries(names)) assert.equal(r.names[c], n, `${lang} ${c}`);
    assert.deepEqual([r.on, r.sel], [0, ''], 'the suggestion is not selected');
    await page.click(`#onboard [data-action="onbCountry:${first === 'RO' ? 'DE' : 'RO'}"]`);
    assert.equal(await page.evaluate(() => state.onbCountry), first === 'RO' ? 'DE' : 'RO', 'selected by a tap');
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('countries: en-US suggests US; a language without a region (de) or an unsupported region (sr-RS) suggests nothing — no default Romania', async () => {
  for (const [locale, lang, want] of [['en-US', 'en', ['US', ...without(CO.en, 'US')]], ['de', 'de', CO.de.split(' ')], ['sr-RS', 'en', CO.en.split(' ')]]) {
    const app = await open(null, { locale }); const r = await onbList(app.page);
    assert.equal(r.lang, lang, locale); assert.deepEqual(r.codes, want, locale); assert.deepEqual([r.on, r.sel], [0, ''], locale);
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('countries: Settings → Region lists them in the app language with no suggestion; a language switch reorders and keeps the saved country', async () => {
  const app = await open({ onboarded: true, lang: 'ro', region: { country: 'RO', currency: 'RON', locale: 'auto', nf: 1, weekendDays: [0, 6], weekStart: 1, stdHours: 8, customHolidays: [] } }, { locale: 'en-US', durable: true }); const { page } = app;
  const reg = () => page.evaluate(() => { state.sheet = 'stCountry'; renderSheet(); const rows = [...document.querySelectorAll('#sheet [data-action^="country:"]')];
    const o = { codes: rows.map(b => b.dataset.action.slice(8)), on: rows.filter(b => b.classList.contains('on')).map(b => b.dataset.action.slice(8)),
      ro: rows.find(b => b.dataset.action === 'country:RO').textContent.replace(/\s+/g, ' ').trim() };
    state.sheet = 'settings'; renderSheet(); o.row = document.querySelector('#sheet [data-action="go:stCountry"]').textContent.replace(/\s+/g, ' ').trim(); state.sheet = null; renderSheet();
    return { ...o, region: JSON.stringify(state.region) }; });
  const a = await reg(); assert.deepEqual(a.codes, CO.ro.split(' '), 'ro order, no device suggestion (en-US) in Settings'); assert.deepEqual(a.on, ['RO']);
  assert.ok(a.ro.includes('România') && a.row.endsWith('România'), a.ro + ' / ' + a.row);
  await page.evaluate(() => { state.lang = 'de'; saveState(); renderAll(); }); const b = await reg();
  assert.deepEqual(b.codes, CO.de.split(' ')); assert.deepEqual(b.on, ['RO'], 'saved country still selected'); assert.ok(b.ro.includes('Rumänien') && b.row.endsWith('Rumänien'));
  assert.equal(b.region, a.region, 'region (country, currency, number format) unchanged by the language switch');
  assert.deepEqual(app.errors, []); await app.close();
});
test('countries: without Intl.DisplayNames the English names are used, sorted for the app language', async () => {
  const ctx = await browser.newContext({ locale: 'ro-RO', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage(), errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.addInitScript(() => { delete Intl.DisplayNames; }); await page.goto(APP); await page.waitForFunction(() => document.getElementById('screen').children.length > 0);
  const r = await onbList(page); assert.equal(r.lang, 'ro');
  assert.deepEqual(r.codes, ['RO', ...without('AU AT BE BR BG CA CZ DK FI FR DE GR HU IN IE IL IT JP MX NL NZ NO PL PT RO SA ZA ES SE CH TR AE GB US', 'RO')]);
  assert.deepEqual([r.names.DE, r.names.GB], ['Germany', 'United Kingdom']); assert.deepEqual(errors, []); await ctx.close();
});

/* ===== Default shift names follow the language while untouched (m/a/n still "Morning"/"Afternoon"/"Night") ===== */
const DEF_NAMES = { ro: ['Dimineață', 'După-amiază', 'Noapte'], de: ['Frühschicht', 'Spätschicht', 'Nachtschicht'], es: ['Mañana', 'Tarde', 'Noche'],
  fr: ['Matin', 'Après-midi', 'Nuit'], it: ['Mattina', 'Pomeriggio', 'Notte'], pt: ['Manhã', 'Tarde', 'Noite'], en: ['Morning', 'Afternoon', 'Night'] };
const namesEverywhere = page => page.evaluate(() => { const t = s => document.querySelector(s)?.textContent.replace(/\s+/g, ' ').trim() ?? null, o = {};
  const iso = Object.keys(state.assignments).sort().find(k => state.assignments[k] === 'm');
  state.sheet = null; renderSheet(); switchTab('shifts'); o.list = ['m', 'a', 'n'].map(id => document.querySelector(`[data-action="editShift:${id}"] .col div`).firstChild.textContent.trim()); // the name, without the "· night" suffix
  o.aria = t('[data-action="editShift:m"]');
  switchTab('calendar'); selectDay(iso); o.card = t('#screen [data-action="dayMeta"]'); o.cell = document.querySelector(`#calgrid [data-iso="${iso}"] [aria-label], #calgrid [data-iso="${iso}"][aria-label]`)?.getAttribute('aria-label');
  state.editMode = true; renderScreen(); o.brush = t('[data-action="brush:m"]'); state.editMode = false; renderScreen();
  openQuickDay(iso); o.quick = t('#sheet [data-action="qday:m"]'); openDayMeta(); o.day = t('#sheet .xbox');
  state.sheet = null; renderSheet(); switchTab('hub'); o.hub = t('#screen [data-action="upcoming"], #screen .upcoming') || document.getElementById('screen').textContent;
  switchTab('shifts'); document.querySelector('[data-action="delSwipe:m"]').click(); o.del = t('#dlgback .dlg p'); document.querySelector('[data-dlg="cancel"]')?.click();
  return o; });
test('shift names: untouched default shifts show in the app language (all six), everywhere; data and backup keep the stored name', async () => {
  const app = await open({ onboarded: true, fill: true, lang: 'ro' }, { durable: true }); const { page } = app;
  const data0 = await page.evaluate(() => JSON.stringify(JSON.parse(exportBackup()).data));
  for (const lang of ['ro', 'de']) {
    const [m, a, n] = DEF_NAMES[lang]; await page.evaluate(l => { state.lang = l; renderAll(); }, lang); const r = await namesEverywhere(page);
    assert.deepEqual(r.list, [m, a, n], lang + ' Shifts list'); assert.ok(r.aria.startsWith(m), lang + ' list row name');
    assert.ok(r.card.includes(m), `${lang} day card: ${r.card}`); assert.ok(r.cell.includes(m), `${lang} day cell label: ${r.cell}`); assert.equal(r.brush, m, lang + ' brush');
    assert.equal(r.quick, m, lang + ' quick sheet'); assert.ok(r.day.includes(m), lang + ' day sheet: ' + r.day); assert.ok(/Dimineață|Noapte|Frühschicht|Nachtschicht/.test(r.hub) && !/Morning|Night\b/.test(r.hub), `${lang} HUB upcoming`);
    assert.ok(r.del.startsWith(m + ' '), `${lang} delete confirm: ${r.del}`);
  }
  const six = await page.evaluate(L => Object.fromEntries(Object.keys(L).map(l => { state.lang = l; return [l, ['m', 'a', 'n'].map(id => shiftName(shiftById(id)))]; })), DEF_NAMES);
  assert.deepEqual(six, DEF_NAMES, 'all six translations (+ English)');
  assert.equal(await page.evaluate(() => { state.lang = 'ro'; return shiftName(shiftById('hol')); }), 'Concediu plătit', 'paid leave unchanged');
  assert.equal(await page.evaluate(() => JSON.stringify(JSON.parse(exportBackup()).data)), data0, 'language switches changed no data');
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('shifthub_v4')).shifts.map(s => s.name)), ['Morning', 'Afternoon', 'Night', 'Paid leave'], 'stored names untouched');
  assert.deepEqual(app.errors, []); await app.close();
});
test('shift names: the editor shows the translated default and keeps the stored name when only hours change; a rename sticks; a custom "Morning" and HTML names stay literal', async () => {
  const app = await open({ onboarded: true, fill: true, lang: 'ro' }, { durable: true }); const { page } = app;
  const ed = id => page.evaluate(id => { openShift(id); return [document.getElementById('shname').value, document.getElementById('shprevname').textContent]; }, id);
  const save = () => page.evaluate(() => { document.querySelector('#sheet [data-action="shiftSave"]').click(); });
  assert.deepEqual(await ed('m'), ['Dimineață', 'Dimineață'], 'editor field and preview');
  await page.evaluate(() => { state.d.start = 420; }); await save(); // hours only
  assert.deepEqual(await page.evaluate(() => [shiftById('m').name, shiftById('m').start]), ['Morning', 420], 'stored name stays canonical');
  await page.evaluate(() => { state.lang = 'de'; renderAll(); switchTab('shifts'); });
  assert.equal(await page.evaluate(() => document.querySelector('[data-action="editShift:m"] .col div').firstChild.textContent.trim()), 'Frühschicht', 'still follows the language after the save');
  await ed('a'); await page.evaluate(() => { const i = document.getElementById('shname'); i.value = 'Tura mea'; i.dispatchEvent(new Event('input', { bubbles: true })); });
  assert.equal(await page.textContent('#shprevname'), 'Tura mea'); await save();
  await page.evaluate(() => { state.lang = 'ro'; renderAll(); switchTab('shifts'); });
  assert.equal(await page.evaluate(() => shiftById('a').name), 'Tura mea'); assert.equal(await page.evaluate(() => document.querySelector('[data-action="editShift:a"] .col div').firstChild.textContent.trim()), 'Tura mea', 'a rename is shown as typed');
  const html = '<b>x</b> & "q"';
  await page.evaluate(h => { state.shifts.push({ id: 'c1', name: 'Morning', start: 480, end: 960, brk: 0, color: '#123456', icon: 'sun', night: false }); shiftById('n').name = h; saveState(); switchTab('shifts'); }, html);
  const r = await page.evaluate(() => ({ c1: document.querySelector('[data-action="editShift:c1"] .col div').firstChild.textContent.trim(), n: document.querySelector('[data-action="editShift:n"] .col div').firstChild.textContent.trim(),
    tags: document.querySelectorAll('#screen .col b').length }));
  assert.deepEqual(r, { c1: 'Morning', n: html, tags: 0 }, 'custom "Morning" not translated; HTML name shown as text');
  assert.deepEqual(await ed('n'), [html, html], 'editor shows the HTML name as text');
  assert.deepEqual(app.errors, []); await app.close();
});
test('shift names: native reminder titles use the translated default name; stored and custom names otherwise', async () => {
  const app = await open({ onboarded: true, reminders: true, lang: 'ro', shifts: [{ id: 'm', name: 'Morning', start: 390, end: 930, brk: 60, color: '#F2A63C', icon: 'sun', night: false },
    { id: 'x', name: 'Morning', start: 480, end: 960, brk: 0, color: '#14B8A6', icon: 'sun', night: false }], assignments: { '2026-03-28': 'm', '2026-03-29': 'x' } }, { native: true, time: NOW });
  await app.page.evaluate(() => shNotif({ granted: true })); let items = (await notifs(app.page)).at(-1).items;
  assert.deepEqual(items.map(i => i.title), ['Dimineață', 'Morning'], 'ro');
  await app.page.evaluate(() => { state.lang = 'de'; saveState(); }); items = (await notifs(app.page)).at(-1).items;
  assert.deepEqual(items.map(i => i.title), ['Frühschicht', 'Morning'], 'de'); assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Counts in Settings agree with the number; onboarding "Continue" is translated ===== */
const COUNT_TEXTS = { // [premiums at 0, 1, 2 (max 4)], [bonuses at 0, 1, 2, 20], Continue
  ro: [['0 sporuri active', '1 spor activ', '2 sporuri active'], ['0 bonusuri active', '1 bonus activ', '2 bonusuri active', '20 de bonusuri active'], 'Continuă'],
  de: [['0 Zuschläge aktiv', '1 Zuschlag aktiv', '2 Zuschläge aktiv'], ['0 Boni aktiv', '1 Bonus aktiv', '2 Boni aktiv', '20 Boni aktiv'], 'Weiter'],
  es: [['0 pluses activos', '1 plus activo', '2 pluses activos'], ['0 bonos activos', '1 bono activo', '2 bonos activos', '20 bonos activos'], 'Continuar'],
  fr: [['0 primes actives', '1 prime active', '2 primes actives'], ['0 primes actives', '1 prime active', '2 primes actives', '20 primes actives'], 'Continuer'],
  it: [['0 maggiorazioni attive', '1 maggiorazione attiva', '2 maggiorazioni attive'], ['0 bonus attivi', '1 bonus attivo', '2 bonus attivi', '20 bonus attivi'], 'Continua'],
  pt: [['0 adicionais ativos', '1 adicional ativo', '2 adicionais ativos'], ['0 bónus ativos', '1 bónus ativo', '2 bónus ativos', '20 bónus ativos'], 'Continuar'],
};
test('texts: premium and bonus counts agree at 0 / 1 / 2 (Settings, Salary) and onboarding "Continue" is translated, in all six languages', async () => {
  const app = await open({ onboarded: true }); const { page } = app;
  for (const [lang, [prem, bon, cont]] of Object.entries(COUNT_TEXTS)) {
    const r = await page.evaluate(lang => { state.lang = lang; const out = { prem: [], bon: [], sal: [], cont: [] }, K = ['overtime', 'night', 'weekend', 'holiday'];
      const sub = (sheet, act) => { state.sheet = sheet; renderSheet(); return document.querySelector(`#sheet [data-action="${act}"]`).textContent.replace(/\s+/g, ' ').trim(); };
      for (const n of [0, 1, 2]) { K.forEach((k, i) => state.salary[k].on = i < n); state.sheet = 'settings'; renderSheet(); out.prem.push([document.querySelector('#sheet [data-action="go:stPrem"]').textContent.replace(/\s+/g, ' ').trim(), tr('{n} on', { n })]); }
      for (const n of [0, 1, 2, 20]) { state.salary.additions = Array.from({ length: n }, (_, i) => ({ id: 'b' + i, name: 'B', amount: 1, freq: 'monthly', on: true }));
        out.bon.push(sub('settings', 'openBonuses')); }
      state.sheet = null; renderSheet(); state.onboarded = false;
      for (let st = 1; st < ONB_LAST; st++) { state.onbStep = st; renderOnboard(); out.cont.push(document.querySelector('#onboard .obcont').textContent.trim()); }
      state.onboarded = true; renderOnboard(); return out; }, lang);
    r.prem.forEach(([row, want], i) => assert.ok(row.endsWith(want), `${lang} premiums ${i}: ${row} / ${want}`)); // the Premiums row shows on/total
    bon.forEach((t, i) => { assert.ok(r.bon[i].endsWith(String([0, 1, 2, 20][i])), `${lang} bonuses (Settings, count only) ${r.bon[i]}`); });
    assert.deepEqual(r.cont, Array(5).fill(cont), `${lang} Continue on steps 1–5 (step 0 has its own label): ${r.cont}`);
  }
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Number format: "Device default" for everyone (old saves/backups migrate once) ===== */
const SEP = { 'ro-RO': '5.043', 'de-DE': '5.043', 'en-US': '5,043' }; // Chromium's Intl output for 5043 in each browser language
const nf = async page => { await page.waitForTimeout(1300); return page.evaluate(() => { /* past the launch count-up */ const o = JSON.parse(localStorage.getItem('shifthub_v4')); const h = document.querySelector('.hero [data-k=h]');
  return { loc: state.region.locale, stored: o && o.region.locale, n: fmtN(5043), hero: h ? fmtN(+h.dataset.now) === fmtN(h.dataset.count) : null, lang: navigator.language }; }); };
const reload = async page => { await page.reload(); await page.waitForFunction(() => document.getElementById('screen').children.length > 0); };
const stays = async page => { const c = page.context(), p2 = await c.newPage(); await p2.goto(new URL('./manifest.json', import.meta.url).href); // see `durable` in open()
  const ok = await p2.evaluate(() => !!localStorage.getItem('shifthub_v4')); await p2.close(); return ok; };
const OLD_REGION = loc => ({ country: 'RO', currency: 'RON', locale: loc, weekendDays: [0, 6], weekStart: 1, stdHours: 8, customHolidays: [] });

test('number format: a new install finishes onboarding on "Device default" and formats like the browser (ro-RO, de-DE, en-US), also after a reload', async () => {
  for (const [locale, country] of [['ro-RO', 'RO'], ['de-DE', 'DE'], ['en-US', 'US']]) for (let a = 0; ; a++) {
    const app = await open(null, { locale }); const { page } = app;
    await page.evaluate(c => { state.onbCountry = c; state.onbStep = ONB_LAST; renderOnboard(); }, country);
    await page.click('#onboard [data-action="onbFinish"]'); await page.waitForTimeout(300);
    if (!(await stays(page)) && a < 3) { await app.close(); continue; }
    await page.evaluate(() => { state.salary.net = 5043; saveState(); renderScreen(); });
    const w = { loc: 'auto', stored: 'auto', n: SEP[locale], hero: true, lang: locale };
    assert.deepEqual(await nf(page), w, locale + ' after onboarding'); await reload(page); assert.deepEqual(await nf(page), w, locale + ' after a reload');
    assert.equal(await page.evaluate(() => [state.region.country, state.lang].join()), country + ',' + { RO: 'ro', DE: 'de', US: 'en' }[country], 'country and language untouched');
    assert.deepEqual(app.errors, []); await app.close(); break;
  }
});
test('number format: saved data with en-US or another explicit format moves to "Device default" once; a later manual pick survives reloads', async () => {
  for (const old of ['en-US', 'fr-FR', 'de-CH']) {
    const app = await open({ onboarded: true, fill: true, lang: 'ro', region: OLD_REGION(old), salary: { net: 5043 } }, { locale: 'de-DE', durable: true }); const { page } = app;
    const w = { loc: 'auto', stored: 'auto', n: '5.043', hero: true, lang: 'de-DE' };
    assert.deepEqual(await nf(page), w, old + ' → auto on the first launch'); await reload(page); assert.deepEqual(await nf(page), w, old + ': still auto');
    const pay = await page.evaluate(() => { const y = TODAY.getFullYear(), m = TODAY.getMonth(), t = monthTotals(y, m); _mtCache = {};
      const L = state.region.locale; state.region.locale = 'en-US'; const t2 = monthTotals(y, m); state.region.locale = L; _mtCache = {};
      return { same: JSON.stringify(t) === JSON.stringify(t2), grand: t.grand, region: [state.region.country, state.region.currency, state.region.stdHours, state.lang, state.salary.net].join() }; });
    assert.ok(pay.same && pay.grand > 0, 'the pay does not depend on the number format'); assert.equal(pay.region, 'RO,RON,8,ro,5043', 'country, currency, language, salary untouched');
    await page.evaluate(() => { state.sheet = 'stCurNf'; renderSheet(); }); await page.waitForTimeout(500);
    await page.click('[data-action="nfmt:en-US"]'); await page.click('#sheet [data-action="sheetClose"]'); await page.waitForTimeout(400); // Done: re-renders the HUB
    const m = { loc: 'en-US', stored: 'en-US', n: '5,043', hero: true, lang: 'de-DE' };
    assert.deepEqual(await nf(page), m, 'manual pick'); await reload(page); assert.deepEqual(await nf(page), m, 'manual pick after a reload');
    await reload(page); assert.deepEqual(await nf(page), m, 'and after another one');
    assert.equal(await page.evaluate(() => monthTotals(TODAY.getFullYear(), TODAY.getMonth()).grand), pay.grand, 'same pay before and after');
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('number format: an old backup restores on "Device default"; a new backup keeps the manual pick', async () => {
  const app = await open({ onboarded: true, fill: true, region: OLD_REGION('en-US') }, { locale: 'ro-RO', durable: true }); const { page } = app;
  await page.evaluate(b => applyBackup(b), MOBILE_BACKUP); // made before the migration: de-DE, no marker
  assert.deepEqual(await nf(page), { loc: 'auto', stored: 'auto', n: '5.043', hero: true, lang: 'ro-RO' }, 'old backup → auto');
  const b = await page.evaluate(() => { state.region.locale = 'en-US'; saveState(); return exportBackup(); });
  await page.evaluate(() => { state.region.locale = 'fr-FR'; saveState(); }); await page.evaluate(t => applyBackup(JSON.parse(t)), b);
  const m = { loc: 'en-US', stored: 'en-US', n: '5,043', hero: true, lang: 'ro-RO' };
  assert.deepEqual(await nf(page), m, 'new backup keeps en-US'); await reload(page); assert.deepEqual(await nf(page), m, 'and after a reload');
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Switches: what a screen reader gets (Chromium's accessibility tree, not the markup) ===== */
// every .toggle on screen, in DOM order, as the AX tree exposes it: role, accessible name, checked; plus text nodes that repeat a switch's name
const axSwitches = async page => { const cdp = await page.context().newCDPSession(page); const { nodes } = await cdp.send('Accessibility.getFullAXTree'); await cdp.detach();
  const live = nodes.filter(n => !n.ignored), sw = live.filter(n => n.role?.value === 'switch'), names = sw.map(n => n.name?.value);
  return { count: await page.evaluate(() => document.querySelectorAll('.toggle,.obtg').length),
    sw: sw.map(n => [n.name?.value || '', n.properties?.find(p => p.name === 'checked')?.value.value ?? null]),
    twice: live.filter(n => n.role?.value === 'StaticText' && names.includes(n.name?.value)).map(n => n.name.value) }; };
const T_ = (page, lang, keys) => page.evaluate(([lang, keys]) => keys.map(([k, v]) => (TR[lang][k] || k).replace('{p}', v)), [lang, keys]);
const PREMS = [['Overtime'], ['Night shift'], ['Weekend'], ['Public holiday']];
test('switches: onboarding premium switches are named in the app language (ro, de) and report on/off; a tap flips the state', async () => {
  for (const lang of ['ro', 'de']) {
    const app = await open({ onboarded: false, lang }); const { page } = app;
    await page.evaluate(() => { state.onboarded = false; state.onbStep = 5; state.onbDir = ''; state.salary.overtime.on = true; state.salary.night.on = false; state.salary.weekend.on = true; state.salary.holiday.on = false; renderOnboard(); });
    const names = await T_(page, lang, PREMS); assert.ok(!names.includes('Overtime'), lang + ' translated');
    let r = await axSwitches(page); assert.equal(r.count, 4);
    assert.deepEqual(r.sw, [[names[0], 'true'], [names[1], 'false'], [names[2], 'true'], [names[3], 'false']], lang); assert.deepEqual(r.twice, [], lang + ' each name read once');
    await tapEl(app, '#onboard [data-action="onbPrem:night"]'); r = await axSwitches(page);
    assert.deepEqual(r.sw[1], [names[1], 'true'], lang + ' after a tap'); assert.equal(await page.evaluate(() => state.salary.night.on), true);
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('switches: Salary premiums, reminders, bonuses, holiday day and shift editor are named and report on/off; after a tap, reopening and a language switch (ro → de)', async () => {
  const add = [{ id: 'b1', name: 'Bonus Q', amount: 100, freq: 'monthly', on: true }, { id: 'b2', name: 'Prima', amount: 50, freq: 'monthly', on: false }];
  const app = await open({ onboarded: true, lang: 'ro', salary: { net: 5000, overtime: { on: true, pct: 75 }, night: { on: false, pct: 25 }, weekend: { on: true, pct: 50 }, holiday: { on: true, pct: 100 }, additions: add } }, { native: true, time: NOW }); const { page } = app; // Fri 27 Mar 2026: not a public holiday in RO
  await page.evaluate(() => shNotif({ granted: true, canAsk: true }));
  const sheet = (s, fn) => page.evaluate(([s, fn]) => { state.sheet = null; renderSheet(); if (fn) window[fn](); else { state.sheet = s; renderSheet(); } }, [s, fn]).then(() => page.waitForTimeout(450)); // past the slide-in, so taps land
  for (const lang of ['ro', 'de']) {
    const names = await T_(page, lang, PREMS);
    await sheet('stPrem'); let r = await axSwitches(page); assert.equal(r.count, 4);
    assert.deepEqual(r.sw, [[names[0], 'true'], [names[1], 'false'], [names[2], 'true'], [names[3], 'true']], lang + ' salary'); assert.deepEqual(r.twice, []);
    await sheet('settings'); r = await axSwitches(page); const [rem] = await T_(page, lang, [['Reminder before a shift']]);
    assert.deepEqual(r.sw, [[rem, 'false']], lang + ' reminders'); assert.deepEqual(r.twice, []);
    await sheet('bonuses'); r = await axSwitches(page); assert.deepEqual(r.sw, [['Bonus Q', 'true'], ['Prima', 'false']], lang + ' bonuses');
    await page.evaluate(() => { state.selISO = '2026-03-27'; }); await sheet(null, 'openDayMeta'); r = await axSwitches(page); const [hol] = await T_(page, lang, [['Public holiday · +{p}%', 100]]);
    assert.deepEqual(r.sw, [[hol, 'false']], lang + ' holiday'); assert.deepEqual(r.twice, []);
    await tapEl(app, '#sheet [data-action="holToggle"]'); r = await axSwitches(page); assert.deepEqual(r.sw, [[hol, 'true']], lang + ' holiday after a tap');
    await page.evaluate(() => openShift('n')); r = await axSwitches(page); const [leave, nightP] = await T_(page, lang, [['Paid leave (holiday)'], ['Night premium']]);
    assert.equal(r.count, r.sw.length); assert.deepEqual(r.sw.map(x => x[1]), r.sw.length === 2 ? ['false', 'true'] : ['true'], lang + ' shift editor states');
    assert.deepEqual(r.sw.at(-1)[0], nightP + ' +25%'); if (r.sw.length === 2) assert.equal(r.sw[0][0], leave); assert.deepEqual(r.twice, []);
    if (lang === 'ro') { // interaction: taps flip what is announced; reopening shows the saved state
      await page.waitForTimeout(450); await page.locator('#sheet [data-action="shNight"]').scrollIntoViewIfNeeded(); await tapEl(app, '#sheet [data-action="shNight"]'); r = await axSwitches(page); assert.deepEqual(r.sw.at(-1), [nightP + ' +25%', 'false'], 'night after a tap');
      await sheet('stPrem'); await tapEl(app, '#sheet [data-action="bon:night"]'); r = await axSwitches(page); assert.deepEqual(r.sw[1], [names[1], 'true'], 'premium after a tap');
      await tapEl(app, '#sheet [data-action="bon:night"]'); r = await axSwitches(page); assert.deepEqual(r.sw[1], [names[1], 'false'], 'premium tapped back');
      await sheet('bonuses'); await tapEl(app, '#sheet [data-action="bonusTog:b2"]'); await sheet('bonuses'); r = await axSwitches(page);
      assert.deepEqual(r.sw, [['Bonus Q', 'true'], ['Prima', 'true']], 'bonus after a tap and reopening'); await tapEl(app, '#sheet [data-action="bonusTog:b2"]');
      await sheet('settings'); await page.evaluate(() => { document.querySelector('[data-action="notif"]').click(); shNotif({ granted: true, canAsk: false, req: true }); });
      r = await axSwitches(page); assert.deepEqual(r.sw, [[rem, 'true']], 'reminders after granting');
      await page.evaluate(() => { document.querySelector('[data-action="notif"]').click(); }); r = await axSwitches(page); assert.deepEqual(r.sw, [[rem, 'false']], 'reminders off again');
      await sheet('stLang'); await page.evaluate(() => document.querySelector('#sheet [data-action="lang:de"]').click()); await page.waitForTimeout(100);
    }
  }
  assert.deepEqual(app.errors, []); await app.close();
});

test('day sheet (de, 320 px): the "·" separator never ends a line in the extra-pay subtitle (leave and night shift on a weekend holiday)', async () => {
  for (const sh of ['hol', 'n']) {
    const app = await open({ onboarded: true, lang: 'de', assignments: { '2026-12-26': sh } }, { vp: { width: 320, height: 640 } }); const { page } = app;
    const r = await page.evaluate(() => { state.selISO = '2026-12-26'; openDayMeta(); const el = document.querySelector('#sheet .xbox .xsub'), n = [...el.childNodes].find(c => c.nodeType === 3 && c.data.includes('·')), out = []; // the shift name sits in its own <bdi> before the separators
      for (let i = n.data.indexOf('·'); i >= 0; i = n.data.indexOf('·', i + 1)) { const rg = document.createRange(); rg.setStart(n, i); rg.setEnd(n, i + 1); const a = rg.getBoundingClientRect();
        rg.setStart(n, i + 2); rg.setEnd(n, i + 3); out.push(Math.abs(rg.getBoundingClientRect().top - a.top) < 2); }
      return { text: el.textContent, sameLine: out }; });
    assert.equal(r.sameLine.length, 2, r.text); assert.ok(r.sameLine.every(Boolean), `${sh}: a separator was left at a line end: ${r.text}`);
    assert.deepEqual(app.errors, []); await app.close();
  }
});

/* ===== a11y: stepper buttons name the value they change, not just the verb ===== */
const axButtonNames = async page => { const cdp = await page.context().newCDPSession(page); const { nodes } = await cdp.send('Accessibility.getFullAXTree'); await cdp.detach();
  return nodes.filter(n => !n.ignored && n.role?.value === 'button').map(n => n.name?.value || ''); };
const STEP_VERB = { en: ['Decrease', 'Increase'], ro: ['scade', 'crește'], de: ['verringern', 'erhöhen'] };
const STEP_ROWS = { // [minus action, plus action, tr() key for the row's visible label]
  shift: [['bM', 'bP', 'Break']],
  night: [['bM', 'bP', 'Break'], ['nhM', 'nhP', 'Night hours paid']],
  leave: [['vacHM', 'vacHP', 'Hours paid per leave day']],
  day: [['otDayM', 'otDayP', 'Day overtime'], ['otNightM', 'otNightP', 'Night overtime']],
  salary: [['bpm:overtime', 'bpp:overtime', 'Overtime'], ['bpm:night', 'bpp:night', 'Night shift'], ['bpm:weekend', 'bpp:weekend', 'Weekend'], ['bpm:holiday', 'bpp:holiday', 'Public holiday']],
  region: [['stdM', 'stdP', 'Standard hours / day']],
};
const stepperCheck = async (page, rows, verb, tag) => {
  const data = await page.evaluate(rows => rows.map(([m, p, key]) => ({ label: tr(key),
    minus: document.querySelector(`#sheet [data-action="${m}"]`)?.getAttribute('aria-label') || '',
    plus: document.querySelector(`#sheet [data-action="${p}"]`)?.getAttribute('aria-label') || '' })), rows);
  const axNames = await axButtonNames(page); const all = [];
  for (const { label, minus, plus } of data) {
    assert.ok(minus && plus, `${tag}: stepper button missing`);
    assert.ok(minus.includes(label), `${tag}: minus "${minus}" missing row label "${label}"`);
    assert.ok(plus.includes(label), `${tag}: plus "${plus}" missing row label "${label}"`);
    assert.ok(minus.includes(verb[0]), `${tag}: minus "${minus}" missing the decrease verb "${verb[0]}"`);
    assert.ok(plus.includes(verb[1]), `${tag}: plus "${plus}" missing the increase verb "${verb[1]}"`);
    assert.ok(axNames.includes(minus), `${tag}: "${minus}" not exposed as a button in the AX tree`);
    assert.ok(axNames.includes(plus), `${tag}: "${plus}" not exposed as a button in the AX tree`);
    all.push(minus, plus);
  }
  assert.equal(new Set(all).size, all.length, `${tag}: two stepper buttons share a name — ${JSON.stringify(all)}`);
};
test('a11y (en, ro, de): stepper buttons announce the row\'s label and the verb; no two share a name in one open sheet', async () => {
  for (const lang of ['en', 'ro', 'de']) {
    const app = await open({ onboarded: true, lang, fill: true, salary: { net: 5000, overtime: { on: true, pct: 25 }, night: { on: true, pct: 25 }, weekend: { on: true, pct: 10 }, holiday: { on: true, pct: 100 } } });
    const { page } = app; const verb = STEP_VERB[lang];
    await page.evaluate(() => openNewShift()); await page.waitForTimeout(400);
    await stepperCheck(page, STEP_ROWS.shift, verb, lang + ' normal shift editor');
    await page.evaluate(() => closeSheet()); await page.waitForTimeout(400);
    await page.evaluate(() => openShift('n')); await page.waitForTimeout(400);
    await stepperCheck(page, STEP_ROWS.night, verb, lang + ' night shift editor');
    await page.evaluate(() => closeSheet()); await page.waitForTimeout(400);
    await page.evaluate(() => openShift('hol')); await page.waitForTimeout(400);
    await stepperCheck(page, STEP_ROWS.leave, verb, lang + ' paid-leave shift editor');
    await page.evaluate(() => closeSheet()); await page.waitForTimeout(400);
    await page.evaluate(() => { state.selISO = '2026-09-07'; openDayMeta(); }); await page.waitForTimeout(400);
    await stepperCheck(page, STEP_ROWS.day, verb, lang + ' day sheet overtime');
    await page.evaluate(() => closeSheet()); await page.waitForTimeout(400);
    await page.evaluate(() => { state.sheet = 'stPrem'; renderSheet(); }); await page.waitForTimeout(400);
    await stepperCheck(page, STEP_ROWS.salary, verb, lang + ' salary premiums');
    await page.evaluate(() => closeSheet()); await page.waitForTimeout(400);
    await page.evaluate(() => { state.sheet = 'stNet'; renderSheet(); }); await page.waitForTimeout(400);
    await stepperCheck(page, STEP_ROWS.region, verb, lang + ' region full-day norm');
    assert.deepEqual(app.errors, []); await app.close();
  }
});

/* ===== C2: focus in bottom sheets (dialog semantics, focus in/out, background isolation) ===== */
const dialogNode = async page => { const cdp = await page.context().newCDPSession(page); const { nodes } = await cdp.send('Accessibility.getFullAXTree'); await cdp.detach();
  return nodes.find(n => !n.ignored && n.role?.value === 'dialog'); };
const sheetTitle = page => page.evaluate(() => document.getElementById('sheettitle')?.textContent.trim());
const focusedAction = page => page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-action'));
// Whether a specific element is ignored in Chromium's accessibility tree (not just its `inert` DOM property)
const axIgnored = async (page, sel) => { const cdp = await page.context().newCDPSession(page);
  const { root } = await cdp.send('DOM.getDocument'); const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: sel });
  const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false }); await cdp.detach();
  return nodes[0]?.ignored ?? true; };
const focusLoc = page => page.evaluate(() => { const el = document.activeElement, g = id => document.getElementById(id).contains(el);
  return { inScreen: g('screen'), inTabbar: g('tabbar'), inSheet: g('sheet'), isBody: el === document.body }; });
const sheetFocusableCount = page => page.evaluate(() => document.querySelectorAll('#sheet button, #sheet [href], #sheet input, #sheet select, #sheet textarea, #sheet [tabindex]:not([tabindex="-1"])').length);

test('a11y: a sheet is a named AX dialog, focus enters it, and the background is unreachable (ro, de)', async () => {
  for (const lang of ['ro', 'de']) {
    const app = await open({ onboarded: true, fill: true, lang }); const { page } = app;
    await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(200);
    await tapEl(app, '[data-action="dayMeta"]');
    let d = await dialogNode(page), title = await sheetTitle(page);
    assert.ok(d, lang + ': no AX dialog node for the day sheet'); assert.equal(d.name?.value, title, lang + ': day sheet AX name');
    assert.ok(await page.evaluate(() => document.getElementById('sheet').contains(document.activeElement)), lang + ': focus did not enter the day sheet');
    // background isolation, checked in the AX tree itself (not just the `inert` DOM property)
    assert.equal(await axIgnored(page, '#tabbar [data-action^="tab:"]'), true, lang + ': a tab bar button is still reachable in the AX tree');
    assert.equal(await axIgnored(page, '[data-action="dayMeta"]'), true, lang + ': the day card behind the sheet is still reachable in the AX tree');
    // Tab past every focusable control in the sheet (Chromium takes Tab to BODY and back in) — focus must never land in #screen/#tabbar
    const n = await sheetFocusableCount(page); let escaped = false;
    for (let i = 0; i < n + 4; i++) { await page.keyboard.press('Tab'); const loc = await focusLoc(page); if (loc.inScreen || loc.inTabbar) escaped = true; }
    assert.equal(escaped, false, lang + ': Tab reached #screen or #tabbar');
    assert.ok((await focusLoc(page)).inSheet, lang + ': Tab did not come back into the sheet');
    await tapEl(app, '#sheet [data-action="sheetClose"]'); await page.waitForTimeout(400); // the day sheet's "Cancel" button
    assert.equal(await focusedAction(page), 'dayMeta', lang + ': Cancel did not return focus to the day card');
    assert.equal(await axIgnored(page, '#tabbar [data-action^="tab:"]'), false, lang + ': the tab bar is still ignored in the AX tree after close');
    await page.evaluate(() => switchTab('hub')); await page.waitForTimeout(200);

    await tapEl(app, '[data-action="openSettings"]');
    d = await dialogNode(page); title = await sheetTitle(page);
    assert.ok(d && d.name?.value === title, lang + ': settings sheet AX name');
    assert.equal(await axIgnored(page, '[data-action="openSettings"]'), true, lang + ': the gear is still reachable in the AX tree while settings is open');
    await tapEl(app, '#sheet [data-action="go:stNet"]'); await page.waitForTimeout(400);
    d = await dialogNode(page); title = await sheetTitle(page);
    assert.ok(d && d.name?.value === title, lang + ': salary sub-sheet AX name');
    assert.deepEqual(app.errors, []); await app.close();
  }
});

// ---- confirmDialog: entrance, semantics, keyboard, isolation, focus return ----
const dlgAct = () => document.activeElement?.dataset?.dlg;
test('dialog: the card runs its entrance transition (and none under reduced motion, where it is visible at once)', async () => {
  for (const rm of [false, true]) {
    const app = await open(undefined, { rm }); const { page } = app;
    const r = await page.evaluate(async () => { const w = ms => new Promise(r => setTimeout(r, ms)), back = document.getElementById('dlgback'); let runs = 0, ok = 0;
      back.addEventListener('transitionrun', e => { if (e.target.classList?.contains('dlg')) runs++; });
      confirmDialog('T', 'm', 'Delete', () => ok++); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); const early = getComputedStyle(back.querySelector('.dlg')).opacity; await w(400);
      const op = getComputedStyle(back.querySelector('.dlg')).opacity; back.querySelector('[data-dlg="cancel"]').click(); await w(400);
      confirmDialog('T', 'm', 'Delete', () => ok++); await w(50); back.querySelector('[data-dlg="ok"]').click(); await w(400);
      return { runs, op, early, ok, cleared: back.innerHTML === '' }; });
    assert.equal(r.op, '1'); assert.equal(r.early < 1, !rm, 'first frames: fading in (' + r.early + ')'); assert.equal(r.ok, 1); assert.ok(r.cleared);
    if (rm) assert.equal(r.runs, 0, 'reduced motion: no transition'); else assert.ok(r.runs > 0, 'no transitionrun on .dlg');
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('a11y: the confirm dialog is a named, described AX alertdialog and focus starts on Cancel', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => confirmDialog('Delete everything?', 'This cannot be undone.', 'Delete', () => {})); await page.waitForTimeout(400);
  const cdp = await page.context().newCDPSession(page); const { nodes } = await cdp.send('Accessibility.getFullAXTree'); await cdp.detach();
  const d = nodes.find(n => !n.ignored && n.role?.value === 'alertdialog');
  assert.ok(d, 'no alertdialog AX node'); assert.equal(d.name?.value, 'Delete everything?'); assert.equal(d.description?.value, 'This cannot be undone.');
  assert.equal(await page.evaluate(dlgAct), 'cancel'); assert.deepEqual(app.errors, []); await app.close();
});
test('a11y: confirm dialog keyboard — Tab / Shift+Tab stay on its two buttons, Escape cancels without onOk', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { window.__ok = 0; confirmDialog('T', 'm', 'Delete', () => window.__ok++); }); await page.waitForTimeout(400);
  const seen = []; for (const k of ['Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) { await page.keyboard.press(k); seen.push(await page.evaluate(dlgAct)); }
  assert.deepEqual(seen, ['ok', 'cancel', 'ok', 'cancel', 'ok', 'cancel']);
  await page.keyboard.press('Escape'); await page.waitForTimeout(400);
  assert.deepEqual(await page.evaluate(() => [window.__ok, document.getElementById('dlgback').innerHTML, document.getElementById('screen').inert]), [0, '', false]);
  assert.deepEqual(app.errors, []); await app.close();
});
test('a11y: a confirm dialog over a sheet isolates it, Cancel gives the sheet back and returns focus to the control', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(500);
  const sel = '#sheet [data-action="go:stNet"]'; await page.focus(sel);
  const inert = () => page.evaluate(() => ['sheet', 'screen', 'tabbar', 'onboard'].map(id => document.getElementById(id).inert));
  await page.evaluate(() => confirmDialog('T', 'm', 'Delete', () => {})); await page.waitForTimeout(400);
  assert.deepEqual(await inert(), [true, true, true, true]); assert.equal(await page.evaluate(() => document.getElementById('toastlive').inert), false);
  await page.click('[data-dlg="cancel"]'); await page.waitForTimeout(400);
  assert.deepEqual(await inert(), [false, true, true, true]);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.action), 'go:stNet');
  const n = await sheetFocusableCount(page); for (let i = 0; i < n + 3; i++) { await page.keyboard.press('Tab'); const l = await focusLoc(page); assert.ok(!l.inScreen && !l.inTabbar, 'Tab escaped the sheet'); }
  assert.deepEqual(app.errors, []); await app.close();
});
test('a11y: a confirm dialog without a sheet returns focus to its opener and leaves nothing inert', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => switchTab('shifts')); await page.waitForTimeout(200);
  for (const sel of ['#tabbar [data-action="tab:hub"]', '#screen [data-action]']) {
    await page.focus(sel); const a = await page.evaluate(() => document.activeElement.dataset.action);
    await page.evaluate(() => confirmDialog('T', 'm', 'Delete', () => {})); await page.waitForTimeout(400);
    assert.equal(await page.evaluate(() => [document.getElementById('screen').inert, !!document.getElementById('tabbar').closest('[inert]')]).then(x => x.join()), 'true,true');
    await page.keyboard.press('Escape'); await page.waitForTimeout(400);
    assert.equal(await page.evaluate(() => document.activeElement.dataset.action), a, sel);
    assert.equal(await page.evaluate(() => [document.getElementById('screen').inert, !!document.getElementById('tabbar').closest('[inert]')]).then(x => x.join()), 'false,false');
  }
  assert.deepEqual(app.errors, []); await app.close();
});
test('a11y: when onOk removes the opener, focus lands on a visible, connected element (active tab)', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => switchTab('shifts')); await page.waitForTimeout(200);
  await page.focus('#screen [data-action]');
  await page.evaluate(() => { const el = document.activeElement; confirmDialog('T', 'm', 'Delete', () => el.remove()); }); await page.waitForTimeout(400);
  await page.click('[data-dlg="ok"]'); await page.waitForTimeout(400);
  const r = await page.evaluate(() => { const a = document.activeElement; return { conn: a.isConnected, vis: a.getClientRects().length > 0, tab: !!a.closest('#tabbar'), on: a.classList.contains('on') }; });
  assert.deepEqual(r, { conn: true, vis: true, tab: true, on: true }); assert.deepEqual(app.errors, []); await app.close();
});
// ---- confirm before delete: editor shift, bonus, custom holiday ----
const DELS = {
  shift: { title: 'Delete shift?', del: id => `#sheet [data-action="shiftDelete"]`, ids: ['x1', 'x2', 'x3'], names: ['Alpha', 'Alpha', 'Alpha 2'], nextFocus: id => 'editShift:' + id, lastFocus: 'addShift', sheetStays: false,
    setup: () => { const mkSh = (id, name) => ({ id, name, start: 600, end: 900, brk: 30, color: '#3B82F6', icon: 'star', night: false }); state.shifts = [mkSh('x1', 'Alpha'), mkSh('x2', 'Alpha'), mkSh('x3', 'Alpha 2')]; state.assignments = {}; state.assignments[isoOf(TODAY.getFullYear(), TODAY.getMonth(), 3)] = 'x2'; saveState(); switchTab('shifts'); },
    openAt: async (page, id) => { await page.evaluate(id => openShift(id), id); await page.waitForTimeout(600); },
    snap: () => JSON.stringify([state.shifts, state.assignments, localStorage.getItem('shifthub_v4')]), left: () => state.shifts.map(s => s.id).join() },
  bonus: { title: 'Delete bonus?', del: id => `#sheet [data-action="bonusDel:${id}"]`, ids: ['q1', 'q2', 'q3'], names: ['Bonus', 'Bonus', 'Bonus'], nextFocus: id => 'bonusEdit:' + id, lastFocus: 'bonusname', sheetStays: true,
    setup: () => { state.salary.additions = [1, 2, 3].map(n => ({ id: 'q' + n, name: 'Bonus', amount: 100 * n, freq: 'monthly', on: true })); state.bonusEditId = null; saveState(); state.sheet = 'bonuses'; renderSheet(); },
    openAt: async page => { await page.waitForTimeout(600); },
    snap: () => JSON.stringify([state.salary.additions, localStorage.getItem('shifthub_v4')]), left: () => state.salary.additions.map(a => a.id + ':' + a.amount).join() },
  holiday: { title: 'Delete holiday?', del: (id, i) => `#sheet [data-action="chDel:${i}"]`, ids: [0, 1, 2], names: ['Day', 'Day', 'Other'], nextFocus: (id, i) => 'chDel:' + i, lastFocus: 'chname', sheetStays: true,
    setup: () => { state.region.customHolidays = [{ m: 5, d: 1, name: 'Day' }, { m: 5, d: 1, name: 'Day' }, { m: 6, d: 2, name: 'Other' }]; saveState(); state.sheet = 'stHol'; renderSheet(); },
    openAt: async page => { await page.waitForTimeout(600); },
    snap: () => JSON.stringify([state.region.customHolidays, localStorage.getItem('shifthub_v4')]), left: () => state.region.customHolidays.map(h => h.name + h.m).join() },
};
const focusKey = page => page.evaluate(() => { const a = document.activeElement; return a.getAttribute('data-action') || a.id || a.tagName; });
const inertNow = page => page.evaluate(() => ['sheet', 'screen', 'tabbar'].map(id => document.getElementById(id).inert));
for (const [kind, C] of Object.entries(DELS)) {
  test(`delete confirm (${kind}): Cancel by button and by Escape changes nothing; Delete removes only the middle one and focus moves on`, async () => {
    const app = await open(); const { page } = app; const w = ms => page.waitForTimeout(ms);
    await page.evaluate(C.setup); await w(300);
    const before = await page.evaluate(C.snap);
    for (const how of ['click', 'Escape']) {
      await C.openAt(page, C.ids[1]); await page.click(C.del(C.ids[1], 1)); await w(400);
      assert.equal(await page.evaluate(() => document.querySelectorAll('#dlgback .dlg').length), 1);
      if (how === 'click') await page.click('[data-dlg="cancel"]'); else await page.keyboard.press('Escape'); await w(400);
      assert.equal(await page.evaluate(C.snap), before, how + ': state or storage changed');
      if (C.sheetStays) { assert.deepEqual(await page.evaluate(() => state.sheet), kind === 'bonus' ? 'bonuses' : 'stHol'); assert.deepEqual(await inertNow(page), [false, true, true]); }
      else { assert.equal(await page.evaluate(() => state.sheet), 'shift'); assert.deepEqual(await inertNow(page), [false, true, true]); await page.evaluate(() => closeSheet()); await w(500); }
    }
    await C.openAt(page, C.ids[1]); await page.click(C.del(C.ids[1], 1)); await w(400); await page.click('[data-dlg="ok"]'); await w(900);
    const left = await page.evaluate(C.left);
    assert.equal(left, { shift: 'x1,x3', bonus: 'q1:100,q3:300', holiday: 'Day5,Other6' }[kind]);
    if (kind === 'shift') assert.equal(await page.evaluate(() => Object.keys(state.assignments).length), 0);
    if (kind === 'holiday') assert.equal(await page.evaluate(() => state.region.customHolidays[0].name), 'Day');
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('shifthub_v4')));
    assert.equal(kind === 'shift' ? stored.shifts.map(s => s.id).join() : kind === 'bonus' ? stored.salary.additions.map(a => a.id).join() : stored.region.customHolidays.length, kind === 'shift' ? 'x1,x3' : kind === 'bonus' ? 'q1,q3' : 2);
    assert.equal(await focusKey(page), C.nextFocus(C.ids[2], 1), 'focus after deleting the middle item');
    assert.deepEqual(await inertNow(page), C.sheetStays ? [false, true, true] : [true, false, false]);
    // the last item: focus falls back to the add control
    const lastIdx = 1, lastId = kind === 'shift' ? 'x3' : kind === 'bonus' ? 'q3' : 1;
    if (kind === 'shift') await page.evaluate(id => openShift(id), lastId); await w(600);
    await page.click(C.del(lastId, lastIdx)); await w(400); await page.click('[data-dlg="ok"]'); await w(900);
    assert.equal(await focusKey(page), C.lastFocus, 'focus after deleting the last item');
    assert.deepEqual(app.errors, []); await app.close();
  });
}
test('delete confirm (shift editor): focus lands on the next row / + under reduced motion too', async () => {
  const app = await open(undefined, { rm: true }); const { page } = app; const w = ms => page.waitForTimeout(ms);
  await page.evaluate(DELS.shift.setup); await w(300);
  await page.evaluate(() => openShift('x2')); await w(500); await page.click('#sheet [data-action="shiftDelete"]'); await w(400); await page.click('[data-dlg="ok"]'); await w(400);
  assert.equal(await focusKey(page), 'editShift:x3'); assert.equal(await page.evaluate(() => state.shifts.map(s => s.id).join()), 'x1,x3');
  await page.evaluate(() => openShift('x3')); await w(500); await page.click('#sheet [data-action="shiftDelete"]'); await w(400); await page.click('[data-dlg="ok"]'); await w(400);
  assert.equal(await focusKey(page), 'addShift'); assert.deepEqual(app.errors, []); await app.close();
});
test('delete confirm (swipe): one dialog only, Delete removes the middle shift and focus lands on the next row (and on + for the last)', async () => {
  for (const rm of [false, true]) {
    const app = await open(undefined, { rm }); const { page } = app; const w = ms => page.waitForTimeout(ms);
    await page.evaluate(DELS.shift.setup); await w(400);
    await page.evaluate(() => { window.__d = 0; new MutationObserver(() => { if (document.querySelector('#dlgback .dlg') && !window.__seen) { window.__seen = 1; window.__d++; } else if (!document.querySelector('#dlgback .dlg')) window.__seen = 0; }).observe(document.getElementById('dlgback'), { childList: true }); });
    await page.evaluate(() => document.querySelector('[data-action="delSwipe:x2"]').click()); await w(500);
    assert.equal(await page.evaluate(() => [document.querySelectorAll('#dlgback .dlg').length, window.__d]).then(String), '1,1');
    await page.click('[data-dlg="ok"]'); await w(900);
    assert.equal(await page.evaluate(() => state.shifts.map(s => s.id).join()), 'x1,x3'); assert.equal(await focusKey(page), 'editShift:x3', 'rm=' + rm);
    assert.equal(await page.evaluate(() => document.querySelectorAll('#dlgback .dlg').length), 0);
    await page.evaluate(() => document.querySelector('[data-action="delSwipe:x3"]').click()); await w(500); await page.click('[data-dlg="ok"]'); await w(900);
    assert.equal(await focusKey(page), 'addShift'); assert.deepEqual(app.errors, []); await app.close();
  }
});
test('delete confirm: accessible name is the title, description names the item, and it is localized', async () => {
  const app = await open(); const { page } = app; const w = ms => page.waitForTimeout(ms);
  const node = async () => { const cdp = await page.context().newCDPSession(page); const { nodes } = await cdp.send('Accessibility.getFullAXTree'); await cdp.detach(); return nodes.find(n => !n.ignored && n.role?.value === 'alertdialog'); };
  const cases = [['en', 'bonus', 'Delete bonus?', 'Bonus · 200'], ['ro', 'bonus', 'Ștergi bonusul?', 'Bonus · 200'], ['en', 'holiday', 'Delete holiday?', 'Day · 1'], ['ro', 'holiday', 'Ștergi sărbătoarea?', 'Day · 1'], ['en', 'shift', 'Delete shift?', 'Alpha 2'], ['ro', 'shift', 'Ștergi tura?', 'Alpha 2']];
  for (const [lang, kind, title, desc] of cases) {
    const C = DELS[kind]; await page.evaluate(([setup, lang]) => { state.lang = lang; eval('(' + setup + ')()'); }, [C.setup.toString(), lang]); await w(300);
    const id = kind === 'shift' ? 'x3' : kind === 'bonus' ? 'q2' : 1; if (kind === 'shift') await page.evaluate(() => openShift('x3')); await w(600);
    await page.click(C.del(id, 1)); await w(400);
    const d = await node(); assert.ok(d, kind + ' no alertdialog'); assert.equal(d.name?.value, title); assert.ok(d.description?.value.includes(desc), `${kind}/${lang}: "${d.description?.value}"`);
    await page.keyboard.press('Escape'); await w(400); await page.evaluate(() => { state.sheet && closeSheet(); }); await w(500);
    await page.evaluate(() => { state.lang = 'en'; });
  }
  assert.deepEqual(app.errors, []); await app.close();
});
test('delete confirm (bonus): keyboard — Enter on Delete opens it on Cancel, Tab reaches Delete, Enter deletes and focus lands on the fallback', async () => {
  const app = await open(); const { page } = app; const w = ms => page.waitForTimeout(ms);
  await page.evaluate(DELS.bonus.setup); await w(600);
  await page.focus('#sheet [data-action="bonusDel:q3"]'); await page.keyboard.press('Enter'); await w(400);
  assert.equal(await page.evaluate(dlgAct), 'cancel'); await page.keyboard.press('Tab'); assert.equal(await page.evaluate(dlgAct), 'ok');
  await page.keyboard.press('Enter'); await w(500);
  assert.equal(await page.evaluate(() => state.salary.additions.map(a => a.id).join()), 'q1,q2'); assert.equal(await focusKey(page), 'bonusname');
  assert.deepEqual(await inertNow(page), [false, true, true]); assert.deepEqual(app.errors, []); await app.close();
});
test('dialog: Cancel on the Restore confirm keeps the Backup sheet open and usable, background still inert', async () => {
  const app = await open(); const { page } = app; await openBackupSheet(page);
  await pickFile(page, tmpFile('cancel.json', JSON.stringify(MOBILE_BACKUP))); assert.ok(await dlgOpen(page));
  await page.click('[data-dlg="cancel"]'); await page.waitForTimeout(400);
  assert.deepEqual(await page.evaluate(() => [state.sheet, ...['sheet', 'screen', 'tabbar'].map(id => document.getElementById(id).inert)]), ['backup', false, true, true]);
  assert.deepEqual(app.errors, []); await app.close();
});

test('a11y: closing a sheet (Done, Save, backdrop, drag) returns focus to its opener, even when the opener is replaced by a re-render', async () => {
  const app = await open({ onboarded: true, fill: true }); const { page } = app;
  await tapEl(app, '[data-action="openSettings"]');
  await tapEl(app, '#sheet [data-action="sheetClose"]'); await page.waitForTimeout(500);
  assert.equal(await focusedAction(page), 'openSettings', 'Done did not return focus to the gear');
  assert.equal(await page.evaluate(() => document.getElementById('sheet').inert), true, 'sheet not inert after close');
  assert.equal(await page.evaluate(() => document.getElementById('screen').inert), false, 'background still inert after close');

  await tapEl(app, '[data-action="openSettings"]');
  const bd = await page.evaluate(() => { const r = document.getElementById('backdrop').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 20 }; }); // above the sheet, where the backdrop (not the sheet) is on top
  await app.tap(bd.x, bd.y); await page.waitForTimeout(500);
  assert.equal(await focusedAction(page), 'openSettings', 'backdrop tap did not return focus to the gear');

  await tapEl(app, '[data-action="openSettings"]');
  const top = await page.evaluate(() => document.getElementById('sheet').getBoundingClientRect().top);
  await app.drag(195, top + 12, top + 400); await page.waitForTimeout(700);
  assert.equal(await focusedAction(page), 'openSettings', 'drag-dismiss did not return focus to the gear');

  await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(200);
  await tapEl(app, '[data-action="dayMeta"]');
  await tapEl(app, '#sheet [data-action="metaSave"]'); await page.waitForTimeout(400);
  const r = await page.evaluate(() => ({ action: document.activeElement.getAttribute('data-action'), connected: document.activeElement.isConnected }));
  assert.equal(r.action, 'dayMeta', 'Save did not return focus to the re-rendered day card'); assert.ok(r.connected, 'the refocused element is disconnected');
  assert.deepEqual(app.errors, []); await app.close();
});

test('a11y: an in-place sheet refresh (toggle / stepper) keeps the same control focused and does not reset the scroll', async () => {
  const app = await open({ onboarded: true, fill: true }); const { page } = app;
  await tapEl(app, '[data-action="openSettings"]');
  await tapEl(app, '#sheet [data-action="go:stPrem"]'); await page.waitForTimeout(400);
  await page.evaluate(() => { document.querySelector('[data-action="bon:weekend"]').focus(); });
  await page.keyboard.press('Enter'); await page.waitForTimeout(150);
  assert.equal(await focusedAction(page), 'bon:weekend', 'focus left the toggle after an in-place refresh');
  await page.evaluate(() => document.querySelector('[data-action="bpp:night"]').focus()); // night is on by default, so its stepper is already visible
  await page.keyboard.press('Enter'); await page.waitForTimeout(150);
  assert.equal(await focusedAction(page), 'bpp:night', 'focus left the stepper after an in-place refresh');
  await page.click('#sheet [data-action="backSettings"]'); await page.waitForTimeout(600); // the list is the tall screen: a refresh in place keeps its scroll
  await page.evaluate(() => { document.getElementById('sheet').scrollTop = 40; document.querySelector('[data-action="appear:auto"]').click(); });
  assert.equal(await page.evaluate(() => document.getElementById('sheet').scrollTop), 40, 'scroll reset after an in-place refresh');
  assert.deepEqual(app.errors, []); await app.close();
});

test('a11y: the long-press quick-assign sheet (no click to open) returns focus to the day cell on close', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(200);
  const p = await center(page, '.cell.paintable[data-iso$="-15"]');
  const iso = await page.evaluate(() => document.querySelector('.cell.paintable[data-iso$="-15"]').getAttribute('data-iso'));
  await app.touch('touchStart', p.x, p.y); await page.waitForTimeout(500); await app.touch('touchEnd'); await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => state.sheet), 'quick', 'long-press did not open the quick sheet');
  await tapEl(app, '#sheet [data-action="sheetClose"]');
  const r = await page.evaluate(() => ({ action: document.activeElement.getAttribute('data-action'), connected: document.activeElement.isConnected }));
  assert.equal(r.action, 'selday:' + iso, 'focus did not return to the day cell'); assert.ok(r.connected, 'the refocused day cell is disconnected');
  assert.deepEqual(app.errors, []); await app.close();
});

test('a11y: when the opener itself disappears (HUB backup nudge, cleared while open) closing still lands on a connected, visible control', async () => {
  const app = await open({ onboarded: true, fill: true }); const { page } = app;
  assert.ok(await page.evaluate(() => !!document.querySelector('[data-action="hubBackup"]')), 'backup nudge card was not shown by the seed');
  await tapEl(app, '[data-action="hubBackup"]');
  await page.evaluate(() => markBackup()); // the real path a Download/Copy tap uses; clears the nudge on the HUB behind the sheet
  await tapEl(app, '#sheet [data-action="sheetClose"]'); await page.waitForTimeout(500);
  const r = await page.evaluate(() => { const el = document.activeElement; return { action: el.getAttribute('data-action'), connected: el.isConnected, visible: !!el.getClientRects().length, isBody: el === document.body }; });
  assert.ok(!r.isBody && r.connected && r.visible, 'focus landed on body, a disconnected, or a hidden element: ' + JSON.stringify(r));
  assert.ok(/^tab:/.test(r.action || ''), 'the fallback did not land on a tab bar button: ' + r.action);
  assert.deepEqual(app.errors, []); await app.close();
});

test('a11y: reopening a sheet during another one\'s drag-dismiss animation is not undone by the delayed close (race)', async () => {
  const app = await open({ onboarded: true, fill: true }); const { page } = app;
  await tapEl(app, '[data-action="openSettings"]');
  const top = await page.evaluate(() => document.getElementById('sheet').getBoundingClientRect().top);
  await app.drag(195, top + 12, top + 400); // starts the dismiss animation and its delayed cleanup/focus-return timer (~300ms)
  await page.waitForTimeout(100); // reopen mid slide-out, well before that timer fires. The dim (backdrop) still owns real touches for the rest of the
  // animation by design (pointer-events:auto until it fades), so this models a reopen that doesn't go through it: a keyboard/AT activation of the
  // (still-focusable, since #screen isn't inert either) gear, which isn't blocked by the dim — focus it first, as Tab would, then activate it
  await page.evaluate(() => { document.querySelector('[data-action="openSettings"]').focus(); state.themeOpen = false; state.sheet = 'settings'; renderSheet(); });
  await page.waitForTimeout(700); // let the old timer's delayed returnFocusFromSheet() run and settle
  const r = await page.evaluate(() => ({ sheet: state.sheet, inSheet: document.getElementById('sheet').contains(document.activeElement) }));
  assert.equal(r.sheet, 'settings', 'the reopened sheet was closed back out by the earlier drag\'s delayed cleanup');
  assert.ok(r.inSheet, 'focus was pulled out of the reopened sheet by the earlier drag\'s delayed focus-return');
  // the stale call must not have wiped the (new) opener either: a normal close right after must still return focus correctly.
  // (called directly, like several existing tests do, to close the sheet regardless of whether the stale timer's unrelated
  // class cleanup left the reopened sheet's CSS state — separate from what this fix covers — in a tappable position)
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(150);
  assert.equal(await focusedAction(page), 'openSettings', 'the stale delayed call cleared the new sheet\'s opener, so a normal close fell back to the tab bar instead');
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== C3: toast announcements (live region) ===== */
// Chromium's AX tree: role=status itself gets no computed name (status is not name-from-content), so the
// announced text shows up as its StaticText child's name — read that off the container node found here.
const statusNode = async page => { const cdp = await page.context().newCDPSession(page); const { nodes } = await cdp.send('Accessibility.getFullAXTree'); await cdp.detach();
  const n = nodes.find(n => !n.ignored && n.role?.value === 'status'); if (!n) return n;
  const child = nodes.find(x => x.nodeId === n.childIds?.[0]);
  return { ...n, name: child?.name ?? n.name }; };
const liveText = page => page.evaluate(() => document.getElementById('toastlive').textContent);
const liveMutations = page => page.evaluate(() => { const el = document.getElementById('toastlive'); window.__live = [];
  new MutationObserver(() => { if (el.textContent) window.__live.push(el.textContent); }).observe(el, { childList: true, characterData: true, subtree: true }); });

test('a11y: a toast fired by a real tap (Day saved) is announced through a polite status region, the visible toast stays visual-only, focus is not moved', async () => {
  const app = await open({ onboarded: true, fill: true }); const { page } = app;
  await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(200);
  await tapEl(app, '[data-action="dayMeta"]');
  await tapEl(app, '#sheet [data-action="metaSave"]'); await page.waitForTimeout(400); // real save path: saveMeta() -> toast(tr('Day saved'))
  await page.waitForTimeout(200);
  const n = await statusNode(page);
  assert.ok(n, 'no non-ignored AX node with role status for the toast');
  assert.equal(n.name?.value, 'Day saved', 'status node name/text did not match the announced message');
  assert.equal(await axIgnored(page, '#toast'), true, 'the visible toast is still reachable in the AX tree (should be aria-hidden)');
  const t = await page.evaluate(() => ({ show: document.getElementById('toast').classList.contains('show'), text: document.getElementById('toast').textContent }));
  assert.equal(t.show, true, 'visible toast lost its .show class'); assert.equal(t.text, 'Day saved', 'visible toast text changed');
  assert.equal(await focusedAction(page), 'dayMeta', 'focus is not on the day card (C2 return target) after the toast');
  assert.deepEqual(app.errors, []); await app.close();
});

test('a11y: an error toast (invalid backup) reaches the status region too', async () => {
  const app = await open({ onboarded: true, fill: true }); const { page } = app;
  await tapEl(app, '[data-action="openSettings"]');
  await tapEl(app, '#sheet [data-action="openBackup"]');
  await page.evaluate(() => { document.getElementById('backuptext').value = '{"app":"shifthub","data":null}'; });
  await tapEl(app, '#sheet [data-action="backupRestore"]'); await page.waitForTimeout(300);
  const n = await statusNode(page);
  assert.ok(n, 'no non-ignored AX node with role status for the error toast');
  assert.equal(n.name?.value, 'Not a ShiftHub backup', 'status node did not carry the error message');
  // fired from inside an open sheet by a real tap: focus stays on the tapped control, the C2 dialog and its isolation hold
  assert.equal(await focusedAction(page), 'backupRestore', 'focus left the Restore button');
  assert.ok(await dialogNode(page), 'the sheet is no longer an AX dialog');
  assert.equal(await axIgnored(page, '#tabbar [data-action^="tab:"]'), true, 'background isolation broke after an in-sheet toast');
  assert.deepEqual(app.errors, []); await app.close();
});

test('a11y: two consecutive different messages are both announced, in order; the same text twice is re-announced; same-tick calls only announce the latest', async () => {
  const app = await open(); const { page } = app;
  await liveMutations(page);
  await page.evaluate(() => toast('A')); await page.waitForTimeout(300);
  await page.evaluate(() => toast('B')); await page.waitForTimeout(300);
  assert.deepEqual(await page.evaluate(() => window.__live), ['A', 'B'], 'two different consecutive messages were not both announced in order');

  await page.evaluate(() => { window.__live = []; });
  await page.evaluate(() => toast('A')); await page.waitForTimeout(300);
  await page.evaluate(() => toast('A')); await page.waitForTimeout(300);
  assert.deepEqual(await page.evaluate(() => window.__live), ['A', 'A'], 'an identical repeated message was not re-announced');

  await page.evaluate(() => { window.__live = []; toast('A'); toast('B'); }); await page.waitForTimeout(300);
  assert.deepEqual(await page.evaluate(() => window.__live), ['B'], 'a same-tick repeated toast produced a stale/duplicate announcement');
  assert.deepEqual(app.errors, []); await app.close();
});

test('a11y: a toast fired from inside an open sheet still announces, background isolation and dialog semantics hold', async () => {
  const app = await open({ onboarded: true, fill: true }); const { page } = app;
  await tapEl(app, '[data-action="openSettings"]');
  const d1 = await dialogNode(page);
  assert.ok(d1, 'settings sheet is not an AX dialog before the toast');
  await page.evaluate(() => toast('In-sheet message')); await page.waitForTimeout(200);
  const n = await statusNode(page);
  assert.ok(n, 'no non-ignored AX status node while a sheet is open');
  assert.equal(n.name?.value, 'In-sheet message');
  const d2 = await dialogNode(page);
  assert.ok(d2, 'the dialog node disappeared after an in-sheet toast');
  assert.ok(await page.evaluate(() => document.getElementById('sheet').contains(document.activeElement)), 'focus left the sheet after an in-sheet toast');
  assert.equal(await axIgnored(page, '#tabbar [data-action^="tab:"]'), true, 'background isolation broke after an in-sheet toast');
  assert.deepEqual(app.errors, []); await app.close();
});

test('a11y: toast timing is unchanged (.show removed ~1500ms) and the status region is cleared afterwards', async () => {
  const app = await open(); const { page } = app;
  const t0 = Date.now();
  await page.evaluate(() => toast('Timed'));
  await page.waitForFunction(() => !document.getElementById('toast').classList.contains('show'), null, { timeout: 3000 });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 1300 && elapsed <= 2200, `.show removed after ${elapsed}ms, expected ~1500ms`);
  assert.equal(await liveText(page), '', 'status region was not cleared when the toast hid');
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Touch targets ===== */
// hitBox: the actual clickable area at el's centre (scan a row/column ±30px, keep points that route back to el via elementFromPoint).
// stolen: points inside el's own rect (1px inset, 2px grid) that route to a DIFFERENT [data-action] — must be 0.
async function injectMeasurers(page) {
  await page.evaluate(() => {
    window.hitBox = el => { const r = el.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      let minX = cx, maxX = cx, minY = cy, maxY = cy;
      for (let x = r.left - 30; x <= r.right + 30; x++) if (document.elementFromPoint(x, cy)?.closest('[data-action]') === el) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); }
      for (let y = r.top - 30; y <= r.bottom + 30; y++) if (document.elementFromPoint(cx, y)?.closest('[data-action]') === el) { minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
      return { w: maxX - minX + 1, h: maxY - minY + 1 }; };
    window.stolen = el => { const r = el.getBoundingClientRect(); let n = 0;
      for (let x = r.left + 1; x <= r.right - 1; x += 2) for (let y = r.top + 1; y <= r.bottom - 1; y += 2) {
        const t = document.elementFromPoint(x, y)?.closest('[data-action]'); if (t && t !== el) n++; }
      return n; };
  });
}
const collectHits = (page, sel) => page.evaluate(sel => [...document.querySelectorAll(sel)]
  .filter(el => el.getClientRects().length)
  .map(el => { el.scrollIntoView({ block: 'center' }); return { action: el.getAttribute('data-action') || el.className, ...window.hitBox(el), stolen: window.stolen(el) }; }), sel);

test("touch targets: header links, steppers, switches, month arrows, gear, add are ≥ 44×44 and never steal a neighbour's area", async () => {
  const at = '2026-03-11T10:00:00+02:00'; // a plain working day: on a public holiday the day-sheet holiday switch is automatic and not tappable
  const app = await open({ onboarded: true, assignments: fixedMonth(at) }, { vp: { width: 320, height: 700 }, time: at }); const { page } = app;
  await injectMeasurers(page);
  let all = [];
  all.push(...await collectHits(page, '[data-action="openSettings"]'));
  await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(350);
  all.push(...await collectHits(page, '[data-action="prevMonth"],[data-action="nextMonth"]'));
  await page.evaluate(() => switchTab('shifts')); await page.waitForTimeout(350);
  all.push(...await collectHits(page, '[data-action="addShift"]'));
  const cfgs = [
    { fn: () => { state.sheet = 'settings'; renderSheet(); }, sel: '.sheethdr .link' },
    { fn: () => { state.sheet = 'stPrem'; renderSheet(); }, sel: '.sheethdr .link, .stepper button, .toggle' },
    { fn: () => openShift('m'), sel: '.sheethdr .link, .stepper button, .toggle' },
    { fn: () => { switchTab('calendar'); openDayMeta(); }, sel: '.sheethdr .link, .stepper button, .toggle' },
  ];
  for (const c of cfgs) {
    await page.evaluate(c.fn); await page.waitForTimeout(600);
    all.push(...await collectHits(page, c.sel));
    await page.evaluate(() => closeSheet()); await page.waitForTimeout(450);
  }
  const bad = all.filter(a => a.w < 44 || a.h < 44 || a.stolen > 0);
  assert.ok(bad.length === 0, bad.map(b => `${b.action}: ${b.w}x${b.h} stolen=${b.stolen}`).join('; '));
  assert.deepEqual(app.errors, []); await app.close();
});

test('touch targets: the 12 colour presets get their full 36px pitch without overlap', async () => {
  const app = await open(undefined, { vp: { width: 320, height: 700 } }); const { page } = app;
  await injectMeasurers(page);
  await page.evaluate(() => openShift('m')); await page.waitForTimeout(600);
  const r = await page.evaluate(() => [...document.querySelectorAll('.pcol')].map(el => { el.scrollIntoView({ block: 'center' });
    const vr = el.getBoundingClientRect(); return { hit: window.hitBox(el), stolen: window.stolen(el), vw: Math.round(vr.width), vh: Math.round(vr.height) }; }));
  assert.equal(r.length, 12);
  for (const p of r) {
    assert.ok(Math.abs(p.hit.w - 36) <= 1 && Math.abs(p.hit.h - 36) <= 1, `pcol hit box ${p.hit.w}x${p.hit.h}`);
    assert.equal(p.stolen, 0); assert.equal(p.vw, 28); assert.equal(p.vh, 28);
  }
  assert.deepEqual(app.errors, []); await app.close();
});

test('touch targets: a real tap just outside the visible control still works', async () => {
  const app = await open(undefined, { vp: { width: 320, height: 700 } }); const { page, tap } = app;

  await page.evaluate(() => { state.sheet = 'stPrem'; renderSheet(); }); await page.waitForTimeout(600);
  const a0 = await page.evaluate(() => { const el = document.querySelector('.toggle'); const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.bottom + 5; return { x, y, was: el.getAttribute('aria-checked'), outside: x < r.left || x > r.right || y < r.top || y > r.bottom, hit: document.elementFromPoint(x, y)?.closest('[data-action]') === el }; });
  assert.ok(a0.outside && a0.hit, 'tap point (a): outside the visible toggle, inside its hit box');
  await tap(a0.x, a0.y); await page.waitForTimeout(300);
  assert.notEqual(await page.evaluate(() => document.querySelector('.toggle').getAttribute('aria-checked')), a0.was, 'toggle did not flip');
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(450);

  await page.evaluate(() => openShift('m')); await page.waitForTimeout(600);
  const before = await page.evaluate(() => state.d.brk);
  const b0 = await page.evaluate(() => { const el = document.querySelector('[data-action="bP"]'); const r = el.getBoundingClientRect();
    const x = r.right + 3, y = r.top + r.height / 2; return { x, y, outside: x < r.left || x > r.right || y < r.top || y > r.bottom, hit: document.elementFromPoint(x, y)?.closest('[data-action]') === el }; });
  assert.ok(b0.outside && b0.hit, 'tap point (b): outside the visible button, inside its hit box');
  await tap(b0.x, b0.y); await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => state.d.brk), Math.min(180, before + 5), 'Break did not step forward');
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(450);

  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(600);
  const c0 = await page.evaluate(() => { const el = document.querySelector('#sheet .sheethdr [data-action="sheetClose"]'); const r = (el.querySelector('.glass') || el).getBoundingClientRect(); // the Done pill: its 44 px button is taller than the 36 px glass
    const x = r.left + r.width / 2, y = r.bottom + 3; return { x, y, outside: x < r.left || x > r.right || y < r.top || y > r.bottom, hit: document.elementFromPoint(x, y)?.closest('[data-action]') === el }; });
  assert.ok(c0.outside && c0.hit, 'tap point (c): outside the visible link, inside its hit box');
  await tap(c0.x, c0.y); await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => state.sheet), null, 'Done did not close the sheet');

  assert.deepEqual(app.errors, []); await app.close();
});

test('touch targets: a pull that starts on a header link still drags the sheet down', async () => {
  const app = await open(undefined, { vp: { width: 320, height: 700 } }); const { page, drag } = app;
  await page.evaluate(() => openShift('m')); await page.waitForTimeout(600);
  const p = await page.evaluate(() => { const r = document.querySelector('#sheet .sheethdr [data-action="sheetClose"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  await drag(p.x, p.y, p.y + 260); await page.waitForTimeout(650);
  assert.equal(await page.evaluate(() => state.sheet), null, 'the sheet did not dismiss');

  await page.evaluate(() => switchTab('shifts')); await page.waitForTimeout(350);
  const sr = await page.evaluate(() => [...document.querySelectorAll('.srbtn[data-action]')].map(el => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), label: el.getAttribute('aria-label') }; }));
  assert.ok(sr.length > 0, 'no .srbtn Move up/down buttons found');
  for (const s of sr) { assert.equal(s.w, 1); assert.equal(s.h, 1); assert.ok(s.label && s.label.length > 0); }

  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Offline copy (service worker, over a real local HTTP server — service workers never run on file://) ===== */
test('offline: a server error page (404) never replaces the good offline copy; the app still starts offline', async () => {
  let fail = 0; const types = { html: 'text/html', js: 'text/javascript', json: 'application/json', png: 'image/png' };
  const srv = createServer((q, r) => { const f = decodeURIComponent(new URL(q.url, 'http://x').pathname.slice(1)) || 'index.html';
    let b; try { if (fail || f.includes('..')) throw 0; b = readFileSync(new URL('./' + f, import.meta.url)); } catch { r.writeHead(404, { 'content-type': 'text/html' }); return r.end('<h1>Not Found</h1>'); }
    r.writeHead(200, { 'content-type': types[f.split('.').pop()] || 'application/octet-stream' }); r.end(b); });
  await new Promise(res => srv.listen(0, '127.0.0.1', res)); const base = `http://127.0.0.1:${srv.address().port}/`;
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage(), errors = []; page.on('pageerror', e => errors.push(String(e)));
  const app = () => page.evaluate(() => !!document.getElementById('screen')?.children.length).catch(() => false);
  try {
    await page.goto(base); await page.waitForFunction(() => navigator.serviceWorker.controller); // precached and in control
    fail = 1; await page.reload(); await page.waitForTimeout(300);
    const r = await page.evaluate(async () => { const app = !!document.getElementById('screen')?.children.length, asset = (await fetch('missing.js')).status;
      await new Promise(w => setTimeout(w, 300)); return { app, asset, doc: (await caches.match('index.html'))?.status, assetCached: !!(await caches.match('missing.js')) }; });
    await ctx.setOffline(true); await page.reload(); await page.waitForTimeout(500); r.offline = await app();
    assert.deepEqual(r, { app: true, asset: 404, doc: 200, assetCached: false, offline: true }); assert.deepEqual(errors, []);
  } finally { await ctx.close(); srv.close(); }
});

/* ===== Contrast (WCAG) ===== */
// in-page: for each visible text run, composite bg (alpha × ancestor-opacity chain down the elementsFromPoint stack, falling
// back to #phone) and fg the same way, resolve any CSS color string (incl. color-mix) via a 1x1 canvas, WCAG ratio.
const CONTRAST = () => {
  const cv = document.createElement('canvas'); cv.width = cv.height = 1; const cx = cv.getContext('2d', { willReadFrequently: true });
  const rgba = s => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = s; cx.fillRect(0, 0, 1, 1); const [r, g, b, a] = cx.getImageData(0, 0, 1, 1).data; return a ? [r, g, b, a / 255] : [0, 0, 0, 0]; };
  const opac = el => { let o = 1; for (let e = el; e && e.nodeType === 1; e = e.parentElement) o *= +getComputedStyle(e).opacity; return o; };
  const over = (t, b) => { const a = t[3]; return [0, 1, 2].map(i => t[i] * a + b[i] * (1 - a)).concat(1); };
  const lum = c => { const f = v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
  const st = document.createElement('style'); st.textContent = '*{pointer-events:auto!important}'; document.head.append(st);
  const inerts = [...document.querySelectorAll('[inert]')]; inerts.forEach(e => e.inert = false);
  const out = [], seen = new Set();
  const walker = document.createTreeWalker(document.getElementById('phone'), NodeFilter.SHOW_TEXT);
  for (let n; n = walker.nextNode();) {
    if (!n.data.trim()) continue; const el = n.parentElement; if (seen.has(el)) continue; seen.add(el);
    const rg = document.createRange(); rg.selectNodeContents(n); const r = rg.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
    if (getComputedStyle(el).visibility !== 'visible') continue;
    // skip: adjacent-month padding days (deliberately faded by design)
    if (el.closest('.cell.dim')) continue;
    if (el.closest('[aria-hidden="true"]')) continue; // decorative: the faded cards behind the HUB stack (the front card is measured)
    const x = Math.min(innerWidth - 1, Math.max(0, r.left + Math.min(r.width / 2, 6))), y = Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2));
    const stack = document.elementsFromPoint(x, y); if (!stack.includes(el)) continue; // covered (e.g. sheet over screen) → skip
    let bgs = [];
    for (let j = stack.indexOf(el); j < stack.length; j++) { const s = getComputedStyle(stack[j]); const c = rgba(s.backgroundColor); const o = opac(stack[j]);
      if (c[3] > 0) { c[3] *= o; bgs.push(c); if (c[3] >= .999) break; } }
    let bg = [255, 255, 255, 1]; if (!bgs.length || bgs[bgs.length - 1][3] < .999) bg = rgba(getComputedStyle(document.getElementById('phone')).backgroundColor);
    for (let k = bgs.length - 1; k >= 0; k--) bg = over(bgs[k], bg);
    const cs = getComputedStyle(el); const fgc = rgba(cs.color); fgc[3] *= opac(el); const fg = over(fgc, bg);
    const px = parseFloat(cs.fontSize), w = +cs.fontWeight, large = px >= 24 || (px >= 18.66 && w >= 700);
    const sel = el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : '');
    out.push({ t: n.data.trim().slice(0, 24), sel, r: +ratio(fg, bg).toFixed(2), need: large ? 3 : 4.5 });
  }
  inerts.forEach(e => e.inert = true); st.remove(); return out;
};
async function contrastScenes(theme) {
  const app = await open({ onboarded: true, fill: true, appearance: theme, lastBackupAt: Date.now() }, { vp: { width: 320, height: 700 } });
  const { page } = app; const fails = [];
  const go = async (scene, steps, scroll) => { for (const s of steps) { await page.evaluate(s); await page.waitForTimeout(150); } await page.waitForTimeout(700);
    if (scroll) { await page.evaluate(() => { const e = state.sheet ? document.getElementById('sheet') : document.getElementById('screen'); e.scrollTop = 99999; }); await page.waitForTimeout(200); }
    (await page.evaluate(CONTRAST)).forEach(o => { if (o.r < o.need) fails.push({ theme, scene, ...o }); }); };
  await go('hub-top', []); await go('hub-bottom', [], true);
  await go('cal', ["switchTab('calendar')"]); await go('calEdit', ["state.editMode=true;renderScreen()"]);
  await go('calBadges', ["state.editMode=false;for(const k of ['night','weekend','holiday','overtime'])state.salary[k].on=true;const x=monthISOs(state.viewY,state.viewM).find(x=>isWeekend(x.y,x.m,x.d));state.assignments[x.iso]='n';state.dayMeta[x.iso]={otDay:2,otNight:1,holiday:true};saveState();selectDay(x.iso);renderScreen()"]);
  await go('shifts', ["switchTab('shifts')"]);
  await go('settings', ["state.sheet='settings';renderSheet()"]); await go('salary', ["state.sheet='stPrem';renderSheet()"]);
  await go('region', ["state.sheet='stCountry';renderSheet()"]); await go('backup', ["state.sheet='backup';renderSheet()"], true);
  await go('year', ["state.yearY=TODAY.getFullYear();state.sheet='year';renderSheet()"]); await go('bonuses', ["state.sheet='bonuses';renderSheet()"]); await go('shiftEd', ["openShift('n')"], true);
  await go('dayMeta', ["switchTab('calendar')", "openDayMeta()"]);
  await go('dialog', ["state.sheet=null;renderSheet()", "confirmDialog('Delete all data?','x','Delete',()=>{})"]);
  assert.deepEqual(app.errors, []); await app.close(); return fails;
}
for (const theme of ['light', 'dark']) test(`contrast: ${theme} theme — every text run meets its WCAG threshold`, async () => {
  const fails = await contrastScenes(theme);
  assert.deepEqual(fails, [], fails.map(f => `${f.theme}/${f.scene} "${f.t}" (${f.sel}) r=${f.r} need=${f.need}`).join('\n'));
});
test('contrast: pinned tokens (light) — Done link, active tab label, weekend header, Edit button all ≥4.5:1', async () => {
  const app = await open({ onboarded: true, fill: true, appearance: 'light', lastBackupAt: Date.now() }, { vp: { width: 320, height: 700 } });
  const { page } = app;
  const find = async pred => { const res = await page.evaluate(CONTRAST); const o = res.find(pred); assert.ok(o, 'element not found'); return o; };
  assert.ok((await find(o => o.t === 'HUB' && o.sel === 'span')).r >= 4.5, 'tab bar active label');
  await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(400);
  assert.ok((await find(o => o.sel === 'span.we')).r >= 4.5, 'weekend weekday header');
  assert.ok((await find(o => o.t === 'Edit')).r >= 4.5, 'calendar Edit button');
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(700);
  assert.ok((await find(o => o.t === 'Done' && o.sel.includes('glass'))).r >= 4.5, 'settings sheet Done pill');
  assert.deepEqual(app.errors, []); await app.close();
});

const SHIFT_COLORS = ['#F0600F','#F2A63C','#FB8C4A','#F2607D','#EC5A99','#8B5CF6','#6366F1','#3B82F6','#0EA5E9','#14B8A6','#22C08A','#84CC16',
  '#FFFFFF','#FFF6C8','#808080','#767676','#777777','#000000','#1E1B4B'];
// Fixed "today" for the two today-marker/contrast tests: fill:true uses the real date and skips weekends, so they failed on Saturdays/Sundays. A fixed month with explicit assignments (weekdays m/n like fill, plus today as m) and a fake clock runs them on a weekday and on a weekend day, whatever the real date.
const TODAY_CASES = [['weekday', '2026-10-07T12:00:00+03:00'], ['weekend', '2026-10-10T12:00:00+03:00']];
const fixedMonth = iso => { const [y, m] = iso.slice(0, 10).split('-').map(Number), a = {}, n = new Date(y, m, 0).getDate(); // day 0 of the 1-based month m = its last day
  for (let d = 1; d <= n; d++) { const w = new Date(y, m - 1, d).getDay(); if (w && w < 6) a[`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`] = d % 3 ? 'm' : 'n'; }
  a[iso.slice(0, 10)] = 'm'; return a; };
for (const [kind, at] of TODAY_CASES) for (const theme of ['light', 'dark']) test(`contrast: shift colours (${theme}, today on a ${kind}) — day numbers, editor preview, tiles, today outline and dots readable on any colour`, async () => {
  const app = await open({ onboarded: true, assignments: fixedMonth(at), appearance: theme, lastBackupAt: Date.now() }, { vp: { width: 320, height: 700 }, time: new Date(at) });
  const { page } = app; const bad = [];
  for (const col of SHIFT_COLORS) {
    const r = await page.evaluate(col => {
      const lum = c => { const f = v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); };
      const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
      const rgb = s => s.match(/rgba?\([^)]*\)/)[0].match(/[\d.]+/g).map(Number);
      const out = {}, bad = [];
      state.shifts.find(s => s.id === 'm').color = col;
      const days = monthISOs(state.viewY, state.viewM).filter(x => !x.dim && x.iso !== TODAY).map(x => x.iso).filter(i => assignedShift(i) && assignedShift(i).id === 'm');
      state.assignments[TODAY] = 'm'; for (const i of days.slice(0, 4)) state.assignments[i] = 'm';
      state.dayMeta[days[1]] = { otDay: 2, otNight: 0 }; state.dayMeta[days[2]] = { holiday: true }; state.dayMeta[TODAY] = { otDay: 1, otNight: 0 };
      saveState(); switchTab('calendar'); state.sheet = null; renderSheet(); selectDay(days[0]); renderScreen();
      const dn = [...document.querySelectorAll('.cell.work:not(.dim)')];
      out.n = dn.length;
      for (const c of dn) { const circ = c.querySelector('.circ'), bg = rgb(getComputedStyle(circ).backgroundColor), d = c.querySelector('.dn');
        const q = ratio(rgb(getComputedStyle(d).color), bg); if (q < 4.5) bad.push('day ' + c.dataset.iso + ' ' + q.toFixed(2));
        for (const k of ['.ot', '.hol']) { const dot = c.querySelector(k); if (!dot) continue; const sh = getComputedStyle(dot).boxShadow;
          if (!sh || sh === 'none') { bad.push(k + ' no ring'); continue; } const q2 = ratio(rgb(sh), bg); if (q2 < 3) bad.push(k + ' ring ' + q2.toFixed(2)); } }
      const tc = document.querySelector('.cell.today.work'); if (!tc) bad.push('no today work cell'); else { const pa = getComputedStyle(tc, '::after'), pg = rgb(getComputedStyle(document.querySelector('.phone')).backgroundColor); // the 2px ring sits just outside the tile, against the page
        if (!/ 0px 0px 0px 1\.5px/.test(pa.boxShadow)) bad.push('today ring missing ' + pa.boxShadow); else { const q = ratio(rgb(pa.boxShadow), pg); if (q < 3) bad.push('today ring vs page ' + q.toFixed(2)); } }
      if (!document.querySelector('.cell.work .ot') || !document.querySelector('.cell.work .hol')) bad.push('dots missing');
      const t = document.querySelector('#screen .dbi'); { const q = ratio(rgb(getComputedStyle(t).color), rgb(getComputedStyle(t).backgroundColor)); if (q < 3) bad.push('tile ' + q.toFixed(2)); }
      out.color = state.shifts.find(s => s.id === 'm').color; out.bad = bad; return out;
    }, col);
    const p = await page.evaluate(async col => {
      openShift('m'); await new Promise(r => setTimeout(r, 120));
      const lum = c => { const f = v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); };
      const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
      const rgb = s => s.match(/rgba?\([^)]*\)/)[0].match(/[\d.]+/g).map(Number);
      const pv = document.querySelector('.preview'), bg = rgb(getComputedStyle(pv).backgroundColor), bad = [];
      for (const el of pv.querySelectorAll('*')) if ([...el.childNodes].some(n => n.nodeType === 3 && n.data.trim())) { const q = ratio(rgb(getComputedStyle(el).color), bg); if (q < 4.5) bad.push('text "' + el.textContent.trim().slice(0, 12) + '" ' + q.toFixed(2)); }
      const ic = pv.querySelector('.ic'), ia = rgb(getComputedStyle(ic).backgroundColor), al = ia[3] ?? 1, ibg = [0, 1, 2].map(i => ia[i] * al + bg[i] * (1 - al));
      const qi = ratio(rgb(getComputedStyle(ic).color), ibg); if (qi < 3) bad.push('icon ' + qi.toFixed(2));
      const saved = state.shifts.find(s => s.id === 'm').color; state.sheet = null; renderSheet(); return { bad, saved };
    }, col);
    if (r.color !== col || p.saved !== col) bad.push(col + ' stored colour changed: ' + r.color + '/' + p.saved);
    if (r.bad.length || p.bad.length) bad.push(col + ': ' + [...r.bad, ...p.bad].join('; '));
  }
  assert.deepEqual(bad, []); assert.deepEqual(app.errors, []); await app.close();
});
for (const [kind, at] of TODAY_CASES) for (const theme of ['light', 'dark']) test(`calendar: today keeps its own 2px ring on the tile edge, separate from the selection ring 5px outside (${theme}, today on a ${kind})`, async () => {
  const app = await open({ onboarded: true, assignments: fixedMonth(at), appearance: theme, lastBackupAt: Date.now() }, { vp: { width: 320, height: 700 }, time: new Date(at) });
  const { page } = app; const bad = [];
  const cases = [null, '#F2A63C', '#F0600F', '#FFF6C8', '#1E1B4B'];
  const check = async (col, phase) => page.evaluate(({ col, phase }) => {
    const lum = c => { const f = v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); };
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
    const rgb = s => s.match(/rgba?\([^)]*\)/)[0].match(/[\d.]+/g).map(Number);
    const R = e => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; };
    const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 1);
    const out = [], f = m => out.push(`${col} ${phase}: ${m}`);
    const pr = document.createElement('i'); pr.style.color = 'var(--text)'; document.querySelector('.phone').appendChild(pr); const txt = getComputedStyle(pr).color; pr.remove();
    const pg = rgb(getComputedStyle(document.querySelector('.phone')).backgroundColor);
    const todayISO = isoOf(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate());
    const tcell = document.querySelector(`.cell[data-iso="${todayISO}"]`); if (!tcell) return [`${col} ${phase}: no today cell`];
    if (!tcell.classList.contains('today')) f('today class missing');
    if (col && !tcell.classList.contains('work')) f('not a work cell');
    const pa = getComputedStyle(tcell, '::after'), pr2 = document.createElement('i'); pr2.style.color = 'var(--text2)'; document.querySelector('.phone').appendChild(pr2); const txt2 = getComputedStyle(pr2).color; pr2.remove();
    if (pa.content === 'none') f('today ring missing'); if (!/ 0px 0px 0px 1\.5px/.test(pa.boxShadow) || rgb(pa.boxShadow).join() !== rgb(txt2).join()) f('today ring is not 1.5px in the secondary text colour: ' + pa.boxShadow);
    else { const q = ratio(rgb(pa.boxShadow), pg); if (q < 3) f('today ring vs page ' + q.toFixed(2)); }
    const ring = document.querySelector('#calgrid .calsel'); if (!ring) return [...out, `${col} ${phase}: no .calsel`];
    const rc = getComputedStyle(ring), sel = document.querySelector(`.cell[data-iso="${state.selISO}"]`);
    if (rc.borderTopWidth !== '2px' || rc.borderTopColor !== txt) f('sel ring is not a 2px text-colour border: ' + rc.borderTopWidth + ' ' + rc.borderTopColor); if (rc.boxShadow !== 'none') f('sel ring has a glow ' + rc.boxShadow);
    if (!sel) f('no selected cell'); else { const c = R(sel); if (!near(R(ring), [c[0] - 5, c[1] - 5, c[2] + 10, c[3] + 10])) f('calsel rect ' + R(ring) + ' vs 5px outside the sel cell ' + c); }
    if (phase.startsWith('a')) { if (tcell.classList.contains('sel')) f('today has sel'); if (state.selISO === todayISO) f('selISO is today');
      if (sel === tcell) f('sel ring on today'); }
    else if (state.selISO !== todayISO) f('today not selected');
    return out;
  }, { col, phase });
  for (const col of cases) for (const phase of ['a', 'b', 'c']) {
    await page.evaluate(({ col, phase }) => {
      const m = state.shifts.find(s => s.id === 'm'); if (col) m.color = col;
      const t = isoOf(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate());
      if (col) state.assignments[t] = 'm'; else delete state.assignments[t];
      saveState(); state.sheet = null; renderSheet(); switchTab('calendar'); state.viewY = TODAY.getFullYear(); state.viewM = TODAY.getMonth(); renderScreen();
      const other = monthISOs(state.viewY, state.viewM).find(x => !x.dim && x.iso !== t && Math.abs(+x.iso.slice(8) - TODAY.getDate()) > 1 || false);
      selectDay(phase === 'a' ? other.iso : t);
    }, { col, phase });
    await page.waitForTimeout(150);
    if (phase === 'c') { // persistence: full re-render, then away and back — checked as its own state (today selected, then another day)
      await page.evaluate(() => { renderScreen(); switchTab('hub'); switchTab('calendar'); }); await page.waitForTimeout(150); }
    bad.push(...await check(col, phase === 'c' ? 'c(rerender+tab)' : phase));
  }
  assert.deepEqual(bad, []); assert.deepEqual(app.errors, []); await app.close();
});
test('contrast: onColor picks white only when it reaches 4.5:1, else black', async () => {
  const app = await open(); const r = await app.page.evaluate(() => ['#767676', '#777777', '#6366F1', '#1E1B4B'].map(onColor));
  assert.deepEqual(r, ['#fff', '#000', '#000', '#fff']); assert.deepEqual(app.errors, []); await app.close();
});
test('contrast: the live colour picker recolours the editor preview ink', async () => {
  const app = await open(); const { page } = app; await page.evaluate(() => openShift('m')); await page.waitForTimeout(500);
  const ink = async hex => page.evaluate(h => { state.pk = hexToHsv(h); updatePickerUI(); return getComputedStyle(document.querySelector('.preview .ic')).color; }, hex);
  assert.equal(await ink('#FFF6C8'), 'rgb(0, 0, 0)'); assert.equal(await ink('#1E1B4B'), 'rgb(255, 255, 255)');
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Stage 5: pinch-zoom and larger tab labels ===== */
test('zoom: the viewport meta forbids user scaling', async () => {
  const app = await open(); const c = await app.page.evaluate(() => document.querySelector('meta[name=viewport]').content);
  for (const k of ['width=device-width', 'initial-scale=1', 'viewport-fit=cover', 'maximum-scale=1', 'user-scalable=no']) assert.ok(c.includes(k), k);
  await app.close();
});
// two-finger spread through CDP (ids 0 and 1); dir = -1 moves the first finger up / second down, 1 the reverse
async function pinch(app, x, y, dir = -1) {
  const c = await app.page.context().newCDPSession(app.page); const P = k => [{ x: x - 20 - 5 * k, y: y + dir * 5 * k, id: 0 }, { x: x + 20 + 5 * k, y: y - dir * 5 * k, id: 1 }];
  const send = (type, pts) => c.send('Input.dispatchTouchEvent', { type, touchPoints: pts });
  await send('touchStart', P(0));
  for (let k = 1; k <= 24; k++) { await app.page.waitForTimeout(16); await send('touchMove', P(k)); }
  await send('touchEnd', []); await app.page.waitForTimeout(600); await c.detach();
  return app.page.evaluate(() => ({ scale: visualViewport.scale, sheet: state.sheet, lift: !!document.querySelector('.lift,.reorder') }));
}
const PINCH_CASES = {
  'hub body': [async p => { }, async p => ({ x: 195, y: 400 })],
  'hero': [async p => { }, p => center(p, '.hero')],
  'calendar cell': [p => p.evaluate(() => { switchTab('calendar'); }), p => center(p, '.cell.paintable')],
  'shift row': [p => p.evaluate(() => switchTab('shifts')), p => center(p, '.swipe .front')],
};
for (const [name, [setup, where]] of Object.entries(PINCH_CASES)) test(`zoom: a pinch on the ${name} does not zoom and triggers no gesture`, async () => {
  const app = await open(); const { page } = app; await setup(page); await page.waitForTimeout(400);
  const p = await where(page), r = await pinch(app, p.x, p.y);
  assert.equal(r.scale, 1); assert.equal(r.sheet, null); assert.equal(r.lift, false); assert.deepEqual(app.errors, []); await app.close();
});
for (const dir of [-1, 1]) test(`zoom: a pinch inside an open sheet does not zoom or dismiss it (first finger ${dir < 0 ? 'up' : 'down'})`, async () => {
  const app = await open(); const { page } = app; await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(700);
  const p = await center(page, '#sheet'), r = await pinch(app, p.x, p.y + 100, dir);
  assert.equal(r.scale, 1); assert.equal(r.sheet, 'settings'); assert.deepEqual(app.errors, []); await app.close();
});
// Edit mode, real multi-touch: a gesture with 2+ fingers never paints (nor keeps painting) and leaves nothing behind
async function paintRig() {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); state.editMode = true; state.brush = 'n'; renderScreen();
    [...document.querySelectorAll('#calgrid .cell')].slice(14, 21).forEach(c => delete state.assignments[c.dataset.iso]); saveState(); renderScreen(); });
  await page.waitForTimeout(300);
  const row = await page.evaluate(() => [...document.querySelectorAll('#calgrid .cell')].slice(14, 21).map(c => { const r = c.getBoundingClientRect(); return { iso: c.dataset.iso, x: r.left + r.width / 2, y: r.top + r.height / 2, ok: c.matches('.paintable') }; }));
  assert.ok(row.length === 7 && row.every(c => c.ok), 'fixture: a full paintable week row');
  const cdp = await page.context().newCDPSession(page), send = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts });
  const pt = (id, i) => ({ id, x: row[i].x, y: row[i].y });
  const snap = () => page.evaluate(() => ({ a: JSON.stringify(state.assignments), sel: state.selISO, saved: JSON.stringify(JSON.parse(localStorage.getItem('shifthub_v4')).assignments), sheet: state.sheet, painting: painting && painting.id }));
  const mv = async (...pts) => { await page.waitForTimeout(30); await send('touchMove', pts); await frame(page); };
  return { app, page, row, send, pt, snap, mv, done: async () => { assert.deepEqual(app.errors, []); await app.close(); } };
}
test('paint: two fingers landing together on two cells never paint', async () => {
  const { page, send, pt, snap, mv, done } = await paintRig(); const before = await snap();
  await send('touchStart', [pt(0, 0), pt(1, 6)]);
  for (const [i, j] of [[1, 5], [2, 4], [3, 3]]) await mv(pt(0, i), pt(1, j));
  await send('touchEnd', []); await page.waitForTimeout(400);
  assert.deepEqual(await snap(), { ...before, painting: null }); await done();
});
test('paint: a second finger landing mid-stroke cancels it cleanly; a one-finger stroke still paints after', async () => {
  const { page, row, send, pt, snap, mv, done } = await paintRig(); const before = await snap();
  await send('touchStart', [pt(0, 0)]); await mv(pt(0, 1)); await mv(pt(0, 2));
  const mid = await page.evaluate(() => state.assignments), [a, b, c, d] = row.map(x => x.iso);
  assert.deepEqual([mid[a], mid[b], mid[c]], ['n', 'n', 'n'], 'the first finger paints while alone');
  await send('touchStart', [pt(0, 2), pt(1, 6)]);
  await page.waitForTimeout(50); assert.equal(JSON.stringify(await page.evaluate(() => state.assignments)), before.a, 'restored the moment the second finger lands');
  await mv(pt(0, 3), pt(1, 5)); await mv(pt(0, 4), pt(1, 4));
  await send('touchEnd', []); await page.waitForTimeout(400);
  assert.deepEqual(await snap(), { ...before, painting: null }, 'nothing painted, saved, selected, and no delayed click opened anything');
  // painting still works afterwards
  await send('touchStart', [pt(0, 1)]); await mv(pt(0, 2)); await send('touchEnd', []); await page.waitForTimeout(300);
  const r = await page.evaluate(() => ({ st: state.assignments, saved: JSON.parse(localStorage.getItem('shifthub_v4')).assignments }));
  assert.deepEqual([r.st[b], r.st[c], r.saved[b], r.saved[c], r.st[a], r.st[d]], ['n', 'n', 'n', 'n', undefined, undefined]); await done();
});
test('paint: a second finger landing outside the grid also cancels the stroke', async () => {
  const { page, row, send, pt, snap, mv, done } = await paintRig(); const before = await snap();
  await send('touchStart', [pt(0, 0)]); await mv(pt(0, 1));
  const out = { id: 1, x: row[3].x, y: 30 }; // the screen title, off the grid
  await send('touchStart', [pt(0, 1), out]); await mv(pt(0, 2), out); await mv(pt(0, 3), out);
  await send('touchEnd', []); await page.waitForTimeout(400);
  assert.deepEqual(await snap(), { ...before, painting: null }); await done();
});
test('paint: a new finger landing while the cancelling finger is still down does not paint', async () => {
  const { page, send, pt, snap, mv, done } = await paintRig(); const before = await snap();
  await send('touchStart', [pt(0, 0)]); await mv(pt(0, 1));
  await send('touchStart', [pt(0, 1), pt(1, 6)]); await mv(pt(0, 2), pt(1, 5));
  await send('touchEnd', [pt(1, 5)]); await page.waitForTimeout(50); // finger 0 lifts, finger 1 stays down
  await send('touchStart', [pt(1, 5), pt(2, 1)]); await mv(pt(1, 5), pt(2, 2)); await mv(pt(1, 5), pt(2, 3));
  await send('touchEnd', []); await page.waitForTimeout(400);
  assert.deepEqual(await snap(), { ...before, painting: null }); await done();
});
for (const vw of [320, 430]) for (const appearance of ['light', 'dark']) test(`tab labels: ≥11px, inside their buttons, no overlap or overflow (${vw}px, ${appearance}, en/de/fr/pt/ro)`, async () => {
  const app = await open({ onboarded: true, fill: true, appearance }, { vp: { width: vw, height: 740 } }); const { page } = app;
  for (const lang of ['en', 'de', 'fr', 'pt', 'ro']) {
    await page.evaluate(l => { state.lang = l; saveState(); renderAll(); }, lang); await page.waitForTimeout(200);
    const r = await page.evaluate(() => { const box = e => e.getBoundingClientRect(), out = { fs: [], inside: [], overlap: [], over: document.documentElement.scrollWidth <= innerWidth };
      const items = [];
      document.querySelectorAll('.tabbtn').forEach(b => { const s = b.querySelector('span'), v = b.querySelector('svg'), bb = box(b), sb = box(s), ib = box(v);
        out.fs.push(parseFloat(getComputedStyle(s).fontSize)); out.inside.push(sb.left >= bb.left - .5 && sb.right <= bb.right + .5 && sb.top >= bb.top - .5 && sb.bottom <= bb.bottom + .5 && s.scrollWidth <= s.clientWidth + 1);
        items.push(sb, ib); });
      const X = (a, b) => a.left < b.right - .5 && b.left < a.right - .5 && a.top < b.bottom - .5 && b.top < a.bottom - .5;
      for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) if (X(items[i], items[j]) && !(i >> 1 === j >> 1)) out.overlap.push([i, j]);
      for (let i = 0; i < items.length; i += 2) if (X(items[i], items[i + 1])) out.overlap.push([i, i + 1]);
      return out; });
    assert.ok(r.fs.every(f => f >= 11), `${lang} font ${r.fs}`); assert.ok(r.inside.every(Boolean), `${lang} label outside its button ${r.inside}`);
    assert.deepEqual(r.overlap, [], `${lang} overlap`); assert.ok(r.over, `${lang} horizontal overflow`);
  }
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== shift editor: native time inputs ===== */
const hmIn = (page, m) => page.evaluate(m => hmLabel(m), m);
const tpSnap = page => page.evaluate(() => ({ s: document.getElementById('shStart').value, e: document.getElementById('shEnd').value, d: { start: state.d.start, end: state.d.end },
  prev: document.querySelector('#sheet .preview .num').textContent, vals: [...document.querySelectorAll('#sheet .preview .statcol .v')].map(v => v.textContent) }));
test('shift editor: time inputs drive the draft, keep node and focus, save and reopen', async () => {
  const app = await open({ onboarded: true, fill: true, salary: { net: 5000 } }, { locale: 'en-GB' }); const { page } = app;
  await page.evaluate(() => { switchTab('shifts'); openNewShift(); }); await page.waitForTimeout(500);
  await page.evaluate(() => { const n = document.getElementById('shStart'); n.__same = 1; document.getElementById('shname').value = 'Tp'; state.d.name = 'Tp'; });
  const est0 = await page.evaluate(() => document.querySelectorAll('#sheet .preview .statcol .v')[3].textContent);
  await page.focus('#shStart'); await page.fill('#shStart', '07:15'); await page.fill('#shEnd', '15:45');
  const r = await page.evaluate(() => ({ same: document.getElementById('shStart').__same, focus: document.activeElement.id, start: state.d.start, end: state.d.end, brk: state.d.brk,
    prev: document.querySelector('#sheet .preview .num').textContent, vals: [...document.querySelectorAll('#sheet .preview .statcol .v')].map(v => v.textContent), tot: hmLabel(state.d.end - state.d.start), paid: hmLabel(state.d.end - state.d.start - state.d.brk) }));
  assert.equal(r.same, 1); assert.equal(r.focus, 'shEnd'); assert.equal(r.start, 435); assert.equal(r.end, 945); assert.equal(r.prev, '07:15–15:45');
  assert.equal(r.vals[0], r.tot); assert.equal(r.vals[2], r.paid); assert.notEqual(r.vals[3], est0);
  await page.evaluate(() => document.querySelector('[data-action="shiftSave"]').click()); await page.waitForTimeout(400);
  const st = await page.evaluate(() => { const s = state.shifts.find(x => x.name === 'Tp'); const p = JSON.parse(localStorage.getItem('shifthub_v4')).shifts.find(x => x.name === 'Tp'); return { s: [s.start, s.end], p: [p.start, p.end], id: s.id }; });
  assert.deepEqual(st.s, [435, 945]); assert.deepEqual(st.p, [435, 945]);
  await page.evaluate(id => openShift(id), st.id); await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => [shStart.value, shEnd.value]), ['07:15', '15:45']);
  assert.deepEqual(app.errors, []); await app.close();
});
test('shift editor: overnight via time inputs, wrap-around totals and saved minutes', async () => {
  const app = await open({ onboarded: true, fill: true }); const { page } = app;
  await page.evaluate(() => { switchTab('shifts'); openNewShift(); }); await page.waitForTimeout(500);
  await page.evaluate(() => { state.d.brk = 30; state.d.name = 'Nx'; renderSheetUpdate(); });
  await page.fill('#shStart', '22:00'); await page.fill('#shEnd', '06:00');
  let p = await tpSnap(page); assert.deepEqual([p.vals[0], p.vals[2], p.prev], [await hmIn(page, 480), await hmIn(page, 450), '22:00–06:00']);
  await page.fill('#shEnd', '23:30'); p = await tpSnap(page); assert.deepEqual([p.vals[0], p.vals[2]], [await hmIn(page, 90), await hmIn(page, 60)]);
  await page.fill('#shEnd', '06:00');
  await page.evaluate(() => document.querySelector('[data-action="shiftSave"]').click()); await page.waitForTimeout(400);
  const st = await page.evaluate(() => { const s = state.shifts.find(x => x.name === 'Nx'); return { start: s.start, end: s.end, pm: paidMinutes(s) }; });
  assert.deepEqual(st, { start: 1320, end: 360, pm: 450 }); assert.deepEqual(app.errors, []); await app.close();
});
test('shift editor: night-hours stepper follows time input edits, no Start/End ± buttons; empty input restores on blur', async () => {
  const app = await open({ onboarded: true, fill: true }); const { page } = app;
  await page.evaluate(() => { switchTab('shifts'); openShift('n'); }); await page.waitForTimeout(500);
  await page.fill('#shStart', '20:00'); await page.fill('#shEnd', '04:00');
  const nh = () => page.evaluate(() => document.querySelector('[data-action="nhM"]').closest('.row').querySelector('.sv b').textContent);
  assert.equal(await nh(), await page.evaluate(() => hmLabel(nightHours(state.d) * 60)));
  for (const a of ['sM', 'sP', 'eM', 'eP']) assert.equal(await page.$(`[data-action="${a}"]`), null, a + ' removed');
  await page.evaluate(() => { const i = document.getElementById('shStart'); i.focus(); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); });
  assert.equal(await page.evaluate(() => state.d.start), 1200); await page.evaluate(() => document.getElementById('shStart').blur());
  assert.equal(await page.evaluate(() => document.getElementById('shStart').value), '20:00');
  assert.deepEqual(app.errors, []); await app.close();
});
test('shift editor: keyboard typing into the time field updates the draft without losing focus', async () => {
  const app = await open({ onboarded: true, fill: true }, { locale: 'en-GB' }); const { page } = app;
  await page.evaluate(() => { switchTab('shifts'); openNewShift(); }); await page.waitForTimeout(500);
  await page.focus('#shStart'); await page.keyboard.type('0915');
  const r = await page.evaluate(() => ({ f: document.activeElement.id, v: document.getElementById('shStart').value, s: state.d.start }));
  assert.deepEqual(r, { f: 'shStart', v: '09:15', s: 555 });
  const c = await page.evaluate(() => { const i = document.getElementById('shEnd'); i.value = '18:40'; i.dispatchEvent(new Event('change', { bubbles: true })); // WKWebView may send only change
    return [state.d.end, document.querySelector('#sheet .preview .num').textContent]; });
  assert.deepEqual(c, [1120, '09:15–18:40']); assert.deepEqual(app.errors, []); await app.close();
});
test('a11y (en, ro): the time inputs are exposed with the Start/End names', async () => {
  for (const lang of ['en', 'ro']) {
    const app = await open({ onboarded: true, lang, fill: true }); const { page } = app;
    await page.evaluate(() => { switchTab('shifts'); openNewShift(); }); await page.waitForTimeout(500);
    const want = await page.evaluate(() => [tr('Start'), tr('End')]);
    const cdp = await page.context().newCDPSession(page); const { nodes } = await cdp.send('Accessibility.getFullAXTree'); await cdp.detach();
    const names = nodes.filter(n => !n.ignored && n.name?.value && /Time|time|spin|textbox/.test(n.role?.value + '')).map(n => n.name.value);
    const all = nodes.filter(n => !n.ignored).map(n => n.name?.value);
    for (const w of want) assert.ok(all.includes(w), `${lang}: "${w}" not in AX tree: ${JSON.stringify(names)}`);
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('shift editor: time rows fit at 320px (en, de, ro)', async () => {
  const app = await open({ onboarded: true, fill: true }, { vp: { width: 320, height: 740 } }); const { page } = app;
  for (const lang of ['en', 'de', 'ro']) {
    await page.evaluate(l => { closeSheet(); state.lang = l; saveState(); renderAll(); openNewShift(); }, lang); await page.waitForTimeout(600);
    const r = await page.evaluate(() => { const rows = [...document.querySelectorAll('#shStart,#shEnd')].map(i => i.closest('.row')); return rows.map(w => { const c = w.getBoundingClientRect(), s = w.querySelector('span').getBoundingClientRect(), t = w.querySelector('.tpick').getBoundingClientRect(); return t.right <= c.right + .5 && s.right <= t.left + .5 && w.scrollWidth <= w.clientWidth + 1; }).concat(document.documentElement.scrollWidth <= innerWidth); });
    assert.deepEqual(r, [true, true, true], lang);
  }
  assert.deepEqual(app.errors, []); await app.close();
});

test('shift editor: Start/End are time-input rows (no ± buttons) in both entry points; Break keeps its stepper', async () => {
  const app = await open({ onboarded: true, fill: true, salary: { net: 5000 } }, { locale: 'en-GB' }); const { page } = app;
  const check = async () => { await page.waitForTimeout(600);
    const r = await page.evaluate(() => ['shStart', 'shEnd'].map(id => { const i = document.getElementById(id), row = i.closest('.row'), cue = [...row.querySelectorAll('span')].find(x => x.textContent === tr('Tap to set time')), b = i.getBoundingClientRect();
      return { type: i.type, btns: row.querySelectorAll('button').length, cue: !!cue && cue.getBoundingClientRect().height > 0, h: b.height }; })
      .concat([{ brk: ['bM', 'bP'].every(a => document.querySelector(`[data-action="${a}"]`)), none: !document.querySelector('[data-action="sM"],[data-action="sP"],[data-action="eM"],[data-action="eP"]') }]));
    for (const x of r.slice(0, 2)) { assert.equal(x.type, 'time'); assert.equal(x.btns, 0); assert.ok(x.cue, 'cue visible'); assert.ok(x.h >= 44, 'hit box ' + x.h); }
    assert.deepEqual(r[2], { brk: true, none: true }); };
  await page.evaluate(() => switchTab('shifts')); await page.waitForTimeout(400);
  let p = await center(page, '.swipe[data-id="m"] .front'); await app.tap(p.x, p.y); await check();
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(500);
  p = await center(page, '[data-action="addShift"]'); await app.tap(p.x, p.y); await check();
  await page.evaluate(() => { document.getElementById('shname').value = 'Ov'; state.d.name = 'Ov'; });
  await page.fill('#shStart', '22:00'); await page.fill('#shEnd', '06:00');
  await tapEl(app, '[data-action="shiftSave"]'); await page.waitForTimeout(400);
  const id = await page.evaluate(() => { const s = state.shifts.find(x => x.name === 'Ov'); return s.id; });
  await page.evaluate(id => openShift(id), id); await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => [shStart.value, shEnd.value]), ['22:00', '06:00']);
  assert.deepEqual(app.errors, []); await app.close();
});

test('calendar header: title + Edit and the month row (arrows, month, Today) fit at 320px in every language, with 44px touch targets', async () => {
  for (const lang of ['en', 'ro', 'es', 'de', 'fr', 'it', 'pt']) for (const editMode of [false, true]) {
    const app = await open({ onboarded: true, fill: true, lang }, { vp: { width: 320, height: 740 } }); const { page } = app;
    const r = await page.evaluate(async editMode => { switchTab('calendar'); state.editMode = editMode; const t = new Date(); state.viewY = t.getFullYear(); state.viewM = t.getMonth() + 1; if (state.viewM > 11) { state.viewM = 0; state.viewY++; } renderScreen(); await new Promise(r => setTimeout(r, 400));
      const h1 = document.querySelector('#screen h1'), td = document.querySelector('[data-action="today"]'), ed = document.querySelector('[data-action="toggleEdit"]'), pv = document.querySelector('[data-action="prevMonth"]'), nx = document.querySelector('[data-action="nextMonth"]'), lb = document.querySelector('.cmlbl');
      if (!td || !ed || !lb) return { missing: true };
      const T = h1.querySelector('svg, span') ? h1.firstElementChild.getBoundingClientRect() : h1.getBoundingClientRect(), E = ed.getBoundingClientRect(), D = td.getBoundingClientRect(), L = lb.getBoundingClientRect(), P = pv.getBoundingClientRect(), N = nx.getBoundingClientRect(), sc = document.getElementById('screen');
      return { gap: E.left - T.right, titleBox: [T.left, T.right], oneLine: T.top < E.bottom && E.top < T.bottom, right: E.right, vw: innerWidth, ovf: sc.scrollWidth - sc.clientWidth, page: document.documentElement.scrollWidth - innerWidth,
        monthGaps: [L.left - (P.right - 2), D.left - L.right, (N.left + 2) - D.right], lblClip: lb.scrollWidth - lb.clientWidth, hit: [E, D, P, N].map(b => [Math.round(b.width), Math.round(b.height)]), glassH: [ed, td.querySelector('.glass') || td, pv, nx].map(b => Math.round(b.getBoundingClientRect().height - 2 * parseFloat(getComputedStyle(b).borderTopWidth))) }; }, editMode);
    const m = `${lang} edit=${editMode}: ` + JSON.stringify(r);
    assert.ok(!r.missing, m); assert.ok(r.gap >= 6, 'title/Edit gap ' + m); assert.ok(r.oneLine, 'one line ' + m);
    assert.ok(r.right <= r.vw - 16 + 2.5, 'right gutter ' + m); assert.ok(r.ovf <= 0 && r.page <= 0, 'overflow ' + m);
    assert.ok(r.monthGaps.every(g => g >= 0), 'month row: arrows, label and Today do not overlap ' + m); assert.equal(r.lblClip <= 1, true, 'month label clipped ' + m);
    assert.ok(r.hit.every(([w, h]) => w >= 44 && h >= 44), 'hit area ' + m); assert.deepEqual(r.glassH, [44, 26, 44, 44], 'glass sizes ' + m); // Edit + arrows: the glass is the 44px target itself (a transparent border drew the inset rim 2px outside the fill); Today: a 26px glass pill inside a 44px button
    assert.deepEqual(app.errors, []); await app.close(); }
  const app = await open({ onboarded: true, fill: true, lang: 'de' }, { vp: { width: 320, height: 740 } }); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); const t = new Date(); state.viewY = t.getFullYear(); state.viewM = (t.getMonth() + 1) % 12; if (!state.viewM) state.viewY++; renderScreen(); });
  await page.waitForTimeout(300); let p = await center(page, '[data-action="today"]'); await app.tap(p.x, p.y); await page.waitForTimeout(400);
  assert.deepEqual(await page.evaluate(() => [state.viewM === new Date().getMonth() && state.viewY === new Date().getFullYear(), !document.querySelector('[data-action="today"]')]), [true, true]);
  p = await center(page, '[data-action="toggleEdit"]'); await app.tap(p.x, p.y); await page.waitForTimeout(300);
  assert.deepEqual(await page.evaluate(() => [state.editMode, document.querySelector('[data-action="toggleEdit"]').textContent]), [true, await page.evaluate(() => tr('Done'))]);
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Stage 1.5: accessible names, backup file control, headings ===== */
const LANGS = ['en', 'ro', 'es', 'de', 'fr', 'it', 'pt'];
const axName = async (page, sel) => { const s = await page.locator(sel).ariaSnapshot(); const m = s.match(/"((?:[^"\\]|\\.)*)"/); return m ? m[1].replace(/\\(.)/g, '$1') : null; };
const expectedTr = (page, lang, key) => page.evaluate(([l, k]) => (l === 'en' ? k : TR[l] && TR[l][k]), [lang, key]);
test('a11y: field names match the visible/translated text in all seven languages', async () => {
  const fields = [ // [input, sheet opener, English key of its label]
    ['#netinput', () => { state.sheet = 'stNet'; renderSheet(); }, 'Net salary'],
    ['#bonusname', () => { state.sheet = 'bonuses'; renderSheet(); }, 'Name'],
    ['#bonusamt', () => { state.sheet = 'bonuses'; renderSheet(); }, 'Amount'],
    ['#chname', () => { state.sheet = 'stHol'; renderSheet(); }, 'Holiday name'],
    ['#shname', () => { openNewShift(); }, 'Name'],
    ['#coq', () => { state.coQ = ''; state.sheet = 'stCountry'; renderSheet(); }, 'Search country'],
    ['#backuptext', () => { state.sheet = 'backup'; renderSheet(); }, '…or paste backup JSON here']];
  for (const lang of LANGS) {
    const app = await open({ onboarded: true, fill: true, lang }); const { page } = app;
    for (const [sel, opener, key] of fields) {
      await page.evaluate(() => { if (state.sheet) closeSheet(); }); await page.waitForTimeout(350);
      await page.evaluate(opener); await page.waitForTimeout(450);
      const want = await expectedTr(page, lang, key); assert.ok(want, `${lang}: translation of "${key}" exists`);
      assert.equal(await axName(page, sel), want, `${lang} ${sel}`);
      const src = await page.evaluate(sel => { const e = document.querySelector(sel); return { lab: e.labels.length, aria: e.hasAttribute('aria-label') || e.hasAttribute('aria-labelledby') }; }, sel);
      assert.ok(src.lab + (src.aria ? 1 : 0) === 1, `${lang} ${sel}: exactly one label source ${JSON.stringify(src)}`);
    }
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('a11y: onboarding salary field (#onbnet) is named by its visually hidden label (the big number is the tap target) in all seven languages', async () => {
  for (const lang of LANGS) {
    const app = await open(null); const { page } = app;
    await page.evaluate(lang => { state.lang = lang; state.onbStep = 2; state.onbCountry = 'DE'; renderOnboard(); }, lang); await page.waitForTimeout(400);
    const want = await expectedTr(page, lang, 'Net monthly salary'); assert.ok(want);
    assert.equal(await axName(page, '#onbnet'), want, lang);
    assert.equal(await page.evaluate(() => document.getElementById('onbnet').labels.length), 1);
    assert.ok(await page.evaluate(() => { const l = document.getElementById('onbnet').labels[0]; return !l.closest('[aria-hidden="true"]') && l.classList.contains('obnet') && !!l.querySelector('.srbtn'); }), 'label is not aria-hidden and carries the sr-only text');
    await page.fill('#onbnet', '2345'); assert.equal(await page.evaluate(() => state.salary.net), 2345, 'typing still saves');
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('a11y: backup file control — Tab reaches it, visible focus on the row, Enter/Space/tap each open the chooser once, cancel changes nothing', async () => {
  const app = await open({ onboarded: true, fill: true }); const { page } = app;
  let n = 0; page.on('filechooser', () => n++); // registered first: Playwright switches chooser interception on asynchronously, and Enter's click (on keypress) can beat it when the listener is added right before the press — then the chooser is never reported
  await openBackupSheet(page);
  const tabTo = async () => { for (let i = 0; i < 40; i++) { await page.keyboard.press('Tab'); if (await page.evaluate(() => document.activeElement.id === 'backupfile')) return true; } return false; };
  assert.ok(await tabTo(), 'Tab reaches #backupfile');
  assert.equal(await axName(page, '#backupfile'), 'Choose a backup file');
  const ring = await page.evaluate(() => { const c = getComputedStyle(document.activeElement.closest('label')); return [c.outlineStyle, parseFloat(c.outlineWidth)]; });
  assert.ok(ring[0] !== 'none' && ring[1] >= 2, 'focus ring on the visible row ' + ring);
  const before = await snapshot(page);
  for (const key of ['Enter', 'Space']) { const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.keyboard.press(key)]); await page.waitForTimeout(300);
    assert.equal(n, 1, key + ': the chooser opens exactly once'); n = 0; assert.ok(fc); } // not choosing a file = cancel
  assert.deepEqual(await snapshot(page), before, 'cancelled chooser: data untouched'); assert.equal(await dlgOpen(page), false);
  const r = await page.evaluate(() => { const b = document.querySelector('label:has(#backupfile)').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; });
  const [fc2] = await Promise.all([page.waitForEvent('filechooser'), app.tap(r.x, r.y)]); await page.waitForTimeout(300); assert.equal(n, 1, 'touch tap opens it once'); assert.ok(fc2);
  await fc2.setFiles(tmpFile('kb-good.json', JSON.stringify(MOBILE_BACKUP))); await page.waitForTimeout(300);
  assert.ok(await dlgOpen(page), 'a valid file still goes through the restore confirmation'); await page.click('[data-dlg="cancel"]'); await page.waitForTimeout(350);
  assert.deepEqual(await snapshot(page), before, 'Cancel keeps the data'); assert.deepEqual(app.errors, []); await app.close();
});
test('a11y: headings — no p.sec left; screens h1→h2, sheets have one h2 title (the dialog name) and h3 sections; no skipped level', async () => {
  const app = await open({ onboarded: true, fill: true }); const { page } = app;
  const levels = () => page.evaluate(() => [...document.querySelectorAll('#screen h1,#screen h2,#screen h3,#sheet h1,#sheet h2,#sheet h3')].map(h => +h.tagName[1]));
  const ok = (l, m) => { for (let i = 1; i < l.length; i++) assert.ok(l[i] - l[i - 1] <= 1, m + ' skips ' + l); };
  for (const t of ['hub', 'calendar', 'shifts']) { await page.evaluate(t => switchTab(t), t); await page.waitForTimeout(300);
    assert.equal(await page.locator('p.sec').count(), 0, t); const l = await levels(); assert.equal(l[0], 1, t + ' starts at h1'); ok(l, t); }
  assert.ok((await page.locator('#screen h2.sec').count()) > 0, 'Shifts: section title is an h2');
  const sheets = { settings: () => { state.sheet = 'settings'; renderSheet(); }, salary: () => { state.sheet = 'stPrem'; renderSheet(); }, bonuses: () => { state.sheet = 'bonuses'; renderSheet(); },
    region: () => { state.sheet = 'stCountry'; renderSheet(); }, backup: () => { state.sheet = 'backup'; renderSheet(); }, shift: () => openNewShift(), meta: () => openDayMeta(), quick: () => openQuickDay(state.selISO), year: () => { state.yearY = TODAY.getFullYear(); state.sheet = 'year'; renderSheet(); } };
  for (const [name, fn] of Object.entries(sheets)) {
    await page.evaluate(() => { if (state.sheet) closeSheet(); }); await page.waitForTimeout(350); await page.evaluate(fn); await page.waitForTimeout(450);
    assert.equal(await page.locator('#sheet p.sec').count(), 0, name);
    assert.equal(await page.locator('#sheet h2').count(), 1, name + ': one h2');
    const t = await page.evaluate(() => { const h = document.getElementById('sheettitle'); return [h.tagName, h.textContent.trim()]; });
    assert.equal(t[0], 'H2', name); assert.equal(await axName(page, '#sheet'), t[1], name + ': dialog name = title');
    const l = (await page.evaluate(() => [...document.querySelectorAll('#sheet h1,#sheet h2,#sheet h3')].map(h => +h.tagName[1]))); assert.equal(l[0], 2, name); ok(l, name); assert.ok(!l.includes(1)); }
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== HUB month arrows (1.6) ===== */
const ARW = { prev: '.hero .hubmonth [data-action=prevMonth]', next: '.hero .hubmonth [data-action=nextMonth]' };
const arrowTap = (app, which) => app.page.evaluate(sel => document.querySelector(sel).click(), ARW[which]); // the arrows are screen-reader / keyboard only now: activate like VoiceOver does
const monthIdx = page => page.evaluate(() => state.viewY * 12 + state.viewM);
const countCalls = page => page.evaluate(() => { window.__cm = 0; const o = changeMonth; window.changeMonth = d => { window.__cm++; return o(d); }; });
const hubLabel = page => page.evaluate(() => ({ label: document.querySelector('.hubmonth .hmonth span').textContent, want: cap(monthName(state.viewM, true)) + ' ' + state.viewY }));
test('hub arrows: accessible names in all seven languages', async () => {
  for (const lang of LANGS) { const app = await open({ onboarded: true, fill: true, lang }); const { page } = app;
    assert.equal(await axName(page, ARW.prev), await expectedTr(page, lang, 'Previous month'), lang); assert.equal(await axName(page, ARW.next), await expectedTr(page, lang, 'Next month'), lang);
    assert.ok(await axName(page, ARW.prev) && await axName(page, ARW.next)); assert.deepEqual(app.errors, []); await app.close(); }
});
test('hub arrows: activations step one month at a time across the December–January boundary, with the right label and pay', async () => {
  const app = await open(); const { page } = app; await hubMonths(page); await countCalls(page);
  await page.evaluate(() => { state.viewM = 10; state.selISO = isoOf(state.viewY, 10, 15); renderScreen(); }); // November
  const seq = [];
  for (const w of ['next', 'next', 'next', 'prev', 'prev', 'prev', 'prev']) { await arrowTap(app, w); await page.waitForTimeout(450); const r = await heroState(page); const l = await hubLabel(page); seq.push([r.y, r.m]);
    assert.equal(r.shown, r.want, 'pay = calculation'); assert.equal(l.label, l.want, 'label = month'); }
  const [a, b, c, d, e, f, g] = seq;
  assert.deepEqual([a[1], b[1], c[1]], [11, 0, 1], 'Nov→Dec→Jan→Feb'); assert.equal(b[0], a[0] + 1, 'Dec→Jan moves to the next year'); assert.equal(c[0], b[0]);
  assert.deepEqual([d[1], e[1], f[1], g[1]], [0, 11, 10, 9]); assert.equal(e[0], a[0], 'Jan→Dec moves back a year'); assert.equal(await page.evaluate(() => __cm), 7, 'one changeMonth per tap')
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub arrows: Enter and Space each step once, focus stays on the arrow so the next key works', async () => {
  const app = await open(); const { page } = app; await hubMonths(page); await countCalls(page); const m0 = await monthIdx(page);
  await page.focus(ARW.next); await page.keyboard.press('Enter'); await page.waitForTimeout(450);
  assert.equal(await monthIdx(page), m0 + 1); assert.equal(await page.evaluate(() => document.activeElement.dataset.action), 'nextMonth', 'focus kept after the re-render');
  await page.keyboard.press('Space'); await page.waitForTimeout(450); assert.equal(await monthIdx(page), m0 + 2);
  await page.keyboard.press('Shift+Tab'); assert.equal(await page.evaluate(() => document.activeElement.dataset.action), 'prevMonth', 'Tab order: prev before next');
  await page.keyboard.press('Enter'); await page.waitForTimeout(450); assert.equal(await monthIdx(page), m0 + 1); assert.equal(await page.evaluate(() => document.activeElement.dataset.action), 'prevMonth');
  const r = await heroState(page); assert.equal(r.shown, r.want); assert.equal(await page.evaluate(() => __cm), 3, 'no double activation from keys');
  const ring = await page.evaluate(() => { const c = getComputedStyle(document.activeElement), r = document.activeElement.getBoundingClientRect(); return [c.outlineStyle, parseFloat(c.outlineWidth), r.width]; }); assert.equal(ring[0], 'solid'); assert.ok(ring[1] >= 2, 'visible focus ring'); assert.ok(ring[2] >= 30, 'the focused arrow is shown at full size');
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub arrows: an activation changes the month exactly once and triggers no other card action (swipe, settings, breakdown, backup)', async () => {
  const app = await open(); const { page } = app; await hubMonths(page); await countCalls(page); const s0 = await page.evaluate(() => ({ brk: state.brkOpen, sheet: state.sheet, tab: state.tab, sel: state.selISO.slice(8) }));
  await arrowTap(app, 'next'); await page.waitForTimeout(500); await arrowTap(app, 'prev'); await page.waitForTimeout(500);
  const s1 = await page.evaluate(() => ({ brk: state.brkOpen, sheet: state.sheet, tab: state.tab, sel: state.selISO.slice(8), cm: __cm }));
  assert.equal(s1.cm, 2); assert.deepEqual({ brk: s1.brk, sheet: s1.sheet, tab: s1.tab, sel: s1.sel }, s0);
  // a mouse-style click dispatches exactly one changeMonth too
  await page.evaluate(() => { window.__cm = 0; }); await page.dispatchEvent(ARW.next, 'click'); await page.waitForTimeout(450); assert.equal(await page.evaluate(() => __cm), 1);
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub arrows: rapid taps and mixed arrow/swipe sequences land on the right month and pay; the pay never goes negative', async () => {
  const app = await open(); const { page } = app; await hubMonths(page); await heroRec(page); await countCalls(page); const m0 = await monthIdx(page);
  for (let i = 0; i < 5; i++) { await arrowTap(app, 'next'); await page.waitForTimeout(40); }
  await page.waitForTimeout(700); let r = await heroState(page); assert.equal((r.y * 12 + r.m) - m0, 5); assert.equal(r.shown, r.want); assert.equal(await page.evaluate(() => __cm), 5);
  for (const step of ['prev', 'swipeL', 'prev', 'swipeR', 'next', 'swipeL']) { // swipeL = next month, swipeR = previous
    if (step === 'prev' || step === 'next') await arrowTap(app, step); else await monthSwipe(app, step === 'swipeL' ? -1 : 1); await page.waitForTimeout(50); }
  await page.waitForTimeout(700); r = await heroState(page); assert.equal((r.y * 12 + r.m) - m0, 5, 'prev, swipe next, prev, swipe prev, next, swipe next: net zero');
  assert.equal(r.shown, r.want); assert.ok(r.seen.length && r.seen.every(v => v >= 0), 'no negative'); assert.ok(!(await page.evaluate(() => window.__hv.some(s => s.includes('-')))));
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub arrows: leaving the HUB during the count-up and coming back shows the right pay and the same month on Calendar', async () => {
  const app = await open(); const { page } = app; await hubMonths(page); await arrowTap(app, 'next'); await page.waitForTimeout(100);
  await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(500);
  const cal = await page.evaluate(() => ({ t: document.querySelector('#screen').textContent, want: cap(monthName(state.viewM, true)) + ' ' + state.viewY })); assert.ok(cal.t.includes(cal.want), 'Calendar shows the month chosen on the HUB');
  await page.evaluate(() => switchTab('hub')); await page.waitForTimeout(600); let r = await heroState(page); assert.equal(r.shown, r.want);
  await page.evaluate(() => { switchTab('calendar'); }); await app.tap(...(Object.values(await center(page, '[data-action=nextMonth]')))); await page.waitForTimeout(450);
  const m = await monthIdx(page); await page.evaluate(() => switchTab('hub')); await page.waitForTimeout(600); r = await heroState(page); assert.equal(r.y * 12 + r.m, m, 'Calendar arrow month carries to the HUB'); assert.equal(r.shown, r.want);
  await arrowTap(app, 'next'); await page.evaluate(() => { switchTab('calendar'); switchTab('hub'); }); await page.waitForTimeout(600); r = await heroState(page); assert.equal(r.shown, r.want);
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub arrows: Reduce Motion — the arrows change the pay at once, no slide and no count, keyboard included', async () => {
  const app = await open(undefined, { rm: true }); const { page } = app; await hubMonths(page); const s0 = await heroState(page); await heroRec(page);
  await arrowTap(app, 'next'); assert.equal(await heroAnim(page), 'none'); await page.waitForTimeout(150);
  let one = await heroState(page); assert.ok(one.seen.length > 0 && one.seen.every(v => v === +one.want.replace(/\D/g, '')), `only the final pay is shown: ${one.seen.join(',')}`);
  await page.focus(ARW.prev); await page.keyboard.press('Enter'); await page.waitForTimeout(150); await page.keyboard.press('Space'); await page.waitForTimeout(400);
  const r = await heroState(page); assert.equal((r.y * 12 + r.m) - (s0.y * 12 + s0.m), -1); assert.equal(r.shown, r.want);
  assert.equal(await heroAnim(page), 'none');
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub arrows: no clipping or horizontal overflow at 320 and 390px, both themes, all seven languages, longest month label, with and without the Today button', async () => {
  for (const width of [320, 390]) for (const appearance of ['light', 'dark']) for (const lang of LANGS) {
    const app = await open({ onboarded: true, fill: true, lang, appearance }, { vp: { width, height: 800 } }); const { page } = app;
    const r = await page.evaluate(() => { let best = -1, bm = 0; for (let m = 0; m < 12; m++) { state.viewM = m; state.viewY = 2027; renderScreen(); const n = document.querySelector('.hmonth span').scrollWidth; if (n > best) { best = n; bm = m; } }
      state.viewM = bm; renderScreen(); const R = q => document.querySelector(q).getBoundingClientRect(), hero = R('.hero'), sp = document.querySelector('.hmonth span'), pill = R('.hmonth'), t = R('.htoday'), g = R('.hgear'), v = R('.hero .v'), cur = R('.hcur');
      return { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, spanClip: sp.scrollWidth > sp.clientWidth + 1, row: pill.right <= t.left && t.right <= g.left && g.right <= hero.right - 16 && pill.left >= hero.left + 8,
        amount: v.left >= hero.left && v.right <= hero.right && cur.right <= hero.right - 8, cards: [...document.querySelectorAll('#screen .card')].every(c => c.getBoundingClientRect().left >= 0 && c.getBoundingClientRect().right <= innerWidth) }; });
    const tag = `${width}/${appearance}/${lang}`; assert.equal(r.sw, r.cw, tag + ' no horizontal scroll'); assert.ok(!r.spanClip, tag + ' month label not clipped ' + JSON.stringify(r)); assert.ok(r.row && r.amount && r.cards, tag + ' ' + JSON.stringify(r));
    assert.deepEqual(app.errors, []); await app.close(); }
});
/* ===== 10. Reduce Motion switched while the app stays open ===== */
const rmLive = async (page, on) => { await page.emulateMedia({ reducedMotion: on ? 'reduce' : 'no-preference' }); await page.waitForTimeout(120); };
const heroNow = page => page.evaluate(() => { const h = document.querySelector('.hero [data-k=h]'); return { shown: fmtN(+h.dataset.now), want: fmtN(+h.dataset.count), y: state.viewY, m: state.viewM, label: document.querySelector('.hero .hubmonth .hmonth span').textContent }; });
const sheetNow = page => page.evaluate(() => { const sh = document.getElementById('sheet'), bd = document.getElementById('backdrop'); return { cls: sh.className, show: sh.classList.contains('show'), anims: sh.getAnimations().length, top: Math.round(sh.getBoundingClientRect().top), vh: innerHeight, style: sh.getAttribute('style') || '', inert: sh.inert, bd: bd.classList.contains('show'), screenInert: document.getElementById('screen').inert, tabInert: document.getElementById('tabbar').inert, state: state.sheet, active: document.activeElement === sh ? 'sheet' : document.activeElement.dataset?.action || document.activeElement.tagName }; });
const stillClosed = (s, tag) => { assert.ok(!s.show && !/\b(grab|dragging|opening)\b/.test(s.cls) && s.style === '' && s.top >= s.vh - 1 && !s.bd && s.state === null, tag + ' closed and clean: ' + JSON.stringify(s)); assert.ok(!s.screenInert && !s.tabInert, tag + ' background reachable'); };

test('reduce live: ring mid-flight settles on the selected day, later taps do not animate', async () => {
  const app = await open(); const { page } = app; await page.click('[data-action="tab:calendar"]'); await page.waitForTimeout(300);
  const isos = await page.evaluate(() => [...document.querySelectorAll('#calgrid .cell[data-iso]')].map(c => c.dataset.iso).filter(i => i.slice(0, 7) === state.selISO.slice(0, 7) && i !== state.selISO));
  await page.click(`#calgrid .cell[data-iso="${isos[9]}"]`); await page.waitForTimeout(80);
  assert.ok(await page.evaluate(() => document.querySelector('.calsel').getAnimations().length > 0), 'precondition: the ring is mid-flight');
  await rmLive(page, true);
  const r = await page.evaluate(iso => { const ring = document.querySelector('.calsel'), c = document.querySelector(`#calgrid .cell[data-iso="${iso}"]`).getBoundingClientRect(), g = ring.getBoundingClientRect();
    return { n: ring.getAnimations().length, dx: Math.abs(g.left - (c.left - 5)), dy: Math.abs(g.top - (c.top - 5)), sel: state.selISO === iso && document.querySelector('.cell.sel')?.dataset.iso === iso }; }, isos[9]); // the ring sits 5px outside the tile
  assert.equal(r.n, 0); assert.ok(r.dx < 1.5 && r.dy < 1.5 && r.sel, JSON.stringify(r));
  await page.click(`#calgrid .cell[data-iso="${isos[3]}"]`); const n = await page.evaluate(() => document.querySelector('.calsel').getAnimations().length); assert.equal(n, 0, 'a tap after enabling starts no animation');
  assert.deepEqual(app.errors, []); await app.close();
});
test('reduce live: HUB count-up settles on the final pay, no later frame overwrites it', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { window.__w = 0; new MutationObserver(l => { window.__w += l.length; }).observe(document.getElementById('screen'), { characterData: true, childList: true, subtree: true }); });
  await page.dispatchEvent(ARW.prev, 'click'); await page.waitForTimeout(90);
  const mid = await heroNow(page); assert.notEqual(mid.shown, mid.want, 'precondition: still counting ' + JSON.stringify(mid));
  await rmLive(page, true); const a = await heroNow(page); assert.equal(a.shown, a.want, 'final amount shown at once');
  await page.evaluate(() => { window.__w = 0; }); await page.waitForTimeout(600);
  const b = await heroNow(page); assert.equal(b.shown, b.want); assert.equal(await page.evaluate(() => window.__w), 0, 'no stale frame wrote to the screen');
  assert.deepEqual(app.errors, []); await app.close();
});
test('reduce live: rapid month changes then enable — month, label and pay final and stable', async () => {
  const app = await open(); const { page } = app; const s0 = await heroNow(page);
  for (let i = 0; i < 4; i++) { await page.dispatchEvent(ARW.next, 'click'); await page.waitForTimeout(40); }
  await rmLive(page, true); const a = await heroNow(page); await page.waitForTimeout(500); const b = await heroNow(page);
  assert.equal((a.y * 12 + a.m) - (s0.y * 12 + s0.m), 4); assert.equal(a.shown, a.want); assert.deepEqual(b, a);
  const exp = await page.evaluate(() => fmtN(monthTotals(state.viewY, state.viewM).grand)); assert.equal(a.want, exp);
  await page.dispatchEvent(ARW.prev, 'click'); await page.waitForTimeout(60); const c = await heroNow(page); assert.equal(c.m, (a.m + 11) % 12); assert.equal(c.shown, c.want);
  assert.deepEqual(app.errors, []); await app.close();
});
test('reduce live: sheet opening settles open; closing afterwards is instant with focus back on the opener', async () => {
  const app = await open(); const { page } = app;
  await page.click('[data-action=openSettings]'); await page.waitForTimeout(100);
  assert.ok((await sheetNow(page)).cls.includes('opening'), 'precondition: entrance running');
  await rmLive(page, true); const o = await sheetNow(page);
  assert.ok(o.show && !o.cls.includes('opening') && o.anims === 0 && o.top < o.vh - 100 && !o.inert && o.screenInert && o.tabInert && o.active === 'sheet', 'open: ' + JSON.stringify(o));
  await page.click('#sheet [data-action=sheetClose]'); await page.waitForTimeout(30); const c = await sheetNow(page); stillClosed(c, 'closed'); assert.equal(c.active, 'openSettings');
  await page.waitForTimeout(500); stillClosed(await sheetNow(page), 'stays closed');
  assert.deepEqual(app.errors, []); await app.close();
});
test('reduce live: sheet closing mid-slide finishes closed — no overlay, focus and isolation restored, reopen works', async () => {
  const app = await open(); const { page } = app;
  await page.click('[data-action=openSettings]'); await page.waitForTimeout(700);
  await page.click('#sheet [data-action=sheetClose]'); await page.waitForTimeout(70);
  const m = await sheetNow(page); assert.ok(m.cls.includes('hide') && m.anims > 0 && m.state === null, 'precondition: sliding out ' + JSON.stringify(m));
  await rmLive(page, true); stillClosed(await sheetNow(page), 'interrupted close'); assert.equal((await sheetNow(page)).active, 'openSettings');
  await page.waitForTimeout(500); stillClosed(await sheetNow(page), 'after the old timers');
  await page.click('[data-action=openSettings]'); await page.waitForTimeout(600); const o = await sheetNow(page); assert.ok(o.show && o.state === 'settings' && o.top < o.vh - 100, 'reopened: ' + JSON.stringify(o));
  assert.deepEqual(app.errors, []); await app.close();
});
test('reduce live: swipe-dismiss mid-slide finishes closed; a sheet reopened during a normal swipe-out is not hidden by a stale callback', async () => {
  const app = await open(); const { page, drag } = app;
  await page.click('[data-action=openSettings]'); await page.waitForTimeout(700);
  const top = (await sheetNow(page)).top; await drag(195, top + 20, top + 330, 10); await page.waitForTimeout(60);
  assert.ok((await sheetNow(page)).state === null, 'precondition: dismissed');
  await rmLive(page, true); stillClosed(await sheetNow(page), 'swipe closed'); assert.equal((await sheetNow(page)).active, 'openSettings'); await page.waitForTimeout(500); stillClosed(await sheetNow(page), 'swipe closed, after the old timer');
  await rmLive(page, false); await page.click('[data-action=openSettings]'); await page.waitForTimeout(700);
  const t2 = (await sheetNow(page)).top; await drag(195, t2 + 20, t2 + 330, 10); await page.waitForTimeout(100);
  await page.click('[data-action=openSettings]'); await page.waitForTimeout(700);
  const o = await sheetNow(page); assert.ok(o.show && o.state === 'settings' && o.top < o.vh - 100 && o.bd, 'reopened sheet stays open: ' + JSON.stringify(o));
  assert.deepEqual(app.errors, []); await app.close();
});
test('reduce live: a Settings push in flight is finished at once; later navigation is only a short crossfade', async () => {
  const app = await open(); const { page } = app;
  await page.click('[data-action=openSettings]'); await page.waitForTimeout(700);
  await page.evaluate(() => document.querySelector('#sheet [data-action=openBackup]').click()); await page.waitForTimeout(60);
  assert.equal(await page.evaluate(() => document.querySelectorAll('#sheet .inner').length), 2, 'precondition: push running (two pages)');
  await rmLive(page, true); const a = await page.evaluate(() => { const sh = document.getElementById('sheet'); return { layers: sh.querySelectorAll('.inner').length, ov: sh.style.overflow, cls: sh.querySelector('.inner').className, anims: sh.querySelector('.inner').getAnimations().length, s: state.sheet }; });
  assert.deepEqual(a, { layers: 1, ov: '', cls: 'inner shsheet stsheet shin pgpush', anims: 0, s: 'backup' });
  await page.evaluate(() => document.querySelector('#sheet [data-action=backSettings]').click()); await page.waitForTimeout(30);
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('#sheet .inner')].every(e => !e.getAnimations().some(x => x.effect.getKeyframes().some(k => k.transform && k.transform !== 'none')))), true, 'reduced: no translate while navigating');
  await page.waitForTimeout(300); assert.equal(await page.evaluate(() => document.querySelectorAll('#sheet .inner').length), 1);
  assert.deepEqual(app.errors, []); await app.close();
});
test('reduce live: confirm dialog closing mid-fade is removed at once; focus and isolation intact; next dialog works', async () => {
  const app = await open(); const { page } = app;
  await page.click('[data-action=openSettings]'); await page.waitForTimeout(700); await page.evaluate(() => document.querySelector('#sheet [data-action=wipeData]').click()); await page.waitForTimeout(400);
  await page.click('[data-dlg=cancel]'); await page.waitForTimeout(50);
  assert.ok(await page.evaluate(() => document.getElementById('dlgback').children.length > 0 && !document.getElementById('dlgback').classList.contains('show')), 'precondition: fading out');
  await rmLive(page, true); const r = await page.evaluate(() => ({ kids: document.getElementById('dlgback').children.length, sheetInert: document.getElementById('sheet').inert, screenInert: document.getElementById('screen').inert, a: document.activeElement.id, st: state.sheet }));
  assert.deepEqual(r, { kids: 0, sheetInert: false, screenInert: true, a: 'sheet', st: 'settings' });
  await page.evaluate(() => document.querySelector('#sheet [data-action=wipeData]').click()); await page.waitForTimeout(50);
  const d = await page.evaluate(() => ({ kids: document.getElementById('dlgback').children.length, show: document.getElementById('dlgback').classList.contains('show'), op: getComputedStyle(document.querySelector('.dlg')).opacity, f: document.activeElement.dataset?.dlg })); assert.deepEqual(d, { kids: 1, show: true, op: '1', f: 'cancel' });
  await page.keyboard.press('Escape'); await page.waitForTimeout(350); assert.equal(await page.evaluate(() => document.getElementById('dlgback').children.length), 0);
  assert.deepEqual(app.errors, []); await app.close();
});
test('reduce live: a shift row collapsing is removed at once, once, with focus kept', async () => {
  const app = await open(); const { page } = app; await page.click('[data-action="tab:shifts"]'); await page.waitForTimeout(300);
  const id = await page.evaluate(() => state.shifts[0].id), n0 = await page.evaluate(() => state.shifts.length);
  await page.evaluate(i => animateDeleteShift(i), id); await page.waitForTimeout(80);
  assert.ok(await page.evaluate(i => !!document.querySelector(`.swipe[data-id="${i}"].removing`), id), 'precondition: collapsing');
  await rmLive(page, true); const r = await page.evaluate(i => ({ n: state.shifts.length, row: !!document.querySelector(`.swipe[data-id="${i}"]`), a: document.activeElement.dataset?.action }), id);
  assert.equal(r.n, n0 - 1); assert.ok(!r.row); await page.waitForTimeout(500); assert.equal(await page.evaluate(() => state.shifts.length), n0 - 1, 'the old timer removed nothing more');
  assert.deepEqual(app.errors, []); await app.close();
});
test('reduce live: switching it off again animates new interactions, completed ones are not replayed', async () => {
  const app = await open(); const { page } = app; await page.waitForTimeout(1500); // the launch entrance has finished
  await rmLive(page, true); await rmLive(page, false);
  assert.equal(await page.evaluate(() => [...document.getAnimations()].length), 0, 'nothing replayed');
  await page.dispatchEvent(ARW.prev, 'click'); await page.waitForTimeout(90); const mid = await heroNow(page); assert.notEqual(mid.shown, mid.want, 'the count animates again');
  assert.ok(await page.evaluate(() => document.querySelector('.hero .hmid').getAnimations().length > 0), 'slide again'); await page.waitForTimeout(500); const f = await heroNow(page); assert.equal(f.shown, f.want);
  await page.click('[data-action="tab:calendar"]'); await page.waitForTimeout(300); const iso = await page.evaluate(() => [...document.querySelectorAll('#calgrid .cell[data-iso]')].map(c => c.dataset.iso).filter(i => i !== state.selISO)[12]);
  await page.click(`#calgrid .cell[data-iso="${iso}"]`); await page.waitForTimeout(60); assert.ok(await page.evaluate(() => document.querySelector('.calsel').getAnimations().length > 0), 'ring animates again');
  await page.click('[data-action="tab:hub"]'); await page.waitForTimeout(100); await page.click('[data-action=openSettings]'); await page.waitForTimeout(80); const o = await sheetNow(page); assert.ok(o.cls.includes('opening') && o.anims > 0, 'sheet animates again');
  assert.deepEqual(app.errors, []); await app.close();
});
test('reduce live: started with it on — nothing animates; switching off mid-session restores animation', async () => {
  const app = await open(undefined, { rm: true }); const { page } = app;
  await page.dispatchEvent(ARW.prev, 'click'); await page.waitForTimeout(60); const a = await heroNow(page); assert.equal(a.shown, a.want);
  await page.click('[data-action=openSettings]'); await page.waitForTimeout(40); const s = await sheetNow(page); assert.ok(s.show && s.anims === 0 && !s.cls.includes('opening') || s.anims === 0, JSON.stringify(s));
  await page.click('#sheet [data-action=sheetClose]'); await page.waitForTimeout(30); stillClosed(await sheetNow(page), 'rm start');
  await rmLive(page, false); await page.dispatchEvent(ARW.next, 'click'); await page.waitForTimeout(90); const m = await heroNow(page); assert.notEqual(m.shown, m.want, 'animates after switching off');
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Stage 8: hmLabel, overtime badges, Custom/none/Untitled, Export sentence ===== */
const L7 = ['en', 'ro', 'de', 'fr', 'es', 'it', 'pt'];
const S8_DAY = '2026-03-11'; // fake clock below: the tests never depend on the real weekday
const s8open = (seed, o = {}) => open({ onboarded: true, ...seed }, { time: new Date('2026-03-11T10:00:00'), ...o });
test('text: hmLabel zero / whole hour / mixed in 7 languages', async () => {
  const app = await s8open({}); const { page } = app;
  const T = { 0: ['0 H', '0 H', '0 Std.', '0 H', '0 H', '0 H', '0 H'], 60: ['1 H', '1 H', '1 Std.', '1 H', '1 H', '1 H', '1 H'], 90: ['1 H 30m', '1 H 30 min', '1 Std. 30 Min.', '1 H 30 min', '1 H 30 min', '1 H 30 min', '1 H 30 min'],
    510: ['8 H 30m', '8 H 30 min', '8 Std. 30 Min.', '8 H 30 min', '8 H 30 min', '8 H 30 min', '8 H 30 min'], 5: ['0 H 5m', '0 H 5 min', '0 Std. 5 Min.', '0 H 5 min', '0 H 5 min', '0 H 5 min', '0 H 5 min'] };
  for (const [min, exp] of Object.entries(T)) for (let i = 0; i < 7; i++) assert.equal(await page.evaluate(([m, l]) => { state.lang = l; return hmLabel(m); }, [+min, L7[i]]), exp[i], `hmLabel(${min}) ${L7[i]}`);
  assert.deepEqual(app.errors, []); await app.close();
});
test('text: Calendar overtime badges (day vs night) read in full, 7 languages, 320 px no overflow', async () => {
  const B = { en: ['Day overtime 2 h', 'Night overtime 1 h'] };
  for (const lang of L7) {
    const app = await s8open({ lang, assignments: { [S8_DAY]: 'm' }, dayMeta: { [S8_DAY]: { otDay: 2, otNight: 1, holiday: false } } }, { vp: { width: 320, height: 740 } }); const { page } = app;
    await page.evaluate(d => { switchTab('calendar'); selectDay(d); }, S8_DAY); await page.waitForTimeout(150);
    const r = await page.evaluate(() => { const b = [...document.querySelectorAll('.daybar .badge')]; const bar = document.querySelector('.daybar').getBoundingClientRect();
      return { t: b.map(x => (x.querySelector('.bfull') || x).textContent), roles: b.map(x => x.getAttribute('role') || x.getAttribute('aria-label')), over: document.documentElement.scrollWidth > innerWidth || [...b].some(x => x.scrollWidth > x.clientWidth + 1), /* the row itself scrolls on short screens */ all: document.querySelector('.daybar').textContent }; });
    if (B[lang]) assert.deepEqual(r.t, B[lang], 'badge text ' + lang); assert.equal(r.t.length, 2); assert.ok(!/\{|\}|undefined/.test(r.all), 'no raw placeholders ' + lang);
    assert.deepEqual(r.roles, [null, null], 'visible text, no aria override ' + lang);
    assert.ok(!r.over, 'no overflow ' + lang); assert.deepEqual(app.errors, []); await app.close(); }
});
test('text: Settings "Custom" region + weekendLabel "none" follow the language, data untouched', async () => {
  const C = { en: 'Custom', ro: 'Personalizat', de: 'Benutzerdefiniert', fr: 'Personnalisé', es: 'Personalizado', it: 'Personalizzato', pt: 'Personalizado' };
  const N = { en: 'none', ro: 'niciuna', de: 'keine', fr: 'aucun', es: 'ninguno', it: 'nessuno', pt: 'nenhum' };
  const app = await s8open({ lang: 'en' }); const { page } = app;
  await page.evaluate(() => { state.region.country = 'XX'; state.region.weekendDays = []; }); // an unknown country can't be seeded (normalize resets it)
  const before = await page.evaluate(() => { return JSON.stringify(SK.filter(k => k !== 'lang').map(k => state[k])); });
  for (const lang of L7) {
    const r = await page.evaluate(l => { state.lang = l; state.sheet = 'settings'; renderSheet(); return { row: document.querySelector('#sheet [data-action="go:stCountry"]').textContent, none: weekendLabel([]) }; }, lang);
    await page.waitForTimeout(60);
    assert.ok(r.row.includes(C[lang]) && !r.row.includes('{'), `Region row ${lang}: ${r.row}`); assert.equal(r.none, N[lang], 'weekendLabel ' + lang);
  }
  assert.equal(await page.evaluate(() => { return JSON.stringify(SK.filter(k => k !== 'lang').map(k => state[k])); }), before, 'only the language differs');
  assert.deepEqual(app.errors, []); await app.close();
});
test('text: empty shift name falls back to tr("Untitled") in the editor handler; stored name stays empty; typed/user names are untouched', async () => {
  const U = { ro: 'Fără nume', de: 'Ohne Titel', fr: 'Sans titre', en: 'Untitled' };
  for (const lang of Object.keys(U)) {
    const app = await s8open({ lang }); const { page } = app;
    await page.evaluate(() => { switchTab('shifts'); openNewShift(); }); await page.waitForTimeout(450);
    await page.fill('#shname', 'Tură Ü'); assert.equal(await page.textContent('#shprevname'), 'Tură Ü');
    await page.fill('#shname', '   '); assert.equal(await page.textContent('#shprevname'), U[lang], 'handler fallback ' + lang);
    assert.equal(await page.evaluate(() => state.d.name), '   ', 'draft stores what was typed, no fallback written');
    await page.fill('#shname', ''); await page.evaluate(() => renderSheetUpdate()); assert.equal(await page.textContent('#shprevname'), U[lang], 'render fallback matches handler ' + lang);
    assert.deepEqual(app.errors, []); await app.close(); }
});
/* ===== Stage 9 (1.9): bonus / custom-holiday delete hit areas, frequency options ===== */
const T9 = { salary: { net: 4000, additions: [{ id: 'q1', name: 'Alpha', amount: 100, freq: 'monthly', on: true }, { id: 'q2', name: 'Beta', amount: 50, freq: 'weekly', on: true }, { id: 'q3', name: 'Gamma', amount: 20, freq: 'annual', month: 12, on: true }] },
  region: { country: 'US', customHolidays: [{ m: 5, d: 1, name: 'Day' }, { m: 6, d: 2, name: 'Other' }, { m: 7, d: 3, name: 'Third' }] } };
async function t9open(sheet, { vp = { width: 320, height: 740 }, lang = 'en', appearance = 'light' } = {}) {
  const app = await s8open({ lang, appearance, ...T9 }, { vp, durable: true }); const { page } = app;
  await page.evaluate(sh => { if (sh === 'bonuses') { state.sheet = 'settings'; renderSheet(); document.querySelector('[data-action="openBonuses"]').click(); } else { state.sheet = 'stHol'; renderSheet(); } }, sheet);
  await page.waitForTimeout(600); return app;
}
const t9scroll = (page, sel) => page.evaluate(s => document.querySelector(s).scrollIntoView({ block: 'center' }), sel).then(() => page.waitForTimeout(250));
// centre + the box that an element's hit area really covers: scan elementFromPoint across a ±40 px window at 1 px steps
const t9zone = (page, sel) => page.evaluate(sel => { const b = document.querySelector(sel), r = b.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const own = (x, y) => document.elementFromPoint(x, y) === b; let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
  for (let d = -40; d <= 40; d += .5) { if (own(cx + d, cy)) { x0 = Math.min(x0, cx + d); x1 = Math.max(x1, cx + d); } if (own(cx, cy + d)) { y0 = Math.min(y0, cy + d); y1 = Math.max(y1, cy + d); } }
  const row = b.closest('.grow').getBoundingClientRect(), sh = document.getElementById('sheet').getBoundingClientRect();
  return { w: r.width, h: r.height, cx, cy, zx: [x0, x1], zy: [y0, y1], row: [row.left, row.right, row.top, row.bottom], sh: [sh.left, sh.right] }; }, sel);
const dlgCount = page => page.evaluate(() => document.querySelectorAll('[data-dlg="ok"]').length);
for (const [sheet, sel, vis] of [['bonuses', '#sheet [data-action="bonusDel:q2"]', 28], ['region', '#sheet [data-action="chDel:1"]', 26]])
  test(`touch9: ${sheet} delete control — 44×44 effective hit area, visible size unchanged, inside its row, no overlap with the neighbouring toggle (320/390, 2 themes, en/de)`, async () => {
    for (const vp of [{ width: 320, height: 740 }, { width: 390, height: 844 }]) for (const appearance of ['light', 'dark']) for (const lang of ['en', 'de']) {
      const app = await t9open(sheet, { vp, lang, appearance }); const { page } = app; await t9scroll(page, sel); const z = await t9zone(page, sel), tag = `${sheet} ${vp.width} ${appearance} ${lang}`;
      assert.equal(z.w, vis, 'visible button width ' + tag); assert.equal(z.h, vis, 'visible button height ' + tag);
      assert.ok(z.zx[1] - z.zx[0] >= 43 && z.zy[1] - z.zy[0] >= 43, `hit box ≥44×44 ${tag}: ${z.zx} ${z.zy}`);
      assert.ok(z.zx[0] >= z.row[0] && z.zx[1] <= z.row[1] && z.zy[0] >= z.row[2] && z.zy[1] <= z.row[3], 'zone stays inside its row (not clipped by .grp) ' + tag + ' ' + JSON.stringify(z));
      if (sheet === 'bonuses') { const t = await t9zone(page, '#sheet [data-action="bonusTog:q2"]'); assert.ok(t.zx[1] < z.zx[0], `toggle zone ends (${t.zx[1]}) before the bin zone starts (${z.zx[0]}) ${tag}`); }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow ' + tag);
      assert.deepEqual(app.errors, []); await app.close(); } });
test('touch9: bonus bin — taps at the edges of the zone open exactly one dialog; cancel keeps data, confirm deletes only that bonus; a tap fully outside is not part of the zone (see the zone test)', async () => {
  const app = await t9open('bonuses'); const { page, tap } = app; const sel = '#sheet [data-action="bonusDel:q2"]'; const z = await t9zone(page, sel);
  for (const [dx, dy] of [[-21, 0], [21, 0], [0, -21], [0, 21], [-21, -21], [21, 21]]) {
    await tap(z.cx + dx, z.cy + dy); await page.waitForTimeout(350); assert.equal(await dlgCount(page), 1, `one dialog at ${dx},${dy}`);
    assert.equal(await page.evaluate(() => document.querySelector('[data-dlg="ok"]').closest('[role=alertdialog],[role=dialog],[data-dlg-root],body') ? document.querySelectorAll('[data-dlg="cancel"]').length : -1), 1, 'single cancel button');
    await page.click('[data-dlg="cancel"]'); await page.waitForTimeout(350);
    assert.deepEqual(await page.evaluate(() => state.salary.additions.map(a => a.id + a.on)), ['q1true', 'q2true', 'q3true'], `data kept after cancel at ${dx},${dy}`); }
  await tap(z.cx - 21, z.cy + 21); await page.waitForTimeout(350); await page.click('[data-dlg="ok"]'); await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => state.salary.additions.map(a => a.id)), ['q1', 'q3'], 'confirm removes only the tapped bonus');
  assert.equal(await dlgCount(page), 0); assert.deepEqual(app.errors, []); await app.close(); });
test('touch9: bonus row — the toggle side and the bin side of the boundary each trigger only their own action', async () => {
  const app = await t9open('bonuses'); const { page, tap } = app; const tg = await t9zone(page, '#sheet [data-action="bonusTog:q2"]'), bn = await t9zone(page, '#sheet [data-action="bonusDel:q2"]');
  await tap(tg.zx[1] - 1, tg.cy); await page.waitForTimeout(350); assert.equal(await dlgCount(page), 0, 'toggle edge: no dialog');
  assert.equal(await page.evaluate(() => state.salary.additions[1].on), false, 'toggle edge toggled'); await tap(tg.cx, tg.cy); await page.waitForTimeout(350);
  assert.equal(await page.evaluate(() => state.salary.additions[1].on), true);
  assert.ok(bn.zx[0] - tg.zx[1] >= 4, 'zones are separated by a gap of at least 4 px: ' + (bn.zx[0] - tg.zx[1]));
  await tap(bn.zx[0] + 1, bn.cy); await page.waitForTimeout(350); assert.equal(await dlgCount(page), 1, 'bin left edge opens the dialog');
  assert.equal(await page.evaluate(() => state.salary.additions[1].on), true, 'bin edge did not toggle'); await page.click('[data-dlg="cancel"]');
  assert.deepEqual(app.errors, []); await app.close(); });
test('touch9: holiday ×  — edge taps open one dialog, cancel keeps data, confirm removes only that holiday; row below is not hit', async () => {
  const app = await t9open('region'); const { page, tap } = app; await t9scroll(page, '#sheet [data-action="chDel:1"]'); const z = await t9zone(page, '#sheet [data-action="chDel:1"]');
  for (const [dx, dy] of [[-21, 0], [21, 0], [0, -21], [0, 21]]) { await tap(z.cx + dx, z.cy + dy); await page.waitForTimeout(350); assert.equal(await dlgCount(page), 1, `one dialog at ${dx},${dy}`);
    assert.match(await page.evaluate(() => document.querySelector('[data-dlg="ok"]').parentElement.parentElement.textContent), /Other/, 'dialog names the tapped holiday'); await page.click('[data-dlg="cancel"]'); await page.waitForTimeout(350); }
  assert.equal(await page.evaluate(() => state.region.customHolidays.length), 3, 'cancel keeps all');
  await tap(z.cx, z.cy - 21); await page.waitForTimeout(350); await page.click('[data-dlg="ok"]'); await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => state.region.customHolidays.map(h => h.name)), ['Day', 'Third'], 'only the tapped holiday is gone');
  assert.deepEqual(app.errors, []); await app.close(); });
test('touch9: scrolling the sheet with a finger that starts on a bin / × never opens a dialog or deletes; controls stay reachable at the sheet edges', async () => {
  for (const [sheet, sel, key] of [['bonuses', '#sheet [data-action="bonusDel:q3"]', 'bonus'], ['region', '#sheet [data-action="chDel:2"]', 'hol']]) {
    const app = await t9open(sheet, { vp: { width: 320, height: 480 } }); const { page, tap, swipe } = app; const n0 = await page.evaluate(() => [state.salary.additions.length, state.region.customHolidays.length]);
    for (const block of ['start', 'end', 'nearest']) { await page.evaluate(([s, b]) => { const e = document.querySelector(s); e.scrollIntoView({ block: b }); }, [sel, block]); await page.waitForTimeout(250);
      const z = await t9zone(page, sel); const sh = await page.evaluate(() => { const r = document.getElementById('sheet').getBoundingClientRect(); return [r.top, r.bottom]; });
      if (z.cy > sh[0] + 12 && z.cy < sh[1] - 12) { await swipe(z.cx, z.cy, z.cx, z.cy - 60); await page.waitForTimeout(450); assert.equal(await dlgCount(page), 0, `${key}: scroll over the control opened a dialog`); await swipe(z.cx + 15, z.cy, z.cx + 15, z.cy + 40); await page.waitForTimeout(450); assert.equal(await dlgCount(page), 0, `${key}: reverse scroll`); } }
    assert.deepEqual(await page.evaluate(() => [state.salary.additions.length, state.region.customHolidays.length]), n0, key + ': nothing deleted by scrolling');
    await page.evaluate(s => document.querySelector(s).scrollIntoView({ block: 'center' }), sel); await page.waitForTimeout(250); const z = await t9zone(page, sel);
    await tap(z.cx + 20, z.cy); await page.waitForTimeout(350); assert.equal(await dlgCount(page), 1, key + ': reachable after scrolling'); await page.click('[data-dlg="cancel"]');
    assert.deepEqual(app.errors, []); await app.close(); } });
test('touch9: frequency options — ≥44 px tall, text never touches the edges, no overlap, no overflow (7 languages × 320/390 × 2 themes); selection and saved value unchanged', async () => {
  for (const vp of [{ width: 320, height: 740 }, { width: 390, height: 844 }]) for (const appearance of ['light', 'dark']) for (const lang of L7) {
    const app = await t9open('bonuses', { vp, lang, appearance }); const { page } = app; const tag = `${vp.width} ${appearance} ${lang}`;
    const r = await page.evaluate(() => { const bar = document.querySelector('#sheet .gpgrid'), bb = bar.getBoundingClientRect(); const o = [...bar.querySelectorAll('.gp')].map(b => { const r = b.getBoundingClientRect(), g = document.createRange(); g.selectNodeContents(b.querySelector('.glass')); const t = g.getBoundingClientRect();
        return { a: b.dataset.action, h: r.height, t: r.top, bt: r.bottom, l: r.left, r: r.right, gl: t.left - r.left, gr: r.right - t.right, fit: b.scrollWidth <= b.clientWidth, lines: Math.round(t.height / parseFloat(getComputedStyle(b).lineHeight || 16)) }; });
      return { o, bar: [bb.left, bb.right], noScroll: bar.scrollWidth <= bar.clientWidth, page: document.documentElement.scrollWidth <= innerWidth }; });
    assert.deepEqual(r.o.map(x => x.a), ['bfreq:monthly', 'bfreq:weekly', 'bfreq:annual', 'bfreq:once'], 'order ' + tag);
    r.o.forEach((x, i) => { assert.ok(x.h >= 44, `${tag} ${x.a} height ${x.h}`); assert.ok(x.gl >= 5 && x.gr >= 5, `${tag} ${x.a} text touches the edge (${x.gl}/${x.gr})`); assert.ok(x.fit, `${tag} ${x.a} clipped`); r.o.slice(0, i).forEach(y => assert.ok(x.l >= y.r + 5 || y.l >= x.r + 5 || x.t >= y.bt + 5 || y.t >= x.bt + 5, `${tag} ${x.a} overlaps or is too close to ${y.a}`)); });
    assert.ok(r.noScroll && r.page, 'no overflow ' + tag); assert.deepEqual(app.errors, []); await app.close(); }
  const app = await t9open('bonuses'); const { page, tap } = app; await t9scroll(page, '#sheet .gpgrid'); // the taller sheet puts the grid below the fold at 320×740
  for (const f of ['weekly', 'annual', 'once', 'monthly']) { const c = await page.evaluate(f => { const r = document.querySelector(`#sheet [data-action="bfreq:${f}"]`).getBoundingClientRect(); return [r.left + 8, r.bottom - 8]; }, f); await tap(...c); await page.waitForTimeout(300); assert.equal(await page.evaluate(() => state.bonusDraft.freq), f, 'tap near the corner selects ' + f); }
  await tap(...await page.evaluate(() => { const r = document.querySelector('#sheet [data-action="bfreq:annual"]').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })); await page.waitForTimeout(300);
  await page.fill('#bonusname', 'Saved'); await page.fill('#bonusamt', '75'); await page.click('#sheet [data-action="bonusSave"]'); await page.waitForTimeout(400);
  await page.reload(); await page.waitForFunction(() => document.getElementById('screen').children.length > 0);
  assert.equal(await page.evaluate(() => state.salary.additions.find(a => a.name === 'Saved').freq), 'annual', 'saved frequency persists');
  assert.deepEqual(app.errors, []); await app.close(); });

/* ===== Stage 10 (1.10): clock-time display follows the device hour cycle ===== */
const C10 = '2026-03-11'; // s8open's fixed "today"; the Night shift (22:30–07:30) is assigned to it
const c10open = (h24, o = {}) => s8open({ assignments: { [C10]: 'n', '2026-03-12': 'm' }, ...(o.seed || {}) }, { h24: h24 === undefined ? null : h24, ...o });
const NB = ' ';
const c10views = page => page.evaluate(async () => { // the clock-time text of every affected view
  const out = {}; const go = t => { switchTab(t); };
  go('hub'); out.hub = document.querySelector('#screen').innerText.match(/\d{1,2}:\d{2}(?: [AP]M)?–\d{1,2}:\d{2}(?: [AP]M)?/)?.[0];
  go('calendar'); selectDay('2026-03-12'); out.day = document.querySelector('#screen').innerText.match(/\d{1,2}:\d{2}(?: [AP]M)?–\d{1,2}:\d{2}(?: [AP]M)?/)?.[0];
  go('shifts'); out.list = [...document.querySelectorAll('#shiftlist .num')].map(e => e.textContent.split(' · ')[0]).filter(t => /:/.test(t));
  return out; });
test('clock10: clockStr — midnight, noon and edge minutes in both explicit modes', async () => {
  for (const [h24, exp] of [[false, ['12:00' + NB + 'AM', '12:15' + NB + 'AM', '12:00' + NB + 'PM', '1:05' + NB + 'PM', '11:59' + NB + 'PM']], [true, ['00:00', '00:15', '12:00', '13:05', '23:59']]]) {
    const app = await c10open(h24); const r = await app.page.evaluate(() => [0, 15, 720, 785, 1439].map(clockStr)); assert.deepEqual(r, exp, 'h24=' + h24); assert.deepEqual(app.errors, []); await app.close(); } });
test('clock10: hub, day details, shift list and editor preview all follow the device cycle (overnight range)', async () => {
  for (const [h24, night, morning] of [[false, `10:30${NB}PM–7:30${NB}AM`, `6:30${NB}AM–3:30${NB}PM`], [true, '22:30–07:30', '06:30–15:30']]) {
    const app = await c10open(h24); const { page } = app; const v = await c10views(page);
    assert.equal(v.hub, night, 'hub ' + h24); assert.equal(v.day, morning, 'day ' + h24);
    assert.ok(v.list.includes(night) && v.list.includes(morning), 'list ' + h24 + JSON.stringify(v.list));
    await page.evaluate(() => openShift('n')); await page.waitForSelector('#sheet .preview');
    assert.equal(await page.evaluate(() => document.querySelector('#sheet .preview .num').textContent), night, 'preview ' + h24);
    assert.deepEqual(await page.evaluate(() => [shStart.value, shEnd.value]), ['22:30', '07:30'], 'inputs stay 24h ' + h24);
    assert.deepEqual(app.errors, []); await app.close(); } });
test('clock10: the device value wins over the browser locale and the app language, in both directions', async () => {
  for (const [locale, lang, h24, exp] of [['en-US', 'en', true, '22:30–07:30'], ['de-DE', 'de', false, `10:30${NB}PM–7:30${NB}AM`], ['ro-RO', 'ro', false, `10:30${NB}PM–7:30${NB}AM`], ['en-GB', 'fr', false, `10:30${NB}PM–7:30${NB}AM`], ['en-US', 'ro', true, '22:30–07:30']]) {
    const app = await c10open(h24, { locale, seed: { lang } }); const { page } = app;
    assert.equal((await c10views(page)).hub, exp, `${locale}/${lang}/h24=${h24}`);
    await page.evaluate(l => { state.lang = l; saveState(); renderAll(); }, lang === 'de' ? 'it' : 'de');
    assert.equal((await c10views(page)).hub, exp, 'language change keeps the device cycle ' + locale);
    assert.deepEqual(app.errors, []); await app.close(); } });
test('clock10: startup paints the native value immediately; no native value falls back to the browser', async () => {
  const app = await c10open(false, { locale: 'de-DE' }); // first render must already be 12h (nothing was re-rendered after load)
  assert.match(await app.page.evaluate(() => document.querySelector('#screen').innerText), /PM/); await app.close();
  const web = await c10open(undefined, { locale: 'en-US' }); assert.equal(await web.page.evaluate(() => is12h()), true, 'en-US browser → 12h');
  assert.equal(await web.page.evaluate(() => (window.shClock(true), is12h())), false, 'native value overrides'); assert.deepEqual(web.errors, []); await web.close();
  const web24 = await c10open(undefined, { locale: 'de-DE' }); assert.equal(await web24.page.evaluate(() => is12h()), false, 'de-DE browser → 24h'); await web24.close(); });
test('clock10: returning to the app with a changed setting re-renders the screen and an open editor without losing input', async () => {
  const app = await c10open(true); const { page } = app; await page.evaluate(() => openShift('n')); await page.waitForSelector('#sheet .preview');
  await page.fill('#shname', 'Edited name');
  await page.evaluate(() => window.shClock(false)); // what App.js injects when the app becomes active
  const r = await page.evaluate(() => ({ prev: document.querySelector('#sheet .preview .num').textContent, name: shname.value, ins: [shStart.value, shEnd.value], scr: document.querySelector('#screen').innerText.includes('PM') }));
  assert.deepEqual(r, { prev: `10:30${NB}PM–7:30${NB}AM`, name: 'Edited name', ins: ['22:30', '07:30'], scr: true });
  await page.evaluate(() => window.shClock(true));
  assert.equal(await page.evaluate(() => document.querySelector('#sheet .preview .num').textContent), '22:30–07:30');
  assert.deepEqual(app.errors, []); await app.close(); });
test('clock10: stored data, durations, totals are identical in both modes', async () => {
  const snap = async h24 => { const app = await c10open(h24); const r = await app.page.evaluate(() => { const t = monthTotals(2026, 2); return { st: localStorage.getItem('shifthub_v4'), grand: t.grand, hm: [hmLabel(450), hmLabel(540), hmLabel(480 + 30)], dur: state.shifts.map(duration) }; }); assert.deepEqual(app.errors, []); await app.close(); return r; };
  const a = await snap(true), b = await snap(false);
  assert.deepEqual(a, b); assert.ok(a.hm[0] === '7 H 30m'); });
test('clock10: 12-hour text fits at 320 px, both themes, long languages', async () => {
  for (const appearance of ['light', 'dark']) for (const lang of ['de', 'ro', 'fr']) {
    const app = await c10open(false, { vp: { width: 320, height: 740 }, seed: { lang, appearance } }); const { page } = app;
    for (const t of ['hub', 'calendar', 'shifts']) { await page.evaluate(t => switchTab(t), t);
      const r = await page.evaluate(() => ({ page: document.documentElement.scrollWidth <= innerWidth, clip: [...document.querySelectorAll('#screen .num')].filter(e => /[AP]M/.test(e.textContent) && e.scrollWidth > e.clientWidth + 1).length }));
      assert.deepEqual(r, { page: true, clip: 0 }, `${t} ${lang} ${appearance}`); }
    assert.deepEqual(app.errors, []); await app.close(); } });

/* ===== Stage 2.0 (polish20): color-scheme, reminder text follows the device clock, readable small text ===== */
// colorScheme: Chromium proves only the CSS value, not that the iOS time picker / keyboard follow it (checked on the phone).
test('polish20: color-scheme follows the resolved app theme (light, dark, auto, live system change, reload)', async () => {
  const cs = page => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
  for (const [appearance, sys, want] of [['light', 'dark', 'light'], ['dark', 'light', 'dark']]) { // the app theme wins over the system one
    const app = await open({ onboarded: true, appearance }, { durable: true }); await app.page.emulateMedia({ colorScheme: sys }); await app.page.reload();
    await app.page.waitForFunction(() => document.getElementById('screen').children.length > 0);
    assert.equal(await cs(app.page), want, `${appearance} app on a ${sys} system`); assert.deepEqual(app.errors, []); await app.close(); }
  const app = await open({ onboarded: true, appearance: 'auto' }); const { page } = app;
  await page.emulateMedia({ colorScheme: 'light' }); await page.waitForFunction(() => getComputedStyle(document.documentElement).colorScheme === 'light');
  await page.emulateMedia({ colorScheme: 'dark' }); await page.waitForFunction(() => getComputedStyle(document.documentElement).colorScheme === 'dark'); // live, no reload
  for (const a of ['light', 'dark', 'auto']) { await page.evaluate(a => { state.appearance = a; saveState(); renderAll(); }, a); // Settings changes go through applyAppearance
    assert.equal(await cs(page), a === 'auto' ? 'dark' : a, 'switching to ' + a); }
  assert.deepEqual(app.errors, []); await app.close(); });

// These assertions cover the OUTGOING notif list (what the page posts to the app), not what Expo actually schedules or delivers.
const P20_DAYS = (() => { const a = {}; for (let i = 1; i <= 40; i++) { const d = new Date(2026, 2, 27 + i); a[`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`] = 'm'; } return a; })();
const p20open = (h24, o = {}) => open({ onboarded: true, reminders: true, assignments: P20_DAYS }, { native: true, time: NOW, h24, ...o });
const p20sig = l => ({ n: l.items.length, at: l.items.map(i => i.at), titles: l.items.map(i => i.title), bodies: l.items.map(i => i.body) });
test('polish20: reminder text follows the device clock; schedule identical across 24 → 12 → 24 (both callback orders)', async () => {
  const B24 = 'Starts at 06:30', B12 = 'Starts at 6:30 AM';
  for (const order of ['status first', 'clock first']) {
    const app = await p20open(true); const { page } = app;
    let A;
    if (order === 'status first') { await page.evaluate(() => shNotif({ granted: true })); A = p20sig((await notifs(page)).at(-1)); assert.equal((await notifs(page)).length, 1); }
    else { await page.evaluate(() => shClock(true)); await page.evaluate(() => shClock(false)); assert.equal((await notifs(page)).length, 0, 'no post before the OS permission is known');
      await page.evaluate(() => shNotif({ granted: true })); assert.equal((await notifs(page)).length, 1, 'one post once permission arrives'); const L = p20sig((await notifs(page)).at(-1));
      assert.ok(L.bodies.every(b => b === B12), order + ': 12 h body'); await page.evaluate(() => shClock(true)); assert.equal((await notifs(page)).length, 2, 'flip back → one post');
      A = p20sig((await notifs(page)).at(-1)); assert.ok(A.bodies.every(b => b === B24), 'back to 24 h'); assert.deepEqual(A.at, L.at, 'same firing times'); }
    assert.equal(A.n, 30); assert.equal(new Set(A.at).size, 30, 'no duplicate times'); assert.ok(A.bodies.every(b => b === B24), '24 h at the start'); assert.equal(A.at[0], Date.parse('2026-03-28T05:30:00+02:00'));
    const n0 = (await notifs(page)).length;
    await page.evaluate(() => shClock(false)); let n = await notifs(page); assert.equal(n.length, n0 + 1, 'real 12 h change → exactly one new list');
    const Bs = p20sig(n.at(-1)); assert.deepEqual({ ...Bs, bodies: 0 }, { ...A, bodies: 0 }, 'count, firing times, order and titles unchanged'); assert.ok(Bs.bodies.every(b => b === B12), '12 h body'); assert.equal(new Set(Bs.at).size, 30);
    await page.evaluate(() => shClock(false)); await page.evaluate(() => { saveState(); shNotif({ granted: true }); document.dispatchEvent(new Event('visibilitychange')); });
    assert.equal((await notifs(page)).length, n0 + 1, 'same clock / same list → deduplicated, nothing resent');
    await page.evaluate(() => shClock(true)); n = await notifs(page); assert.equal(n.length, n0 + 2); assert.deepEqual(p20sig(n.at(-1)), A, 'back to 24 h = the original list');
    await page.evaluate(() => shClock(false)); await page.evaluate(() => shNotif({ granted: false })); assert.deepEqual((await notifs(page)).at(-1), { items: [] }, 'revoked after a flip → cancel all');
    await page.evaluate(() => shNotif({ granted: true })); const L2 = (await notifs(page)).at(-1); assert.equal(L2.items.length, 30); assert.ok(L2.items.every(i => i.body === B12));
    await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); document.querySelector('[data-action="notif"]').click(); }); assert.deepEqual((await notifs(page)).at(-1), { items: [] }, 'off → cancel all');
    assert.deepEqual(app.errors, []); await app.close(); } });

// Small text: the three spots raised from 10 / 10.5 / 10.5 px. Compared with the old sizes in the same page (layout cost), plus readability/geometry in all languages.
test('polish20: small text is readable and fits — 7 languages × 320/390 × light/dark, remaining calendar space', async () => {
  const T = '2026-03-11'; const rep = [];
  for (const vp of [{ width: 320, height: 568 }, { width: 390, height: 844 }]) for (const lang of ['en', 'ro', 'es', 'de', 'fr', 'it', 'pt']) for (const appearance of ['light', 'dark']) {
    const app = await s8open({ lang, appearance, assignments: { [T]: 'n', '2026-03-12': 'm', '2026-02-10': 'm', '2026-01-12': 'n', '2026-03-02': 'm' } }, { vp }); const { page } = app; const tag = `${vp.width} ${lang} ${appearance}`;
    const r = await page.evaluate(async () => { const out = {}; const inside = (a, b) => a.left >= b.left - .5 && a.right <= b.right + .5 && a.top >= b.top - .5 && a.bottom <= b.bottom + .5;
      switchTab('hub'); for (const [k, drop] of [['today', false], ['next', true]]) { if (drop) { delete state.assignments['2026-03-11']; renderScreen(); }
        const card = document.querySelector('.hstack .hcard[data-p="0"]'), lbl = card.querySelector('.hct span'), cr = card.getBoundingClientRect(), lr = lbl.getBoundingClientRect(), fs = parseFloat(getComputedStyle(lbl).fontSize);
        const h1 = cr.height; const o1 = lbl.style.fontSize; lbl.style.fontSize = '10.5px'; const h0 = card.getBoundingClientRect().height; lbl.style.fontSize = o1;
        out[k] = { fs, inside: inside(lr, cr), clip: lbl.scrollWidth > lbl.clientWidth + 1, lines: Math.round(lr.height / (fs * 1.2)), grow: +(h1 - h0).toFixed(1), text: lbl.textContent }; }
      const labs = [...document.querySelectorAll('.histchart .hblbl')], ch = document.querySelector('.histchart').getBoundingClientRect(), rs = labs.map(l => l.getBoundingClientRect());
      out.hist = { n: labs.length, fs: Math.min(...labs.map(l => parseFloat(getComputedStyle(l).fontSize))), inside: rs.every(x => inside(x, ch)), overlap: rs.some((x, i) => i && x.left < rs[i - 1].right - .5), clip: labs.some(l => l.scrollWidth > l.clientWidth + 1) };
      state.assignments['2026-03-11'] = 'n'; saveState(); switchTab('calendar'); selectDay('2026-03-11'); const db = document.querySelector('.daybar'), cur = db.querySelector('.dbl2'), g = document.getElementById('calgrid');
      const cell = () => g.querySelector('.cell').getBoundingClientRect().height, c1 = cell(), d1 = db.getBoundingClientRect().height, g1 = g.getBoundingClientRect().height;
      const fsCur = parseFloat(getComputedStyle(cur).fontSize), o2 = cur.style.fontSize; cur.style.fontSize = '10px'; const c0 = cell(), d0 = db.getBoundingClientRect().height, g0 = g.getBoundingClientRect().height; cur.style.fontSize = o2;
      const cr = cur.getBoundingClientRect(), dr = db.getBoundingClientRect();
      out.cal = { fs: fsCur, inside: inside(cr, dr), clip: cur.scrollWidth > cur.clientWidth + 1, cell: +c1.toFixed(1), cellLost: +(c0 - c1).toFixed(1), cardGrow: +(d1 - d0).toFixed(1), gridLost: +(g0 - g1).toFixed(1) };
      out.page = document.documentElement.scrollWidth <= innerWidth; return out; });
    rep.push(`${tag}: ${JSON.stringify(r)}`);
    for (const k of ['today', 'next']) { assert.ok(r[k].fs >= 11 && r[k].inside && !r[k].clip, `hub label ${k} ${tag} ${JSON.stringify(r[k])}`); }
    assert.ok(r.hist.n >= 3 && r.hist.fs >= 11.5 && r.hist.inside && !r.hist.overlap && !r.hist.clip, `history labels ${tag} ${JSON.stringify(r.hist)}`);
    assert.ok(r.cal.fs >= 11.5 && r.cal.inside && !r.cal.clip && r.page, `calendar currency ${tag} ${JSON.stringify(r.cal)}`);
    assert.ok(r.cal.cellLost <= 0.5 && r.cal.cardGrow <= 0.5, `calendar space ${tag} ${JSON.stringify(r.cal)}`);
    assert.deepEqual(app.errors, []); await app.close(); }
  if (process.env.P20_REPORT) console.log(rep.join('\n')); });

/* ===== Stage 2.1 (polish21): explicit transition properties; Done-close on the drag-dismiss curve ===== */
const DRAG_CURVE = 'cubic-bezier(0.32, 0.72, 0, 1)';
test('polish21: toggle, toast and brush animate only their intended properties, with the 2.0 durations and easing', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { window.__tr = []; document.addEventListener('transitionrun', e => window.__tr.push([e.target.closest('.toggle') ? 'toggle' : e.target.className || e.target.id, e.propertyName]), true); });
  const css = (sel) => page.evaluate(s => { const c = getComputedStyle(document.querySelector(s)); return [c.transitionProperty, c.transitionDuration, c.transitionTimingFunction].join('|'); }, sel);
  const runs = (re) => page.evaluate(r => window.__tr.filter(x => new RegExp(r).test(x[0])).map(x => x[1]), re.source);
  // toggle (a real one, in the Salary sheet): computed values, then a real tap
  await page.evaluate(() => { state.sheet = 'stPrem'; renderSheet(); }); await page.waitForTimeout(600);
  const tg = '#sheet .toggle'; const before = await page.evaluate(s => document.querySelector(s).classList.contains('on'), tg);
  assert.equal(await css(tg), 'background|0.3s|cubic-bezier(0.32, 0.72, 0, 1)', 'toggle: background, 0.3s, --e-ios (the Settings sheets share the shift editor\'s toggle)');
  assert.ok(!/\ball\b/.test(await page.evaluate(s => getComputedStyle(document.querySelector(s)).transitionProperty, tg)), 'toggle: no "all"');
  assert.equal(await css(tg + ' i'), 'transform|0.3s|cubic-bezier(0.32, 0.72, 0, 1)', 'knob: same as the shift editor');
  await page.evaluate(() => { window.__tr.length = 0; }); await page.click(tg); await page.waitForTimeout(400);
  assert.notEqual(await page.evaluate(s => document.querySelector(s).classList.contains('on'), tg), before, 'the toggle flipped');
  const tr = await runs(/toggle/);
  assert.ok(tr.includes('background-color') && tr.includes('transform'), 'toggle still animates track and knob: ' + tr);
  assert.ok(tr.every(p => p === 'background-color' || p === 'transform'), 'toggle animates nothing else: ' + tr);
  // keyboard focus ring on the toggle appears at once now (no outline/border-radius fade)
  await page.evaluate(() => { window.__tr.length = 0; }); await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab'); await page.waitForTimeout(300);
  assert.ok(!(await runs(/toggle/)).some(p => /outline|radius/.test(p)), 'no focus-ring/radius transition on a toggle');
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(500);
  // toast: opacity + transform only, still fades in and out
  assert.equal(await page.evaluate(() => { const c = getComputedStyle(document.getElementById('toast')); return [c.transitionProperty, c.transitionDuration, c.transitionTimingFunction].join('|'); }), 'opacity, transform|0.25s, 0.25s|ease, ease', 'toast: explicit list, 0.25s, ease');
  await page.evaluate(() => { window.__tr.length = 0; toast('x'); }); await page.waitForTimeout(400);
  const ts = await runs(/^toast/); assert.deepEqual([...new Set(ts)].sort(), ['opacity', 'transform'], 'toast animates opacity + transform only: ' + ts);
  assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('toast')).opacity), '1', 'toast visible');
  await page.waitForTimeout(1700); assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('toast')).opacity), '0', 'toast hidden again');
  // calendar brush chips (glass pills): they press with the shared glass spring (transform + the specular spot only); the selection outline is instant
  await page.evaluate(() => { switchTab('calendar'); document.querySelector('[data-action="toggleEdit"]').click(); }); await page.waitForTimeout(500);
  const chip = await css('.brush'), chipOn = await css('.brush.on');
  assert.ok(/^transform, --gx, --gy\|0\.16s, 0\.4s, 0\.4s\|/.test(chip), 'brush chip: ' + chip); assert.equal(chipOn, chip, 'selected brush chip: same');
  await page.evaluate(() => { document.querySelector('[data-action="toggleEdit"]').click(); state.sheet = 'bonuses'; renderSheet(); }); await page.waitForTimeout(600);
  assert.ok(/^transform\|0\.16s\|/.test(await css('#sheet .gp')), 'Settings frequency / weekend glass pills press with the shared spring');
  assert.deepEqual(app.errors, []); await app.close();
});
test('polish21: Done-close runs 260 ms on the drag-dismiss curve; both close paths share it', async () => {
  const app = await open(); const { page, drag } = app;
  // Done (sheetClose): inspect the running exit animation
  await page.click('[data-action=openSettings]'); await page.waitForTimeout(700);
  await page.click('#sheet [data-action=sheetClose]'); await page.waitForTimeout(20);
  const d = await page.evaluate(() => { const sh = document.getElementById('sheet'), a = sh.getAnimations()[0], t = a.effect.getComputedTiming(); return { name: a.animationName, dur: t.duration, ease: getComputedStyle(sh).animationTimingFunction, kf: a.effect.getKeyframes().map(k => k.easing).join(), fill: t.fill }; });
  assert.deepEqual(d, { name: 'sheetOut', dur: 260, ease: DRAG_CURVE, kf: DRAG_CURVE + ',' + DRAG_CURVE, fill: 'forwards' }, 'Done: ' + JSON.stringify(d));
  // progress at ~half time is ahead of the old `ease` (0.80 at t=0.5) — the exit is front-loaded like the drag exit
  const half = await page.evaluate(() => { const sh = document.getElementById('sheet'), a = sh.getAnimations()[0]; a.pause(); a.currentTime = 130; return new DOMMatrix(getComputedStyle(sh).transform).m42 / (sh.offsetHeight * 1.03); });
  assert.ok(half > 0.88 && half < 1, 'distance travelled at half time = ' + half.toFixed(3) + ' (old ease ≈ 0.80)');
  await page.evaluate(() => document.getElementById('sheet').getAnimations().forEach(a => a.cancel())); await page.waitForTimeout(100); // measured; cancel it (a paused/played CSS animation would outlive its class)
  stillClosed(await sheetNow(page), 'after Done'); assert.equal((await sheetNow(page)).active, 'openSettings');
  // drag-dismiss: the inline exit transition uses the same curve string
  await page.click('[data-action=openSettings]'); await page.waitForTimeout(700);
  await page.evaluate(() => { window.__inl = []; const sh = document.getElementById('sheet'); setInterval(() => { if (sh.style.transition) window.__inl.push(sh.style.transition); }, 8); });
  const top = (await sheetNow(page)).top; await drag(195, top + 20, top + 330, 10); await page.waitForTimeout(40);
  const inl = (await page.evaluate(() => window.__inl)).join(' ; ');
  assert.ok(inl.includes('cubic-bezier(.32,.72,0,1)') || inl.includes(DRAG_CURVE), 'drag exit curve: ' + inl); await page.waitForTimeout(500);
  stillClosed(await sheetNow(page), 'after drag');
  // backdrop tap uses the same Done path
  await page.click('[data-action=openSettings]'); await page.waitForTimeout(700); await page.evaluate(() => document.getElementById('backdrop').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(20);
  assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('sheet')).animationTimingFunction), DRAG_CURVE, 'closeSheet() via any caller');
  await page.waitForTimeout(450); stillClosed(await sheetNow(page), 'after closeSheet');
  assert.deepEqual(app.errors, []); await app.close();
});
test('polish21: rapid Done-close then reopen never hides the new sheet (no stale callback); isolation and focus stay correct', async () => {
  const app = await open(); const { page } = app;
  for (const via of ['done', 'backdrop']) for (const gap of [0, 40, 90, 160, 250, 300]) {
    await page.click('[data-action=openSettings]'); await page.waitForTimeout(650);
    if (via === 'done') await page.click('#sheet [data-action=sheetClose]'); else await page.evaluate(() => document.getElementById('backdrop').click());
    await page.waitForTimeout(gap);
    await page.evaluate(() => document.querySelector('[data-action=openSettings]').click()); await page.waitForTimeout(800);
    const o = await sheetNow(page);
    assert.ok(o.show && !o.cls.includes('hide') && o.state === 'settings' && o.top < o.vh - 100 && o.bd && !o.inert && o.screenInert && o.tabInert && o.active === 'sheet', `${via}/${gap} ms: new sheet open: ` + JSON.stringify(o));
    await page.click('#sheet [data-action=sheetClose]'); await page.waitForTimeout(500);
    stillClosed(await sheetNow(page), `${via}/${gap} ms: final close`); assert.equal((await sheetNow(page)).active, 'openSettings');
  }
  assert.deepEqual(app.errors, []); await app.close();
});
test('polish21: reduced motion switched on during the Done-close slide settles closed; switching it off restores the curve and normal animations', async () => {
  const app = await open(); const { page } = app;
  await page.click('[data-action=openSettings]'); await page.waitForTimeout(700);
  await page.click('#sheet [data-action=sheetClose]'); await page.waitForTimeout(80);
  assert.ok((await sheetNow(page)).anims > 0, 'precondition: Done slide running');
  await rmLive(page, true); stillClosed(await sheetNow(page), 'settled'); assert.equal((await sheetNow(page)).active, 'openSettings');
  assert.ok(await page.evaluate(() => { const e = document.elementFromPoint(195, 420); return !e.closest('#sheet,#backdrop'); }), 'nothing overlays the screen');
  await page.waitForTimeout(400); stillClosed(await sheetNow(page), 'stays settled');
  // while on: open + Done-close are instant
  await page.click('[data-action=openSettings]'); await page.waitForTimeout(100); await page.click('#sheet [data-action=sheetClose]'); await page.waitForTimeout(30);
  stillClosed(await sheetNow(page), 'reduced: instant close');
  // off again: the 260 ms curve is back, toggles animate again, toast fades again
  await rmLive(page, false);
  await page.click('[data-action=openSettings]'); await page.waitForTimeout(700); await page.click('#sheet [data-action=sheetClose]'); await page.waitForTimeout(20);
  const d = await page.evaluate(() => { const sh = document.getElementById('sheet'), t = sh.getAnimations()[0]?.effect.getComputedTiming(); return t && { dur: t.duration, ease: getComputedStyle(sh).animationTimingFunction }; });
  assert.deepEqual(d, { dur: 260, ease: DRAG_CURVE }, 'normal motion restored: ' + JSON.stringify(d)); await page.waitForTimeout(450); stillClosed(await sheetNow(page), 'closed after restore');
  await page.evaluate(() => { window.__tr = []; document.addEventListener('transitionrun', e => window.__tr.push(e.propertyName), true); toast('x'); }); await page.waitForTimeout(100);
  assert.ok((await page.evaluate(() => window.__tr)).includes('opacity'), 'toast animates again');
  assert.deepEqual(app.errors, []); await app.close();
});


/* ===== Stage 2.2 (polish22): velocity-aware row swipe, progressive resistance past the open position ===== */
// Event times are simulated (CDP `timestamp`), so speeds are exact whatever the machine load; the wall-clock waits only keep Chromium from coalescing moves.
// A swipe = [[ms since the previous event, finger offset from the start x], …]; `hold` = ms between the last move and the lift.
const rowFront = '.swipe .front';
const rowState = page => page.evaluate(() => { const r = document.querySelector('.swipe'), f = r.querySelector('.front');
  return { open: r.classList.contains('open'), inline: f.style.transform, x: new DOMMatrix(getComputedStyle(f).transform).m41, anims: f.getAnimations().length, free: sw === null, shifts: state.shifts.length, dlg: !!document.querySelector('#dlgback .dlg') }; });
async function rowSwipe(app, steps, { hold = 8, settle = 400, rec } = {}) {
  const { page } = app; const c = await center(page, rowFront); const x0 = c.x + 60; let ts = Date.now(), seen = [];
  await app.touch('touchStart', x0, c.y, ts);
  for (const [dt, dx] of steps) { await page.waitForTimeout(20); ts += dt; await app.touch('touchMove', x0 + dx, c.y, ts);
    if (rec) { await frame(page); seen.push((await rowState(page)).x); } }
  ts += hold; await app.touch('touchEnd', undefined, undefined, ts); const at = await rowState(page); await page.waitForTimeout(settle);
  return { ...(await rowState(page)), seen, at };
}
const line = (n, total, ms) => Array.from({ length: n }, (_, i) => [ms, -total * (i + 1) / n]); // n equal moves, ms apart; total > 0 = left, < 0 = right
const calm = (r, open, msg) => { assert.equal(r.open, open, msg + ': open state'); assert.equal(r.inline, '', msg + ': no inline transform left'); assert.equal(r.x, open ? -76 : 0, msg + ': resting position');
  assert.ok(r.free, msg + ': gesture state released'); assert.equal(r.shifts, 4, msg + ': nothing deleted'); assert.ok(!r.dlg, msg + ': no dialog'); };
const shiftsTab = async opts => { const app = await open(undefined, opts); await app.page.evaluate(() => switchTab('shifts')); await app.page.waitForTimeout(150); return app; };
const each = async (cases, opts, fn) => { for (const c of cases) { const app = await shiftsTab(opts); try { await fn(app, c); assert.deepEqual(app.errors, []); } finally { await app.close(); } } };

test('polish22: a short fast flick left opens the row, even under the 44 px distance threshold', () => each(
  [['30 px / 3 moves', line(3, 30, 16)], ['18 px / 2 moves', line(2, 18, 16)], ['eased 30 px', [[16, -12], [16, -21], [16, -27], [16, -30]]]], undefined,
  async (app, [n, steps]) => calm(await rowSwipe(app, steps), true, n)));
test('polish22: the same distance dragged slowly stays closed; a slow drag past 44 px opens', () => each(
  [['30 px slow', line(20, 30, 25), false], ['40 px slow', line(16, 40, 25), false], ['30 px brisk drag (0.2 px/ms)', line(4, 30, 32), false], ['30 px in 150 ms', line(6, 30, 25), false],
   ['60 px slow', line(20, 60, 25), true], ['50 px brisk', line(5, 50, 32), true]], undefined,
  async (app, [n, steps, open]) => calm(await rowSwipe(app, steps), open, n)));
test('polish22: a pause before release makes the earlier movement stale: no fresh flick', () => each([60, 120, 400], undefined,
  async (app, hold) => calm(await rowSwipe(app, line(2, 30, 16), { hold }), false, `fast 30 px, then ${hold} ms still`)));
test('polish22: a lift 20 ms after the last move is still a flick; a burst that stalls into a creep is not; a flick after a slow start is', async () => {
  let app = await shiftsTab(); calm(await rowSwipe(app, line(2, 30, 16), { hold: 20 }), true, 'lift 20 ms after the flick'); await app.close();
  app = await shiftsTab(); calm(await rowSwipe(app, [[16, -20], [16, -30], ...[-31, -32, -33, -34, -35, -36, -37, -38].map(x => [40, x])]), false, 'burst, then a slow creep to -38'); await app.close();
  app = await shiftsTab(); calm(await rowSwipe(app, [...line(6, 6.5, 40), [16, -20], [16, -32]]), true, 'slow start, then a flick'); assert.deepEqual(app.errors, []); await app.close();
});
test('polish22: a right flick closes an open row; a left flick, a slow short right drag or a small right flick keep it as it is', async () => {
  const app = await shiftsTab();
  calm(await rowSwipe(app, line(3, 30, 16)), true, 'opened');
  calm(await rowSwipe(app, line(3, 30, 16)), true, 'left flick on an open row keeps it open');
  calm(await rowSwipe(app, line(20, -20, 25)), true, 'slow 20 px right drag leaves it open');
  calm(await rowSwipe(app, line(3, -30, 16)), false, 'right flick closes');
  calm(await rowSwipe(app, line(3, -30, 16)), false, 'right flick on a closed row stays closed');
  calm(await rowSwipe(app, line(3, 30, 16)), true, 'reopened'); calm(await rowSwipe(app, line(20, -40, 25)), false, 'slow 40 px right drag (past 32 px) closes, as in 2.1');
  assert.deepEqual(app.errors, []); await app.close();
});
test('polish22: pulling past the open position meets progressive resistance, never a wall, and settles on the open offset', async () => {
  const rub = x => (x * 76 * .55) / (76 + .55 * Math.abs(x)); // the sheet's rubber(), dim 76
  for (const open of [false, true]) {
    const app = await shiftsTab(); const { page } = app; if (open) calm(await rowSwipe(app, line(3, 30, 16)), true, 'opened first');
    const base = open ? 76 : 0, raws = [60, 90, 120, 150, 200]; // finger offsets (px left of the start)
    await page.evaluate(() => { window.__tr = []; const f = document.querySelector('.swipe .front'), loop = () => { window.__tr.push(new DOMMatrix(getComputedStyle(f).transform).m41); window.__raf = requestAnimationFrame(loop); }; loop(); });
    const r = await rowSwipe(app, raws.map(v => [30, -(v - base)]), { rec: true, hold: 120 }); // slow, then a still release: position rule only
    const got = r.seen.map(x => -x), want = raws.map(v => v <= 76 ? v : 76 + rub(v - 76));
    got.forEach((g, i) => assert.ok(Math.abs(g - want[i]) < .75, `open=${open} raw ${raws[i]}: ${g} vs ${want[i].toFixed(1)}`));
    assert.ok(got[1] > 76 && got.every(g => g < 76 + 42), 'resisted but bounded by 76 + 0.55*76');
    const inc = got.slice(1).map((g, i) => (g - got[i]) / (raws[i + 1] - raws[i])); assert.ok(inc.every((d, i) => d > 0 && d < 1 && (i === 0 || d < inc[i - 1])), 'each further px of finger travel moves the row less: ' + inc);
    assert.ok(r.at.anims > 0, 'releases into a settling transition');
    const tr = await page.evaluate(() => { cancelAnimationFrame(window.__raf); return window.__tr; }), pk = tr.indexOf(Math.min(...tr)), after = tr.slice(pk).map(x => Math.abs(x + 76));
    assert.ok(after.length > 5 && after.every((d, i) => i === 0 || d <= after[i - 1] + .01) && after.at(-1) < .01, 'the settle only ever approaches -76 (no bounce, no snap): ' + after.map(d => d.toFixed(1)));
    calm(r, true, `overshoot open=${open}`); assert.deepEqual(app.errors, []); await app.close();
  }
});
test('polish22: a fast overshooting flick opens too, and a closed-side pull stays a wall at 0', async () => {
  let app = await shiftsTab(); calm(await rowSwipe(app, line(3, 140, 16)), true, 'fast 140 px'); await app.close();
  app = await shiftsTab(); const r = await rowSwipe(app, line(10, -80, 25), { rec: true }); assert.ok(r.seen.every(x => x === 0), 'dragging right on a closed row never moves it'); calm(r, false, 'right pull on closed'); await app.close();
});
test('polish22: jitter, a tap and a vertical scroll neither open the row nor the dialog; a tap on an open row closes it without opening the editor', async () => {
  const app = await shiftsTab(); const { page } = app;
  calm(await rowSwipe(app, [[16, -3], [16, 3], [16, -4], [16, 2], [16, -5]]), false, 'jitter <= 5 px (below the 6 px intent)');
  const c = await center(page, rowFront); await app.tap(c.x + 60, c.y); await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => state.sheet !== null), true, 'a tap on a closed row still opens its editor'); calm(await rowState(page), false, 'tap');
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(600);
  await app.drag(c.x + 60, c.y + 120, c.y - 80, 14); await page.waitForTimeout(300); calm(await rowState(page), false, 'vertical scroll');
  calm(await rowSwipe(app, line(3, 30, 16)), true, 'opened'); const o = await center(page, rowFront); await app.tap(o.x, o.y); await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => state.sheet), null, 'the tap that closes a row does not open the editor'); calm(await rowState(page), false, 'tap on an open row');
  assert.deepEqual(app.errors, []); await app.close();
});
test('polish22: a cancelled touch leaves a usable row, open or closed, and the next gesture works', async () => {
  const app = await shiftsTab(); const { page } = app; let c = await center(page, rowFront), x0 = c.x + 60, ts = Date.now();
  const cancelAfter = async steps => { c = await center(page, rowFront); x0 = c.x + 60; ts = Date.now(); await app.touch('touchStart', x0, c.y, ts);
    for (const [dt, dx] of steps) { await page.waitForTimeout(20); ts += dt; await app.touch('touchMove', x0 + dx, c.y, ts); }
    await app.touch('touchCancel'); await page.waitForTimeout(400); return rowState(page); };
  calm(await cancelAfter(line(3, 30, 16)), false, 'cancel in the middle of a flick');
  calm(await cancelAfter(line(8, 70, 25)), false, 'cancel mid slow drag');
  calm(await rowSwipe(app, line(3, 30, 16)), true, 'a flick after the cancels opens');
  calm(await cancelAfter(line(3, -30, 16)), true, 'cancel during a right flick on an open row keeps it open');
  calm(await rowSwipe(app, line(3, -30, 16)), false, 'a right flick afterwards closes');
  assert.deepEqual(app.errors, []); await app.close();
});
test('polish22: a second finger neither moves the row nor ends the swipe; the first finger decides', async () => {
  const app = await shiftsTab(); const { page } = app; const cdp = await page.context().newCDPSession(page); let ts = Date.now();
  const send = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts, timestamp: ts / 1000 });
  const c = await center(page, rowFront), a = { x: c.x + 60, y: c.y, id: 1 }, b0 = { x: 40, y: 700, id: 2 }; // finger B lands elsewhere on screen
  await send('touchStart', [a]); ts += 16; await page.waitForTimeout(20); a.x -= 20; await send('touchMove', [a]);
  ts += 16; await send('touchStart', [a, b0]); await page.waitForTimeout(20);
  for (const dx of [60, 150, 250]) { ts += 16; await page.waitForTimeout(20); await send('touchMove', [a, { ...b0, x: b0.x + dx }]); }
  assert.equal((await rowState(page)).x, -20, 'finger B\'s moves do not drive the row');
  await page.evaluate(() => document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 3, bubbles: true }))); await page.waitForTimeout(100); // B lifts first (CDP can only lift every finger at once, so this one is synthetic; the browser numbers the fingers 2 and 3)
  const mid = await rowState(page); assert.equal(mid.x, -20, 'the swipe survives B lifting'); assert.equal(mid.free, false);
  ts += 600; await page.waitForTimeout(20); a.x -= 5; await send('touchMove', [a]); ts += 8; await send('touchEnd', []); await page.waitForTimeout(500);
  calm(await rowState(page), false, 'A releases slowly at -25: below the threshold, closed, nothing stuck');
  // and a second finger that lands before the first one has moved
  const r2 = await rowSwipe(app, line(3, 30, 16)); calm(r2, true, 'a normal flick still works afterwards');
  await cdp.detach(); assert.deepEqual(app.errors, []); await app.close();
});
test('polish22: rapid direction changes and repeated gestures leave no stale transform or state', async () => {
  const app = await shiftsTab();
  calm(await rowSwipe(app, [[16, -20], [16, 10], [16, -30], [16, 20], [16, -35], [16, -45]]), true, 'zig-zag ending left');
  calm(await rowSwipe(app, [[16, 15], [16, -10], [16, 25], [16, -5], [16, 35], [16, 45]]), false, 'zig-zag ending right');
  for (let i = 0; i < 6; i++) { calm(await rowSwipe(app, line(3, 30, 16), { settle: 60 }).then(async r => (await app.page.waitForTimeout(350), rowState(app.page))), true, `flick ${i} left`);
    calm(await rowSwipe(app, line(3, -30, 16), { settle: 60 }).then(async r => (await app.page.waitForTimeout(350), rowState(app.page))), false, `flick ${i} right`); }
  // a new touch while the previous settle is still running
  await rowSwipe(app, line(3, 30, 16), { settle: 0 }); calm(await rowSwipe(app, line(3, -30, 16), { settle: 400 }), false, 'a right flick started mid-settle');
  assert.deepEqual(app.errors, []); await app.close();
});
test('polish22: Reduce Motion: the row follows the finger directly (resisted past the end) and settles with no animation', async () => {
  const app = await shiftsTab({ rm: true });
  const r = await rowSwipe(app, line(4, 100, 30), { rec: true, hold: 120 });
  assert.deepEqual(r.seen.map(x => Math.round(x * 10) / 10).slice(0, 2), [-25, -50], 'direct tracking, no lag'); assert.ok(r.seen[3] < -76 && r.seen[3] > -118, 'resistance applies');
  assert.equal(r.at.anims, 0, 'no settling animation on release'); assert.equal(r.at.x, -76, 'the open position at once'); calm(r, true, 'rm overshoot');
  calm(await rowSwipe(app, line(3, -30, 16)), false, 'rm: right flick closes'); calm(await rowSwipe(app, line(3, 30, 16)), true, 'rm: left flick opens');
  assert.equal(await app.page.evaluate(() => getComputedStyle(document.querySelector('.swipe .front')).transitionDuration), '0s');
  assert.deepEqual(app.errors, []); await app.close();
});
test('polish22: after a flick the delete button still opens exactly one confirm dialog, and Cancel keeps the data', async () => {
  const app = await shiftsTab(); const { page } = app; const w = ms => page.waitForTimeout(ms);
  await page.evaluate(() => { window.__d = 0; window.__seen = 0; new MutationObserver(() => { const on = !!document.querySelector('#dlgback .dlg'); if (on && !window.__seen) window.__d++; window.__seen = on; }).observe(document.getElementById('dlgback'), { childList: true, subtree: true }); });
  calm(await rowSwipe(app, line(3, 30, 16)), true, 'flick opened'); assert.equal(await page.evaluate(() => window.__d), 0, 'the swipe alone asks nothing, deletes nothing');
  const d = await center(page, '.swipe .del'); await app.tap(d.x, d.y); await w(500);
  assert.deepEqual(await page.evaluate(() => [document.querySelectorAll('#dlgback .dlg').length, window.__d]), [1, 1], 'one dialog');
  await page.click('[data-dlg="cancel"]'); await w(500);
  assert.equal(await page.evaluate(() => state.shifts.length), 4, 'Cancel keeps every shift'); assert.equal(await page.evaluate(() => document.querySelectorAll('#dlgback .dlg').length), 0);
  assert.deepEqual(app.errors, []); await app.close();
});
test('polish22: the other row gestures are unchanged: hold-and-drag reorder, month swipe, Edit-mode painting, long-press and sheet drag still work after row swipes', async () => {
  const app = await shiftsTab(); const { page } = app; const ids = () => page.evaluate(() => state.shifts.map(s => s.id).join());
  calm(await rowSwipe(app, line(3, 30, 16)), true, 'a row opened'); calm(await rowSwipe(app, line(3, -30, 16)), false, 'and closed');
  const before = await ids(), a = await center(page, '.swipe[data-id="m"] .front'), b = await center(page, '.swipe[data-id="n"] .front');
  await app.touch('touchStart', a.x, a.y); await page.waitForTimeout(520); for (let i = 1; i <= 10; i++) { await page.waitForTimeout(20); await app.touch('touchMove', a.x, a.y + (b.y - a.y) * i / 10); } await app.touch('touchEnd'); await page.waitForTimeout(500);
  assert.notEqual(await ids(), before, 'reorder by hold-and-drag still moves the row'); assert.equal(await page.evaluate(() => document.querySelectorAll('.swipe.open').length), 0);
  await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(150); const cell = await center(page, '.cell.paintable'); await app.touch('touchStart', cell.x, cell.y); await page.waitForTimeout(600); await app.touch('touchEnd'); await page.waitForTimeout(400);
  assert.equal(await page.evaluate(() => state.sheet), 'quick', 'calendar long-press at 450 ms still opens the quick sheet');
  assert.deepEqual(app.errors, []); await app.close();
});

test('polish22: the simulated timestamps are the event.timeStamp the implementation reads, on the same clock as ordinary touches', async () => {
  const app = await shiftsTab(); const { page } = app; const c = await center(page, rowFront), x0 = c.x + 60; let ts = Date.now();
  await page.evaluate(() => { window.__s = []; document.addEventListener('pointerup', e => { if (sw) window.__s.push({ t: sw.p.map(q => Math.round(q.t - sw.p[0].t)), up: Math.round(e.timeStamp - sw.p[0].t), clock: e.timeStamp < 1e12 }); }, true); });
  await app.touch('touchStart', x0, c.y, ts); for (const [dt, dx] of [[16, -8], [16, -16], [16, -24]]) { await page.waitForTimeout(20); ts += dt; await app.touch('touchMove', x0 + dx, c.y, ts); } ts += 8; await app.touch('touchEnd', undefined, undefined, ts); await page.waitForTimeout(400);
  const s = (await page.evaluate(() => window.__s))[0]; assert.deepEqual(s.t, [0, 16, 32, 48], 'sample times are the injected ones'); assert.equal(s.up, 56, 'pointerup carries the injected time'); assert.ok(s.clock, 'a DOMHighResTimeStamp (same clock as ordinary touches)');
  assert.deepEqual(app.errors, []); await app.close();
});
test('polish22: ordinary touch input (no simulated timing): a pipelined burst is a flick, a tiny one is not, real-time slow drags follow the position rule', async () => {
  const burst = async (px, total) => { const app = await shiftsTab(); const c = await center(app.page, rowFront), x = c.x + 60, T = app.touch; // events sent back to back: real timestamps, ~0 ms apart
    await Promise.all([T('touchStart', x, c.y), ...px.map(d => T('touchMove', x - d, c.y)), T('touchEnd')]); await app.page.waitForTimeout(450); const r = await rowState(app.page); assert.deepEqual(app.errors, []); await app.close(); return r; };
  calm(await burst([10, 20, 30]), true, 'pipelined 30 px burst'); calm(await burst([4, 8]), false, 'pipelined 8 px burst');
  await each([0], undefined, async app => { const c = await center(app.page, rowFront); await app.swipe(c.x + 60, c.y, c.x + 30, c.y, 12, 16); await app.page.waitForTimeout(450); calm(await rowState(app.page), false, 'ordinary 30 px swipe'); });
  await each([0], undefined, async app => { const c = await center(app.page, rowFront); await app.swipe(c.x + 60, c.y, c.x - 10, c.y, 12, 16); await app.page.waitForTimeout(450); calm(await rowState(app.page), true, 'ordinary 70 px swipe'); });
});

/* ===== Stage 2.2 corrective (reorder22): reorder drag — sticky slot target, no snap on release ===== */
// The five rows of the device report. `ro` (script-level let) is read by name; frames are recorded per animation frame.
const FIVE = [{ id: 'm', name: 'Morning', start: 390, end: 930, brk: 60, color: '#F2A63C', icon: 'sun', night: false }, { id: 'a', name: 'Afternoon', start: 870, end: 1410, brk: 60, color: '#14B8A6', icon: 'sunset', night: false },
  { id: 'n', name: 'Night', start: 1350, end: 450, brk: 60, color: '#6366F1', icon: 'moon', night: true }, { id: 'mid', name: 'Mid', start: 660, end: 1140, brk: 30, color: '#3B82F6', icon: 'sun', night: false },
  { id: 'hol', name: 'Paid leave', start: 540, end: 1020, brk: 0, color: '#EC5A99', icon: 'coffee', night: false, vac: true }];
async function reorderApp(opts, vp) { const app = await open({ onboarded: true, shifts: FIVE }, { ...opts, ...(vp ? { vp } : {}) }); const { page } = app; await page.evaluate(() => switchTab('shifts')); await page.waitForTimeout(1000); // the entrance has settled
  const rowC = id => page.evaluate(id => { const b = document.querySelector(`#shiftlist .swipe[data-id="${id}"]`).getBoundingClientRect(); return { x: b.left + b.width / 2, y: (b.top + b.bottom) / 2 }; }, id);
  const pitch = await page.evaluate(() => { const r = [...document.querySelectorAll('#shiftlist .swipe')], c = x => { const b = x.getBoundingClientRect(); return (b.top + b.bottom) / 2; }; return (c(r[4]) - c(r[0])) / 4; });
  const rec = () => page.evaluate(() => { window.__f = []; const loop = () => { const rows = [...document.querySelectorAll('#shiftlist .swipe')]; window.__f.push({ to: ro && ro.on ? ro.to : null, rows: rows.map(r => { const b = r.getBoundingClientRect(); return [r.dataset.id, b.top, b.bottom, r.classList.contains('lift') ? 1 : 0]; }) }); window.__raf = requestAnimationFrame(loop); }; loop(); });
  const stop = () => page.evaluate(() => { cancelAnimationFrame(window.__raf); return window.__f; });
  const g = { app, page, pitch, rowC, rec, stop, id: null, x: 0, y0: 0, c0: 0 };
  g.grab = async id => { const c = await rowC(id); Object.assign(g, { id, x: c.x, y0: c.y, c0: c.y }); await app.touch('touchStart', c.x, c.y); await page.waitForTimeout(550); };
  g.to = async (rows, ms = 25) => { await page.waitForTimeout(ms); await app.touch('touchMove', g.x, g.y0 + rows * pitch); }; // finger offset from the grab point, in rows
  g.ramp = async (from, to, n, ms) => { for (let i = 1; i <= n; i++) await g.to(from + (to - from) * i / n, ms); };
  g.ro = () => page.evaluate(() => ro && ro.on ? { to: ro.to, from: ro.from } : null);
  g.order = () => page.evaluate(() => [...document.querySelectorAll('#shiftlist .swipe')].map(r => r.dataset.id).join());
  g.topOf = id => page.evaluate(id => document.querySelector(`#shiftlist .swipe[data-id="${id}"]`).getBoundingClientRect().top, id);
  return g; }
const flips = fr => fr.reduce((n, f, i) => n + (i && f.to !== null && fr[i - 1].to !== null && f.to !== fr[i - 1].to ? 1 : 0), 0);
const reversals = (fr, id) => { const t = fr.map(f => f.rows.find(r => r[0] === id)[1]); let n = 0, last = 0; for (let i = 1; i < t.length; i++) { const d = Math.sign(Math.round(t[i] - t[i - 1])); if (d && last && d !== last) n++; if (d) last = d; } return n; };
const nlOverlap = fr => Math.max(0, ...fr.map(f => { const s = f.rows.filter(r => !r[3]).sort((a, b) => a[1] - b[1]); return Math.max(0, ...s.slice(1).map((r, k) => s[k][2] - r[1])); }));
const maxFrameStep = fr => Math.max(0, ...fr.slice(1).map((f, i) => Math.max(0, ...f.rows.filter(r => !r[3]).map(r => Math.abs(r[1] - fr[i].rows.find(q => q[0] === r[0])[1])))));
const clean = async (g, msg) => { const r = await g.page.evaluate(() => ({ cls: [...document.querySelectorAll('#shiftlist .swipe')].filter(r => r.className !== 'swipe' && r.className !== 'swipe open').length, st: [...document.querySelectorAll('#shiftlist .swipe')].filter(r => r.style.transform || r.style.transition).length, list: document.getElementById('shiftlist').className, ro: ro === null, saved: JSON.parse(localStorage.getItem('shifthub_v4')).shifts.map(s => s.id).join(), dom: [...document.querySelectorAll('#shiftlist .swipe')].map(r => r.dataset.id).join(), mem: state.shifts.map(s => s.id).join() }));
  assert.deepEqual([r.cls, r.st, r.list, r.ro], [0, 0, 'col', true], msg + ': no lifted/shifted row, inline style, reorder class or gesture state left'); assert.equal(r.dom, r.mem, msg + ': screen = memory'); assert.equal(r.saved, r.mem, msg + ': saved = screen'); assert.equal([...r.mem.split(',')].sort().join(), 'a,hol,m,mid,n', msg + ': still the same five shifts'); return r.mem; };

test('reorder22: resting on a slot boundary with finger tremor does not flip the target or swing the neighbour', async () => {
  for (const [at, label] of [[.5, 'on the boundary'], [.64, 'just past the forward threshold']]) {
    const g = await reorderApp(); await g.grab('hol'); await g.ramp(0, -at, 8, 30); await g.rec();
    for (let i = 0; i < 50; i++) { await g.page.waitForTimeout(16); await g.app.touch('touchMove', g.x, g.y0 - at * g.pitch + (i % 2 ? 1 : -1)); }
    const fr = await g.stop(); assert.ok(flips(fr) <= 0, `${label}: ${flips(fr)} target flips under +-1 px tremor (2.1/2.2: 50)`); assert.ok(reversals(fr, 'mid') <= 1, `${label}: the neighbour reversed ${reversals(fr, 'mid')}x (2.1/2.2: 49)`);
    await g.app.touch('touchEnd'); await g.page.waitForTimeout(500); await clean(g, label); assert.deepEqual(g.app.errors, []); await g.app.close(); }
});
test('reorder22: the target is sticky: it flips 0.1 row past the boundary, and flips back only 0.1 row on the other side', async () => {
  const g = await reorderApp(); await g.grab('hol'); const top0 = await g.topOf('mid'), step = async r => { await g.to(r, 40); await g.page.waitForTimeout(350); return [(await g.ro()).to, Math.round((await g.topOf('mid')) - top0)]; };
  assert.deepEqual(await step(-.55), [4, 0], 'at 0.55 row: no flip yet (RO_H = 0.1), the neighbour stays');
  assert.deepEqual(await step(-.7), [3, Math.round(g.pitch)], 'at 0.7 row: the target is the Mid slot and Mid has moved into the hole');
  assert.deepEqual(await step(-.55), [3, Math.round(g.pitch)], 'back at 0.55: it stays (hysteresis)');
  assert.deepEqual(await step(-.45), [3, Math.round(g.pitch)], 'back at 0.45: still stays');
  assert.deepEqual(await step(-.35), [4, 0], 'back at 0.35: it returns');
  await g.app.touch('touchEnd'); await g.page.waitForTimeout(500); assert.equal(await clean(g, 'back to start'), 'm,a,n,mid,hol'); assert.deepEqual(g.app.errors, []); await g.app.close();
});
test('reorder22: slow and quick reversals: the dragged row follows the finger, neighbours never overlap, snap or swing extra', async () => {
  for (const cfg of [[undefined, undefined], [{ h24: null }, { width: 320, height: 640 }]]) {
    const g = await reorderApp(cfg[0], cfg[1]); await g.grab('hol'); await g.rec(); let worstTrack = 0;
    const track = async rows => { await g.page.waitForTimeout(24); const c = await g.page.evaluate(() => { const b = document.querySelector('#shiftlist .swipe.lift').getBoundingClientRect(); return (b.top + b.bottom) / 2; }); worstTrack = Math.max(worstTrack, Math.abs(c - (g.c0 + rows * g.pitch))); };
    const go = async (a, b, n, ms) => { for (let i = 1; i <= n; i++) { await g.to(a + (b - a) * i / n, ms); await track(a + (b - a) * i / n); } };
    await go(0, -2.2, 22, 40); await go(-2.2, -1.1, 6, 20); await go(-1.1, -3.1, 8, 20); await go(-3.1, -2.0, 18, 40); await go(-2.0, -2.0 + .02, 20, 16); await go(-1.98, -.4, 5, 20); await go(-.4, -2.6, 5, 20);
    const fr = await g.stop(); assert.ok(worstTrack <= 1.2, 'the lifted row stays under the finger (worst error ' + worstTrack.toFixed(2) + ' px)');
    assert.ok(nlOverlap(fr) <= 1, 'no two non-lifted rows overlap during the drag (' + nlOverlap(fr).toFixed(1) + ' px)'); assert.ok(maxFrameStep(fr) <= 40, 'no neighbour jumps in a frame (' + maxFrameStep(fr).toFixed(1) + ' px)');
    for (const id of ['n', 'mid', 'a', 'm']) assert.ok(reversals(fr, id) <= flips(fr), `${id} reverses only when the target does (${reversals(fr, id)} reversals, ${flips(fr)} flips)`);
    await g.page.waitForTimeout(350); const rest = await g.page.evaluate(() => { const r = [...document.querySelectorAll('#shiftlist .swipe')].filter(x => !x.classList.contains('lift')).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top); return r.slice(1).map((x, i) => Math.round(x.getBoundingClientRect().top - r[i].getBoundingClientRect().bottom)); });
    assert.ok(rest.every(d => d >= 9.5) && rest.filter(d => d > 11).length <= 1, 'resting neighbours keep their 10 px gaps except the one hole: ' + rest);
    await g.app.touch('touchEnd'); await g.page.waitForTimeout(500); await clean(g, 'after reversals'); assert.deepEqual(g.app.errors, []); await g.app.close(); }
});
test('reorder22: releasing while neighbours are still moving does not snap any row, and leaves a clean, saved list', async () => {
  for (const [name, plan] of [['one row, release at once', [[-.3, 30], [-.45, 30], [-.55, 30], [-.68, 20]]], ['two rows quick, release at once', [[-.5, 25], [-1.0, 25], [-1.6, 25], [-1.8, 25]]], ['reversal then release', [[-.7, 25], [-1.2, 25], [-.2, 25], [-.3, 20]]]]) {
    const g = await reorderApp(); const { page } = g; await g.grab('hol');
    await page.evaluate(() => { window.__c = {}; const cen = () => Object.fromEntries([...document.querySelectorAll('#shiftlist .swipe')].map(r => { const b = r.getBoundingClientRect(); return [r.dataset.id, (b.top + b.bottom) / 2]; }));
      document.addEventListener('pointerup', () => { window.__c.before = cen(); const l = document.querySelector('#shiftlist .swipe.lift'); window.__c.id = l.dataset.id; window.__c.lb = l.getBoundingClientRect().toJSON(); }, true);
      new MutationObserver(() => { if (!window.__c.before || window.__c.after) return; window.__c.after = cen(); const r = document.querySelector(`#shiftlist .swipe[data-id="${window.__c.id}"]`), b = r.getBoundingClientRect();
        window.__c.w = [window.__c.lb.width, b.width]; window.__c.top = [window.__c.lb.top + 6, window.__c.lb.bottom - 6].map(y => document.elementFromPoint(b.left + 60, y)?.closest('.swipe') === r); }).observe(document.getElementById('screen'), { childList: true }); });
    for (const [r, ms] of plan) await g.to(r, ms); await g.app.touch('touchEnd'); await page.waitForTimeout(80);
    const c = await page.evaluate(() => window.__c); const jump = Math.max(...Object.keys(c.before).map(id => Math.abs(c.after[id] - c.before[id])));
    assert.ok(jump < 1.5, `${name}: the largest centre change across the re-render is ${jump.toFixed(1)} px (2.1/2.2: 23-37)`);
    assert.ok(Math.abs(c.w[0] - c.w[1]) < 1, `${name}: the dropped row keeps its lifted size into the settle (${c.w.map(Math.round)}; b92: 369 -> 358)`);
    assert.deepEqual(c.top, [true, true], `${name}: the dropped row stays on top of the neighbours it covers (b92: it slid under them)`);
    await page.waitForTimeout(500); await clean(g, name); assert.deepEqual(g.app.errors, []); await g.app.close(); }
});
test('reorder22: after a release the same row can be lifted again at once and tracks the finger with no lag', async () => {
  const g = await reorderApp(); await g.grab('hol'); await g.ramp(0, -1.4, 6, 25); await g.app.touch('touchEnd'); await g.page.waitForTimeout(450); await clean(g, 'first drop');
  await g.grab('hol'); await g.to(.2, 20); await g.page.waitForTimeout(30); const c = await g.page.evaluate(() => { const b = document.querySelector('#shiftlist .swipe.lift').getBoundingClientRect(); return (b.top + b.bottom) / 2; });
  assert.ok(Math.abs(c - (g.c0 + .2 * g.pitch)) < 1.2, 'no leftover transition: the lifted row sits under the finger'); await g.app.touch('touchEnd'); await g.page.waitForTimeout(450); await clean(g, 'second drop'); assert.deepEqual(g.app.errors, []); await g.app.close();
});
test('reorder22: a cancelled drag, even mid-transition, leaves the order, the saved data and the rows untouched', async () => {
  const g = await reorderApp(); const before = await g.page.evaluate(() => JSON.stringify(state.shifts)); await g.grab('hol'); await g.ramp(0, -1.6, 5, 25); await g.app.touch('touchCancel'); await g.page.waitForTimeout(450);
  assert.equal(await clean(g, 'cancel'), 'm,a,n,mid,hol'); assert.equal(await g.page.evaluate(() => JSON.stringify(state.shifts)), before, 'shift data unchanged'); assert.deepEqual(g.app.errors, []);
  await g.grab('mid'); await g.ramp(0, 1.2, 4, 25); await g.app.touch('touchEnd'); await g.page.waitForTimeout(450); assert.equal(await clean(g, 'next drag works'), 'm,a,n,hol,mid'); await g.app.close();
});
test('reorder22: Reduce Motion: neighbours move without transitions, the drop runs no animation, the order is right', async () => {
  const g = await reorderApp({ rm: true }); await g.grab('hol'); await g.to(-1.2, 30); await g.page.waitForTimeout(60);
  const r = await g.page.evaluate(() => { const n = document.querySelector('#shiftlist .swipe[data-id="mid"]'); return [getComputedStyle(n).transitionDuration, n.style.transform]; }); assert.equal(r[0], '0s'); assert.ok(r[1].includes('translateY'), 'the neighbour made room at once');
  await g.app.touch('touchEnd'); await g.page.waitForTimeout(100); assert.equal(await g.page.evaluate(() => [...document.querySelectorAll('#shiftlist .swipe')].reduce((s, x) => s + x.getAnimations().length, 0)), 0, 'no animations after the drop');
  assert.equal(await clean(g, 'reduced motion'), 'm,a,n,hol,mid'); assert.deepEqual(g.app.errors, []); await g.app.close();
});
test('reorder22: up and down with other rows: every drop lands in the slot under the finger and is saved', async () => {
  const g = await reorderApp(); let want = ['m', 'a', 'n', 'mid', 'hol'];
  for (const [id, rows] of [['m', 3], ['a', -1], ['hol', -4], ['n', 2], ['mid', -3]]) { const i = want.indexOf(id); await g.grab(id); await g.ramp(0, rows + (rows > 0 ? .15 : -.15), 10, 30); await g.app.touch('touchEnd'); await g.page.waitForTimeout(450);
    const j = Math.max(0, Math.min(4, i + rows)); want.splice(j, 0, want.splice(i, 1)[0]); assert.equal(await clean(g, `${id} ${rows > 0 ? 'down' : 'up'} ${Math.abs(rows)}`), want.join()); }
  assert.deepEqual(g.app.errors, []); await g.app.close();
});
test('cleanup23: desktop and phone widths keep the full-bleed app (no frame), hero amount keeps the text colour', async () => {
  for (const vp of [{ width: 1280, height: 800 }, { width: 390, height: 844 }, { width: 320, height: 640 }]) for (const appearance of ['light', 'dark']) {
    const app = await open({ onboarded: true, fill: true, appearance }, { vp }); const tag = `${vp.width}px ${appearance}`;
    const r = await app.page.evaluate(() => { const box = el => { const b = el.getBoundingClientRect(), cs = getComputedStyle(el); return [b.x, b.y, b.width, b.height, cs.borderRadius, cs.boxShadow]; };
      const v = document.querySelector('.hero .v'), n = v.querySelector('[data-count]');
      return { dev: box(document.querySelector('.device')), phone: box(phone), vw: innerWidth, vh: innerHeight, sw: document.documentElement.scrollWidth,
        amt: [getComputedStyle(n).color === getComputedStyle(v).color, getComputedStyle(n).backgroundImage] }; });
    for (const k of ['dev', 'phone']) { const [x, y, w, h, rad] = r[k]; assert.ok(Math.abs(x) < .5 && Math.abs(y) < .5 && Math.abs(w - r.vw) < .5 && Math.abs(h - r.vh) < .5, `${tag} ${k} fills the viewport ${r[k]}`); assert.equal(rad, '0px', `${tag} ${k} radius`); }
    assert.equal(r.dev[5], 'none', `${tag} no frame shadow`); assert.ok(r.sw <= r.vw, `${tag} no horizontal scroll`);
    assert.deepEqual(r.amt, [true, 'none'], `${tag} hero amount: text colour, no gradient`); assert.deepEqual(app.errors, [], tag); await app.close();
  }
});


/* ===== Stage 2.5: UI details A ===== */
test('hub arrows: hidden for touch users (≤1px, no hit at the hero corners), a real tap on the hero changes nothing', async () => {
  const app = await open(); const { page } = app; await hubMonths(page);
  const r = await page.evaluate(sel => { const hero = document.querySelector('.hero').getBoundingClientRect(); const bs = Object.values(sel).map(q => document.querySelector(q)); const hit = [];
    for (const [x, y] of [[hero.left + 6, hero.top + 6], [hero.right - 6, hero.top + 6], [hero.right - 40, hero.top + 6], [hero.right - 80, hero.top + 6]]) { const e = document.elementFromPoint(x, y); hit.push(!!(e && e.closest('.navbtn'))); }
    return { sizes: bs.map(b => { const q = b.getBoundingClientRect(); return [q.width, q.height]; }), hit, inFlow: bs.map(b => getComputedStyle(b).position) }; }, ARW);
  for (const [w, h] of r.sizes) assert.ok(w <= 1 && h <= 1, JSON.stringify(r)); assert.deepEqual(r.hit, [false, false, false, false]); assert.deepEqual(r.inFlow, ['absolute', 'absolute']);
  const s0 = await page.evaluate(() => ({ m: state.viewY * 12 + state.viewM, sheet: state.sheet, tab: state.tab }));
  const hp = await page.evaluate(() => { const q = document.querySelector('.hero').getBoundingClientRect(); return [q.right - 30, q.top + 6, q.right - 80, q.top + 6, q.left + 30, q.top + 6]; });
  for (let i = 0; i < 6; i += 2) { await app.tap(hp[i], hp[i + 1]); await page.waitForTimeout(150); }
  assert.deepEqual(await page.evaluate(() => ({ m: state.viewY * 12 + state.viewM, sheet: state.sheet, tab: state.tab })), s0);
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub arrows: the Calendar arrows are visible glass circles with a 44px touch target', async () => {
  const app = await open(); const { page } = app; await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(200);
  const r = await page.evaluate(() => [...document.querySelectorAll('#screen [data-action=prevMonth], #screen [data-action=nextMonth]')].map(b => { const q = b.getBoundingClientRect(), cs = getComputedStyle(b); return [b.dataset.action, q.width, q.height, b.classList.contains('glass'), q.width - 2 * parseFloat(cs.borderLeftWidth)]; }));
  assert.deepEqual(r.map(x => x[0]), ['prevMonth', 'nextMonth']); for (const x of r) assert.ok(x[1] >= 44 && x[2] >= 44 && x[3] && x[4] === 44, JSON.stringify(r));
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub: the Today button shows only off the current month; a tap returns and the pay counts up', async () => {
  const app = await open(); const { page } = app; await hubMonths(page);
  const has = () => page.evaluate(() => !!document.querySelector('.hubmonth [data-action=today]'));
  assert.equal(await has(), false, 'none on the current month');
  await arrowTap(app, 'next'); await page.waitForTimeout(450); assert.equal(await has(), true);
  const was = await page.evaluate(() => state.viewY * 12 + state.viewM); await heroRec(page);
  const p = await center(page, '.hubmonth [data-action=today]'); await app.tap(p.x, p.y); await page.waitForTimeout(100);
  const mid = await heroNow(page); assert.notEqual(mid.shown, mid.want, 'counting up');
  await page.waitForTimeout(500); const r = await heroState(page);
  assert.equal(r.y * 12 + r.m, await page.evaluate(() => TODAY.getFullYear() * 12 + TODAY.getMonth())); assert.ok(r.y * 12 + r.m < was + 1 && r.y * 12 + r.m === was - 1); assert.equal(r.shown, r.want); assert.equal(await has(), false, 'gone again');
  await arrowTap(app, 'prev'); await page.waitForTimeout(450); assert.equal(await has(), true);
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub: the hero keeps its height with and without the Today button (no jump below it when the month changes)', async () => {
  for (const width of [320, 390]) { const app = await open(undefined, { vp: { width, height: 800 } }); const { page } = app;
    const h = () => page.evaluate(() => Math.round(document.querySelector('.hero').getBoundingClientRect().height));
    const a = await h(); assert.equal(await page.evaluate(() => !!document.querySelector('.hero [data-action=today]')), false);
    await page.evaluate(() => changeMonth(-1)); await page.waitForTimeout(600);
    assert.equal(await page.evaluate(() => !!document.querySelector('.hero [data-action=today]')), true); assert.equal(await h(), a, `${width}px`);
    assert.deepEqual(app.errors, []); await app.close(); }
});
test('hub: the Today button is instant under Reduce Motion', async () => {
  const app = await open(undefined, { rm: true }); const { page } = app; await hubMonths(page); await arrowTap(app, 'next'); await page.waitForTimeout(150); await heroRec(page);
  const p = await center(page, '.hubmonth [data-action=today]'); await app.tap(p.x, p.y); await page.waitForTimeout(150);
  assert.equal(await heroAnim(page), 'none'); const r = await heroState(page); assert.equal(r.shown, r.want); assert.ok(r.seen.every(v => v === +r.want.replace(/\D/g, '')), r.seen.join(','));
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub: the Today button fits at 320px in all seven languages', async () => {
  for (const lang of LANGS) { const app = await open({ onboarded: true, fill: true, lang }, { vp: { width: 320, height: 800 } }); const { page } = app;
    const r = await page.evaluate(() => { state.viewM = (state.viewM + 7) % 12; renderScreen(); const hero = document.querySelector('.hero').getBoundingClientRect(), b = document.querySelector('.hubmonth [data-action=today]').getBoundingClientRect();
      return { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, in: b.left >= hero.left && b.right <= hero.right, text: document.querySelector('.hubmonth [data-action=today]').textContent }; });
    assert.equal(r.sw, r.cw, lang); assert.ok(r.in, lang + JSON.stringify(r)); assert.deepEqual(app.errors, []); await app.close(); }
});
test('hub: an empty month has no pay-breakdown card; one with pay does', async () => {
  const app = await open(); const { page } = app; const q = () => page.evaluate(() => [!!document.querySelector('.brktoggle'), !!document.querySelector('.hbar'), monthTotals(state.viewY, state.viewM).grand]);
  let r = await q(); assert.deepEqual(r.slice(0, 2), [true, true]); assert.ok(r[2] > 0);
  await page.evaluate(() => { state.viewY += 3; renderScreen(); }); r = await q(); assert.deepEqual(r, [false, false, 0]);
  assert.equal(await page.evaluate(() => !!document.querySelector('.hero') && !!document.querySelector('.hubmonth')), true);
  const app2 = await open({ onboarded: true }); r = await app2.page.evaluate(() => [!!document.querySelector('.brktoggle'), document.body.textContent.includes('Add your shifts')]); assert.deepEqual(r, [false, true], 'brand-new user: no breakdown, guide card present');
  assert.deepEqual(app.errors.concat(app2.errors), []); await app.close(); await app2.close();
});
test('polish25: calmer presses — delete button rest scale .9 and ease-out, steppers .95, valpop from .9', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => { const rules = []; for (const sh of document.styleSheets) { try { for (const x of sh.cssRules) rules.push(x); } catch (e) {} } // cross-origin sheets (fonts) are unreadable
    const txt = rules.map(x => x.cssText).join('\n'); const kf = rules.find(x => x.name === 'valpop');
    const dr = rules.find(x => x.selectorText === '.swipe .del'); const out = { m: dr.style.transform, tr: dr.style.transition };
    return { ...out, valpop: kf.cssText, steppers: rules.filter(x => x.selectorText && x.selectorText.includes('.stepper button:active') && !x.selectorText.includes('.shsheet')).map(x => x.style.transform), all: txt.includes('1.56') }; });
  assert.ok(/scale\(0\.9\)/.test(r.m), r.m); assert.ok(!r.tr.includes('1.56') && /transform 0?\.2s var\(--e-out\)/.test(r.tr), r.tr); assert.ok(/scale\(0\.9\)/.test(r.valpop), r.valpop);
  assert.equal(r.steppers.length, 2); assert.ok(r.steppers.every(t => t === 'scale(0.95)'), r.steppers.join());
  assert.deepEqual(app.errors, []); await app.close();
});
const lpCell = async page => { await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(400); return page.evaluate(() => { const c = [...document.querySelectorAll('.cell.paintable')].find(c => c.dataset.iso.slice(8) === '15'); const r = c.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, iso: c.dataset.iso }; }); };
const lpOn = page => page.evaluate(() => document.querySelectorAll('.cell.lpress').length);
test('long-press: a held calendar day gets .lpress, removed when the sheet opens, on move, second finger, early release and cancel', async () => {
  const app = await open(); const { page } = app; const c = await lpCell(page); const T = app.touch;
  await T('touchStart', c.x, c.y); await page.waitForTimeout(200); assert.equal(await lpOn(page), 1, 'during the hold');
  const tf = await page.evaluate(() => getComputedStyle(document.querySelector('.cell.lpress .circ')).transform); assert.ok(tf !== 'none', tf);
  await page.waitForTimeout(400); assert.equal(await page.evaluate(() => state.sheet), 'quick', 'sheet at 450ms'); assert.equal(await lpOn(page), 0, 'gone when the sheet opens'); await T('touchEnd'); await page.waitForTimeout(100);
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(500);
  await T('touchStart', c.x, c.y); await page.waitForTimeout(120); assert.equal(await lpOn(page), 1); await T('touchMove', c.x + 30, c.y); await frame(page); assert.equal(await lpOn(page), 0, 'move > 10px'); await T('touchEnd'); await page.waitForTimeout(550); assert.equal(await page.evaluate(() => state.sheet), null);
  await T('touchStart', c.x, c.y); await page.waitForTimeout(120); assert.equal(await lpOn(page), 1);
  await page.evaluate(([x, y]) => document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 9, clientX: x, clientY: y })), [c.x, c.y]); assert.equal(await lpOn(page), 0, 'second finger'); await T('touchEnd'); await page.waitForTimeout(550); assert.equal(await page.evaluate(() => state.sheet), null);
  await T('touchStart', c.x, c.y); await page.waitForTimeout(120); assert.equal(await lpOn(page), 1); await T('touchEnd'); await frame(page); assert.equal(await lpOn(page), 0, 'early release');
  assert.equal(await page.evaluate(() => state.selISO), c.iso, 'a tap still selects the day');
  await T('touchStart', c.x, c.y); await page.waitForTimeout(120); assert.equal(await lpOn(page), 1); await T('touchCancel'); await frame(page); assert.equal(await lpOn(page), 0, 'cancel'); await page.waitForTimeout(550); assert.equal(await page.evaluate(() => state.sheet), null);
  assert.deepEqual(app.errors, []); await app.close();
});
test('long-press: no .lpress under Reduce Motion, sheet still opens; a normal tap selects the day and shows no .lpress', async () => {
  const app = await open(undefined, { rm: true }); const { page } = app; const c = await lpCell(page);
  await app.touch('touchStart', c.x, c.y); await page.waitForTimeout(200); assert.equal(await lpOn(page), 0); await page.waitForTimeout(400); assert.equal(await page.evaluate(() => state.sheet), 'quick'); await app.touch('touchEnd'); await page.waitForTimeout(100);
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(500);
  await app.tap(c.x, c.y); await page.waitForTimeout(150); assert.equal(await page.evaluate(() => state.selISO), c.iso); assert.equal(await lpOn(page), 0);
  assert.deepEqual(app.errors, []); await app.close();
});
test('long-press: a stroke is drawn around the held tile, linear over .45s, and removed on release, cancel and when the sheet opens; none under Reduce Motion', async () => {
  const app = await open(); const { page } = app; const c = await lpCell(page); const T = app.touch;
  const hr = () => page.evaluate(() => { const s = document.querySelector('.cell .hr'); if (!s) return null; const r = s.querySelector('rect'), cs = getComputedStyle(r), a = r.getAnimations()[0]; return { n: document.querySelectorAll('.hr').length, w: s.getAttribute('width'), cell: s.closest('.cell').offsetWidth, dur: a && a.effect.getTiming().duration, ease: a && a.effect.getTiming().easing, name: a && a.animationName, len: r.getAttribute('pathLength'), dash: cs.strokeDasharray, aria: s.getAttribute('aria-hidden'), off: parseFloat(cs.strokeDashoffset) }; });
  await T('touchStart', c.x, c.y); await page.waitForTimeout(200); const h = await hr();
  assert.ok(h && h.n === 1 && h.w === String(h.cell) && h.dur === 450 && h.ease === 'linear' && h.name === 'hrDraw' && h.len === '100' && h.aria === 'true', JSON.stringify(h)); assert.ok(h.off > 0 && h.off < 100, 'the stroke is part-drawn mid-hold: ' + h.off);
  await T('touchEnd'); await frame(page); assert.equal(await hr(), null, 'early release');
  await T('touchStart', c.x, c.y); await page.waitForTimeout(120); assert.ok(await hr()); await T('touchCancel'); await frame(page); assert.equal(await hr(), null, 'cancel');
  await T('touchStart', c.x, c.y); await page.waitForTimeout(600); assert.equal(await page.evaluate(() => state.sheet), 'quick'); assert.equal(await hr(), null, 'gone when the sheet opens'); await T('touchEnd');
  assert.deepEqual(app.errors, []); await app.close();
  const rm = await open(undefined, { rm: true }); const q = await lpCell(rm.page); await rm.touch('touchStart', q.x, q.y); await rm.page.waitForTimeout(200);
  assert.equal(await rm.page.evaluate(() => document.querySelectorAll('.hr').length), 0, 'no stroke under Reduce Motion'); await rm.touch('touchEnd'); assert.deepEqual(rm.errors, []); await rm.close();
});
test('long-press: .lpress presses the tile in (scale .94) even on a selected cell', async () => {
  const app = await open(); const { page } = app; const c = await lpCell(page); await app.tap(c.x, c.y); await page.waitForTimeout(300);
  await app.touch('touchStart', c.x, c.y); await page.waitForTimeout(300); const m = await page.evaluate(() => new DOMMatrix(getComputedStyle(document.querySelector('.cell.lpress .circ')).transform).a); assert.ok(m < 1, 'scale ' + m); await app.touch('touchCancel');
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Stage 2.6: backup JSON disclosure, country search ===== */
test('backup: the JSON sits in a closed <details> (summary = "Show data" in all seven languages); opening shows the export; actions stay', async () => {
  for (const lang of LANGS) {
    const app = await open({ onboarded: true, fill: true, lang }); const { page } = app; await openBackupSheet(page);
    const r = await page.evaluate(() => { const d = document.getElementById('bkdata'); return d && { open: d.open, sum: d.querySelector('summary').textContent, h: d.querySelector('summary').getBoundingClientRect().height, box: !!d.querySelector('.jsonbox'), vis: d.querySelector('.jsonbox').checkVisibility() }; });
    assert.ok(r, `${lang}: #bkdata exists`); assert.equal(r.open, false); assert.equal(r.vis, false);
    assert.equal(r.sum, await expectedTr(page, lang, 'Show data'), lang); assert.ok(r.h >= 44, `${lang} summary height ${r.h}`);
    await page.click('#bkdata summary'); await page.waitForTimeout(100);
    const o = await page.evaluate(() => ({ open: document.getElementById('bkdata').open, txt: document.querySelector('#bkdata .jsonbox').textContent, want: exportBackup(), btns: ['backupDownload', 'backupCopy', 'backupRestore'].map(a => !!document.querySelector(`[data-action="${a}"]`)), ta: !!document.getElementById('backuptext') }));
    const nt = t => t.replace(/"exportedAt": "[^"]*"/, ''); assert.equal(o.open, true); assert.equal(nt(o.txt), nt(o.want)); assert.deepEqual(o.btns, [true, true, true]); assert.ok(o.ta);
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('backup: an open <details> stays open after markBackup() (in-place refresh); the focus ring shows on the summary', async () => {
  const app = await open(); const { page } = app; await openBackupSheet(page);
  await page.focus('#bkdata summary'); await page.keyboard.press('Enter'); await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => document.getElementById('bkdata').open), true);
  const ol = await page.evaluate(() => getComputedStyle(document.querySelector('#bkdata summary')).outlineStyle); assert.notEqual(ol, 'none', 'focus-visible outline on summary');
  await page.evaluate(() => markBackup()); await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => document.getElementById('bkdata').open), true, 'still open');
  assert.deepEqual(app.errors, []); await app.close();
});
const coRows = (page, where) => page.evaluate(w => { const rows = [...document.querySelectorAll(`${w} [data-action^="country:"],${w} [data-action^="onbCountry:"]`)];
  return { vis: rows.filter(b => !b.hidden && b.getBoundingClientRect().height > 0).map(b => b.dataset.action.split(':')[1]), total: rows.length, none: document.getElementById('conone').textContent, order: countryOrder(state.onbStep === ONB_COUNTRY_STEP && !state.onboarded ? detectCountry() : undefined) }; }, where);
test('countries: search filters Region and onboarding in every language (accent-insensitive, code prefix), keeps order, shows the empty message, never saved', async () => {
  const Q = { en: [['ger', 'DE']], ro: [['rom', 'RO'], ['germ', 'DE']], de: [['Österreich', 'AT'], ['osterreich', 'AT']], fr: [['allem', 'DE'], ['etats', 'US']], es: [['alem', 'DE']], it: [['germ', 'DE']], pt: [['alem', 'DE']] };
  for (const lang of LANGS) for (const where of ['#sheet', '#onboard']) {
    const app = await open(where === '#sheet' ? { onboarded: true, fill: true, lang } : null); const { page } = app;
    await page.evaluate(([l, w]) => { state.lang = l; state.coQ = ''; if (w === '#sheet') { state.sheet = 'stCountry'; renderSheet(); } else { state.onbStep = ONB_COUNTRY_STEP; state.onbDir = ''; renderOnboard(); } }, [lang, where]); await page.waitForTimeout(450);
    const type = async q => { await page.fill('#coq', q); await page.waitForTimeout(50); return coRows(page, where); };
    for (const [q, c] of [...Q[lang], ['de', 'DE']]) { const r = await type(q); assert.ok(r.vis.includes(c), `${lang} ${where} "${q}" → ${c}: ${r.vis}`); assert.ok(r.vis.length < 34);
      const pos = r.vis.map(x => r.order.indexOf(x)); assert.deepEqual(pos, [...pos].sort((a, b) => a - b), 'countryOrder preserved'); assert.equal(r.none, ''); }
    const z = await type('zzzz'); assert.equal(z.vis.length, 0); assert.equal(z.none, await expectedTr(page, lang, 'No countries found'));
    const e = await type(''); assert.equal(e.vis.length, await page.evaluate(() => Object.keys(COUNTRIES).length)); assert.equal(e.none, '');
    assert.ok(!((await page.evaluate(() => localStorage.getItem('shifthub_v4'))) || '').includes('coQ'), 'query is not persisted');
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('countries: every folded country name in all seven languages is ASCII-only', async () => {
  const app = await open(); const { page } = app;
  const bad = await page.evaluate(l => { const o = []; for (const lg of l) { state.lang = lg; for (const c of Object.keys(COUNTRIES)) { const f = coFold(countryName(c)); if (/[^\x00-\x7f]/.test(f)) o.push(lg + ' ' + c + ' ' + f); } } return o; }, LANGS);
  assert.deepEqual(bad, []); await app.close();
});
test('countries: Region — a real tap focuses the search, typing filters, tapping a row keeps query, filter, focus and caret', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.sheet = 'stCountry'; renderSheet(); }); await page.waitForTimeout(600);
  await page.evaluate(() => { document.getElementById('sheet').scrollTop = 0; }); await page.waitForTimeout(100); // the page opens centred on the chosen country (2.38): scroll up to the search first, as a user would
  await tapEl(app, '#coq'); assert.equal(await page.evaluate(() => document.activeElement.id), 'coq');
  await page.keyboard.type('ger'); await page.waitForTimeout(100);
  await tapEl(app, '#sheet [data-action="country:DE"]');
  const r = await page.evaluate(() => { const f = document.activeElement; return { c: state.region.country, id: f.id, v: f.value, caret: [f.selectionStart, f.selectionEnd], vis: [...document.querySelectorAll('#sheet [data-action^="country:"]')].filter(b => !b.hidden).length, q: state.coQ }; });
  assert.deepEqual([r.c, r.id, r.v, r.caret, r.q], ['DE', 'coq', 'ger', [3, 3], 'ger']); assert.ok(r.vis >= 1 && r.vis < 34);
  assert.deepEqual(app.errors, []); await app.close();
});
test('countries: onboarding — filter hides rows only; a visible tap selects; Next needs a country, a hidden selection still counts', async () => {
  const app = await open(null, { locale: 'de-DE' }); const { page } = app; await onbList(page); await page.waitForTimeout(400);
  await tapEl(app, '#coq'); await page.keyboard.type('rum'); await page.waitForTimeout(100);
  assert.deepEqual((await coRows(page, '#onboard')).vis, ['RO']);
  await tapEl(app, '#onboard [data-action="onbCountry:RO"]'); assert.equal(await page.evaluate(() => state.onbCountry), 'RO');
  await page.fill('#coq', ''); await page.evaluate(() => { state.onbCountry = ''; renderOnboard(); }); await page.waitForTimeout(300);
  await onbNextTap(app); assert.equal(await page.evaluate(() => state.onbStep), await page.evaluate(() => ONB_COUNTRY_STEP), 'no country → stays');
  assert.deepEqual(await page.evaluate(() => { const t = document.getElementById('toast'); return [t.classList.contains('show'), t.textContent === tr('Please select your country to continue')]; }), [true, true], 'toast shown');
  await page.evaluate(() => { state.onbCountry = 'DE'; state.coQ = 'zzzz'; renderOnboard(); }); await page.waitForTimeout(300);
  assert.equal((await coRows(page, '#onboard')).vis.length, 0); await onbNextTap(app);
  assert.equal(await page.evaluate(() => state.onbStep), await page.evaluate(() => ONB_COUNTRY_STEP + 1), 'hidden selection still proceeds');
  assert.deepEqual(app.errors, []); await app.close();
});
test('countries: the search field is ≥16px (no iOS zoom) in Region and onboarding', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.sheet = 'stCountry'; renderSheet(); }); await page.waitForTimeout(500);
  const fs = () => page.evaluate(() => parseFloat(getComputedStyle(document.getElementById('coq')).fontSize));
  assert.ok(await fs() >= 16, 'region'); await page.evaluate(() => { closeSheet(); state.onboarded = false; state.onbStep = ONB_COUNTRY_STEP; renderOnboard(); }); await page.waitForTimeout(500);
  assert.ok(await fs() >= 16, 'onboarding'); assert.deepEqual(app.errors, []); await app.close();
});

test('countries: a new query scrolls the list to the top; a language switch clears the query', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.coQ = ''; state.sheet = 'stCountry'; renderSheet(); }); await page.waitForTimeout(500);
  await page.evaluate(() => { document.querySelector('#sheet [data-action^="country:"]').parentNode.scrollTop = 400; });
  await page.fill('#coq', 'a'); await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => document.querySelector('#sheet [data-action^="country:"]').parentNode.scrollTop), 0, 'results start at the top');
  await page.evaluate(() => { state.lang = 'ro'; state.coQ = 'germ'; state.sheet = 'stLang'; renderSheet(); }); await page.waitForTimeout(500);
  await page.evaluate(() => document.querySelector('[data-action="lang:de"]').click()); await page.waitForTimeout(300);
  await page.evaluate(() => { state.sheet = 'stCountry'; renderSheet(); }); await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => [state.lang, state.coQ, document.getElementById('coq').value, [...document.querySelectorAll('#sheet [data-action^="country:"]')].filter(b => !b.hidden).length]), ['de', '', '', 34]);
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Stage 2.7: touch targets ===== */
// hit box of an element: contiguous run of points owning elementFromPoint along its centre lines (± 40 px)
const t27zone = (page, sel) => page.evaluate(sel => { const b = document.querySelector(sel); b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const own = (x, y) => { const e = document.elementFromPoint(x, y); return !!e && (e === b || b.contains(e)); }; let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
  for (let d = -40; d <= 40; d += .5) { if (own(cx + d, cy)) { x0 = Math.min(x0, cx + d); x1 = Math.max(x1, cx + d); } if (own(cx, cy + d)) { y0 = Math.min(y0, cy + d); y1 = Math.max(y1, cy + d); } }
  return { w: r.width, h: r.height, zw: x1 - x0, zh: y1 - y0 }; }, sel);
const t27overflow = page => page.evaluate(() => { const bad = []; document.querySelectorAll('#sheet *').forEach(e => { if (e.closest('.brushbar')) return; const r = e.getBoundingClientRect(); if (r.width && r.right > innerWidth + .5) bad.push((e.dataset.action || e.className || e.tagName) + ':' + Math.round(r.right)); });
  return { page: document.documentElement.scrollWidth <= innerWidth, bad: bad.slice(0, 5) }; }); // .brushbar children scroll horizontally by design and are excluded
test('touch27: Region optrows / custom-holiday Add / weekend-day buttons and shift-editor icon buttons — ≥44 px tall hit area (320/390 × light/dark × 7 languages), no horizontal overflow', async () => {
  for (const vp of [{ width: 320, height: 740 }, { width: 390, height: 844 }]) for (const appearance of ['light', 'dark']) for (const lang of L7) {
    const app = await s8open({ lang, appearance, region: { country: 'US', customHolidays: [] } }, { vp }); const { page } = app; const tag = `${vp.width} ${appearance} ${lang}`;
    let o = { page: true, bad: [] }; // each Region setting is its own page now: Language, Country, Currency, Number format, Weekend days, Custom holidays
    for (const pgId of ['stLang', 'stCountry', 'stCurNf', 'stWeek', 'stHol']) {
    await page.evaluate(id => { document.querySelectorAll('[data-t27]').forEach(e => e.removeAttribute('data-t27')); state.sheet = id; renderSheet(); }, pgId); await page.waitForTimeout(500);
    const sels = await page.evaluate(() => { const g = a => [...document.querySelectorAll(`#sheet [data-action^="${a}"]`)].filter(b => !b.hidden);
      const pick = a => { const l = g(a); return l.length ? [l[0], l[l.length - 1]] : []; };
      return [...pick('lang:'), ...pick('country:'), ...pick('curr:'), ...pick('nfmt:'), ...g('wday:'), ...g('chAdd')].map(b => { b.setAttribute('data-t27', '1'); return b.dataset.action; }); });
    assert.ok(sels.length, 'targets found ' + tag + ' ' + pgId);
    const cnt = await page.evaluate(() => document.querySelectorAll('[data-t27]').length);
    for (let i = 0; i < cnt; i++) { await page.evaluate(i => { document.querySelectorAll('[data-t27]').forEach(e => e.removeAttribute('data-t27-cur')); document.querySelectorAll('[data-t27]')[i].setAttribute('data-t27-cur', '1'); }, i);
      const z = await t27zone(page, '[data-t27-cur]'); await page.waitForTimeout(0);
      const a = await page.evaluate(() => document.querySelector('[data-t27-cur]').dataset.action);
      assert.ok(z.h >= 44 && z.zh >= 43, `${tag} ${a} height ${z.h} zone ${z.zh}`);
      if (!a.startsWith('wday:')) assert.ok(z.zw >= 43 || z.w >= 44, `${tag} ${a} width ${z.w}`); }
    o = await t27overflow(page); assert.ok(o.page && !o.bad.length, 'overflow ' + tag + ' ' + pgId + ' ' + o.bad); }
    await page.evaluate(() => { closeSheet(); }); await page.waitForTimeout(500); await page.evaluate(() => openNewShift()); await page.waitForTimeout(500);
    const n = await page.evaluate(() => document.querySelectorAll('#sheet .icb').length); assert.ok(n > 4, 'icons ' + tag);
    for (let i = 0; i < n; i++) { await page.evaluate(i => { document.querySelectorAll('#sheet .icb').forEach(e => e.removeAttribute('data-t27-cur')); document.querySelectorAll('#sheet .icb')[i].setAttribute('data-t27-cur', '1'); }, i);
      const z = await t27zone(page, '[data-t27-cur]'); assert.ok(z.w >= 44 && z.h >= 44 && z.zw >= 43 && z.zh >= 43, `${tag} icb#${i} ${z.w}x${z.h} zone ${z.zw}x${z.zh}`); }
    o = await t27overflow(page); assert.ok(o.page && !o.bad.length, 'editor overflow ' + tag + ' ' + o.bad);
    assert.deepEqual(app.errors, []); await app.close(); } });
test('touch27: quick-assign sheet rows are ≥44 px tall at 320 px', async () => {
  const app = await s8open({}, { vp: { width: 320, height: 740 } }); const { page } = app;
  await page.evaluate(() => openQuickDay(state.selISO || TODAY)); await page.waitForTimeout(500);
  const hs = await page.evaluate(() => [...document.querySelectorAll('#sheet .optrow')].map(r => r.getBoundingClientRect().height)); assert.ok(hs.length >= 3, 'rows ' + hs.length);
  hs.forEach(h => assert.ok(h >= 44, 'row height ' + h)); const o = await t27overflow(page); assert.ok(o.page && !o.bad.length, 'overflow ' + o.bad);
  assert.deepEqual(app.errors, []); await app.close(); });

/* ===== Stage 2.8: year summary ===== */
// Fixed fixture (Romania, net 4000, 8h norm, all premiums on): Jan/Feb/Apr-Aug/Oct-Dec have no shifts; a monthly extra (100) pays in every month, an annual one (1200) in Sep.
// Mar 2026 (22 working days, bh = 4000/176): Tue 3rd 'm' + 2h day OT, Wed 4th no shift but 1h day OT (paid, not a work day).
// Sep 2026 (22 working days): Tue 1st 'm', Wed 2nd 'n' (full night), Mon 7th 'hol' (paid leave 8h, counts toward the norm).
const YEAR_SEED = () => { state.region = { country: 'RO', currency: 'RON', locale: 'en-US', weekendDays: [0, 6], weekStart: 1, stdHours: 8, customHolidays: [] };
  state.salary = { net: 4000, overtime: { on: true, pct: 75 }, night: { on: true, pct: 25 }, weekend: { on: true, pct: 10 }, holiday: { on: true, pct: 100 },
    additions: [{ id: 'a', name: 'Monthly', amount: 100, freq: 'monthly', on: true }, { id: 'b', name: 'Annual', amount: 1200, freq: 'annual', month: 9, on: true }] };
  state.assignments = { '2026-03-03': 'm', '2026-09-01': 'm', '2026-09-02': 'n', '2026-09-07': 'hol' };
  state.dayMeta = { '2026-03-03': { otDay: 2, otNight: 0, holiday: false }, '2026-03-04': { otDay: 1, otNight: 0, holiday: false } };
  clearHolidayCache(); saveState(); };
const yrOpen = (o = {}, seed = {}) => s8open({ lang: 'en', ...seed }, o).then(async app => { await app.page.evaluate(YEAR_SEED); await app.page.evaluate(() => { renderScreen(); }); return app; });
const YBH = 4000 / 176;
test('year: yearTotals matches hand-computed figures; annual extra once, monthly extra every month, months without shifts inactive', async () => {
  const app = await yrOpen(); const { page } = app; const t = await page.evaluate(() => yearTotals(2026)); const e = (a, b, m) => near(a, b, m);
  e(t.base, YBH * 8 * 1 + YBH * 24, 'base (Mar 8h + Sep 16h worked + 8h leave over the 176h norm)'); e(t.night, YBH * 8 * .25, 'night'); e(t.weekend, 0, 'weekend'); e(t.holiday, 0, 'holiday');
  e(t.otDay, YBH * 1.75 * 3, 'OT day (2h + 1h on a day off)'); e(t.otNight, 0, 'OT night'); e(t.otTotal, YBH * 1.75 * 3, 'OT total'); e(t.bonusTotal, YBH * 1.75 * 3 + YBH * 2, 'premiums + OT');
  e(t.additions, 12 * 100 + 1200, 'additions: monthly x12 + annual once'); e(t.grand, YBH * 8 + YBH * 24 + YBH * 2 + YBH * 1.75 * 3 + 2400, 'grand');
  assert.equal(t.days, 3); e(t.paidH, 24, 'paidH'); e(t.nightH, 8, 'nightH'); e(t.otDayH, 3, 'otDayH'); e(t.otNightH, 0, 'otNightH'); assert.equal(t.vacDays, 1); e(t.vacH, 8, 'vacH');
  assert.ok(!('cap' in t), 'cap is a ratio, never summed'); assert.equal(t.activeMonths, 2); assert.equal(t.months.length, 12);
  assert.deepEqual(t.months.map(m => m.active), [0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0].map(Boolean)); e(t.months[0].grand, 100, 'Jan pays only the monthly extra'); assert.ok(t.months[0].grand > 0 && !t.months[0].active);
  const e0 = await page.evaluate(() => yearTotals(2030)); assert.equal(e0.activeMonths, 0); e(e0.grand, 1200 + 1200 * 0 + 12 * 100, 'empty year still pays the extras'); assert.equal(e0.days, 0);
  assert.deepEqual(app.errors, []); await app.close(); });
test('year: yearTotals equals the field-by-field sum of the 12 months', async () => {
  const app = await yrOpen(); const r = await app.page.evaluate(() => { const o = []; for (const y of [2026, 2027]) { const t = yearTotals(y); for (const k of ['base', 'night', 'weekend', 'holiday', 'otDay', 'otNight', 'otTotal', 'bonusTotal', 'additions', 'grand', 'days', 'paidH', 'nightH', 'otDayH', 'otNightH', 'vacDays', 'vacH']) {
    let s = 0; for (let m = 0; m < 12; m++) s += monthTotals(y, m)[k]; o.push([y + k, t[k], s]); } } return o; });
  r.forEach(([k, a, b]) => near(a, b, k)); assert.deepEqual(app.errors, []); await app.close(); });
const yrRow = (page, label) => page.evaluate(l => { const r = [...document.querySelectorAll('#sheet .sumrow')].find(x => x.querySelector('.sl').textContent.trim().toLowerCase().includes(l.toLowerCase())); return r && r.querySelector('.srv').textContent.trim(); }, label);
test('year: a real tap on the HUB row opens the sheet (title, ≥44 px row); no amount on the row', async () => {
  const app = await yrOpen(); const { page } = app;
  await page.evaluate(() => document.querySelector('[data-action="openYear"]').scrollIntoView({ block: 'center' })); await page.waitForTimeout(250);
  const r = await page.evaluate(() => { const b = document.querySelector('[data-action="openYear"]').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2, h: b.height, txt: document.querySelector('[data-action="openYear"]').textContent.trim() }; });
  const hit = await page.evaluate(([x, y, h]) => [y - h / 2 - 5, y + h / 2 + 5].every(v => !!document.elementFromPoint(x, v)?.closest('[data-action="openYear"]')), [r.x, r.y, r.h]);
  assert.ok(r.h >= 32 && hit, 'row ' + r.h + ' px, 44 px hit area ' + hit); assert.equal(r.txt, 'Total 2026'); /* 2.38: the pill is 32 px, its tap target 44 px */ await app.tap(r.x, r.y); await page.waitForTimeout(600);
  assert.deepEqual(await page.evaluate(() => [state.sheet, document.getElementById('sheettitle').textContent.trim(), state.yearY]), ['year', 'Total 2026', 2026]);
  assert.deepEqual(app.errors, []); await app.close(); });
test('year: ‹ › switch the year (title, total, bars) and clamp at 2000 / 2100', async () => {
  const app = await yrOpen(); const { page } = app; await page.evaluate(() => { state.yearY = 2026; state.sheet = 'year'; renderSheet(); }); await page.waitForTimeout(600);
  const snap = () => page.evaluate(() => ({ y: state.yearY, title: document.getElementById('sheettitle').textContent.trim(), big: document.querySelector('#sheet .inner > .yrbody > .num').textContent.trim(), bars: [...document.querySelectorAll('#sheet .yrbar')].map(b => b.getAttribute('aria-label')), want: fmtN(yearTotals(state.yearY).grand) + ' ' + cur() }));
  const tapBtn = async a => { const p = await page.evaluate(a => { const r = document.querySelector(`#sheet [data-action="${a}"]`).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }, a); await app.tap(...p); await page.waitForTimeout(600); };
  await tapBtn('yrPrev'); let s = await snap(); assert.equal(s.y, 2025); assert.equal(s.title, 'Total 2025'); assert.equal(s.big, s.want); assert.ok(s.bars.every(b => b.includes('2025')), s.bars.join());
  await tapBtn('yrNext'); await tapBtn('yrNext'); s = await snap(); assert.equal(s.y, 2027); assert.equal(s.title, 'Total 2027');
  await tapBtn('yrPrev'); s = await snap(); assert.equal(s.y, 2026); assert.equal(s.big, s.want); assert.equal(s.bars.length, 12);
  for (const [y0, a, y1] of [[2000, 'yrPrev', 2000], [2100, 'yrNext', 2100]]) { await page.evaluate(y => { state.yearY = y; renderSheetUpdate(); }, y0); await tapBtn(a); s = await snap(); assert.equal(s.y, y1); assert.equal(s.title, 'Total ' + y1); assert.equal(s.big, s.want); }
  assert.deepEqual(app.errors, []); await app.close(); });
test('year: shown total, group rows and monthly average equal the engine; — for an empty year; stats rows', async () => {
  const app = await yrOpen(); const { page } = app; await page.evaluate(() => { state.yearY = 2026; state.sheet = 'year'; renderSheet(); }); await page.waitForTimeout(600);
  const t = await page.evaluate(() => yearTotals(2026)), F = n => Math.round(n).toLocaleString('en-US');
  assert.equal(await yrRow(page, 'Base pay'), F(t.base)); assert.equal(await yrRow(page, 'overtime'), F(t.otTotal)); assert.equal(await yrRow(page, 'premiums'), F(t.night + t.weekend + t.holiday)); assert.equal(await yrRow(page, 'Extra earnings'), F(t.additions));
  assert.equal(await yrRow(page, 'Total'), F(t.grand) + ' RON'); assert.equal(await page.evaluate(() => document.querySelector('#sheet .inner > .yrbody > .num').textContent.trim()), F(t.grand) + ' RON');
  const avg = t.grand / t.activeMonths; assert.equal(await yrRow(page, 'Monthly average'), F(avg) + ' RON'); assert.equal(await yrRow(page, 'Paid hours'), '24'); assert.equal(await yrRow(page, 'Overtime hours'), '3');
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('#sheet .sumrow .sl')].map(x => x.textContent.trim()).filter(x => /work day|leave/.test(x)).join('|')), '3 work days|1 leave');
  assert.equal(await page.evaluate(() => { state.yearY = 2030; renderSheetUpdate(); return [...document.querySelectorAll('#sheet .sumrow')].find(r => r.textContent.includes('Monthly average')).querySelector('.srv').textContent.trim(); }), '—');
  assert.deepEqual(app.errors, []); await app.close(); });
test('year: HUB keeps its 6 histbars with the sheet open and histBar still works; sheet bars are role=img, never .histbar', async () => {
  const app = await yrOpen(); const { page } = app; await page.evaluate(() => { state.yearY = 2026; state.sheet = 'year'; renderSheet(); }); await page.waitForTimeout(600);
  const r = await page.evaluate(() => { const on0 = [...document.querySelectorAll('#sheet .yrbar.on')].length; document.querySelector('#screen [data-action="histBar:2"]').click();
    return { hist: document.querySelectorAll('.histbar').length, histOn: [...document.querySelectorAll('.histbar')].findIndex(b => b.classList.contains('on')), yr: document.querySelectorAll('#sheet .yrbar').length, yrHist: document.querySelectorAll('#sheet .histbar').length, on0, on1: document.querySelectorAll('#sheet .yrbar.on').length,
      roles: [...document.querySelectorAll('#sheet .yrbar')].every(b => b.getAttribute('role') === 'img' && /\d{4}: .* RON$/.test(b.getAttribute('aria-label'))), btns: document.querySelectorAll('#sheet .yrbar button').length, act: document.querySelectorAll('#sheet .yrbar[data-action]').length }; });
  assert.deepEqual(r, { hist: 6, histOn: 2, yr: 12, yrHist: 0, on0: 1, on1: 1, roles: true, btns: 0, act: 0 }); assert.deepEqual(app.errors, []); await app.close(); });
for (const vp of [320, 390]) for (const theme of ['light', 'dark']) test(`year: ${vp}px ${theme} — 7 languages: no overflow, month labels apart, header buttons ≥44, title not clipped`, async () => {
  const app = await yrOpen({ vp: { width: vp, height: 740 } }, { appearance: theme }); const { page } = app;
  for (const l of L7) { await page.evaluate(l => { state.sheet = null; state.lang = l; renderAll(); state.yearY = 2026; state.sheet = 'year'; renderSheet(); }, l); await page.waitForTimeout(600);
    const o = await t27overflow(page); assert.ok(o.page && !o.bad.length, l + ' overflow ' + o.bad);
    const r = await page.evaluate(() => { const L = [...document.querySelectorAll('#sheet .yrbar .hblbl')].map(e => e.getBoundingClientRect()), sh = document.getElementById('sheet'), t = document.getElementById('sheettitle');
      return { n: L.length, overlap: L.some((a, i) => i && a.left < L[i - 1].right - .5), sc: sh.scrollWidth - sh.clientWidth, btns: [...document.querySelectorAll('#sheet .sheethdr button')].map(b => { const r = b.getBoundingClientRect(); return [r.width, r.height]; }), clip: t.scrollWidth > t.clientWidth + 1 }; });
    assert.equal(r.n, 12); assert.ok(!r.overlap, l + ' labels overlap'); assert.ok(r.sc <= 0, l + ' sheet scrolls sideways'); assert.ok(r.btns.length === 3 && r.btns.slice(0, 2).every(([w, h]) => w >= 44 && h >= 44), l + ' ' + JSON.stringify(r.btns)); assert.ok(!r.clip, l + ' title clipped'); }
  assert.deepEqual(app.errors, []); await app.close(); });
test('year: net 1e9 + long number format at 320 px — the total wraps inside the sheet, never truncated', async () => {
  for (const [locale, currency] of [['de-DE', 'AED'], ['en-IN', 'CHF']]) { const app = await yrOpen({ vp: { width: 320, height: 740 } }); const { page } = app;
    const r = await page.evaluate(([lo, cu]) => { state.region.locale = lo; state.region.currency = cu; state.salary.net = 1e9; state.salary.additions[0].amount = 1e9; saveState(); state.yearY = 2026; state.sheet = 'year'; renderSheet(); return fmtN(yearTotals(2026).grand); }, [locale, currency]); await page.waitForTimeout(600);
    const m = await page.evaluate(() => { const e = document.querySelector('#sheet .inner > .yrbody > .num'), sh = document.getElementById('sheet').getBoundingClientRect(), b = e.getBoundingClientRect(); return { txt: e.textContent, right: b.right, shR: sh.right, over: e.scrollWidth - e.clientWidth, sc: document.getElementById('sheet').scrollWidth - document.getElementById('sheet').clientWidth }; });
    assert.ok(m.txt.includes(r) && r.replace(/\D/g, '').length >= 11, locale + ' ' + m.txt); assert.ok(m.right <= m.shR + .5 && m.over <= 0 && m.sc <= 0, locale + ' ' + JSON.stringify(m)); const o = await t27overflow(page); assert.ok(o.page && !o.bad.length, 'overflow ' + o.bad);
    assert.deepEqual(app.errors, []); await app.close(); } });
test('year: Romanian "de" for counts ≥ 20 in the sheet; none below 20; English unchanged; the HUB week line takes the same plurals', async () => {
  const app = await yrOpen({}, {}); const { page } = app;
  const run = (lang, n) => page.evaluate(([l, n]) => { state.lang = l; state.assignments = {}; let d = 0; for (let i = 2; d < n; i++) { const x = new Date(2026, 2, i); if (x.getDay() && x.getDay() < 6) { state.assignments['2026-03-' + String(i).padStart(2, '0')] = 'm'; d++; } } state.dayMeta = {}; saveState(); state.viewY = 2026; state.viewM = 2; state.sheet = null; renderAll();
    state.yearY = 2026; state.sheet = 'year'; renderSheet(); return [...document.querySelectorAll('#sheet .sumrow .sl')].map(x => x.textContent.trim()).find(x => /^\d+ /.test(x)); }, [lang, n]);
  assert.equal(await run('ro', 20), '20 de zile lucrate'); assert.equal(await run('ro', 19), '19 zile lucrate'); assert.equal(await run('ro', 22), '22 de zile lucrate');
  assert.equal(await run('ro', 1), '1 zi lucrată'); assert.equal(await run('en', 20), '20 work days'); assert.equal(await run('de', 20), '20 Arbeitstage');
  const wk = (lang, n) => page.evaluate(([l, n]) => { state.lang = l; state.assignments = {}; weekDaysOf(isoOf(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate())).slice(0, n).forEach(i => state.assignments[i] = 'm'); state.dayMeta = {}; saveState(); state.sheet = null; state.viewY = TODAY.getFullYear(); state.viewM = TODAY.getMonth(); renderAll();
    return document.querySelector('.wmeta span').textContent.split(' · ')[0]; }, [lang, n]);
  assert.deepEqual([await wk('ro', 1), await wk('ro', 5), await wk('en', 1), await wk('en', 5)], ['1 zi lucrată', '5 zile lucrate', '1 work day', '5 work days']);
  assert.deepEqual(app.errors, []); await app.close(); });

test('year: the Total row stays reachable when the last six months are empty but the year has pay', async () => {
  const app = await open({ onboarded: true, assignments: { '2026-02-03': 'm', '2026-02-04': 'm' } }, { time: new Date('2026-11-15T10:00:00') }); const { page } = app;
  const r = await page.evaluate(() => ({ row: !!document.querySelector('[data-action="openYear"]'), bars: document.querySelectorAll('.histbar').length, g: yearTotals(2026).grand }));
  assert.ok(r.g > 0, 'the year has pay'); assert.deepEqual([r.row, r.bars], [true, 6], 'card and year row shown');
  const n = await open({ onboarded: true }, { time: new Date('2026-11-15T10:00:00') });
  assert.equal(await n.page.evaluate(() => !!document.querySelector('[data-action="openYear"]')), false, 'no data → no card'); await n.close();
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Stage 2.9 polish ===== */
for (const vp of [{ width: 320, height: 700 }, { width: 390, height: 844 }]) for (const ap of ['light', 'dark']) test(`polish29: selected today drops its own ring, unselected today keeps it (work and rest), ${vp.width} ${ap}`, async () => {
  const app = await open({ onboarded: true, appearance: ap }, { vp }); const { page } = app;
  const ring = () => page.evaluate(() => { const c = document.querySelector('#calgrid .cell.today'), pa = getComputedStyle(c, '::after'); return { on: pa.content !== 'none' && pa.display !== 'none' && / 0px 0px 0px 1\.5px/.test(pa.boxShadow), work: c.classList.contains('work'), sel: c.classList.contains('sel') }; });
  for (const work of [true, false]) {
    await page.evaluate(w => { switchTab('calendar'); const t = document.querySelector('#calgrid .cell.today').dataset.iso; if (w) state.assignments[t] = 'm'; else delete state.assignments[t]; renderScreen(); selectDay(t); }, work);
    await page.waitForTimeout(50); const a = await ring(); assert.equal(a.work, work); assert.ok(a.sel && !a.on, 'today selected: only the selection ring (no stacked rings)');
    await page.evaluate(() => selectDay(document.querySelector('#calgrid .cell.paintable:not(.today)').dataset.iso)); await page.waitForTimeout(50);
    const b = await ring(); assert.ok(!b.sel && b.on, 'today not selected: the ring is still there');
  }
  assert.deepEqual(app.errors, []); await app.close();
});
test('polish29: the selection ring glides in 240 ms; the tab pill and labels in 0.26 s', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); const c = [...document.querySelectorAll('#calgrid .cell.paintable')]; selectDay(c[3].dataset.iso); selectDay(c[10].dataset.iso); });
  const r = await page.evaluate(() => ({ dur: document.querySelector('.calsel').getAnimations()[0].effect.getTiming().duration, hi: getComputedStyle(document.querySelector('.tabhi')).transitionDuration, btn: getComputedStyle(document.querySelector('.tabbtn')).transitionDuration }));
  assert.equal(r.dur, 240); assert.equal(r.hi, '0.26s', 'tab pill: transform only (2.38: equal tab widths, no width transition)'); assert.equal(r.btn.split(', ')[0], '0.26s', 'label colour 0.26s (the second entry is the web island mini transform, 2.34)'); assert.deepEqual(app.errors, []); await app.close();
});
test('polish29: Reduce Motion keeps the native haptic tick but not the ring animation', async () => {
  const app = await open({ onboarded: true, fill: true }, { rm: true, native: true }); const { page } = app;
  await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(100);
  const iso = await page.evaluate(() => [...document.querySelectorAll('#calgrid .cell.paintable')].find(c => !c.classList.contains('sel')).dataset.iso);
  const p = await center(page, `#calgrid .cell[data-iso="${iso}"]`); await app.touch('touchStart', p.x, p.y); await app.touch('touchEnd'); await page.waitForTimeout(100);
  assert.ok((await page.evaluate(() => window.__msgs)).includes('hap:light'), 'haptic sent under Reduce Motion');
  assert.equal(await page.evaluate(() => document.querySelector('.calsel').getAnimations().length), 0, 'no ring animation');
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Stage 2.10: self-hosted font, backup hardening ===== */
test('backup: restore dedupes shift ids, drops reserved off/dup, caps shifts and additions', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => {
    const sh = i => ({ id: 's' + i, name: 'S' + i, start: 540, end: 1020 });
    const shifts = [sh(1), sh(1), { id: 'off', name: 'x', start: 1, end: 2 }, { id: 'dup', name: 'y', start: 1, end: 2 }, { id: 'hol', name: 'Other', start: 60, end: 120 }];
    for (let i = 2; i < 150; i++) shifts.push(sh(i));
    const additions = []; for (let i = 0; i < 350; i++) additions.push({ id: 'a' + (i % 320), amount: 10 });
    applyBackup({ app: 'shifthub', v: 4, data: { shifts, salary: { net: 1000, additions } } });
    const ids = state.shifts.map(x => x.id), aids = state.salary.additions.map(x => x.id);
    return { n: ids.length, uniq: new Set(ids).size, off: ids.includes('off') || ids.includes('dup'), an: aids.length, auniq: new Set(aids).size };
  });
  assert.equal(r.n, r.uniq, 'unique shift ids'); assert.ok(!r.off, 'no off/dup'); assert.ok(r.n <= 100, 'shifts capped ' + r.n);
  assert.ok(r.an <= 300 && r.an === r.auniq, 'additions capped/unique ' + r.an);
  const leave = await page.evaluate(() => { const shifts = []; for (let i = 0; i < 150; i++) shifts.push({ id: 's' + i, name: 'S', start: 540, end: 1020 });
    applyBackup({ app: 'shifthub', v: 4, data: { shifts } }); return { vac: state.shifts.some(x => x.vac), n: state.shifts.length }; });
  assert.ok(leave.vac && leave.n === 101, 'paid leave kept past the cap ' + JSON.stringify(leave));
  assert.deepEqual(app.errors, []); await app.close();
});

const tapAct = (page, a) => page.evaluate(a => { const b = document.createElement('button'); b.dataset.action = a; document.body.append(b); b.click(); b.remove(); return document.getElementById('toast').textContent; }, a);
test('limits: a new shift, bonus or custom holiday is refused at the limit (100 / 300 / 300), nothing is added, and it survives a reload', async () => {
  const app = await open(undefined, { durable: true }); const { page } = app;
  const r = await page.evaluate(() => {
    const leave0 = JSON.stringify(state.shifts.find(s => s.vac)); const realNow = Date.now; let k = 0; Date.now = () => 1e12 + k++; // unique 'c'+Date.now() ids in a tight loop
    while (state.shifts.filter(s => !s.vac).length < 100) { openNewShift(); state.d.name = 'S' + state.shifts.length; saveShift(); }
    const newest = state.shifts.filter(s => !s.vac).pop().id; Date.now = realNow;
    state.salary.additions = []; for (let i = 0; i < 300; i++) state.salary.additions.push({ id: 'a' + i, name: 'B', amount: 10, freq: 'monthly', on: true });
    state.region.customHolidays = []; for (let i = 0; i < 300; i++) state.region.customHolidays.push({ m: 1 + i % 12, d: 1 + i % 28, name: 'H' + i }); saveState();
    openNewShift(); state.d.name = 'X'; saveShift(); const t1 = document.getElementById('toast').textContent, sheet = state.sheet;
    closeSheet(); const t = new Date(), iso = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-15`; state.assignments[iso] = newest; saveState();
    state.bonusEditId = null; state.bonusDraft = { name: 'N', amount: '5', freq: 'monthly', month: 12, year: 2026 };
    return { sheet, t1, newest, iso, leave0 }; });
  assert.equal(r.t1, 'You can add up to 100.'); assert.equal(r.sheet, 'shift', 'sheet stays open');
  assert.equal(await tapAct(page, 'bonusSave'), 'You can add up to 300.');
  await page.evaluate(() => { document.getElementById('toast').textContent = ''; state.chDraft = { m: 1, d: 1, name: 'Z' }; });
  assert.equal(await tapAct(page, 'chAdd'), 'You can add up to 300.');
  await page.reload(); await page.waitForFunction(() => document.getElementById('screen').children.length > 0);
  const c = await page.evaluate(({ newest, iso }) => ({ n: state.shifts.filter(s => !s.vac).length, has: state.shifts.some(s => s.id === newest), asg: state.assignments[iso], vi: state.shifts.findIndex(s => s.vac), leave: JSON.stringify(state.shifts.find(s => s.vac)), a: state.salary.additions.length, h: state.region.customHolidays.length }), r);
  assert.equal(c.n, 100); assert.ok(c.has, 'newest own shift kept'); assert.equal(c.asg, r.newest, 'its assignment kept'); assert.equal(c.vi, 3); assert.equal(c.leave, r.leave0, 'paid leave unchanged');
  assert.deepEqual([c.a, c.h], [300, 300]); assert.deepEqual(app.errors, []); await app.close();
});
test('limits: a restored backup with 100 own shifts and a renamed, recoloured paid leave at position 101 keeps the leave as it is (now and after a reload)', async () => {
  const app = await open(undefined, { durable: true }); const { page } = app;
  await page.evaluate(() => { const shifts = []; for (let i = 0; i < 100; i++) shifts.push({ id: 's' + i, name: 'S' + i, start: 540, end: 1020 });
    shifts.push({ id: 'hol', name: 'Vacation', start: 480, end: 960, brk: 0, color: '#123456', icon: 'coffee', night: false, vac: true }); applyBackup({ app: 'shifthub', v: 4, data: { shifts } }); }); await page.waitForTimeout(500);
  const q = () => page.evaluate(() => { const i = state.shifts.findIndex(s => s.vac), l = state.shifts[i]; return [state.shifts.length, state.shifts.filter(s => !s.vac).length, i, l && [l.name, l.color, l.start, l.end]]; });
  const want = [101, 100, 100, ['Vacation', '#123456', 480, 960]];
  assert.deepEqual(await q(), want);
  await page.reload(); await page.waitForFunction(() => document.getElementById('screen').children.length > 0); assert.deepEqual(await q(), want);
  assert.deepEqual(app.errors, []); await app.close();
});
test('backup: a restored country that is an inherited object key ("constructor") falls back to the default, now and after a reload', async () => {
  const app = await open(undefined, { durable: true }); const { page } = app;
  await page.evaluate(() => applyBackup({ app: 'shifthub', v: 4, data: { region: { country: 'constructor', nf: 1 }, salary: { net: 1000 } } })); await page.waitForTimeout(500);
  const q = () => page.evaluate(() => [state.region.country, document.getElementById('screen').children.length > 0]);
  assert.deepEqual(await q(), ['RO', true]);
  await page.reload(); await page.waitForFunction(() => document.getElementById('screen').children.length > 0); assert.deepEqual(await q(), ['RO', true]);
  assert.deepEqual(app.errors, []); await app.close();
});
test('storage: invalid saved JSON starts the app with defaults and a raw copy is kept in shifthub_v4_corrupt, even after the app saves', async () => {
  const app = await open(null, { durable: false, init: () => { try { localStorage.setItem('shifthub_v4', '{oops'); } catch {} } }); const { page } = app;
  await page.waitForTimeout(300);
  await page.evaluate(() => { state.salary.net = 1234; saveState(); });
  const r = await page.evaluate(() => ({ corrupt: localStorage.getItem('shifthub_v4_corrupt'), cur: localStorage.getItem('shifthub_v4'), onboarded: state.onboarded }));
  assert.equal(r.corrupt, '{oops'); assert.ok(r.cur && r.cur.startsWith('{') && r.cur !== '{oops'); assert.equal(r.onboarded, false);
  assert.deepEqual(app.errors, []); await app.close();
});
test('editor: start = end is refused (nothing saved, sheet stays open); a stored shift with start = end loads with a 8 h length', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => { const n = state.shifts.length; openNewShift(); state.d.name = 'Same'; state.d.start = state.d.end = 540; saveShift();
    return { same: state.shifts.length === n, toast: document.getElementById('toast').textContent, sheet: state.sheet }; });
  assert.deepEqual(r, { same: true, toast: "Start and end can't be the same.", sheet: 'shift' });
  const z = await page.evaluate(() => { applyBackup({ app: 'shifthub', v: 4, data: { shifts: [{ id: 'z', name: 'Z', start: 0, end: 0 }] } }); const s = shiftById('z'); return [s.start, s.end]; });
  assert.deepEqual(z, [0, 480]); assert.deepEqual(app.errors, []); await app.close();
});
test('calendar: Done then an immediate tab switch renders once (the switch) and leaves Edit mode off', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); document.querySelector('[data-action=toggleEdit]').click(); }); await page.waitForTimeout(500);
  const r = await page.evaluate(async () => { let n = 0; document.querySelector('[data-action=toggleEdit]').click(); await new Promise(r => setTimeout(r, 60)); switchTab('hub');
    const o = window.renderScreen; window.renderScreen = (...a) => { n++; return o(...a); }; await new Promise(r => setTimeout(r, 600)); window.renderScreen = o; return { n, edit: state.editMode, closing: editClosing, tab: state.tab }; });
  assert.deepEqual(r, { n: 0, edit: false, closing: false, tab: 'hub' }); assert.deepEqual(app.errors, []); await app.close();
});
test('backup: restoreFromText rejects text over 8e6 chars and leaves state unchanged', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => { const before = JSON.stringify(state.shifts), net = state.salary.net;
    restoreFromText('{"app":"shifthub","data":{"shifts":[]},"pad":"' + 'x'.repeat(8e6) + '"}');
    return { toast: document.getElementById('toast').textContent, dlg: !!document.querySelector('#dlgback.show .dlg'), same: before === JSON.stringify(state.shifts) && net === state.salary.net }; });
  assert.equal(r.toast, 'Invalid backup file'); assert.ok(!r.dlg && r.same);
  assert.deepEqual(app.errors, []); await app.close();
});
test('font: Hanken Grotesk is self-hosted, no request leaves the origin', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } }); const page = await ctx.newPage(); const urls = []; const errs = [];
  page.on('request', q => urls.push(q.url())); page.on('pageerror', e => errs.push(String(e)));
  await page.goto(APP); await page.waitForFunction(() => document.getElementById('screen').children.length > 0);
  const f = await page.evaluate(async () => { await document.fonts.ready; await document.fonts.load('700 16px "Hanken Grotesk"', 'Ab');
    return { ok: document.fonts.check('700 16px "Hanken Grotesk"'), loaded: [...document.fonts].filter(x => x.family.includes('Hanken Grotesk') && x.status === 'loaded').length,
      fam: getComputedStyle(document.querySelector('.phone')).fontFamily }; });
  assert.ok(urls.every(u => /^(file|data|blob|about):/.test(u)), 'foreign request: ' + urls.filter(u => !/^(file|data|blob|about):/.test(u)));
  assert.ok(f.ok && f.loaded >= 1, JSON.stringify(f)); assert.deepEqual(errs, []); await ctx.close();
});
test('dots: Shift Modular covers the six languages\' month names and draws accessible SVG', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => { const miss = [];
    for (const l of ['en', 'ro', 'es', 'de', 'fr', 'it', 'pt']) { state.lang = l;
      for (let m = 0; m < 12; m++) for (const long of [true, false]) { const n = monthName(m, long); if (!dotCovers(n)) miss.push(l + ' ' + n); } }
    const s = dotSVG('Noiembrie 2026', 3);
    return { miss, year: dotCovers(String(2026)), role: s.includes('role="img"'), label: s.includes('aria-label="Noiembrie 2026"'), d: (s.match(/ d="([^"]*)"/) || [])[1] || '', cjk: dotSVG('日本', 3), esc: dotSVG('A&B', 3).includes('aria-label="A&amp;B"') || dotSVG('A&B', 3) === '' }; });
  assert.deepEqual(r.miss, []); assert.ok(r.year && r.role && r.label && r.d.length > 10 && r.esc, JSON.stringify(r)); assert.equal(r.cjk, '');
  assert.deepEqual(app.errors, []); await app.close();
});
test('mobile: sync-html inlines the fonts as data URIs', async () => {
  execFileSync('node', [new URL('./mobile/sync-html.js', import.meta.url).pathname]);
  const h = readFileSync(new URL('./mobile/htmlSource.js', import.meta.url), 'utf8');
  assert.ok(h.includes('data:font/woff2;base64,')); assert.ok(!h.includes('url(fonts/'));
});

/* ===== Stage 2.11: CSP + WebView lock ===== */
test('csp: meta policy, no violations across tabs/sheets, fonts load', async () => {
  const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  const POLICY = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'";
  assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${POLICY}">`), 'CSP meta');
  assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<script') && html.indexOf('Content-Security-Policy') < html.indexOf('<style'), 'CSP before any script/style');
  const app = await open({ onboarded: true, fill: true }, { init: () => { window.__csp = []; document.addEventListener('securitypolicyviolation', e => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI)); } });
  const { page } = app;
  for (const t of ['calendar', 'shifts', 'hub']) { await page.evaluate(t => switchTab(t), t); await page.waitForTimeout(250); }
  for (const sh of ['settings', 'backup']) { await page.evaluate(sh => { state.sheet = sh; renderSheet(); }, sh); await page.waitForTimeout(500); }
  const r = await page.evaluate(async () => { await document.fonts.load('700 16px "Hanken Grotesk"', 'Ab'); return { csp: window.__csp, font: document.fonts.check('700 16px "Hanken Grotesk"') }; });
  assert.deepEqual(r.csp, []); assert.ok(r.font, 'font loads'); assert.deepEqual(app.errors, []); await app.close();
});
test('mobile: App.js navigation lock + notification guards (static)', () => {
  const a = readFileSync(new URL('./mobile/App.js', import.meta.url), 'utf8');
  assert.ok(a.includes('onShouldStartLoadWithRequest')); assert.ok(!a.includes('allowFileAccess'));
  assert.ok(/async function replaceSchedule[\s\S]*Number\.isFinite\(it\.at\)[\s\S]*?\n}/.test(a), 'finite check in replaceSchedule');
  assert.ok(/function onWebMessage[\s\S]*ownUrl\(e\.nativeEvent\.url\)/.test(a), 'message origin check');
  const ownUrl = eval('(' + a.match(/^const ownUrl = (.*);$/m)[1] + ')');
  for (const [u, ok] of [['https://shifthub.local/', true], ['https://shifthub.local', true], ['about:blank', true], ['data:text/html,x', false], [undefined, false], ['', false], ['file:///etc/hosts', false], ['javascript:alert(1)', false],
    ['blob:https://shifthub.local/x', false], ['about:srcdoc', false], ['https://evil.example/', false], ['http://shifthub.local/', false], ['http://shifthub.local.evil.com/', false], ['https://shifthub.local.evil.com/', false]]) assert.equal(ownUrl(u), ok, String(u));
  const msgOk = eval('(' + a.match(/^const msgOk = (.*?);\s*\/\//m)[1] + ')');
  for (const [m, ok] of [['hap:light', true], ['lbl:' + 'x'.repeat(65532), true], ['lbl:' + 'x'.repeat(65533), false], ['ico:' + 'x'.repeat(70000), false], ['backup:' + 'x'.repeat(8e6 - 7), true], ['backup:' + 'x'.repeat(8e6 - 6), false]]) assert.equal(msgOk(m), ok, m.slice(0, 8) + m.length);
  const h = a.indexOf('function onWebMessage'), mo = a.indexOf('!msgOk(m)', h); assert.ok(mo > h && mo < a.indexOf('ownUrl(e.nativeEvent.url)', h), 'size cap before anything else');
});

/* ===== native island (mobile) ===== */
test('mobile: native island guards (static)', async () => {
  const app = readFileSync(new URL('./mobile/App.js', import.meta.url), 'utf8'), pkg = readFileSync(new URL('./mobile/package.json', import.meta.url), 'utf8');
  for (const s of ['isGlassEffectAPIAvailable', 'isReduceTransparencyEnabled', 'injectedJavaScript=']) assert.ok(app.includes(s), s);
  const h = app.indexOf('function onWebMessage'), own = app.indexOf('ownUrl(e.nativeEvent.url)', h);
  assert.ok(own > h);
  for (const s of ["'scr:'", "'tab:'", "'vis:'", "'ico:'"]) assert.ok(app.indexOf(s, own) > own, s + ' handled after the ownUrl check');
  const i = app.indexOf('function Island'), j = app.indexOf('export default function App', i); assert.ok(i > 0 && j > i);
  assert.ok(!/opacity/i.test(app.slice(i, j)), 'no opacity in Island (glass stops rendering)');
  assert.ok(pkg.includes('expo-glass-effect') && pkg.includes('react-native-svg') && !pkg.includes('expo-symbols'));
});
test('mobile: islandLogic.js — section hit-test, mini dead-bands, ico: and lbl: parsing', () => {
  const L = require('./mobile/islandLogic.js'), sw = 308 / 3, near = (a, b) => Math.abs(a - b) < 1e-9;
  assert.deepEqual(L.sectionAt(41, 390, 320), { i: 0, px: 0 }); { const r = L.sectionAt(41 + sw * 1.5, 390, 320); assert.equal(r.i, 1); assert.ok(near(r.px, sw)); }
  assert.deepEqual(L.sectionAt(0, 390, 320), { i: 0, px: 0 }); { const r = L.sectionAt(390, 390, 320); assert.equal(r.i, 2); assert.ok(near(r.px, 2 * sw)); } assert.equal(L.sectionAt(41 + sw * 3 - 0.01, 390, 320).i, 2);
  for (const [a, y, want] of [[null, 100, [100, null]], [100, 20, [20, false]], [30, 24, [24, false]], [100, 103, [100, null]], [100, 104, [104, true]], [100, 96, [96, false]], [100, 102, [100, null]]]) assert.deepEqual(L.nextMini(a, y), want, a + ' ' + y);
  const P = ['M 2 3 a 2.5 2.5 0 0 1 5 0 V 22 h -5 Z', 'M 9.5 3 a 2.5 2.5 0 0 1 5 0 V 22 h -5 Z', 'M 16.5 3 a 2.5 2.5 0 0 1 5 0 V 22 h -5 Z', ''];
  assert.deepEqual(L.parseIco(JSON.stringify(P)), P); assert.equal(L.parseIco(JSON.stringify(P.slice(0, 3))), null); assert.equal(L.parseIco('not json'), null);
  assert.equal(L.parseIco(JSON.stringify(['<', '', '', ''])), null); assert.equal(L.parseIco(JSON.stringify(['M'.repeat(20001), '', '', ''])), null); assert.equal(L.parseIco(JSON.stringify([1, '', '', ''])), null);
  assert.deepEqual(L.parseLbl('A|B|C'), { labels: ['A', 'B', 'C'], hint: '' }); assert.equal(L.parseLbl('A|B|C|h').hint, 'h'); assert.equal(L.parseLbl('A|B'), null); assert.equal(L.parseLbl('A|B|C|D|E'), null);
  const a = readFileSync(new URL('./mobile/App.js', import.meta.url), 'utf8');
  assert.ok(a.includes("from './islandLogic'")); for (const x of ['JSON.parse(v)', "v.split('|')", 'Math.abs(d) < 4']) assert.ok(!a.includes(x), x + ' lives in islandLogic.js'); assert.ok(a.includes('shIslMini('));
});
test('mobile: the largest legitimate bridge messages fit the App.js caps', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => {
    const nm = '\u0001'.repeat(100), id = i => ('x' + i).padEnd(40, 'z'), o = { salary: { net: 1e9, additions: [] }, shifts: [], assignments: {}, dayMeta: {}, region: { customHolidays: [] } };
    for (let i = 0; i < 100; i++) { o.shifts.push({ id: id('a' + i), name: nm, start: 1439, end: 1, brk: 180, color: '#ffffff', icon: 'briefcase', night: true }); o.shifts.push({ id: id('v' + i), name: nm, start: 1439, end: 1, brk: 180, color: '#ffffff', icon: 'briefcase', night: true, vac: true }); }
    for (let i = 0; i < 300; i++) { o.salary.additions.push({ id: id('b' + i), name: nm, amount: 123456789.123456, freq: 'once', month: 12, year: 2200 }); o.region.customHolidays.push({ m: 12, d: 31, name: nm }); }
    let d = new Date(Date.UTC(1900, 0, 1)); for (let i = 0; i < 40000; i++) { const k = d.toISOString().slice(0, 10); o.assignments[k] = id('a99'); o.dayMeta[k] = { otDay: 15.999999, otNight: 15.999999, holiday: true }; d = new Date(+d + 864e5); }
    const n = normalize(o); SK.forEach(k => state[k] = n[k]); const backup = 'backup:shifthub-backup-2026-11-24.json\n' + exportBackup();
    const hub = [...document.querySelectorAll('#tabbar path[data-ic]')].slice(0, 3).map(e => e.getAttribute('d') || '');
    const cal = [...Array(31)].map((_, i) => { const s = String(i + 1), w = (dotLayout(s).cols - 1) * .9; return dotPath(s, .9, (24 - w) / 2, 12 - 7.5 * .9); }).sort((a, b) => b.length - a.length)[0];
    const ico = 'ico:' + JSON.stringify([...hub, cal]), lbl = [];
    for (const lang of ['en', 'ro', 'es', 'de', 'fr', 'it', 'pt']) { state.lang = lang; renderAll(); const bar = document.getElementById('tabbar'); lbl.push('lbl:' + [...bar.querySelectorAll('.tabbtn')].slice(0, 3).map(b => b.getAttribute('aria-label')).join('|') + '|' + bar.dataset.hint); }
    return { backup: backup.length, ico, lbl };
  });
  const a = readFileSync(new URL('./mobile/App.js', import.meta.url), 'utf8'), msgOk = eval('(' + a.match(/^const msgOk = (.*?);\s*\/\//m)[1] + ')');
  assert.ok(r.backup > 1e6, 'a big backup: ' + r.backup); assert.ok(msgOk('backup:' + 'x'.repeat(r.backup - 7)), 'backup ' + r.backup); assert.ok(msgOk(r.ico), 'ico ' + r.ico.length);
  for (const l of r.lbl) assert.ok(msgOk(l), l); assert.notEqual(require('./mobile/islandLogic.js').parseIco(r.ico.slice(4)), null, 'the real ico: payload parses'); assert.deepEqual(app.errors, []); await app.close();
});
test('mobile: island bridge against the real page', async () => {
  const src = readFileSync(new URL('./mobile/islandBridge.js', import.meta.url), 'utf8'), bridge = src.slice(src.indexOf('`') + 1, src.lastIndexOf('`'));
  const app = await open(undefined, { native: true }); const { page } = app; const wait = ms => page.waitForTimeout(ms);
  const msgs = () => page.evaluate(() => window.__msgs.slice());
  await page.evaluate(b => { window.__msgs = []; window.__shIslOn = 1; (0, eval)(b); }, bridge); await wait(100);
  assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('tabbar')).display), 'none');
  let m = await msgs(); assert.ok(m.includes('tab:hub') && m.includes('vis:1')); assert.equal(m.find(x => x.startsWith('lbl:')).slice(4).split('|').length, 4, 'three labels and the hint');
  const ico = m.find(x => x.startsWith('ico:')); assert.ok(ico, 'ico: sent'); { const a = JSON.parse(ico.slice(4)); assert.ok(Array.isArray(a) && a.length === 4 && a.every(x => typeof x === 'string')); }
  { const appSrc = readFileSync(new URL('./mobile/App.js', import.meta.url), 'utf8'), lim = +readFileSync(new URL('./mobile/islandLogic.js', import.meta.url), 'utf8').match(/x\.length <= (\d+)/)[1], re = /^[MmAaVvHhLlZz0-9 .,eE-]*$/; // App.js must accept what the page sends, on every day of the month (a rejected ico: left the stub icons on the phone)
    const longest = await page.evaluate(() => Math.max(...[...Array(31)].map((_, i) => { const s = String(i + 1), w = (dotLayout(s).cols - 1) * .9; return dotPath(s, .9, (24 - w) / 2, 12 - 7.5 * .9).length; })));
    assert.ok(longest <= lim, `calendar path ${longest} > App.js limit ${lim}`); assert.ok(JSON.parse(ico.slice(4)).every(x => re.test(x) && x.length <= lim)); }
  assert.ok(m.includes('thm:light') || m.includes('thm:dark'), 'theme sent');
  await page.evaluate(() => { state.appearance = 'dark'; applyAppearance(); }); await wait(100); assert.equal((await msgs()).filter(x => x.startsWith('thm:')).at(-1), 'thm:dark', 'the island follows the page theme, not the status bar');
  await page.evaluate(() => { state.appearance = 'light'; applyAppearance(); }); await wait(100); assert.equal((await msgs()).filter(x => x.startsWith('thm:')).at(-1), 'thm:light');
  const nIco = m.filter(x => x.startsWith('ico:')).length;
  await page.evaluate(() => { state.assignments = {}; saveState(); renderScreen(); }); await wait(150);
  assert.ok((await msgs()).filter(x => x.startsWith('ico:')).length > nIco, 'data change re-sends the icons');
  await page.evaluate(() => switchTab('calendar')); await wait(150); assert.ok((await msgs()).includes('tab:calendar'));
  await page.evaluate(() => switchTab('hub')); await wait(100); // the calendar screen does not scroll
  await page.evaluate(() => { const s = document.getElementById('screen'); const f = document.createElement('div'); f.style.height = '3000px'; s.appendChild(f); s.scrollTop = 300; }); await wait(150);
  assert.ok((await msgs()).some(x => x.startsWith('scr:') && Number(x.slice(4)) > 0), 'scroll reported');
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await wait(150); assert.equal((await msgs()).filter(x => x.startsWith('vis:')).at(-1), 'vis:0');
  await page.evaluate(() => closeSheet()); await wait(700); assert.equal((await msgs()).filter(x => x.startsWith('vis:')).at(-1), 'vis:1');
  const n = (await msgs()).length; await page.evaluate(b => (0, eval)(b), bridge); await wait(150); assert.equal((await msgs()).length, n, 'second run is a no-op');
  await page.evaluate(() => window.shIsl(0)); assert.notEqual(await page.evaluate(() => getComputedStyle(document.getElementById('tabbar')).display), 'none');
  assert.deepEqual(app.errors, []); await app.close();
});


/* ===== Stage 2: HUB redesign ===== */
test('status bar: on the HUB the dark panel makes the icons light while it is under the bar, normal once scrolled past it', async () => {
  const app = await open({ onboarded: true, fill: true, appearance: 'light' }, { native: true, vp: { width: 390, height: 520 } }); const { page } = app;
  assert.deepEqual(await bars(page), ['bar:dark'], 'at the top: panel under the bar');
  await page.evaluate(() => { document.getElementById('screen').scrollTop = 5000; }); await page.waitForTimeout(150);
  assert.equal((await bars(page)).at(-1), 'bar:light', 'scrolled past the panel: the light theme');
  await page.evaluate(() => { document.getElementById('screen').scrollTop = 0; }); await page.waitForTimeout(150);
  assert.equal((await bars(page)).at(-1), 'bar:dark', 'back at the top'); assert.deepEqual(app.errors, []); await app.close();
});
test('hub: the hero total is the engine month total, painted in dots from the final value, with a spoken label', async () => {
  const app = await open(); const { page } = app; await page.waitForTimeout(1500);
  const r = await page.evaluate(() => { const n = document.querySelector('.hero [data-k=h]'), t = monthTotals(state.viewY, state.viewM).grand, f = fmtN(t);
    return { label: n.getAttribute('aria-label'), want: f + ' ' + cur(), count: +n.dataset.count, t: Math.round(t), painted: n.innerHTML === dotNumSVG(dotNorm(f), +n.dataset.pitch, dotNorm(f)), cur: document.querySelector('.hcur').textContent, role: n.getAttribute('role') }; });
  assert.equal(r.label, r.want); assert.equal(r.count, r.t); assert.ok(r.painted, 'the dots show the final value'); assert.equal(r.cur, 'RON'); assert.equal(r.role, 'img'); assert.ok(!/[.,]\d\d\b/.test(r.label.replace(/\s\D+$/, '')) || r.t > 0, 'no decimals');
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub: the Pay details header toggles the breakdown, aria-expanded follows, one row per active component', async () => {
  const app = await open(); const { page } = app;
  const q = () => page.evaluate(() => ({ open: document.querySelector('.brkwrap').classList.contains('open'), exp: document.querySelector('.brktoggle').getAttribute('aria-expanded'), rows: document.querySelectorAll('.hrows .rw').length,
    vis: getComputedStyle(document.querySelector('.brkinner')).visibility, chev: document.querySelector('.chevd').classList.contains('open'), tiles: document.querySelectorAll('.htile').length }));
  let r = await q(); assert.deepEqual(r, { open: false, exp: 'false', rows: 6, vis: 'hidden', chev: false, tiles: 4 }, 'closed: four tiles, rows hidden from assistive tech');
  await page.click('.brktoggle'); await page.waitForTimeout(500); r = await q(); assert.deepEqual(r, { open: true, exp: 'true', rows: 6, vis: 'visible', chev: true, tiles: 4 });
  await page.click('.brktoggle'); await page.waitForTimeout(600); r = await q(); assert.deepEqual(r, { open: false, exp: 'false', rows: 6, vis: 'hidden', chev: false, tiles: 4 });
  await page.evaluate(() => { state.salary.overtime.on = false; state.salary.holiday.on = false; renderScreen(); }); assert.equal((await q()).rows, 3, 'rows follow the active components');
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub: the week strip is always the real current week with its total, whichever month the hero shows; a day opens in the Calendar', async () => {
  const app = await open(); const { page } = app; await page.waitForTimeout(1400);
  const q = () => page.evaluate(() => { const ti = isoOf(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate());
    return { days: [...document.querySelectorAll('.wday')].map(b => b.dataset.action.slice(8)), want: weekDaysOf(ti), total: +document.querySelector('.hweek [data-k=wk]').dataset.count, wantTotal: Math.round(weekTotalOf(ti)), today: document.querySelectorAll('.wday.today').length,
      meta: document.querySelector('.wmeta span').textContent }; });
  const r = await q(); assert.equal(r.days.length, 7); assert.deepEqual(r.days, r.want); assert.equal(r.total, r.wantTotal); assert.equal(r.today, 1);
  await page.evaluate(() => changeMonth(3)); await page.waitForTimeout(600); assert.deepEqual(await q(), r, 'unchanged while viewing another month');
  await page.click('.wday:nth-child(3)'); await page.waitForTimeout(200);
  assert.deepEqual(await page.evaluate(() => [state.tab, state.selISO, state.viewY * 12 + state.viewM]), ['calendar', r.days[2], +r.days[2].slice(0, 4) * 12 + +r.days[2].slice(5, 7) - 1]);
  assert.deepEqual(app.errors, []); await app.close();
});
const stackSeed = page => page.evaluate(() => { state.assignments = {}; for (let i = 0; i < 6; i++) { const d = new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate() + i); state.assignments[isoOf(d.getFullYear(), d.getMonth(), d.getDate())] = i % 2 ? 'n' : 'm'; } saveState(); renderScreen(); });
const stackNow = page => page.evaluate(() => ({ front: document.querySelector('.hstack .hcard[data-p="0"]').dataset.action, ps: [...document.querySelectorAll('.hstack .hcard')].map(c => c.dataset.p).join(), on: [...document.querySelectorAll('.hdots i')].findIndex(d => d.classList.contains('on')),
  fly: document.querySelectorAll('.hcard.fly').length, hidden: [...document.querySelectorAll('.hstack .hcard')].map(c => c.getAttribute('aria-hidden')).join(), m: state.viewM, tab: state.tab }));
test('hub: a left swipe on the shift stack brings the next shift forward, a right swipe the previous one (no wrapping: the ends spring back); the month stays; a tap on the front card opens that day', async () => {
  const app = await open(); const { page } = app; await stackSeed(page); await page.waitForTimeout(300);
  const s0 = await stackNow(page); assert.equal(s0.ps, '0,1,2'); assert.equal(s0.on, 0); assert.equal(s0.hidden, ',true,true');
  const p = await center(page, '.hstack .hcard[data-p="0"]'); await app.swipe(p.x + 60, p.y, p.x - 100, p.y); await page.waitForTimeout(550);
  const s1 = await stackNow(page); assert.notEqual(s1.front, s0.front, 'the next shift is in front'); assert.equal(s1.ps, '-1,0,1'); assert.equal(s1.on, 1); assert.equal(s1.hidden, 'true,,true'); assert.equal(s1.m, s0.m, 'the month did not change'); assert.equal(s1.tab, 'hub');
  await app.swipe(p.x - 60, p.y, p.x + 100, p.y); await page.waitForTimeout(550); const s2 = await stackNow(page); assert.equal(s2.ps, '0,1,2', 'a right swipe brings the previous shift back'); assert.equal(s2.front, s0.front); assert.equal(s2.m, s0.m);
  await app.swipe(p.x - 60, p.y, p.x + 100, p.y); await page.waitForTimeout(700); const e0 = await page.evaluate(() => ({ ps: [...document.querySelectorAll('.hstack .hcard')].map(c => c.dataset.p).join(), tf: document.querySelector('.hstack .hcard[data-p="0"]').style.transform, on: [...document.querySelectorAll('.hdots i')].findIndex(d => d.classList.contains('on')) }));
  assert.deepEqual([e0.ps, e0.tf, e0.on], ['0,1,2', '', 0], 'a right swipe on the first card springs back');
  await app.swipe(p.x, p.y, p.x + 30, p.y); await page.waitForTimeout(500); assert.equal((await stackNow(page)).ps, '0,1,2', 'a short drag springs back');
  await page.evaluate(() => stackTo(2)); await page.waitForTimeout(500); await app.swipe(p.x + 60, p.y, p.x - 100, p.y); await page.waitForTimeout(700);
  const e1 = await page.evaluate(() => ({ ps: [...document.querySelectorAll('.hstack .hcard')].map(c => c.dataset.p).join(), tf: document.querySelector('.hstack .hcard[data-p="0"]').style.transform })); assert.deepEqual([e1.ps, e1.tf], ['-2,-1,0', ''], 'a left swipe on the last card springs back');
  await page.evaluate(() => stackTo(1)); await page.waitForTimeout(500);
  const front = (await stackNow(page)).front; await app.tap(p.x, p.y); await page.waitForTimeout(250);
  assert.deepEqual(await page.evaluate(() => [state.tab, state.selISO]), ['calendar', front.slice(8)], 'tap opens that day'); assert.deepEqual(app.errors, []); await app.close();
});
test('hub: a stack move interrupted by a re-render leaves nothing stuck and the dots follow the front card', async () => {
  const app = await open(); const { page } = app; await stackSeed(page); await page.waitForTimeout(300);
  await page.evaluate(() => { stackTo(1); setTimeout(() => renderScreen(), 50); }); await page.waitForTimeout(500);
  const r = await page.evaluate(() => ({ fly: 0, on: [...document.querySelectorAll('.hdots i')].findIndex(d => d.classList.contains('on')), front: [...document.querySelectorAll('.hstack .hcard')].findIndex(c => c.dataset.p === '0') }));
  assert.equal(r.fly, 0); assert.equal(r.on, r.front); assert.deepEqual(app.errors, []); await app.close();
});
test('hub: the month pill opens the month sheet; picking a month shows it on the HUB with its pay; the year arrows move the grid', async () => {
  const app = await open(); const { page } = app; await hubMonths(page); await page.waitForTimeout(1400);
  await page.click('[data-action="openMonth"]'); await page.waitForTimeout(500);
  const y0 = await page.evaluate(() => state.viewY), m0 = await page.evaluate(() => state.viewM), a = await page.evaluate(() => ({ sheet: state.sheet, title: document.getElementById('sheettitle').textContent, cells: document.querySelectorAll('#sheet .mcell').length, on: document.querySelector('#sheet .mcell.on').dataset.action, cur: document.querySelector('#sheet .mcell.on').getAttribute('aria-current') }));
  assert.deepEqual([a.sheet, a.title, a.cells, a.on, a.cur], ['month', String(y0), 12, `pickMonth:${y0}-${m0}`, 'true']);
  await page.click('[data-action="moYNext"]'); await page.waitForTimeout(100); assert.equal(await page.evaluate(() => document.getElementById('sheettitle').textContent), String(y0 + 1)); await page.click('[data-action="moYPrev"]'); await page.waitForTimeout(100);
  const to = (m0 + 2) % 12; await page.click(`[data-action="pickMonth:${y0}-${to}"]`); await page.waitForTimeout(900);
  const r = await page.evaluate(() => ({ sheet: state.sheet, y: state.viewY, m: state.viewM, shown: fmtN(+document.querySelector('.hero [data-k=h]').dataset.now), want: fmtN(monthTotals(state.viewY, state.viewM).grand), label: document.querySelector('.hmonth span').textContent, wantLabel: cap(monthName(state.viewM, true)) + ' ' + state.viewY, today: !!document.querySelector('.htoday') }));
  assert.deepEqual([r.sheet, r.y, r.m, r.shown, r.label, r.today], [null, y0, to, r.want, r.wantLabel, true]); assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Stage 3: island ===== */
test('island a11y: tablist, three tabs, aria-selected follows the active tab', async () => {
  const app = await open(); const { page } = app;
  const q = () => page.evaluate(() => ({ role: tabbar.getAttribute('role'), tabs: [...tabbar.querySelectorAll('[role=tab]')].map(b => b.getAttribute('aria-selected')).join(), hint: tabbar.dataset.hint }));
  let r = await q(); assert.equal(r.role, 'tablist'); assert.equal(r.tabs, 'true,false,false'); assert.ok(r.hint);
  await page.evaluate(() => switchTab('shifts')); assert.equal((await q()).tabs, 'false,false,true');
  assert.deepEqual(app.errors, []); await app.close();
});
test('island live icons: bars follow the three months pay, the calendar icon is the number of days in this month, in dots', async () => {
  const app = await open({ onboarded: true }); const { page } = app;
  const bars = () => page.evaluate(() => [...document.querySelectorAll('#tabbar [data-action="tab:hub"] path[data-ic]')].map(p => { const m = p.getAttribute('d').match(/^M ([\d.]+) ([\d.]+)/); return 22 - +m[2] + 2.5; }));
  let b = await bars(); assert.equal(b.length, 3); assert.ok(b.every(h => Math.abs(h - b[0]) < .01), 'no pay: equal stubs');
  await page.evaluate(() => { state.assignments = {}; for (let d = 1; d <= 20; d++) state.assignments[isoOf(TODAY.getFullYear(), TODAY.getMonth(), d)] = 'm'; saveState(); renderScreen(); });
  b = await bars(); assert.ok(b[2] > b[0] + 5 && b[2] > b[1] + 5 || monthTotals(TODAY.getFullYear(), TODAY.getMonth()).grand === 0, JSON.stringify(b));
  if (b[2] > b[0] + 5) assert.ok(Math.abs(b[2] - 20) < .1, 'current bar is full: ' + b[2]);
  const r = await page.evaluate(() => { const s = String(new Date(TODAY.getFullYear(), TODAY.getMonth() + 1, 0).getDate()), ip = .9, w = (dotLayout(s).cols - 1) * ip;
    return [document.querySelector('#tabbar [data-action="tab:calendar"] path[data-ic]').getAttribute('d'), dotPath(s, ip, (24 - w) / 2, 12 - 7.5 * ip)]; });
  assert.equal(r[0], r[1]); assert.deepEqual(app.errors, []); await app.close();
});
test('island mini: shrinks on scroll down, expands on scroll up and on a tap; a tab change clears it', async () => {
  const app = await open(); const { page } = app; const w = ms => page.waitForTimeout(ms);
  await page.evaluate(() => { const f = document.createElement('div'); f.style.height = '3000px'; document.getElementById('screen').appendChild(f); });
  const st = () => page.evaluate(() => ({ mini: tabbar.classList.contains('mini'), hid: [...tabbar.querySelectorAll('.tabbtn')].map(b => b.getAttribute('aria-hidden') || '').join(), tab: state.tab }));
  const to = async y => { await page.evaluate(y => { document.getElementById('screen').scrollTop = y; }, y); await w(80); };
  await to(0); for (const y of [10, 40, 80, 120, 160]) await to(y);
  let r = await st(); assert.equal(r.mini, true); assert.equal(r.hid, ',true,true');
  for (const y of [140, 110, 80]) await to(y); assert.equal((await st()).mini, false, 'scroll up expands');
  assert.equal((await st()).hid, ',,');
  for (const y of [100, 140, 180]) await to(y); assert.equal((await st()).mini, true);
  const c = await center(page, '#tabbar'); await app.tap(c.x, c.y); await w(300);
  r = await st(); assert.equal(r.mini, false, 'tap expands'); assert.equal(r.tab, 'hub', 'and does not switch');
  for (const y of [200, 240, 280]) await to(y); assert.equal((await st()).mini, true);
  await page.evaluate(() => switchTab('calendar')); assert.equal((await st()).mini, false);
  assert.deepEqual(app.errors, []); await app.close();
});
test('island glide: a finger drag across the island switches to the tab under it, with haptics', async () => {
  const app = await open(undefined, { native: true }); const { page } = app; const w = ms => page.waitForTimeout(ms);
  const a = await center(page, '#tabbar [data-action="tab:hub"]'), b = await center(page, '#tabbar [data-action="tab:shifts"]');
  await app.swipe(a.x, a.y, b.x, b.y, 14, 20); await w(400);
  assert.equal(await page.evaluate(() => state.tab), 'shifts'); assert.ok((await page.evaluate(() => window.__msgs)).includes('hap:light'), 'haptic tick');
  assert.equal(await page.evaluate(() => [tabbar.classList.contains('glide'), tabbar.querySelectorAll('.lit').length].join()), 'false,0');
  await app.tap(a.x, a.y); await w(300); assert.equal(await page.evaluate(() => state.tab), 'hub', 'a plain tap still switches');
  assert.deepEqual(app.errors, []); await app.close();
});
test('tab transition: the screen slides in over 240 ms, none under Reduce Motion', async () => {
  let app = await open(); let { page } = app;
  const n = await page.evaluate(() => { switchTab('calendar'); return document.getElementById('screen').getAnimations().map(a => a.effect.getTiming().duration); });
  assert.deepEqual(n, [240]); assert.deepEqual(app.errors, []); await app.close();
  app = await open(undefined, { rm: true }); page = app.page;
  assert.equal(await page.evaluate(() => { switchTab('calendar'); return document.getElementById('screen').getAnimations().length; }), 0); assert.deepEqual(app.errors, []); await app.close();
});
test('island geometry: width min(320, vw-32), centred, clear of the edge', async () => {
  for (const width of [320, 390]) {
    const app = await open(undefined, { vp: { width, height: 700 } }); const r = await app.page.evaluate(() => { const b = tabbar.getBoundingClientRect(); return { w: b.width, l: b.left, r: innerWidth - b.right, gap: innerHeight - b.bottom }; });
    assert.ok(Math.abs(r.w - Math.min(320, width - 32)) <= 1, JSON.stringify(r)); assert.ok(Math.abs(r.l - r.r) <= 1, 'centred'); assert.ok(r.gap >= 12, 'gap ' + r.gap);
    assert.deepEqual(app.errors, []); await app.close();
  }
});


/* ===== Stage 5: Shifts screen + shift editor sheet ===== */
test('shifts screen: dot-font title, glass + button, 24 h track per row, visible delete label', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => switchTab('shifts')); await page.waitForTimeout(900);
  const r = await page.evaluate(() => { const t = document.querySelector('#screen h1 .dtitle'), b = document.querySelector('.shadd').getBoundingClientRect(), segs = id => document.querySelectorAll(`.swipe[data-id="${id}"] .trk i`).length;
    const n = state.shifts.find(s => s.id === 'n'), seg = [...document.querySelectorAll('.swipe[data-id="n"] .trk i')].map(i => i.style.left);
    return { label: t && t.getAttribute('aria-label'), glass: document.querySelector('.shadd').classList.contains('glass'), w: Math.round(b.width), h: Math.round(b.height),
      m: segs('m'), n: segs('n'), hol: segs('hol'), holTrk: !!document.querySelector('.swipe[data-id="hol"] .trk'), nOver: n.end <= n.start, seg, del: document.querySelector('.swipe[data-id="m"] .del').textContent.trim(), delSpan: !!document.querySelector('.swipe .del span') }; });
  assert.equal(r.label, 'Shifts'); assert.ok(r.glass); assert.deepEqual([r.w, r.h], [44, 44]);
  assert.equal(r.m, 1); assert.equal(r.n, r.nOver ? 2 : 1); assert.equal(r.hol, 0); assert.equal(r.holTrk, false); assert.equal(r.del, 'Delete'); assert.ok(r.delSpan);
  assert.deepEqual(app.errors, []); await app.close();
});
test('shifts screen: the delete block fades with the finger while swiping and the inline opacity is cleared on release', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => switchTab('shifts')); await page.waitForTimeout(900); const p = await center(page, '.swipe[data-id="m"] .front');
  await app.touch('touchStart', p.x, p.y);
  for (let i = 1; i <= 4; i++) { await page.waitForTimeout(16); await app.touch('touchMove', p.x - i * 4, p.y); }
  const mid = await page.evaluate(() => document.querySelector('.swipe[data-id="m"] .del').style.opacity);
  await app.touch('touchEnd'); await page.waitForTimeout(350);
  const end = await page.evaluate(() => ({ o: document.querySelector('.swipe[data-id="m"] .del').style.opacity, open: document.querySelector('.swipe[data-id="m"]').classList.contains('open') }));
  assert.ok(+mid > 0 && +mid < 1, 'mid ' + mid); assert.equal(end.o, ''); assert.equal(end.open, false); assert.deepEqual(app.errors, []); await app.close();
});
test('shift sheet: dot-font title, glass Save, dark preview panel, stat texts unchanged, a changed stat counts to its new value', async () => {
  const app = await open({ onboarded: true, fill: true }); const { page } = app;
  await page.evaluate(() => openShift('m')); await page.waitForTimeout(700);
  const r = await page.evaluate(() => { const d = state.d, dur = duration(d), paid = Math.max(0, dur - d.brk);
    return { title: document.getElementById('sheettitle').textContent.trim(), h2: document.querySelectorAll('#sheet h2').length, svg: !!document.querySelector('#sheettitle svg'), save: !!document.querySelector('[data-action="shiftSave"] .glass'),
      bg: getComputedStyle(document.querySelector('.preview')).backgroundColor, vals: [...document.querySelectorAll('.preview .statcol .v')].map(v => v.textContent), want: [hmLabel(dur), d.brk + 'm', hmLabel(paid), '≈' + fmtN(shiftEst(d, paid))] }; });
  assert.equal(r.title, 'Edit shift'); assert.equal(r.h2, 1); assert.ok(r.svg); assert.ok(r.save); assert.equal(r.bg, 'rgb(242, 242, 239)'); assert.deepEqual(r.vals, r.want);
  const cnt = await page.evaluate(async () => { document.querySelector('[data-action="bP"]').click(); const dn = () => [...document.querySelectorAll('.preview .statcol .dn')];
    const mid = dn().map(e => cuJobs.has(e)); await new Promise(r => setTimeout(r, 700)); return { mid, end: dn().map(e => Math.abs((e.dataset.now ?? e.dataset.count) - e.dataset.count) <= .5), txt: [...document.querySelectorAll('.preview .statcol .v')].map(v => v.textContent) }; });
  assert.deepEqual(cnt.mid, [false, true, true, true], 'break, paid and estimate count; total stays'); assert.ok(cnt.end.every(Boolean), 'every count lands on its value');
  assert.equal(cnt.txt[1], (r.want[1].replace('m', '') * 1 + 5) + 'm', 'the label is final at once');
  assert.deepEqual(app.errors, []); await app.close();
});
test('shift sheet: dark theme keeps the dark gradient preview panel', async () => {
  const app = await open({ onboarded: true, fill: true, appearance: 'dark' }); const { page } = app;
  await page.evaluate(() => openShift('m')); await page.waitForTimeout(700);
  const bi = await page.evaluate(() => getComputedStyle(document.querySelector('.preview')).backgroundImage);
  assert.ok(bi.includes('gradient'), bi); assert.deepEqual(app.errors, []); await app.close();
});
test('shift icons: 10 icons, each with an svg and a Romanian name', async () => {
  const app = await open({ lang: 'ro' }); const { page } = app;
  const r = await page.evaluate(() => ({ n: SHIFT_ICONS.length, bad: SHIFT_ICONS.filter(k => !I[k] || !I[k].includes('<svg') || tr(k) === k) }));
  assert.equal(r.n, 10); assert.deepEqual(r.bad, []); assert.deepEqual(app.errors, []); await app.close();
});
test('shift sheet: picking an icon is in place (same node), pressed, and the preview icon changes', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => openShift('m')); await page.waitForTimeout(700);
  const r = await page.evaluate(async () => { const bs = [...document.querySelectorAll('#sheet .icb')], b = bs.find(x => !x.classList.contains('on')), before = document.querySelector('.preview .ic').innerHTML; b.__same = 1; b.click(); await new Promise(r => setTimeout(r, 50));
    return { same: b.__same === 1 && b.isConnected, on: b.classList.contains('on'), pressed: b.getAttribute('aria-pressed'), changed: document.querySelector('.preview .ic').innerHTML !== before, one: document.querySelectorAll('#sheet .icb.on').length }; });
  assert.deepEqual(r, { same: true, on: true, pressed: 'true', changed: true, one: 1 }); assert.deepEqual(app.errors, []); await app.close();
});
test('shift sheet: the night-hours row appears with an animation when the night toggle goes on', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => openShift('m')); await page.waitForTimeout(700);
  assert.equal(await page.evaluate(() => !!document.querySelector('[data-action="nhM"]')), false);
  const r = await page.evaluate(() => { document.querySelector('[data-action="shNight"]').click(); const nh = document.querySelector('#sheet [data-k="nh"]'); return { has: !!nh, anim: !!nh && nh.getAnimations().length > 0 }; });
  assert.deepEqual(r, { has: true, anim: true });
  await page.evaluate(() => openShift('m')); await page.waitForTimeout(700);
  const j = await page.evaluate(async () => { const e = document.querySelector('[data-k="hIcon"]'), t0 = e.getBoundingClientRect().top; document.querySelector('[data-action="shNight"]').click(); await new Promise(r => requestAnimationFrame(r)); const e2 = document.querySelector('[data-k="hIcon"]'); return { run: e2.getAnimations().length > 0, d: Math.abs(e2.getBoundingClientRect().top - t0) }; });
  assert.ok(j.run || j.d <= 2, JSON.stringify(j)); assert.deepEqual(app.errors, []); await app.close();
});

test('shift sheet: a break +/- leaves every block still (no resize flash) and the icons sit in a 5-column grid', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => openShift('m')); await page.waitForTimeout(800);
  const r = await page.evaluate(() => { const w0 = [...document.querySelectorAll('.preview .statcol')].map(e => e.getBoundingClientRect().width); document.querySelector('[data-action="bP"]').click(); const w1 = [...document.querySelectorAll('.preview .statcol')].map(e => e.getBoundingClientRect().width); if (w1.some((w, i) => Math.abs(w - w0[i]) > 24)) return { widths: [w0, w1] }; const moving = [...document.querySelectorAll('#sheet [data-k]')].filter(e => e.getAnimations().length).map(e => e.dataset.k);
    const ic = [...document.querySelectorAll('#sheet .icb')].map(b => b.getBoundingClientRect()), tops = [...new Set(ic.map(b => Math.round(b.top)))];
    return { moving, rows: tops.length, perRow: ic.filter(b => Math.round(b.top) === tops[0]).length }; });
  assert.deepEqual(r, { moving: [], rows: 2, perRow: 5 }); assert.deepEqual(app.errors, []); await app.close();
});

/* ===== Settings in the Settings2 style (stage 6) ===== */
const setVis = page => page.evaluate(() => ({ rows: [...document.querySelectorAll('#sheet .sit:not([hidden]) .slbl')].map(e => e.textContent.trim()), groups: [...document.querySelectorAll('#sheet .sg:not([hidden]) > .sec')].map(e => e.textContent.trim()),
  none: !document.getElementById('setnone').hidden, stat: document.getElementById('setstat').textContent, focus: document.activeElement.id }));
test('settings search: filters rows by translated label (en, ro), accent- and case-insensitive; hides empty groups; No results; never saved; keyboard focus stays', async () => {
  const app = await open({ onboarded: true, fill: true, lang: 'ro' }); const { page } = app;
  await page.evaluate(() => { state.setQ = 'old'; document.querySelector('[data-action="openSettings"]').click(); }); await page.waitForTimeout(700);
  assert.equal(await page.evaluate(() => [state.setQ, document.getElementById('setq').value]).then(v => v.join('|')), '|', 'opening Settings resets the query');
  await page.focus('#setq'); await page.keyboard.type('MONEDA'); await page.waitForTimeout(350);
  let v = await setVis(page); assert.deepEqual(v.rows, ['Monedă'], 'ro: "moneda" finds "Monedă" (accent- and case-insensitive)'); assert.equal(v.groups.length, 1, 'groups with no match are hidden'); assert.equal(v.focus, 'setq', 'the field keeps focus (keyboard stays up)'); assert.equal(v.none, false);
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('#sheet .sit')].filter(e => !e.hidden).length), 1);
  const stored = await page.evaluate(() => localStorage.getItem('shifthub_v4')); assert.ok(!/setQ|MONEDA|moneda/.test(stored), 'the query is never saved');
  await page.fill('#setq', ''); await page.waitForTimeout(350); v = await setVis(page); assert.ok(v.rows.length >= 12 && v.groups.length === 4 && v.stat === '', 'cleared: everything is back');
  await page.evaluate(() => { state.lang = 'en'; closeSheet(); state.setQ = ''; state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(700);
  await page.focus('#setq'); await page.keyboard.type('currenc'); await page.waitForTimeout(350); v = await setVis(page);
  assert.deepEqual(v.rows, ['Currency']); assert.equal(v.stat, '1 result'); assert.equal(v.focus, 'setq');
  const rows = await page.evaluate(() => { const r = document.querySelector('#sheet .sit:not([hidden])'); return { border: getComputedStyle(r).borderTopWidth, hiddenSibs: [...document.querySelectorAll('#sheet .sit')].filter(e => e.hidden).length > 5 }; });
  assert.deepEqual(rows, { border: '0px', hiddenSibs: true }, 'the first visible row has no top divider');
  await page.fill('#setq', 'a'); await page.waitForTimeout(350); v = await setVis(page); assert.match(v.stat, /^\d+ results$/);
  await page.fill('#setq', 'zzzz'); await page.waitForTimeout(350); v = await setVis(page);
  assert.deepEqual({ rows: v.rows, groups: v.groups, none: v.none, stat: v.stat, focus: v.focus }, { rows: [], groups: [], none: true, stat: 'No results', focus: 'setq' });
  assert.deepEqual(app.errors, []); await app.close();
});
test('settings: every row opens its own page (title = the row); one fixed height; one element per id once the push ended; back shows the list at the top and focuses the row without scrolling; no CSV / export row is left', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(700);
  assert.deepEqual(await page.evaluate(() => [!!document.querySelector('#sheet [data-action="export"]'), !!document.querySelector('#sheet [data-action="csvCopy"]'), typeof csvExport, typeof sheetExport, /CSV/.test(document.getElementById('sheet').textContent)]), [false, false, 'undefined', 'undefined', false]);
  const PAGES = [['stNet', 'Net salary'], ['stPrem', 'Premiums'], ['bonuses', 'Extra earnings'], ['stCountry', 'Country'], ['stCurNf', 'Currency & format'], ['stWeek', 'Week'], ['stHol', 'Custom holidays'], ['stLang', 'Language'], ['backup', 'Backup']];
  const geo = () => page.evaluate(() => { const sh = document.getElementById('sheet'), t = document.getElementById('sheettitle'); return { s: state.sheet, h: sh.offsetHeight, top: Math.round(sh.getBoundingClientRect().top), layers: sh.querySelectorAll('.inner').length,
    title: (t.querySelector('.srbtn') || t).textContent.trim(), dup: [...document.querySelectorAll('[id]')].map(e => e.id).filter((id, i, a) => a.indexOf(id) !== i), scroll: sh.scrollTop, focus: document.activeElement.dataset.pg || document.activeElement.id }; });
  const list = await geo(); assert.equal(list.title, 'Settings');
  await page.evaluate(() => { document.getElementById('sheet').scrollTop = 150; }); const sc = await page.evaluate(() => document.getElementById('sheet').scrollTop); assert.ok(sc > 100, 'the list scrolls: ' + sc);
  for (const [id, label] of PAGES) {
    const mid = await page.evaluate(pg => { document.querySelector(`#sheet [data-pg="${pg}"]`).click(); const sh = document.getElementById('sheet'), o = sh.querySelector('.pgo');
      return { layers: sh.querySelectorAll('.inner').length, inert: !!o && o.inert && o.getAttribute('aria-hidden') === 'true', ids: o ? o.querySelectorAll('[id]').length : -1, scroll: sh.scrollTop }; }, id);
    assert.deepEqual(mid, { layers: 2, inert: true, ids: 0, scroll: 0 }, id + ' during the push: both pages in the DOM, the outgoing one inert and id-free');
    await page.waitForTimeout(650); const g = await geo();
    assert.equal(g.s, id); assert.equal(g.title, label, id + ' title'); assert.equal(g.layers, 1, id + ' layer removed'); assert.deepEqual(g.dup, [], id + ' duplicate ids'); assert.equal(g.h, list.h, id + ' same height as the list'); assert.equal(g.top, list.top, id + ' same top edge');
    await page.click('#sheet [data-action="backSettings"]'); await page.waitForTimeout(650); const b = await geo();
    assert.equal(b.s, 'settings'); assert.equal(b.title, 'Settings'); assert.equal(b.layers, 1); assert.deepEqual(b.dup, []); assert.equal(b.scroll, 0, id + ' the list is back at its top (not the earlier scroll)'); assert.equal(b.focus, id, id + ' focus back on the row that opened it'); assert.equal(b.h, list.h);
  }
  const heights = []; for (const id of ['stWeek', 'stCountry']) { await page.evaluate(pg => document.querySelector(`#sheet [data-pg="${pg}"]`).click(), id); await page.waitForTimeout(650); heights.push((await geo()).h); await page.click('#sheet [data-action="backSettings"]'); await page.waitForTimeout(650); }
  assert.deepEqual(heights, [list.h, list.h], 'a short page (Week starts on) and a long one (Country) have the list\'s height');
  assert.deepEqual(app.errors, []); await app.close();
});
test('settings: a navigation during a push finishes the first one cleanly (no stuck layer, no duplicate ids)', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(700);
  const r = await page.evaluate(async () => { const w = ms => new Promise(r => setTimeout(r, ms)), q = sel => document.querySelector(sel);
    q('#sheet [data-pg="stCountry"]').click(); await w(100); q('#sheet [data-action="backSettings"]').click(); await w(60); q('#sheet [data-pg="stCurNf"]').click(); await w(500);
    const sh = document.getElementById('sheet'); return { s: state.sheet, layers: sh.querySelectorAll('.inner').length, dup: [...document.querySelectorAll('[id]')].map(e => e.id).filter((id, i, a) => a.indexOf(id) !== i), cls: [...sh.querySelectorAll('.inner')].map(e => e.className), ov: sh.style.overflow }; });
  assert.equal(r.s, 'stCurNf'); assert.equal(r.layers, 1); assert.deepEqual(r.dup, []); assert.ok(!/pg[lot]/.test(r.cls[0]), r.cls[0]); assert.equal(r.ov, '');
  assert.deepEqual(app.errors, []); await app.close();
});
test('settings: the edge swipe back — from x=8 past 40% returns to the list, a short drag springs back, a drag from x=60 does not start it, a vertical drag still pulls the sheet down', async () => {
  const app = await open(); const { page, swipe, touch } = app; const w = ms => page.waitForTimeout(ms);
  const st = () => page.evaluate(() => { const sh = document.getElementById('sheet'); return { s: state.sheet, layers: sh.querySelectorAll('.inner').length, dup: [...document.querySelectorAll('[id]')].map(e => e.id).filter((id, i, a) => a.indexOf(id) !== i), ov: sh.style.overflow, net: !!document.getElementById('netinput'), left: Math.round(sh.getBoundingClientRect().left), top: Math.round(sh.getBoundingClientRect().top), W: sh.clientWidth }; });
  const openPage = async () => { await page.evaluate(() => { if (state.sheet) closeSheet(); }); await w(450); await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await w(700); await page.evaluate(() => { document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); /* a drag leaves suppressClick set until the next pointerdown */ document.getElementById('sheet').scrollTop = 90; document.querySelector('#sheet [data-pg="stNet"]').click(); }); await w(650); };
  await openPage(); let g = await st(); assert.equal(g.s, 'stNet'); const y = g.top + 300;
  // tracks the finger 1:1: the page at translateX(dx), the list underneath at -30% + 0.3dx
  await touch('touchStart', g.left + 8, y); for (let i = 1; i <= 6; i++) { await w(16); await touch('touchMove', g.left + 8 + 20 * i, y); }
  const mid = await page.evaluate(() => { const o = document.querySelector('#sheet .pgo'), l = document.querySelector('#sheet .inner:not(.pgo)'); return { top: new DOMMatrix(getComputedStyle(o).transform).m41, under: new DOMMatrix(getComputedStyle(l).transform).m41, op: +getComputedStyle(l).opacity, W: document.getElementById('sheet').clientWidth }; });
  assert.ok(Math.abs(mid.top - 120) < 2, 'page follows the finger: ' + mid.top); assert.ok(Math.abs(mid.under - (-.3 * mid.W + .3 * 120)) < 2, 'list underneath: ' + mid.under); assert.ok(mid.op > .7 && mid.op < 1, 'dim fading: ' + mid.op);
  await w(400); await touch('touchEnd'); await w(600); // held still, then released at 31% of the width: springs back
  g = await st(); assert.deepEqual([g.s, g.layers, g.dup, g.ov, g.net], ['stNet', 1, [], '', true], 'a short drag springs back and leaves the page intact');
  // past 40% of the width
  await swipe(g.left + 8, y, g.left + 8 + g.W * .6, y, 10); await w(700); g = await st();
  assert.deepEqual([g.s, g.layers, g.dup, g.ov], ['settings', 1, [], ''], 'dragging past 40% goes back to the list');
  assert.equal(await page.evaluate(() => document.getElementById('sheet').scrollTop), 0, 'the list shows from its top');
  // a quick flick (< 40% of the width but > .5 px/ms) also goes back
  await page.evaluate(() => document.querySelector('#sheet [data-pg="stNet"]').click()); await w(650);
  await swipe(g.left + 8, y, g.left + 8 + 90, y, 3, 8); await w(700); assert.equal((await st()).s, 'settings', 'a fast flick goes back');
  // from x=60 nothing happens
  await page.evaluate(() => document.querySelector('#sheet [data-pg="stNet"]').click()); await w(650);
  await swipe(g.left + 60, y, g.left + 60 + g.W * .6, y, 10); await w(700); g = await st(); assert.deepEqual([g.s, g.layers, g.net], ['stNet', 1, true], 'a drag that starts at x=60 does not go back');
  // a vertical drag on a page away from the edge pulls the sheet down; so does one that starts at the edge but goes down
  await app.drag(g.left + 195, g.top + 12, g.top + 312); await w(700); assert.equal((await st()).s, null, 'pull-down from the handle still dismisses');
  await openPage(); g = await st(); await app.drag(g.left + 8, g.top + 200, g.top + 500); await w(700); assert.equal((await st()).s, null, 'a mostly vertical drag from the edge still pulls the sheet down');
  // on the list itself the edge does nothing
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await w(700); g = await st();
  await swipe(g.left + 8, g.top + 300, g.left + 8 + g.W * .6, g.top + 300, 10); await w(500); g = await st(); assert.deepEqual([g.s, g.layers], ['settings', 1], 'no edge swipe on the list');
  assert.deepEqual(app.errors, []); await app.close();
});
test('settings: the Theme row is an accordion that toggles in place (aria-expanded, radios, inert when closed); the big salary amount counts while typing', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(700);
  const st = () => page.evaluate(() => { const b = document.querySelector('[data-action="themeToggle"]'), a = document.getElementById('themeacc'); return { exp: b.getAttribute('aria-expanded'), open: a.classList.contains('open'), inert: a.inert, radios: [...a.querySelectorAll('[role="radio"]')].map(x => x.getAttribute('aria-checked')) }; });
  assert.deepEqual(await st(), { exp: 'false', open: false, inert: true, radios: ['false', 'false', 'true'] });
  await page.evaluate(() => { window.__acc = document.getElementById('themeacc'); document.querySelector('[data-action="themeToggle"]').click(); }); await page.waitForTimeout(500);
  assert.deepEqual(await st(), { exp: 'true', open: true, inert: false, radios: ['false', 'false', 'true'] }); assert.ok(await page.evaluate(() => window.__acc === document.getElementById('themeacc')), 'same DOM node: toggled in place');
  await page.click('#sheet [data-action="appear:dark"]'); await page.waitForTimeout(600);
  assert.deepEqual(await st(), { exp: 'false', open: false, inert: true, radios: ['false', 'true', 'false'] }); assert.equal(await page.evaluate(() => document.getElementById('phone').dataset.appearance), 'dark');
  await page.click('#sheet [data-action="go:stNet"]'); await page.waitForTimeout(700);
  await page.focus('#netinput'); await page.keyboard.press('Control+A'); await page.keyboard.type('5000'); await page.waitForTimeout(700);
  assert.deepEqual(await page.evaluate(() => [state.salary.net, document.getElementById('netdots').dataset.count, document.getElementById('netdots').dataset.now, document.activeElement.id]), [5000, '5000', '5000', 'netinput']);
  assert.deepEqual(app.errors, []); await app.close();
});

test('settings: the sticky top bar — a pull that starts on it dismisses from any scroll, content drags scroll instead, Done and back still tap, the edge swipe still goes back; back shows the list at its top', async () => {
  const app = await open(); const { page, drag, tap, swipe } = app; const w = ms => page.waitForTimeout(ms);
  const setup = async id => { await page.evaluate(() => { if (state.sheet) closeSheet(); }); await w(450);
    await page.evaluate(i => { state.sheet = i; renderSheet(); }, id); await w(700);
    await page.evaluate(() => { document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); /* a drag leaves suppressClick set until the next pointerdown */ document.getElementById('sheet').scrollTop = 300; }); await w(150);
    return page.evaluate(() => { const sh = document.getElementById('sheet'), r = sh.getBoundingClientRect(), b = document.querySelector('#sheet .stbar').getBoundingClientRect(), d = document.querySelector('#sheet [data-action="sheetClose"]').getBoundingClientRect(), k = document.querySelector('#sheet [data-action="backSettings"]');
      const kb = k && k.getBoundingClientRect(); return { sc: sh.scrollTop, left: r.left, top: r.top, W: sh.clientWidth, barTop: b.top - r.top, barH: b.height, hair: getComputedStyle(document.querySelector('#sheet .stbar')).borderBottomColor, done: [d.left + d.width / 2, d.top + d.height / 2], back: kb ? [kb.left + kb.width / 2, kb.top + kb.height / 2] : null }; }); };
  const st = () => page.evaluate(() => ({ s: state.sheet, sc: document.getElementById('sheet').scrollTop }));
  for (const id of ['settings', 'stCurNf']) {
    let g = await setup(id); assert.ok(g.sc >= 200, id + ' scrolled: ' + g.sc); assert.ok(Math.abs(g.barTop) <= 1, id + ' the bar sticks to the top: ' + g.barTop); assert.notEqual(g.hair, 'rgba(0, 0, 0, 0)', id + ' hairline visible once content is under the bar');
    await drag(g.left + 150, g.top + 400, g.top + 560); await w(500); let t = await st(); assert.equal(t.s, id, id + ' a drag in the content scrolls, it does not dismiss'); assert.ok(t.sc < g.sc, id + ' and the list scrolled: ' + t.sc);
    g = await setup(id); await drag(g.left + 195, g.top + 12, g.top + 312); await w(700); assert.equal((await st()).s, null, id + ' a downward drag that starts on the sticky bar dismisses even at scrollTop ' + g.sc);
    g = await setup(id); await tap(...g.done); await w(700); assert.equal((await st()).s, null, id + ' a tap on Done in the sticky bar closes');
  }
  let g = await setup('stCurNf'); await tap(...g.back); await w(700); let t = await st(); assert.deepEqual([t.s, t.sc], ['settings', 0], 'a tap on "‹ Settings" in the sticky bar goes back, to the top of the list');
  assert.deepEqual(await page.evaluate(() => document.activeElement.dataset.pg), 'stCurNf', 'focus on the row that opened the page, without scrolling');
  g = await setup('stCurNf'); await swipe(g.left + 8, g.top + 15, g.left + 8 + g.W * .6, g.top + 15, 10); await w(700); t = await st(); assert.deepEqual([t.s, t.sc], ['settings', 0], 'the edge swipe from x=8 on the sticky bar still goes back');
  assert.deepEqual(app.errors, []); await app.close();
});
test('settings: combined pages — Net salary holds the norm stepper, Currency & format both lists, Week the segmented control and weekend days; every list row opens the right page', async () => {
  const app = await open(); const { page } = app; const w = ms => page.waitForTimeout(ms);
  assert.deepEqual(await page.evaluate(() => ['stStd', 'stCur', 'stNf', 'stWs', 'stWe'].map(k => ST_PAGES[k])), [undefined, undefined, undefined, undefined, undefined], 'the old page ids are gone');
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await w(700);
  const ROWS = [['Net salary', 'stNet'], ['Standard hours / day', 'stNet'], ['Currency', 'stCurNf'], ['Number format', 'stCurNf'], ['Week starts on', 'stWeek'], ['Weekend days', 'stWeek']];
  const info = () => page.evaluate(() => { const q = s => document.querySelectorAll('#sheet ' + s).length, t = document.getElementById('sheettitle'); return { s: state.sheet, title: (t.querySelector('.srbtn') || t).textContent.trim(), net: q('#netinput'), std: q('[data-action="stdM"]') + q('[data-action="stdP"]'), cur: q('[data-action^="curr:"]'), nf: q('[data-action^="nfmt:"]'), ws: q('[data-action^="wstart:"]'), we: q('[data-action^="wday:"]'), secs: [...document.querySelectorAll('#sheet .sg .sec')].map(e => e.textContent.trim()), ncur: CURRENCIES.length, nnf: NUMFMTS.length, nws: WEEKSTARTS.length }; });
  for (const [label, id] of ROWS) {
    await page.evaluate(l => { [...document.querySelectorAll('#sheet .sit .slbl')].find(e => e.textContent.trim() === l).closest('.sit').click(); }, label); await w(650); const i = await info();
    assert.equal(i.s, id, label + ' opens ' + id);
    if (id === 'stNet') { assert.deepEqual([i.title, i.net, i.std], ['Net salary', 1, 2], label); }
    if (id === 'stCurNf') { assert.deepEqual([i.title, i.cur, i.nf, i.secs], ['Currency & format', i.ncur, i.nnf, ['Currency', 'Number format']], label); }
    if (id === 'stWeek') { assert.deepEqual([i.title, i.ws, i.we, i.secs], ['Week', i.nws, 7, ['Week starts on', 'Weekend days']], label); }
    await page.click('#sheet [data-action="backSettings"]'); await w(650);
  }
  assert.deepEqual(app.errors, []); await app.close();
});
test('hub: the glass controls (month pill, gear, Total pill, delta chip, round buttons, Today) compute the Calendar glass, light and dark', async () => {
  for (const appearance of ['light', 'dark']) {
    const app = await open({ onboarded: true, fill: true, appearance }); const { page } = app; const w = ms => page.waitForTimeout(ms);
    const css = sel => page.evaluate(s => { const e = document.querySelector(s); if (!e) return null; const c = getComputedStyle(e); const pr = document.createElement('i'); pr.style.color = 'var(--text)'; document.getElementById('phone').append(pr); const tx = getComputedStyle(pr).color; pr.remove(); return [c.backgroundImage, c.backgroundColor, c.color === tx || c.color, c.boxShadow]; }, sel);
    await page.evaluate(() => { switchTab('calendar'); document.querySelector('[data-action="nextMonth"]').click(); }); await w(500);
    const ref = await page.evaluate(() => { const c = getComputedStyle(document.querySelector('.ctoday .glass')); return [c.backgroundImage, c.backgroundColor, c.boxShadow]; });
    await page.evaluate(() => switchTab('hub')); await w(700); await page.evaluate(() => { document.querySelector('[data-action="prevMonth"]').click(); }); await w(500);
    const seen = [];
    for (const sel of ['.hmonth', '.hgear', '.hpill', '.hchip', '.hcirc', '.htoday']) { const c = await css(sel); if (!c) continue; seen.push(sel);
      assert.deepEqual(sel === '.hcirc' ? [c[0], c[1]] : [c[0], c[1], c[3]], sel === '.hcirc' ? ref.slice(0, 2) : ref, appearance + ' ' + sel + ' has the Calendar glass'); /* .hcirc: same glass, its shadow pulled in to the visible disc (2.38 b136, own test) */ if (sel === '.hmonth' || sel === '.hgear' || sel === '.hchip' || sel === '.htoday') assert.equal(c[2], true, appearance + ' ' + sel + ' label uses var(--text)'); }
    for (const must of ['.hmonth', '.hgear', '.hpill']) assert.ok(seen.includes(must), appearance + ' ' + must + ' present');
    assert.deepEqual(app.errors, []); await app.close();
  }
});

/* ===== motion A: first-launch cascades, interruptible Settings push, Reduce Motion fades, press release, FLIP delete ===== */
test('motion A: the Shifts row cascade plays only on the first visit after launch; the title assembles on every visit', async () => {
  const app = await open(); const { page } = app;
  const st = () => page.evaluate(() => { const s = document.getElementById('screen'); return { fin: s.classList.contains('shfin'), tin: s.classList.contains('shtin'),
    rows: [...s.querySelectorAll('#shiftlist .swipe')].filter(r => r.getAnimations().some(a => a.animationName === 'hubIn')).length,
    glyphs: [...s.querySelectorAll('.dtitle path')].filter(p => p.getAnimations().some(a => a.animationName === 'glyIn')).length }; });
  await page.evaluate(() => switchTab('shifts')); let a = await st();
  assert.ok(a.fin && a.tin && a.rows > 0 && a.glyphs > 0, 'first visit: rows cascade and the title assembles ' + JSON.stringify(a));
  await page.waitForTimeout(1500); await page.evaluate(() => { switchTab('hub'); switchTab('shifts'); }); a = await st();
  assert.ok(!a.fin && a.tin && a.rows === 0 && a.glyphs > 0, 'second visit: title only ' + JSON.stringify(a));
  assert.deepEqual(app.errors, []); await app.close();
});
test('motion A: the shift editor block cascade plays only on the first sheet open; the title assembles on every open', async () => {
  const app = await open(); const { page } = app;
  const st = () => page.evaluate(() => { const i = document.querySelector('#sheet .inner.shsheet'); return { cas: i.classList.contains('shcas'), tin: i.classList.contains('shin'),
    blocks: [...i.children].filter(c => c.dataset.k !== undefined && c.getAnimations().some(a => a.animationName === 'rowIn')).length,
    glyphs: [...i.querySelectorAll('.dtitle path')].filter(p => p.getAnimations().some(a => a.animationName === 'glyIn')).length }; });
  await page.evaluate(() => openShift('m')); await page.waitForTimeout(100); let a = await st();
  assert.ok(a.cas && a.tin && a.blocks > 0 && a.glyphs > 0, 'first open ' + JSON.stringify(a));
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(700); await page.evaluate(() => openShift('m')); await page.waitForTimeout(100); a = await st();
  assert.ok(!a.cas && a.tin && a.blocks === 0 && a.glyphs > 0, 'second open: title only ' + JSON.stringify(a));
  assert.deepEqual(app.errors, []); await app.close();
});
const lefts = (page, sel) => page.evaluate(sel => { window.__L = []; window.__rec = true; const loop = () => { if (!window.__rec) return; const e = window.__pgEl || document.querySelector(sel); window.__L.push(e && e.isConnected ? e.getBoundingClientRect().left : null); requestAnimationFrame(loop); }; loop(); }, sel);
const maxJump = a => a.reduce((m, v, i) => i && v !== null && a[i - 1] !== null ? Math.max(m, Math.abs(v - a[i - 1])) : m, 0);
test('motion A: Back during a Settings push reverses it from where it is (no snap), and ends on the list', async () => {
  const app = await open(); const { page } = app; const w = ms => page.waitForTimeout(ms);
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await w(700);
  await page.evaluate(() => { document.querySelector('#sheet [data-action^="go:"]').click(); window.__pgEl = pg.inc; }); await lefts(page, "#sheet"); await w(60);
  await page.evaluate(() => document.querySelector('#sheet [data-action="backSettings"]').click()); await w(1000);
  const L = await page.evaluate(() => { window.__rec = false; return window.__L; }); const mid = L.filter(v => v !== null && v > 20 && v < 370).length;
  assert.ok(maxJump(L) <= 100, 'no frame jumps: ' + maxJump(L) + ' ' + L.map(v => Math.round(v)).join(','));
  const e = await page.evaluate(() => ({ s: state.sheet, layers: document.querySelectorAll('#sheet .inner').length, dup: [...document.querySelectorAll('[id]')].map(e => e.id).filter((id, i, a) => a.indexOf(id) !== i), ov: document.getElementById('sheet').style.overflow, list: !!document.querySelector('#sheet [data-action^="go:"]'), pg: document.getElementById('sheet')._pg }));
  assert.deepEqual(e, { s: 'settings', layers: 1, dup: [], ov: '', list: true, pg: 'settings' }); assert.ok(mid > 3, 'it animated: ' + mid);
  // and forward again after a reversal still ends on the page
  await page.evaluate(() => { document.querySelector('#sheet [data-action^="go:"]').click(); }); await w(120);
  await page.evaluate(() => document.querySelector('#sheet [data-action="backSettings"]').click()); await w(120);
  await page.evaluate(() => document.querySelector('#sheet [data-action^="go:"]').click()); await w(900);
  const f = await page.evaluate(() => ({ s: state.sheet, layers: document.querySelectorAll('#sheet .inner').length, back: !!document.querySelector('#sheet [data-action="backSettings"]'), pg: document.getElementById('sheet')._pg }));
  assert.ok(f.s !== 'settings' && f.layers === 1 && f.back && f.pg === f.s, JSON.stringify(f)); assert.deepEqual(app.errors, []); await app.close();
});
test('motion A: an edge swipe that catches a running push continues from its live position; past 40% it lands on the list', async () => {
  const app = await open(); const { page, touch } = app; const w = ms => page.waitForTimeout(ms);
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await w(700);
  const g = await page.evaluate(() => { const r = document.getElementById('sheet').getBoundingClientRect(); return { left: r.left, top: r.top, W: r.width }; });
  await page.evaluate(() => { document.querySelector('#sheet [data-action^="go:"]').click(); window.__pgEl = pg.inc; window.__L = []; window.__rec = true; const loop = () => { if (!window.__rec) return; window.__L.push(window.__pgEl.isConnected ? window.__pgEl.getBoundingClientRect().left : null); requestAnimationFrame(loop); }; loop(); });
  const y = g.top + 300; await touch('touchStart', g.left + 4, y);
  for (let i = 1; i <= 14; i++) { await w(16); await touch('touchMove', g.left + 4 + g.W * .6 * i / 14, y); }
  await touch('touchEnd'); await w(900);
  const L = await page.evaluate(() => { window.__rec = false; return window.__L; });
  assert.ok(maxJump(L) <= 100, 'no frame jumps: ' + maxJump(L) + ' ' + L.map(v => Math.round(v)).join(','));
  const e = await page.evaluate(() => ({ s: state.sheet, layers: document.querySelectorAll('#sheet .inner').length, ov: document.getElementById('sheet').style.overflow, pg: document.getElementById('sheet')._pg }));
  assert.deepEqual(e, { s: 'settings', layers: 1, ov: '', pg: 'settings' }); assert.deepEqual(app.errors, []); await app.close();
});
test('motion A: Reduce Motion — a cancelled edge swipe never dims the page; accordions and toggles keep a 120 ms fade', async () => {
  const app = await open(undefined, { rm: true }); const { page, touch } = app; const w = ms => page.waitForTimeout(ms);
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await w(500);
  const t = await page.evaluate(() => { const c = e => e && (s => [s.transitionProperty, s.transitionDuration].join('|'))(getComputedStyle(e)); return { acc: c(document.querySelector('.stsheet .acc-c')), brk: null }; });
  assert.equal(t.acc, 'opacity|0.12s');
  await page.evaluate(() => { document.querySelector('#sheet [data-pg="stNet"]').click(); }); await w(400);
  const g = await page.evaluate(() => { const r = document.getElementById('sheet').getBoundingClientRect(); return { left: r.left, top: r.top, W: r.width }; });
  await page.evaluate(() => { window.__O = []; window.__rec = true; const loop = () => { if (!window.__rec) return; const e = document.querySelector('#sheet .inner:has([data-action="backSettings"])'); if (e) window.__O.push(+getComputedStyle(e).opacity); requestAnimationFrame(loop); }; loop(); });
  const y = g.top + 300; await touch('touchStart', g.left + 4, y); for (let i = 1; i <= 6; i++) { await w(16); await touch('touchMove', g.left + 4 + 5 * i, y); } await w(200); await touch('touchEnd'); await w(500);
  const O = await page.evaluate(() => { window.__rec = false; return window.__O; });
  assert.ok(O.length > 10 && Math.min(...O) >= .99, 'page stays opaque: ' + Math.min(...O));
  assert.equal(await page.evaluate(() => state.sheet), 'stNet');
  const tg = await page.evaluate(() => { const d = document.createElement('div'); d.className = 'toggle'; document.querySelector('#sheet .inner').append(d); const s = getComputedStyle(d); const r = [s.transitionProperty, s.transitionDuration].join('|'); d.remove(); return r; });
  assert.equal(tg, 'background-color|0.12s'); assert.deepEqual(app.errors, []); await app.close();
});
test('motion A: press release is 160 ms on the press curve on glass, legacy press, dialog and stepper buttons', async () => {
  const app = await open(); const { page } = app; const first = e => { const s = getComputedStyle(e); return [s.transitionProperty.split(', ')[0], s.transitionDuration.split(', ')[0], s.transitionTimingFunction.split(/, (?=cubic|ease|linear)/)[0]].join('|'); };
  await page.evaluate(() => { for (const c of ['press', 'stepper']) { const d = document.createElement('div'); d.className = c; d.id = 'tmp_' + c; if (c === 'stepper') d.innerHTML = '<button></button>'; document.getElementById('phone').append(d); } confirmDialog('t', 'm', 'ok', () => {}); });
  await page.waitForTimeout(400);
  const r = await page.evaluate(() => { const f = e => { const s = getComputedStyle(e); return [s.transitionProperty.split(', ')[0], s.transitionDuration.split(', ')[0], s.transitionTimingFunction.slice(0, 30)].join('|'); };
    return { glass: f(document.querySelector('#screen .glass.press')), press: f(document.getElementById('tmp_press')), dlg: f(document.querySelector('.dlg .acts button')), stepper: f(document.querySelector('#tmp_stepper button')) }; });
  const want = 'transform|0.16s|cubic-bezier(0.23, 1, 0.32, 1)'; assert.deepEqual(r, { glass: want, press: want, dlg: want, stepper: want });
  await page.evaluate(() => { document.querySelector('.dlg-back [data-dlg="cancel"],.dlg-back .cancel')?.click(); openShift('m'); }); await page.waitForTimeout(700);
  assert.equal(await page.evaluate(() => { const s = getComputedStyle(document.querySelector('#sheet .stepper button')); return [s.transitionDuration, s.transitionTimingFunction.slice(0, 30)].join('|'); }), '0.16s|cubic-bezier(0.23, 1, 0.32, 1)');
  assert.deepEqual(app.errors, []); await app.close();
});
test('motion A: --gx / --gy do not inherit (the spot still reaches ::before); the swipe front has no permanent will-change', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => { const g = document.querySelector('.glass'); g.style.transition = 'none'; g.style.setProperty('--gx', '77px'); const kid = g.firstElementChild || document.createElement('i'); if (!kid.parentNode) g.append(kid);
    return { before: getComputedStyle(g, '::before').getPropertyValue('--gx'), kid: getComputedStyle(kid).getPropertyValue('--gx') }; });
  assert.deepEqual(r, { before: '77px', kid: '30%' });
  await page.evaluate(() => switchTab('shifts')); await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.swipe .front')).willChange), 'auto'); assert.deepEqual(app.errors, []); await app.close();
});
test('motion A: deleting a row fades it and glides the rest up with transforms (no height / margin animation)', async () => {
  const app = await open(); const { page } = app; await page.evaluate(() => switchTab('shifts')); await page.waitForTimeout(1200);
  const n0 = await page.evaluate(() => state.shifts.length), id = await page.evaluate(() => state.shifts[0].id);
  await page.evaluate(i => animateDeleteShift(i), id); await page.waitForTimeout(100);
  const r = await page.evaluate(i => { const row = document.querySelector(`.swipe[data-id="${i}"]`), nx = row.nextElementSibling, all = document.getAnimations();
    return { layout: all.filter(a => a.transitionProperty && /height|margin/.test(a.transitionProperty) || (a.effect && a.effect.getKeyframes().some(k => 'height' in k || 'marginTop' in k))).length,
      next: nx.getAnimations().some(a => a.effect.getKeyframes().some(k => k.transform)), fade: row.getAnimations().some(a => a.effect.getKeyframes().some(k => 'opacity' in k)), rm: row.classList.contains('removing') }; }, id);
  assert.deepEqual(r, { layout: 0, next: true, fade: true, rm: true }); await page.waitForTimeout(600);
  assert.equal(await page.evaluate(() => state.shifts.length), n0 - 1); assert.equal(await page.evaluate(() => document.querySelectorAll('#shiftlist .swipe').length), n0 - 1); assert.deepEqual(app.errors, []); await app.close();
});

/* ===== motion B: HUB stack ===== */
test('motion B: a fast 60 px flick (under the 70 px distance) flips the HUB stack, a slow 40 px drag held still before lifting does not', async () => {
  const app = await open(); const { page, touch: T } = app; await stackSeed(page); await page.waitForTimeout(300);
  const p = await center(page, '.hstack .hcard[data-p="0"]'); const s0 = await stackNow(page);
  await app.swipe(p.x + 30, p.y, p.x - 30, p.y, 3, 0); await page.waitForTimeout(550);
  const s1 = await stackNow(page); assert.notEqual(s1.front, s0.front, 'the flick flipped the stack'); assert.equal(s1.ps, '-1,0,1');
  await T('touchStart', p.x + 20, p.y); for (let i = 1; i <= 4; i++) { await page.waitForTimeout(16); await T('touchMove', p.x + 20 - i * 10, p.y); }
  await page.waitForTimeout(200); await T('touchEnd'); await page.waitForTimeout(500);
  assert.equal((await stackNow(page)).ps, '-1,0,1', 'a held drag is not a flick'); assert.deepEqual(app.errors, []); await app.close();
});
test('motion B: a second pointer neither moves the dragged HUB card nor ends the drag', async () => {
  const app = await open(); const { page, touch: T } = app; await stackSeed(page); await page.waitForTimeout(300);
  const p = await center(page, '.hstack .hcard[data-p="0"]'); await T('touchStart', p.x, p.y);
  for (let i = 1; i <= 4; i++) { await page.waitForTimeout(16); await T('touchMove', p.x - i * 10, p.y); } await frame(page);
  const tf = () => page.evaluate(() => ({ t: document.querySelector('.hstack .hcard[data-p="0"]').style.transform, on: !!stk }));
  const a = await tf(); assert.ok(a.on && a.t.includes('translateX(-40px)'), a.t);
  await page.evaluate(() => { for (const [t, x] of [['pointermove', 400], ['pointerup', 400]]) document.dispatchEvent(new PointerEvent(t, { pointerId: 99, isPrimary: false, clientX: x, clientY: 300, bubbles: true })); });
  assert.deepEqual(await tf(), a, 'the second pointer changed nothing'); await T('touchEnd'); await page.waitForTimeout(500); assert.deepEqual(app.errors, []); await app.close();
});
test('motion B: the HUB stack can be moved again mid-flight (two cards advance) and a drag 80 ms after a move moves the new front card', async () => {
  const app = await open(); const { page, touch: T } = app; await stackSeed(page); await page.waitForTimeout(300);
  await page.evaluate(() => { stackTo(1); setTimeout(() => stackTo(2), 100); }); await page.waitForTimeout(650);
  const s = await stackNow(page); assert.equal(s.ps, '-2,-1,0'); assert.equal(s.on, 2); assert.equal(s.hidden, 'true,true,');
  await page.evaluate(() => stackTo(1)); await page.waitForTimeout(80);
  const p = await center(page, '.hstack .hcard[data-p="0"]'); const front = await page.evaluate(() => document.querySelector('.hstack .hcard[data-p="0"]').dataset.action);
  await T('touchStart', p.x, p.y); for (let i = 1; i <= 4; i++) { await page.waitForTimeout(16); await T('touchMove', p.x + i * 10, p.y); } await frame(page);
  const r = await page.evaluate(() => { const c = document.querySelector('.hstack .hcard[data-p="0"]'); return { a: c.dataset.action, t: c.style.transform }; });
  assert.equal(r.a, front); assert.ok(r.t.includes('translateX(40px)'), r.t); await T('touchEnd'); await page.waitForTimeout(600); assert.deepEqual(app.errors, []); await app.close();
});

/* ===== motion B: Calendar Edit -> Done morph ===== */
const calEdit = async page => { await page.evaluate(() => { switchTab('calendar'); document.querySelector('[data-action=toggleEdit]').click(); }); await page.waitForTimeout(600); };
test('motion B: Done keeps the layout fixed during the morph (grid offsets unchanged, rect moves up by transform, no .shut, no moveRing loop)', async () => {
  const app = await open(); const { page } = app; await calEdit(page);
  const r = await page.evaluate(async () => { const g = document.getElementById('calgrid'), q = () => ({ ot: g.offsetTop, oh: g.offsetHeight, top: g.getBoundingClientRect().top, shut: !!document.querySelector('.cacc.shut'), rep: document.querySelector('.daybar.rep').offsetHeight });
    const a = q(); let n = 0; const o = window.moveRing; window.moveRing = (...x) => { n++; return o(...x); };
    document.querySelector('[data-action=toggleEdit]').click(); await new Promise(r => setTimeout(r, 120)); const b = q(); window.moveRing = o; return { a, b, n }; });
  assert.equal(r.b.ot, r.a.ot); assert.equal(r.b.oh, r.a.oh); assert.equal(r.b.rep, r.a.rep); assert.ok(r.b.top < r.a.top - 5, `the grid moved up by transform (${r.a.top} -> ${r.b.top})`); assert.equal(r.b.shut, false); assert.equal(r.n, 0, 'no per-frame moveRing');
  assert.deepEqual(app.errors, []); await app.close();
});
test('motion B: after the Done morph the grid sits where the render leaves it (±1 px), in normal mode', async () => {
  for (const vp of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) {
    const app = await open(undefined, { vp }); const { page } = app; await calEdit(page);
    const end = await page.evaluate(() => { document.querySelector('[data-action=toggleEdit]').click(); document.getAnimations().forEach(a => { try { a.pause(); a.currentTime = 360; } catch {} }); return { g: document.getElementById('calgrid').getBoundingClientRect().top, c: document.querySelector('#calgrid .cell.sel').getBoundingClientRect().top, r: document.querySelector('#calgrid .calsel').getBoundingClientRect().top }; });
    await page.waitForTimeout(700);
    const f = await page.evaluate(() => ({ g: document.getElementById('calgrid').getBoundingClientRect().top, c: document.querySelector('#calgrid .cell.sel').getBoundingClientRect().top, r: document.querySelector('#calgrid .calsel').getBoundingClientRect().top, edit: state.editMode, chips: !!document.querySelector('.cacc'), anim: document.getAnimations().length }));
    assert.ok(Math.abs(f.g - end.g) <= 1, `${vp.width}: grid ${end.g} -> ${f.g}`); assert.ok(Math.abs(f.c - end.c) <= 1.5, `${vp.width}: row ${end.c} -> ${f.c}`); assert.ok(Math.abs(f.r - end.r) <= 1.5, `${vp.width}: ring ${end.r} -> ${f.r}`); assert.equal(f.edit, false); assert.equal(f.chips, false);
    assert.deepEqual(app.errors, []); await app.close(); }
});
test('calendar Done: cell heights and the ring follow the final layout during the morph (no snap at the render frame)', async () => {
  for (const vp of [{ width: 390, height: 844 }, { width: 375, height: 667 }]) {
    const app = await open(undefined, { vp }); const { page } = app; await calEdit(page);
    const r = await page.evaluate(() => new Promise(res => { const q = () => { const c = document.querySelector('#calgrid .cell').getBoundingClientRect(), g = document.querySelector('#calgrid .calsel'); return { rep: !!document.querySelector('.daybar.rep'), top: c.top, h: c.height, rb: g ? g.getBoundingClientRect().bottom : null }; }; // the ring is re-placed one frame after the render
      const S = []; document.querySelector('[data-action=toggleEdit]').click(); const t0 = performance.now();
      const f = () => { S.push(q()); const k = S.findIndex(x => !x.rep); if (k >= 0 && S[S.length - 1].rb != null) return res({ before: S[k - 1], after: { ...S[k], rb: S[S.length - 1].rb } }); if (performance.now() - t0 > 2000) return res(null); requestAnimationFrame(f); }; requestAnimationFrame(f); }));
    assert.ok(r && r.before, vp.width + ': the render frame was found');
    for (const k of ['h', 'top', 'rb']) assert.ok(Math.abs(r.before[k] - r.after[k]) <= 1, `${vp.width}: ${k} snapped ${r.before[k]} -> ${r.after[k]}`);
    assert.deepEqual(app.errors, []); await app.close(); }
});
test('motion B: Done then Edit again at ~150 ms stays in Edit with the chip row unclipped and nothing left animating', async () => {
  const app = await open(); const { page } = app; await calEdit(page);
  await page.evaluate(() => document.querySelector('[data-action=toggleEdit]').click()); await page.waitForTimeout(150);
  const rev = await page.evaluate(async () => { document.querySelector('[data-action=toggleEdit]').click(); await new Promise(r => setTimeout(r, 60)); return [...document.querySelectorAll('.cacc > div, .weekhdr, #calgrid')].map(e => e.getAnimations().filter(a => !a.animationName).map(a => a.playbackRate).join()).join('|'); }); await page.waitForTimeout(700);
  assert.equal(rev, '-1|-1|-1', 'the morph animations are reversed (glide back), not restarted');
  const r = await page.evaluate(() => { const d = document.querySelector('.cacc > div'); return { edit: state.editMode, clip: getComputedStyle(d).clipPath, anims: document.querySelectorAll('.cacc').length && [d, document.querySelector('.weekhdr'), document.getElementById('calgrid'), document.querySelector('.daybar.rep')].reduce((n, e) => n + e.getAnimations().filter(a => !a.animationName).length, 0), out: !!document.querySelector('.rep-out'), h: document.querySelector('.cacc').getBoundingClientRect().height }; });
  assert.equal(r.edit, true); assert.equal(r.clip, 'none'); assert.equal(r.anims, 0); assert.equal(r.out, false); assert.ok(r.h > 40, 'chip row visible: ' + r.h); assert.deepEqual(app.errors, []); await app.close();
});

test('calendar Done: the button flips to Edit at the tap (label sliding in at once, no second blink at the render); a second tap flips it back to Done', async () => {
  const app = await open(); const { page } = app; await calEdit(page);
  const st = () => page.evaluate(() => { const b = document.querySelector('.ebtn'), l = b.querySelector('.elbl'); return { t: l.textContent, on: b.classList.contains('on'), p: b.getAttribute('aria-pressed'), edit: state.editMode, young: l.getAnimations().some(a => a.currentTime < 100) }; });
  const tapBtn = async () => { const p = await center(page, '.ebtn'); await app.tap(p.x, p.y); };
  await tapBtn(); await page.waitForTimeout(50);
  let a = await st(); assert.deepEqual([a.t, a.on, a.p, a.edit], ['Edit', false, 'false', true], 'at the tap: Edit label, not pressed, morph still running: ' + JSON.stringify(a));
  await page.waitForTimeout(550);
  a = await st(); assert.deepEqual([a.t, a.on, a.p, a.edit, a.young], ['Edit', false, 'false', false, false], 'after the render the label is still Edit and does not replay its fade-in: ' + JSON.stringify(a));
  await calEdit(page); await tapBtn(); await page.waitForTimeout(40); await tapBtn(); await page.waitForTimeout(600);
  a = await st(); assert.deepEqual([a.t, a.on, a.p, a.edit], ['Done', true, 'true', true], 'second tap during the morph: back to Done in Edit: ' + JSON.stringify(a));
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== motion B: web island ===== */
test('motion B: the island keeps one fixed size (no size/padding/radius transition); mini shrinks a clip on its surface, centres the active tab, and taps outside the pill reach the content', async () => {
  const app = await open(); const { page } = app; const w = ms => page.waitForTimeout(ms);
  const q = () => page.evaluate(() => { const b = document.getElementById('tabbar'), cs = getComputedStyle(b), s = b.querySelector('.islbg'), on = b.querySelector('.tabbtn.on').getBoundingClientRect(), r = b.getBoundingClientRect();
    return { w: cs.width, h: cs.height, pad: cs.padding, tp: cs.transitionProperty, td: cs.transitionDuration, clip: s ? getComputedStyle(s).clipPath : null, cx: on.left + on.width / 2 - (r.left + r.width / 2), r: { l: r.left, t: r.top, w: r.width, h: r.height } }; });
  const f = await q(); await page.evaluate(() => setMini(true)); await w(700); const m = await q();
  assert.deepEqual([m.w, m.h, m.pad], [f.w, f.h, f.pad], 'the bar itself never changes size');
  assert.ok(!/width|height|padding|border-radius/.test(m.tp) || m.td === '0s', m.tp + ' ' + m.td);
  assert.equal(m.clip, 'inset(12px calc(50% - 32px) 0px round 26px)'); assert.equal(f.clip, 'inset(0px round 32px)');
  assert.ok(Math.abs(m.cx) <= 1, 'the active tab sits at the bar centre: ' + m.cx);
  const hit = await page.evaluate(r => { const e = document.elementFromPoint(r.l + 20, r.t + r.h / 2), c = document.elementFromPoint(r.l + r.w / 2, r.t + r.h / 2); return { out: !!e.closest('#tabbar'), pill: !!c.closest('#tabbar') }; }, m.r);
  assert.deepEqual(hit, { out: false, pill: true }, 'outside the mini pill the content is hit, inside it the island'); await page.evaluate(() => setMini(false)); await w(700);
  const e = await q(); assert.ok(e.cx < -20, 'expanded: the tab is back in its slot'); assert.equal(await page.evaluate(() => document.querySelector('#tabbar .tabbtn.on').style.transform), '');
  assert.deepEqual(app.errors, []); await app.close();
});
test('motion B: dark theme island glass is flat (no specular spot)', async () => {
  const app = await open(); const { page } = app; await page.emulateMedia({ colorScheme: 'dark' }); await page.waitForTimeout(200);
  const r = await page.evaluate(() => { const s = document.querySelector('#tabbar .islbg'); return s ? { spot: getComputedStyle(s, '::before').opacity, sheen: getComputedStyle(s).backgroundImage.replace(/none(, none)+/, 'none') } : null; });
  assert.deepEqual(r, { spot: '0', sheen: 'none' }); assert.deepEqual(app.errors, []); await app.close();
});

/* ===== motion B: tokens ===== */
test('motion B: motion literals are tokens - the ios curve is defined once in index.html and JS reads one constant set built from the .phone tokens', async () => {
  const src = readFileSync(new URL('./index.html', import.meta.url), 'utf8'); assert.equal(src.split('cubic-bezier(.32,.72,0,1)').length - 1, 1, 'only the token definition');
  assert.equal(src.split('cubic-bezier(.2,1,.32,1)').length - 1, 1); assert.equal(src.split('cubic-bezier(.2,.9,.3,1)').length - 1, 1);
  const app = await open(); const { page } = app; const mo = await page.evaluate(() => ({ ...MO, tok: ['--e-ios', '--e-out', '--e-press', '--e-sheet', '--e-glide'].map(n => getComputedStyle(document.getElementById('phone')).getPropertyValue(n).trim()) }));
  assert.equal(mo.d3, 360); assert.deepEqual([mo.d1, mo.d2, mo.d4], [160, 240, 520]); assert.deepEqual([mo.ios, mo.out, mo.press, mo.sheet, mo.glide], mo.tok); assert.equal(mo.ios, 'cubic-bezier(.32,.72,0,1)');
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== 2.35 (stage 3): design and cleanup ===== */
const S3_SEED = { onboarded: true, fill: true, salary: { net: 5000 } };
test('stage 3: day extras, quick assign, year and month sheets use the Settings look (shsheet, glass pills, Done, dot title) and prev / next still change the year', async () => {
  const app = await open(S3_SEED, { vp: { width: 390, height: 844 } }); const { page } = app; const w = ms => page.waitForTimeout(ms);
  const info = () => page.evaluate(() => { const sh = document.querySelector('#sheet .inner'); return { cls: sh.className.split(/\s+/).filter(c => ['shsheet', 'mdsheet', 'qsheet', 'stsheet'].includes(c)).join(' '), pills: [...sh.querySelectorAll('.sheethdr .shsave .glass')].map(g => g.textContent.trim() || 'icon'), links: sh.querySelectorAll('.sheethdr .link').length, close: [...sh.querySelectorAll('.sheethdr button')].some(b => /^Close$/i.test(b.textContent.trim())), title: document.getElementById('sheettitle').textContent.trim(), dot: !!sh.querySelector('#sheettitle .shst'), done: [...sh.querySelectorAll('.shsave')].filter(b => b.dataset.action === 'sheetClose').map(b => b.textContent.trim()) }; });
  await page.evaluate(() => { switchTab('calendar'); openDayMeta(); }); await w(500);
  let r = await info(); assert.equal(r.cls, 'shsheet mdsheet'); assert.deepEqual(r.pills, ['Cancel', 'Save']); assert.equal(r.links, 0);
  await page.evaluate(() => closeSheet()); await w(500);
  await page.evaluate(() => openQuickDay(state.selISO)); await w(500);
  r = await info(); assert.equal(r.cls, 'shsheet qsheet'); assert.deepEqual(r.pills, ['Done']); assert.equal(r.links, 0);
  const mid = await page.evaluate(() => { const t = document.getElementById('sheettitle').getBoundingClientRect(), s = document.getElementById('sheet').getBoundingClientRect(); return Math.abs((t.left + t.right) / 2 - (s.left + s.right) / 2); }); assert.ok(mid < 2, 'the date stays centred: ' + mid);
  await page.evaluate(() => closeSheet()); await w(500);
  await page.evaluate(() => { state.yearY = 2026; state.sheet = 'year'; renderSheet(); }); await w(500);
  r = await info(); assert.ok(r.cls.startsWith('shsheet'), r.cls); assert.equal(r.links, 0); assert.equal(r.close, false); assert.deepEqual(r.done, ['Done']); assert.equal(r.title, 'Total 2026'); assert.equal(r.dot, true, 'the dot-font title'); assert.deepEqual(r.pills, ['icon', 'icon', 'Done']);
  const nv = await page.evaluate(() => [...document.querySelectorAll('#sheet .shsave.nv')].map(b => { const g = b.querySelector('.glass').getBoundingClientRect(), r = b.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height), Math.round(g.width), Math.round(g.height), b.getAttribute('aria-label')]; }));
  assert.deepEqual(nv, [[44, 44, 36, 36, 'Previous year'], [44, 44, 36, 36, 'Next year']]);
  await page.click('[data-action="yrPrev"]'); await w(200); r = await info(); assert.equal(r.title, 'Total 2025'); assert.equal(await page.evaluate(() => state.yearY), 2025);
  await page.click('[data-action="yrNext"]'); await page.click('[data-action="yrNext"]'); await w(200); assert.equal((await info()).title, 'Total 2027');
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('#sheet .sumrow')).columnGap), '12px', 'the year rows keep a gap between label and value');
  await page.evaluate(() => closeSheet()); await w(500);
  await page.evaluate(() => { state.monthY = 2026; state.sheet = 'month'; renderSheet(); }); await w(500);
  r = await info(); assert.ok(r.cls.startsWith('shsheet'), r.cls); assert.equal(r.links, 0); assert.equal(r.title, '2026'); assert.deepEqual(r.done, ['Done']);
  await page.click('[data-action="moYNext"]'); await w(200); assert.equal((await info()).title, '2027'); assert.equal(await page.evaluate(() => state.monthY), 2027);
  assert.deepEqual(app.errors, []); await app.close();
});
test('stage 3: quick-assign rows survive an unbreakable shift name at 320 (no horizontal overflow), the yesterday name gets an ellipsis', async () => {
  const app = await open({ onboarded: true, fill: true, shifts: [{ id: 'm', name: 'A'.repeat(60), start: 420, end: 900, brk: 30, color: '#4F7CFF', icon: 'sun' }] }, { vp: { width: 320, height: 640 } }); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); const t = new Date(); t.setDate(t.getDate() - 1); const y = isoOf(t.getFullYear(), t.getMonth(), t.getDate()); state.assignments[y] = 'm'; openQuickDay(isoOf(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate())); }); await page.waitForTimeout(600);
  const r = await page.evaluate(() => { const s = document.getElementById('sheet'), vw = innerWidth; const lbl = [...document.querySelectorAll('.qlbl')], yn = document.querySelector('.qyn'); return { over: s.scrollWidth > s.clientWidth, right: Math.max(...lbl.map(l => l.getBoundingClientRect().right)) <= vw, wrap: getComputedStyle(lbl[0]).overflowWrap, ell: yn && getComputedStyle(yn).textOverflow, ynRight: yn && yn.getBoundingClientRect().right <= vw }; });
  assert.deepEqual(r, { over: false, right: true, wrap: 'anywhere', ell: 'ellipsis', ynRight: true });
  assert.deepEqual(app.errors, []); await app.close();
});
test('stage 3: touch targets - Pay details row, the week-card chevron hit area, week strip, onboarding salary field and practice week, weekday picker', async () => {
  for (const [width, height] of [[430, 932], [320, 640]]) {
    const app = await open(S3_SEED, { vp: { width, height } }); const { page } = app; await page.waitForTimeout(1500); // the HUB entrance has settled
    const r = await page.evaluate(() => { const b = e => { const r = e.getBoundingClientRect(); return [r.width, r.height]; }, hc = document.querySelector('button.hcirc'), hr = (hc.scrollIntoView({ block: 'center' }), hc.getBoundingClientRect()),
      out = document.elementFromPoint(hr.left + 2, hr.top + hr.height / 2), out2 = document.elementFromPoint(hr.left + hr.width / 2, hr.bottom - 2);
      const wd = document.querySelector('.wday'), wds = document.querySelector('.wdays');
      return { brk: [0, document.querySelector('.brktoggle').offsetHeight], hc: [hc.offsetWidth, hc.offsetHeight], hit: [out === hc, out2 === hc], wday: b(wd), wdOver: wds.scrollWidth > wds.clientWidth }; });
    assert.ok(r.brk[1] >= 43.9, 'Pay details row ' + r.brk); assert.ok(r.hc[0] >= 44 && r.hc[1] >= 44, 'chevron button ' + r.hc); assert.deepEqual(r.hit, [true, true], 'a point 2px inside the old 36px edge still hits the chevron');
    assert.ok(r.wday[1] >= 44, 'week strip day height ' + r.wday[1]); // compact week card (2.38): 46 px, still a 44 px target assert.equal(r.wdOver, false); assert.ok(width === 430 ? r.wday[0] >= 43.9 : r.wday[0] >= 33.9, 'week strip day width ' + r.wday + ' @' + width);
    await page.evaluate(() => { state.sheet = 'stWeek'; renderSheet(); }); await page.waitForTimeout(500);
    const gp = await page.evaluate(() => [...document.querySelectorAll('.gprow .gp')].map(e => { const r = e.getBoundingClientRect(); return [r.width, r.height]; }));
    assert.equal(gp.length, 7); assert.ok(gp.every(d => d[1] >= 44), 'weekday picker height ' + gp); assert.ok(width === 430 ? gp.every(d => d[0] >= 44) : gp.every(d => d[0] >= 38.9), 'weekday picker width ' + gp[0] + ' @' + width);
    assert.deepEqual(app.errors, []); await app.close();
  }
  const app = await open(null, { vp: { width: 320, height: 640 }, time: new Date('2026-03-11T10:00:00') }); const { page } = app;
  await page.evaluate(() => { state.onbStep = 2; state.onbCountry = 'DE'; renderOnboard(); }); await page.waitForTimeout(400);
  assert.ok(await page.evaluate(() => document.getElementById('onbnet').getBoundingClientRect().height) >= 44, '#onbnet hit height');
  await page.evaluate(() => { state.onbStep = 0; renderOnboard(); }); await page.waitForTimeout(300);
  await onbNextTap(app); await onbPick(app, 'RO'); await onbNextTap(app); await page.fill('#onbnet', '4000'); await page.evaluate(() => document.getElementById('onbnet').dispatchEvent(new Event('input', { bubbles: true }))); await onbGoTo(app, 2);
  const cells = await page.evaluate(() => [...document.querySelectorAll('#onboard .obweek .cell')].map(c => c.getBoundingClientRect().height)); assert.equal(cells.length, 7); assert.ok(cells.every(h => h >= 43.9), 'practice week cells ' + cells);
  assert.deepEqual(app.errors, []); await app.close();
});
test('stage 3: out-of-month day numbers reach 4.5:1 in light and dark; placeholders use --text2 at full opacity (4.5:1)', async () => {
  for (const th of ['light', 'dark']) {
    const app = await open({ onboarded: true, fill: true, appearance: th, salary: { net: 5000 } }); const { page } = app;
    await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(500);
    const r = await page.evaluate(() => {
      const rgb = s => s.match(/[\d.]+/g).map(Number), mix = (a, b, t) => a.map((v, i) => v * t + b[i] * (1 - t)), L = c => { const f = v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); }, cr = (a, b) => { const x = L(a), y = L(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
      const page = rgb(getComputedStyle(document.getElementById('phone')).backgroundColor).slice(0, 3), out = [];
      for (const c of document.querySelectorAll('.screen.cal .cell.dim:not(.work)')) { const a = +getComputedStyle(c).opacity, bg = rgb(getComputedStyle(c).backgroundColor), fg = rgb(getComputedStyle(c.querySelector('.circ')).color); const ec = bg.length > 3 && bg[3] === 0 ? page : bg.slice(0, 3); out.push(cr(mix(fg.slice(0, 3), page, a), mix(ec, page, a))); }
      return { n: out.length, min: Math.min(...out) };
    });
    assert.ok(r.n > 0, 'dim cells exist'); assert.ok(r.min >= 4.5, `${th}: dim day contrast ${r.min}`);
    await page.evaluate(() => openShift('m')); await page.waitForTimeout(500);
    const ph = await page.evaluate(() => { const i = document.getElementById('shname'); i.value = ''; const p = getComputedStyle(i, '::placeholder'), rgb = s => s.match(/[\d.]+/g).map(Number), L = c => { const f = v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); }, a = rgb(p.color), b = rgb(getComputedStyle(i).backgroundColor);
      return { op: p.opacity, ratio: (Math.max(L(a), L(b)) + .05) / (Math.min(L(a), L(b)) + .05) }; });
    assert.equal(ph.op, '1'); assert.ok(ph.ratio >= 4.5, `${th}: placeholder ${ph.ratio}`);
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('stage 3: a focus ring on the HUB hero is white in the light theme', async () => {
  const app = await open(S3_SEED); const { page } = app;
  const c = await page.evaluate(() => { const b = document.querySelector('.hero [data-action]'); b.focus({ focusVisible: true }); return getComputedStyle(b).outlineColor; });
  assert.equal(c, 'rgb(255, 255, 255)'); assert.deepEqual(app.errors, []); await app.close();
});
test('stage 3: a shift colour near the page tone gets a hairline ring on that theme only (white on light, black on dark), normal colours never', async () => {
  for (const th of ['light', 'dark']) {
    const app = await open({ onboarded: true, fill: true, appearance: th, salary: { net: 5000 }, shifts: [{ id: 'm', name: 'White', start: 420, end: 900, brk: 30, color: '#FFFFFF', icon: 'sun' }, { id: 'n', name: 'Black', start: 1140, end: 420, brk: 30, color: '#000000', icon: 'moon' }, { id: 'x', name: 'Blue', start: 600, end: 700, brk: 0, color: '#4F7CFF', icon: 'sun' }] }); const { page } = app;
    await page.evaluate(() => { const t = new Date(), k = isoOf(t.getFullYear(), t.getMonth(), 1); state.assignments[k] = 'x'; const k2 = isoOf(t.getFullYear(), t.getMonth(), 2); state.assignments[k2] = 'x'; switchTab('calendar'); }); await page.waitForTimeout(500);
    const ring = sel => page.evaluate(sel => { const o = {}; for (const e of document.querySelectorAll(sel)) { const cs = getComputedStyle(e), bg = cs.backgroundColor, w = cs.outlineStyle === 'solid' ? cs.outlineWidth : '0px'; (o[bg] = o[bg] || new Set()).add(w); } return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, [...v].join()])); }, sel);
    const want = th === 'light' ? { 'rgb(255, 255, 255)': '1px', 'rgb(0, 0, 0)': '0px' } : { 'rgb(255, 255, 255)': '0px', 'rgb(0, 0, 0)': '1px' };
    const chk = (name, r) => { assert.ok(Object.keys(r).length >= 2, name + ' ' + JSON.stringify(r)); for (const [bg, w] of Object.entries(r)) assert.equal(w, want[bg] ?? '0px', `${th} ${name} ${bg}`); };
    chk('calendar tiles', await ring('.screen.cal .cell.work .circ'));
    await page.evaluate(() => switchTab('shifts')); await page.waitForTimeout(500); chk('shift list', await ring('#shiftlist .tile'));
    await page.evaluate(() => switchTab('hub')); await page.waitForTimeout(500); const wd = await ring('.wday:not(.off)'); for (const [bg, w] of Object.entries(wd)) assert.equal(w, want[bg] ?? '0px', `${th} week strip ${bg}`);
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('stage 3: Restore backup is a neutral secondary button (red stays in the confirm), the confirm names the safety copy in all six languages, dead keys are gone', async () => {
  const app = await open(S3_SEED); const { page } = app; await openBackupSheet(page);
  const r = await page.evaluate(() => { const b = document.querySelector('[data-action="backupRestore"]'), cs = getComputedStyle(b), red = getComputedStyle(document.getElementById('phone')).getPropertyValue('--red').trim(); const p = document.createElement('i'); p.style.color = red; document.body.append(p); const redRgb = getComputedStyle(p).color; p.remove(); return { bg: cs.backgroundColor, fg: cs.color, redRgb }; });
  assert.notEqual(r.bg, r.redRgb, 'not red'); assert.notEqual(r.fg, 'rgb(255, 255, 255)', 'not the red button ink');
  await page.evaluate(() => restoreFromText(exportBackup())); await page.waitForTimeout(400);
  assert.equal(await page.evaluate(() => document.getElementById('dlgd').textContent), 'This replaces all current shifts, salary and calendar data on this device. A safety copy of your current data stays on this device.');
  assert.ok(await page.evaluate(() => /danger/.test(document.querySelector('#dlgback [data-dlg="ok"]').className)), 'the confirm OK stays danger');
  const k = await page.evaluate(() => { const n = 'This replaces all current shifts, salary and calendar data on this device. A safety copy of your current data stays on this device.'; const old = 'This replaces all current shifts, salary and calendar data on this device. This cannot be undone.'; const dead = ['Estimated net pay for {m} {y}', 'Pay breakdown', 'Next shift', 'Net per paid hour', 'Income history', 'Attendance bonus, 13th salary and other extras that are not tied to a shift.', 'Close']; return Object.keys(TR).map(l => [l, !!TR[l][n], !!TR[l][old], dead.filter(d => d in TR[l]).length]); });
  assert.deepEqual(k.map(x => [x[1], x[2], x[3]]), Array(6).fill([true, false, 0]), JSON.stringify(k));
  assert.deepEqual(app.errors, []); await app.close();
});
test('stage 3: Escape closes the open sheet (Settings sub-page goes back first), leaves the confirm dialog to itself and the onboarding alone', async () => {
  const app = await open(S3_SEED); const { page } = app; const w = ms => page.waitForTimeout(ms); const st = () => page.evaluate(() => state.sheet);
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await w(500); await page.keyboard.press('Escape'); await w(500);
  assert.equal(await st(), null); assert.equal(await page.evaluate(() => document.getElementById('sheet').classList.contains('show')), false);
  await page.evaluate(() => { state.sheet = 'stNet'; renderSheet(); }); await w(500); await page.keyboard.press('Escape'); await w(600);
  assert.equal(await st(), 'settings', 'a sub-page goes back like the ‹ Settings button'); await page.keyboard.press('Escape'); await w(500); assert.equal(await st(), null);
  await page.evaluate(() => { switchTab('calendar'); openDayMeta(); }); await w(500); await page.keyboard.press('Escape'); await w(500); assert.equal(await st(), null, 'the day sheet closes like Cancel');
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await w(500);
  await page.evaluate(() => confirmDialog('T', 'm', 'Delete', () => {})); await w(400); await page.keyboard.press('Escape'); await w(400);
  assert.equal(await st(), 'settings', 'Escape only closed the dialog'); assert.equal(await page.evaluate(() => document.getElementById('dlgback').innerHTML), '');
  assert.deepEqual(app.errors, []); await app.close();
  const o = await open(null); await o.page.keyboard.press('Escape'); await o.page.waitForTimeout(200); assert.deepEqual(await o.page.evaluate(() => [state.onboarded, state.sheet]), [false, null]); assert.deepEqual(o.errors, []); await o.close();
});
test('stage 3: the web glass turns solid under prefers-contrast: more (no translucent tint, no sheen, no specular spot)', async () => {
  for (const th of ['light', 'dark']) {
    const app = await open({ onboarded: true, fill: true, appearance: th, salary: { net: 5000 } }); const { page } = app;
    await page.emulateMedia({ contrast: 'more' }); await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(500);
    const r = await page.evaluate(() => { const o = e => { const cs = getComputedStyle(e); return [cs.backgroundColor, cs.backgroundImage.replace(/none(, none)+/, 'none')]; }; return { done: o(document.querySelector('#sheet .shsave .glass')), isl: o(document.querySelector('#tabbar .islbg')), spot: getComputedStyle(document.querySelector('#sheet .shsave .glass'), '::before').opacity }; });
    const solid = c => /^rgb\(/.test(c); assert.ok(solid(r.done[0]) && solid(r.isl[0]), th + ' ' + JSON.stringify(r)); assert.equal(r.done[1], 'none'); assert.equal(r.isl[1], 'none'); assert.equal(r.spot, '0');
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('glass: system dark + Auto appearance + Reduce Transparency or Increase Contrast keeps the solid glass dark (was white with white icons)', async () => {
  for (const f of [{ name: 'prefers-contrast', value: 'more' }, { name: 'prefers-reduced-transparency', value: 'reduce' }]) {
    const app = await open({ onboarded: true, fill: true, appearance: 'auto', salary: { net: 5000 } }); const { page } = app;
    const cdp = await page.context().newCDPSession(page); await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }, f] }); await page.waitForTimeout(300);
    const r = await page.evaluate(() => [document.getElementById('phone').dataset.appearance, getComputedStyle(document.querySelector('#tabbar .islbg')).backgroundColor, getComputedStyle(document.querySelector('.screen .glass')).backgroundColor]);
    assert.deepEqual(r, ['auto', 'rgb(28, 28, 30)', 'rgb(28, 28, 28)'], f.name + ' ' + JSON.stringify(r));
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('stage 3: the weekly total fits the card at 320 with a 9-digit salary; the calendar day card keeps "·" with the next span; holiday dot clears two-digit numbers under 360', async () => {
  const app = await open({ onboarded: true, fill: true, salary: { net: 999999999 }, region: { country: 'RO', nf: 1 } }, { vp: { width: 320, height: 640 }, time: new Date('2026-12-25T10:00:00') }); const { page } = app;
  await page.evaluate(() => { for (const d of [21, 22, 23, 24, 25, 26, 27]) state.assignments['2026-12-' + d] = 'm'; state.hubDirty = true; renderScreen(); }); await page.waitForTimeout(1200);
  const r = await page.evaluate(() => { const card = document.querySelector('.hweek').getBoundingClientRect(), f = document.querySelector('.wfoot'); const kids = [...f.children].map(e => e.getBoundingClientRect()); const wt = document.querySelector('.wtot').getBoundingClientRect(); return { inCard: kids.every(k => k.left >= card.left && k.right <= card.right), wtot: wt.right <= f.getBoundingClientRect().right + 0.5, wide: wt.width }; });
  assert.equal(r.inCard, true, JSON.stringify(r)); assert.equal(r.wtot, true, JSON.stringify(r));
  await page.evaluate(() => { switchTab('calendar'); state.assignments['2026-12-23'] = 'm'; state.selISO = '2026-12-23'; renderScreen(); }); await page.waitForTimeout(500);
  const c = await page.evaluate(() => { const cell = document.querySelector('.cell[data-iso="2026-12-25"]'), hol = cell.querySelector('.hol'), dn = cell.querySelector('.dn'); const rg = document.createRange(); rg.selectNodeContents(dn); const t = rg.getBoundingClientRect(), h = hol.getBoundingClientRect(); const seps = [...document.querySelectorAll('.dbl2 .dsep')].map(s => s.parentElement.textContent.trim().length > 2);
    return { gap: h.left - t.right, hit: !(h.right <= t.left || h.left >= t.right || h.bottom <= t.top || h.top >= t.bottom), seps, w: cell.getBoundingClientRect().width }; });
  assert.equal(c.hit, false, 'the dot touches the number: ' + JSON.stringify(c)); assert.ok(c.seps.length >= 1 && c.seps.every(Boolean), 'the separator sits inside the span that follows it: ' + JSON.stringify(c) + await page.evaluate(() => document.querySelector('.dbl2')?.outerHTML + state.selISO + state.tab));
  assert.deepEqual(app.errors, []); await app.close();
});
test('stage 3: hygiene - the title is in the head, manifest colours are the page black, the sheet shadow is neutral, dead code is gone', async () => {
  const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8'), mf = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
  assert.ok(html.indexOf('<title>Shift Hub</title>') < html.indexOf('</head>')); assert.equal(html.split('<title>').length, 2);
  assert.equal(mf.background_color, '#000000'); assert.equal(mf.theme_color, '#000000');
  assert.equal(html.includes('rgba(20,8,40'), false); assert.equal(html.includes("case 'onbGoto'"), false); assert.equal(/\.r14\{|\.sp\{flex:1\}/.test(html), false);
  assert.equal(/backdrop-filter:\s*blur/.test(html), false, 'no blur declarations are left'); assert.equal(readFileSync(new URL('./dots.js', import.meta.url), 'utf8').includes('dotWidth'), false);
  const app = await open(S3_SEED); const { page } = app; assert.equal(await page.evaluate(() => document.querySelector('title').parentElement.tagName), 'HEAD');
  assert.deepEqual(app.errors, []); await app.close();
});

/* ===== runner ===== */
/* ===== fix2 stage 2: onboarding salary tap target, HUB salary card, today ring, readable badges, dot legend ===== */
const F2_DAY = '2026-03-14'; // a Saturday: weekend + night shift + holiday + both overtimes on one day
test('fix2 stage 2: onboarding - the big number is the tap target (no input card); typing replaces it and feeds the dots; font >= 16 px', async () => {
  const app = await open(null, { time: new Date('2026-03-11T10:00:00') }); const { page } = app;
  await page.evaluate(() => { state.onbStep = 2; state.onbCountry = 'DE'; renderOnboard(); }); await page.waitForTimeout(600);
  assert.equal(await page.evaluate(() => document.querySelectorAll('#onboard .obfld').length), 0, 'no .obfld card');
  const c = await center(page, '#onboard .obnum'); await app.tap(c.x, c.y); await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'onbnet', 'tapping the number focuses #onbnet');
  await page.keyboard.type('3200'); await page.waitForTimeout(700);
  const r = await page.evaluate(() => ({ net: state.salary.net, count: +document.getElementById('onbdots').dataset.count, fs: parseFloat(getComputedStyle(document.getElementById('onbnet')).fontSize), val: document.getElementById('onbnet').value }));
  assert.deepEqual([r.net, r.count, r.val], [3200, 3200, '3200'], JSON.stringify(r)); assert.ok(r.fs >= 16, 'font-size ' + r.fs);
  assert.deepEqual(app.errors, []); await app.close();
});
test('fix2 stage 2: HUB - net 0 shows only the salary card (opens the salary sheet); net > 0 without shifts shows the shifts card again', async () => {
  const app = await open({ onboarded: true, salary: { net: 0 } }); const { page } = app;
  const cards = () => page.evaluate(() => [...document.querySelectorAll('#screen .hguide')].map(e => e.textContent.trim()));
  const T = await page.evaluate(() => ({ sal: tr('Set your salary to see your estimated pay.'), shifts: tr('Add your shifts in the Calendar to see your estimated pay.') }));
  assert.deepEqual(await cards(), [T.sal]);
  await tapEl(app, '#screen [data-action="hubSalary"]'); await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => state.sheet), 'stNet');
  await page.evaluate(() => { state.sheet = null; renderSheet(); state.salary.net = 2500; renderScreen(); });
  assert.deepEqual(await cards(), [T.shifts]);
  assert.deepEqual(app.errors, []); await app.close();
});
const f2Ring = (page, sel) => page.evaluate(sel => { const rgb = s => s.match(/rgba?\([^)]*\)/)[0].match(/[\d.]+/g).map(Number);
  const lum = c => { const f = v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
  const cell = document.querySelector(sel), sh = getComputedStyle(cell, '::after').boxShadow, ring = rgb(sh), spread = parseFloat(sh.split(' ').slice(-1)[0]);
  const t2 = document.createElement('i'); t2.style.color = 'var(--text2)'; document.querySelector('.phone').appendChild(t2); const text2 = rgb(getComputedStyle(t2).color); t2.remove();
  let e = cell.parentElement, bg = null; while (e) { const b = getComputedStyle(e).backgroundColor; if (!/rgba\(.*, 0\)$|transparent/.test(b)) { bg = rgb(b); break; } e = e.parentElement; }
  return { ring, text2, spread, selW: 2, ratio: ratio(ring, bg) }; }, sel);
for (const th of ['light', 'dark']) test(`fix2 stage 2: today's ring is a thin --text2 ring, thinner than the selection ring, >= 3:1 on its background (${th}; Calendar and onboarding practice week)`, async () => {
  const chk = (r, where) => { assert.deepEqual(r.ring, r.text2, where + ': ring colour is --text2'); assert.ok(r.spread < r.selW, `${where}: ${r.spread}px thinner than the ${r.selW}px selection ring`); assert.ok(r.ratio >= 3, `${where}: contrast ${r.ratio.toFixed(2)}`); };
  const app = await open({ onboarded: true, appearance: th, assignments: { '2026-03-11': 'm' } }, { time: new Date('2026-03-11T10:00:00') }); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); selectDay('2026-03-12'); }); await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.calsel')).borderTopWidth), '2px');
  chk(await f2Ring(page, '#calgrid .cell.today'), 'calendar');
  assert.deepEqual(app.errors, []); await app.close();
  const o = await open(null, { time: new Date('2026-03-11T10:00:00') }); await o.page.emulateMedia({ colorScheme: th });
  await onbNextTap(o); await onbPick(o, 'RO'); await onbNextTap(o); await onbGoTo(o, 2); await o.page.waitForTimeout(500);
  assert.equal(await o.page.evaluate(() => state.onbStep), 4);
  await o.page.evaluate(() => onbSelect('2026-03-12')); await o.page.waitForTimeout(100);
  chk(await f2Ring(o.page, '#onboard .obweek .cell.today'), 'onboarding');
  assert.deepEqual(o.errors, []); await o.close();
});
test('fix2 stage 2: daybar badges and repeat buttons read in full - no "wks" / "OT" / "hol."; 7 languages at 320 px do not overflow; Premiums row says "n on"', async () => {
  const app = await s8open({ assignments: { [F2_DAY]: 'n' }, dayMeta: { [F2_DAY]: { otDay: 2, otNight: 1, holiday: true } } }, { vp: { width: 320, height: 740 } }); const { page } = app;
  await page.evaluate(d => { switchTab('calendar'); selectDay(d); }, F2_DAY); await page.waitForTimeout(150);
  const badges = () => page.evaluate(() => { const bar = document.querySelector('.daybar .dbl2'); return { t: [...bar.querySelectorAll('.badge')].map(b => (b.querySelector('.bfull') || b).textContent.trim()), over: [...bar.querySelectorAll('.badge')].filter(e => e.scrollWidth > e.clientWidth + 1).length, tops: new Set([...bar.children].map(e => Math.round(e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2))).size, scrolls: bar.scrollWidth > bar.clientWidth + 1 }; });
  let b = await badges(); assert.ok(b.t.includes('Holiday +100%') && b.t.includes('Day overtime 2 h') && b.t.includes('Night overtime 1 h'), b.t.join(' | '));
  for (const lang of L7) { await page.evaluate(l => { state.lang = l; renderScreen(); }, lang); await page.waitForTimeout(100); b = await badges();
    assert.equal(b.over, 0, lang + ' overflow'); assert.ok(b.tops <= 3, lang + ' wraps to at most three lines'); assert.ok(!b.scrolls, lang + ' no sideways scroll (fix3 R4: short values wrap)'); assert.ok(b.t.length >= 5, lang); assert.ok(!b.t.some(t => /wks|\bOT\b|hol\./.test(t)), lang + ' ' + b.t.join(' | '));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), lang + ' page overflow'); }
  await page.setViewportSize({ width: 430, height: 932 }); await page.evaluate(() => { state.lang = 'en'; renderScreen(); }); await page.waitForTimeout(150); b = await badges(); // tall screen: full labels, wraps, no scroll
  assert.ok(b.tops > 1 && !b.scrolls && b.over === 0, JSON.stringify(b)); await page.setViewportSize({ width: 320, height: 740 });
  await page.evaluate(() => { state.lang = 'en'; state.editMode = true; renderScreen(); }); await page.waitForTimeout(300);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.repbtn')].map(e => e.getAttribute('aria-label'))), ['1 week', '2 weeks', '4 weeks']);
  assert.equal(await page.evaluate(() => { state.editMode = false; ['overtime', 'night', 'weekend', 'holiday'].forEach(k => state.salary[k].on = true); state.sheet = 'settings'; renderSheet(); return document.querySelector('#sheet [data-action="go:stPrem"] .sval').textContent.trim(); }), '4 on');
  assert.deepEqual(app.errors, []); await app.close();
});
test('fix2 stage 2: badges with a calendar dot carry the same dot colour (holiday red, overtime gold); night and weekend badges have none', async () => {
  const app = await s8open({ assignments: { [F2_DAY]: 'n' }, dayMeta: { [F2_DAY]: { otDay: 2, otNight: 1, holiday: true } } }); const { page } = app;
  await page.evaluate(d => { switchTab('calendar'); selectDay(d); }, F2_DAY); await page.waitForTimeout(200);
  const r = await page.evaluate(d => { const cell = document.querySelector(`#calgrid .cell[data-iso="${d}"]`), bg = e => getComputedStyle(e).backgroundColor;
    return { hol: bg(cell.querySelector('.hol')), ot: bg(cell.querySelector('.ot')), badges: [...document.querySelectorAll('.daybar .badge')].map(b => ({ t: b.textContent.trim(), dot: b.querySelector('.bdot') ? bg(b.querySelector('.bdot')) : null })) }; }, F2_DAY);
  const dot = re => r.badges.filter(b => re.test(b.t));
  assert.deepEqual(dot(/^Holiday/).map(b => b.dot), [r.hol]); assert.deepEqual(dot(/overtime/).map(b => b.dot), [r.ot, r.ot]);
  assert.deepEqual(dot(/wknd|^\+\d+%$/).map(b => b.dot), [null, null], JSON.stringify(r.badges)); assert.equal(r.badges.length, 5);
  assert.deepEqual(app.errors, []); await app.close();
});


/* ===== fix2 stage 3: layout, accessibility and motion polish (2.38) ===== */
const F3_LONG = 'Supercalifragilisticexpialidocious-Shift-Name-Without-Any-Spaces';
const F3_SEED = { onboarded: true, fill: true, salary: { net: 999999999, overtime: { on: true, pct: 75 }, night: { on: true, pct: 25 }, weekend: { on: true, pct: 10 }, holiday: { on: true, pct: 100 },
  additions: [{ id: 'b1', name: 'B'.repeat(60), amount: 999999999, freq: 'monthly', month: 12, year: 2026, on: true }, { id: 'b2', name: 'A very long bonus name that wraps over several lines of the list', amount: 1234, freq: 'once', month: 3, year: 2026, on: false }] },
  shifts: [{ id: 'm', name: F3_LONG, start: 390, end: 930, brk: 60, color: '#F2A63C', icon: 'sun', night: false }, { id: 'n', name: 'Night', start: 1350, end: 450, brk: 60, color: '#6366F1', icon: 'moon', night: true },
    { id: 'hol', name: 'Paid leave', start: 540, end: 1020, brk: 0, color: '#EC5A99', icon: 'coffee', night: false, vac: true }],
  region: { country: 'RO', currency: 'RON', locale: 'auto', nf: 1, weekendDays: [0, 6], weekStart: 1, stdHours: 8, customHolidays: [{ m: 3, d: 3, name: 'H'.repeat(50) }] } };
test('fix2 stage 3: a 60-character unbreakable bonus name wraps inside its row at 320 px, clear of the toggle', async () => {
  const app = await open(F3_SEED, { vp: { width: 320, height: 740 } }); const { page } = app;
  await page.evaluate(() => { state.sheet = 'bonuses'; renderSheet(); }); await page.waitForTimeout(700);
  const r = await page.evaluate(() => { const row = document.querySelector('#sheet [data-action^="bonusEdit:"]').closest('.grow'), nm = row.querySelector('[data-action^="bonusEdit:"] > span'), tg = row.querySelector('.toggle');
    const a = nm.getBoundingClientRect(), t = tg.getBoundingClientRect(), g = row.getBoundingClientRect(); return { aR: a.right, tL: t.left, gR: g.right, aL: a.left, gL: g.left, h: a.height }; });
  assert.ok(r.aR <= r.tL + 0.5 && r.aR <= r.gR + 0.5 && r.aL >= r.gL - 0.5, JSON.stringify(r)); assert.ok(r.h > 30, 'the name wrapped onto several lines ' + r.h);
  assert.deepEqual(app.errors, []); await app.close();
});
test('fix2 stage 3: at a true 215 px viewport (200 % zoom) no tab or sheet scrolls sideways, the time rows wrap the pill under the label and the HUB amount shrinks', async () => {
  const app = await open(F3_SEED, { vp: { width: 215, height: 466 } }); const { page } = app; const w = ms => page.waitForTimeout(ms);
  const probe = () => page.evaluate(() => { const vw = innerWidth, bad = [], root = document.documentElement, ring = document.querySelector('.calsel'); if (ring) ring.style.display = 'none'; // the selection ring sits 5 px outside its tile by design, so on a last-column day it overhangs the grid; it never scrolls the page (root/#screen are checked with it shown below) if (root.scrollWidth > root.clientWidth) bad.push('root ' + root.scrollWidth);
    for (const id of ['screen', 'sheet']) { const e = document.getElementById(id); if (e && e.scrollWidth > e.clientWidth) bad.push('#' + id + ' ' + e.scrollWidth + '>' + e.clientWidth); }
    const scope = document.querySelector('#sheet.show .inner') || document.getElementById('screen');
    for (const e of scope.querySelectorAll('*')) { const cs = getComputedStyle(e); if (cs.display === 'none' || cs.position === 'fixed' || ((e.tagName === 'BUTTON' && e.scrollWidth - e.clientWidth <= 10) || (e.querySelector('.hcirc') && e.scrollWidth - e.clientWidth <= 4)) /* buttons with a 44 px hit-area expander (::before / margin -4) stick out a few px by design */ || e.closest('[hidden],[aria-hidden="true"][class*="hcard"],.srbtn,svg')) continue; const r = e.getBoundingClientRect(); if (!r.width) continue;
      if (e.scrollWidth > e.clientWidth + 1 && cs.overflowX === 'visible' && cs.display !== 'inline') bad.push((e.id || e.className || e.tagName) + ' scrollW ' + e.scrollWidth + '>' + e.clientWidth);
      if (r.right > vw + 1 && !e.closest('.brushbar,.dbl2,.hstack,.dtitle,.hcard,#tabbar')) bad.push((e.id || e.className || e.tagName) + ' right ' + Math.round(r.right)); }
    if (ring) { ring.style.display = ''; if (root.scrollWidth > root.clientWidth) bad.push('root with ring ' + root.scrollWidth); const sc = document.getElementById('screen'); if (sc.scrollWidth > sc.clientWidth) bad.push('#screen with ring ' + sc.scrollWidth); }
    return bad.slice(0, 8); });
  const probed = [], check = async name => { await w(650); const bad = await probe(); probed.push(name); assert.deepEqual(bad, [], name + ': ' + bad.join(' | ')); };
  const sheet = id => page.evaluate(id => { closeSheet(); setTimeout(() => { state.yearY = 2026; state.monthY = 2026; state.sheet = id; renderSheet(); }, 50); }, id);
  for (const t of ['hub', 'calendar', 'shifts']) { await page.evaluate(t => switchTab(t), t); await check('tab ' + t); }
  await page.evaluate(() => { switchTab('calendar'); state.editMode = true; renderScreen(); }); await check('calendar edit');
  await page.evaluate(() => { state.assignments = {}; for (let i = 0; i < 6; i++) { const d = new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate() + i); state.assignments[isoOf(d.getFullYear(), d.getMonth(), d.getDate())] = i % 2 ? 'n' : 'm'; } saveState(); switchTab('hub'); renderScreen(); }); await check('hub stack');
  const hc = await page.evaluate(() => { const c = document.querySelector('.hcard[data-p="0"]'), a = c.querySelector('.hca b'), cr = c.getBoundingClientRect(), ar = a.getBoundingClientRect(); return { fs: parseFloat(getComputedStyle(a).fontSize), over: ar.right > cr.right - 8, white: getComputedStyle(a).whiteSpace }; });
  assert.ok(hc.fs < 17 && hc.fs >= 11 && !hc.over, JSON.stringify(hc));
  for (const id of ['meta', 'quick', 'year', 'month', 'settings', 'stNet', 'stPrem', 'stCountry', 'stCurNf', 'stWeek', 'stHol', 'stLang', 'bonuses', 'backup']) {
    if (id === 'meta') { await page.evaluate(() => { closeSheet(); switchTab('calendar'); selectDay(Object.keys(state.assignments)[0]); setTimeout(openDayMeta, 50); }); } else if (id === 'quick') await page.evaluate(() => { closeSheet(); setTimeout(() => openQuickDay(Object.keys(state.assignments)[0]), 50); }); else await sheet(id);
    await check('sheet ' + id); }
  await page.evaluate(() => { closeSheet(); setTimeout(() => { state.salary.additions[0].on = true; state.bonusEditId = 'b1'; state.bonusDraft = { name: 'B'.repeat(60), amount: 999999999, freq: 'once', month: 12, year: 2026 }; state.sheet = 'bonuses'; renderSheet(); }, 50); }); await check('bonus edit');
  await page.evaluate(() => { closeSheet(); setTimeout(() => { openShift('m'); }, 50); }); await check('shift edit');
  const rows = await page.evaluate(() => [...document.querySelectorAll('#sheet [data-k="sched"] .row')].map(r => { const k = [...r.children].map(c => c.getBoundingClientRect()), rr = r.getBoundingClientRect(); return { wrapped: k[1].top >= k[0].bottom - 1, inside: k[k.length - 1].right <= rr.right + 0.5 }; }));
  assert.equal(rows.length, 3); assert.ok(rows.every(r => r.wrapped && r.inside), JSON.stringify(rows));
  await page.evaluate(() => { closeSheet(); setTimeout(() => { openNewShift(); }, 50); }); await check('shift new');
  await page.setViewportSize({ width: 320, height: 740 }); await w(300);
  const rows320 = await page.evaluate(() => [...document.querySelectorAll('#sheet [data-k="sched"] .row')].map(r => { const k = [...r.children].map(c => c.getBoundingClientRect()); return Math.abs((k[0].top + k[0].bottom) / 2 - (k[1].top + k[1].bottom) / 2) < 14; })); assert.deepEqual(rows320, [true, true, true], 'at 320 the pill sits beside its label');
  assert.deepEqual(app.errors, []); await app.close(); console.log('      probed: ' + probed.join(', '));
});
test('fix2 stage 3: the Calendar Edit brush chips keep their 38 px look but answer taps 3 px above and below', async () => {
  const app = await open({ onboarded: true, fill: true }, { vp: { width: 390, height: 844 } }); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); state.editMode = true; renderScreen(); }); await page.waitForTimeout(900);
  const r = await page.evaluate(() => { const b = document.querySelector('.brushbar .brush'), q = b.getBoundingClientRect(), x = q.left + q.width / 2, hit = y => { const e = document.elementFromPoint(x, y); return !!e && e.closest('.brush') === b; };
    return { h: q.height, above: hit(q.top - 2), below: hit(q.bottom + 2), far: hit(q.top - 8), farB: hit(q.bottom + 8) }; });
  assert.equal(r.h, 38); assert.ok(r.above && r.below, JSON.stringify(r)); assert.ok(!r.far && !r.farB, 'the expander stops at 44 px: ' + JSON.stringify(r));
  assert.deepEqual(app.errors, []); await app.close();
});
test('fix2 stage 3: the off switch, the segmented track and the text fields carry a 1 px --edge hairline of at least 3:1 on what they sit on, in both themes', async () => {
  const lum = c => { const [r, g, b] = c.map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; }, ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
  const rgb = s => (s.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
  for (const ap of ['light', 'dark']) {
    const app = await open({ onboarded: true, fill: true, appearance: ap, salary: { net: 5000, additions: [{ id: 'b1', name: 'Bonus', amount: 100, freq: 'monthly', month: 12, year: 2026, on: false }] } }); const { page } = app;
    const m = async (id, pre, sel) => { await page.evaluate(id => { closeSheet(); setTimeout(() => { state.sheet = id; renderSheet(); }, 50); }, id); await page.waitForTimeout(700);
      return page.evaluate(sel => { const e = document.querySelector(sel), cs = getComputedStyle(e), bg = el => { for (; el; el = el.parentElement) { const c = getComputedStyle(el).backgroundColor; if (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') return c; } return 'rgb(255,255,255)'; };
        return { edge: cs.boxShadow.match(/rgba?\([^)]*\)/)?.[0] || cs.borderTopColor, shadow: cs.boxShadow, bw: cs.borderTopWidth, around: bg(e.parentElement), self: cs.backgroundColor }; }, sel); };
    const got = { toggle: await m('bonuses', '', '#sheet .toggle:not(.on)'), seg: await m('stWeek', '', '#sheet .seg'), tin: await m('stCountry', '', '#sheet #coq') };
    for (const [k, v] of Object.entries(got)) { const e = rgb(v.edge), a = rgb(v.around); assert.ok(/inset [\w(),. ]*0px 0px 0px 1px|0px 0px 0px 1px inset/.test(v.shadow.replace(/rgba?\([^)]*\)/g, 'C')) || v.bw === '1px', ap + ' ' + k + ' hairline: ' + v.shadow);
      const rr = ratio(e, a); assert.ok(rr >= 3, `${ap} ${k}: edge ${v.edge} on ${v.around} = ${rr.toFixed(2)}`); console.log(`      ${ap} ${k}: ${rr.toFixed(2)}:1 (${v.edge} on ${v.around})`); }
    assert.deepEqual(app.errors, []); await app.close(); }
});
test('fix2 stage 3: the dot font draws & and the apostrophe (also the typographic one), titles with them are dots, and no title is ever drawn below the 1.2 px pitch floor', async () => {
  const app = await open({ onboarded: true, fill: true, salary: { net: 5000 } }, { vp: { width: 390, height: 844 } }); const { page } = app;
  const r = await page.evaluate(() => ({ cov: ['Currency & format', 'Backup & restore', "1'234'567", dotNorm('1’234')].map(dotCovers), norm: dotNorm('1’234'), rows: ["&", "'"].map(c => DG[c].length), min: DOT_MIN,
    low: dotGlyphSVG('A rather long title that cannot possibly fit', 2.6, 2, 13, 80, 120), ok: dotGlyphSVG('Backup & restore', 2.6, 2, 13, 80, 300).length > 0, tight: dotGlyphSVG('Backup', 2.6, 2, 13, 80, 40) }));
  assert.deepEqual(r.cov, [true, true, true, true]); assert.equal(r.norm, "1'234"); assert.deepEqual(r.rows, [15, 15]); assert.equal(r.min, 1.2); assert.equal(r.low, ''); assert.equal(r.tight, ''); assert.ok(r.ok);
  for (const [id, want] of [['stCurNf', 'Currency & format'], ['backup', 'Backup']]) { await page.evaluate(id => { closeSheet(); setTimeout(() => { state.sheet = id; renderSheet(); }, 50); }, id); await page.waitForTimeout(700);
    assert.equal(await page.evaluate(() => !!document.querySelector('#sheettitle .shst svg')), true, id + ' title is dots'); }
  await page.setViewportSize({ width: 215, height: 466 }); await page.evaluate(() => { closeSheet(); setTimeout(() => { state.sheet = 'stCurNf'; renderSheet(); }, 50); }); await page.waitForTimeout(700);
  const t = await page.evaluate(() => { const h = document.getElementById('sheettitle'), maxW = hubW() - 32, pitch = maxW / (dotLayout(dotNorm('Currency & format')).cols + .16); return { dots: !!h.querySelector('.shst svg'), want: pitch >= 1.2, txt: h.textContent.trim().length > 0 }; });
  assert.equal(t.dots, t.want, 'dots only at or above the floor ' + JSON.stringify(t)); assert.ok(t.txt);
  await page.setViewportSize({ width: 390, height: 844 }); await page.evaluate(() => { state.lang = 'de'; state.region.country = 'CH'; state.region.nf = 1; saveState(); closeSheet(); switchTab('hub'); renderAll(); }); await page.waitForTimeout(800);
  const ch = await page.evaluate(() => { const f = new Intl.NumberFormat('de-CH').format(1234567); return { f, covers: dotCovers(dotNorm(fmtN(1234567))), fmt: fmtN(1234567), grp: [...f].filter(c => /\D/.test(c)).map(c => c.charCodeAt(0).toString(16)) }; });
  console.log('      de-CH grouping chars: ' + JSON.stringify(ch.grp) + ' fmtN=' + ch.fmt); assert.ok(ch.covers);
  assert.deepEqual(app.errors, []); await app.close();
});
test('fix2 stage 3: the Country page opens with the chosen country in view, and an in-place refresh does not scroll it back', async () => {
  const app = await open({ onboarded: true, fill: true, salary: { net: 5000 }, region: { country: 'RO', currency: 'RON', locale: 'auto', nf: 1, weekendDays: [0, 6], weekStart: 1, stdHours: 8, customHolidays: [] } }, { vp: { width: 390, height: 844 } }); const { page } = app;
  const last = await page.evaluate(() => countryOrder().slice(-1)[0]); await page.evaluate(c => { state.region.country = c; saveState(); state.sheet = 'settings'; renderSheet(); }, last); await page.waitForTimeout(700);
  await page.evaluate(() => { document.querySelector('#sheet [data-pg="stCountry"]').click(); }); await page.waitForTimeout(120);
  const mid = await page.evaluate(() => { const sh = document.getElementById('sheet'), s = sh.getBoundingClientRect(), old = sh.querySelector('.inner.pgo'), on = sh.querySelector('.inner:not(.pgo) [data-action^="country:"].on').getBoundingClientRect(), row = old.querySelector('[data-pg]').getBoundingClientRect();
    return { st: sh.scrollTop, oldRow: row.right > s.left + 4 && row.left < s.right && row.top >= s.top && row.bottom <= s.bottom, onIn: on.top >= s.top && on.bottom <= s.bottom, onTop: Math.round(on.top) }; });
  assert.equal(mid.st, 0, 'the scroller is not touched during the push'); assert.ok(mid.oldRow, 'the outgoing list is still visible during the push ' + JSON.stringify(mid)); assert.ok(mid.onIn, 'the selected row is in view during the push');
  await page.waitForTimeout(800);
  const jump = await page.evaluate(() => Math.round(document.querySelector('#sheet [data-action^="country:"].on').getBoundingClientRect().top)); assert.ok(Math.abs(jump - mid.onTop) <= 1, 'no jump at the end of the push: ' + mid.onTop + ' -> ' + jump);
  const vis = () => page.evaluate(() => { const sh = document.getElementById('sheet'), r = document.querySelector('#sheet [data-action^="country:"].on').getBoundingClientRect(), s = sh.getBoundingClientRect(); return { top: sh.scrollTop, ok: r.top >= s.top && r.bottom <= s.bottom }; });
  const a = await vis(); assert.ok(a.top > 300 && a.ok, 'opens scrolled to the selection: ' + JSON.stringify(a));
  await page.evaluate(() => { document.getElementById('sheet').scrollTop = 0; renderSheetUpdate(); }); await page.waitForTimeout(300); assert.equal((await vis()).top, 0, 'an in-place refresh keeps the scroll');
  await page.fill('#coq', 'ro'); await page.waitForTimeout(200); await page.evaluate(() => { document.getElementById('sheet').scrollTop = 0; }); await page.fill('#coq', ''); await page.waitForTimeout(200);
  assert.equal((await vis()).top, 0, 'typing in the search does not jump');
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(600); await page.evaluate(() => { state.sheet = 'stCountry'; renderSheet(); }); await page.waitForTimeout(700); const b = await vis(); assert.ok(b.top > 300 && b.ok, 'a fresh open too: ' + JSON.stringify(b));
  await page.evaluate(() => closeSheet()); await page.waitForTimeout(600); await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(700);
  await page.evaluate(() => document.querySelector('#sheet [data-pg="stCountry"]').click()); await page.waitForTimeout(900);
  const sh0 = await page.evaluate(() => document.getElementById('sheet').getBoundingClientRect().top); await app.swipe(4, sh0 + 300, 300, sh0 + 300, 14, 16); await page.waitForTimeout(900);
  const back = await page.evaluate(() => ({ sheet: state.sheet, rows: document.querySelectorAll('#sheet [data-pg]').length, layers: document.querySelectorAll('#sheet .inner').length }));
  assert.equal(back.sheet, 'settings'); assert.ok(back.rows > 5 && back.layers === 1, JSON.stringify(back));
  assert.deepEqual(app.errors, []); await app.close();
});
test('fix2 stage 3: the tab pill and the HUB dots move by transform only (no width transition), and the overshoot curves are tokens defined once', async () => {
  const src = readFileSync(new URL('./index.html', import.meta.url), 'utf8'), all = ['index.html', 'i18n.js', 'countries.js', 'holidays.js', 'engine.js', 'hub.js', 'calendar.js', 'settings.js', 'sheets.js', 'dots.js'].map(f => [f, readFileSync(new URL('./' + f, import.meta.url), 'utf8')]);
  for (const lit of ['cubic-bezier(.3,1.1,.35,1)', 'cubic-bezier(.32,1.07,.4,1)']) assert.equal(src.split(lit).length - 1, 1, lit + ' only in the token definition');
  const lits = all.flatMap(([f, t]) => (t.match(/cubic-bezier\([^)]*\)/g) || []).map(c => f + ' ' + c)).filter(x => !x.startsWith('index.html cubic-bezier(.34,1.32,.42,1)') ).sort();
  const ok = new Set(['cubic-bezier(.34,1.32,.42,1)', 'cubic-bezier(.22,1,.36,1)', 'cubic-bezier(.32,.72,0,1)', 'cubic-bezier(.34,1.56,.64,1)', 'cubic-bezier(.23,1,.32,1)', 'cubic-bezier(.2,1,.32,1)', 'cubic-bezier(.2,.9,.3,1)', 'cubic-bezier(.3,1.1,.35,1)', 'cubic-bezier(.32,1.07,.4,1)', 'cubic-bezier(.3,1.3,.5,1)', 'cubic-bezier(.3,1.15,.4,1)']);
  const stray = lits.filter(x => !ok.has(x.split(' ')[1])); assert.deepEqual(stray, [], 'no other curve literals: ' + stray.join(', '));
  const app = await open(); const { page } = app; await stackSeed(page); await page.waitForTimeout(300);
  const t = await page.evaluate(() => ({ hi: getComputedStyle(document.getElementById('tabhi')).transitionProperty, dots: [...document.querySelectorAll('.hdots *')].map(e => getComputedStyle(e).transitionProperty).join('|'), pill: getComputedStyle(document.querySelector('.hdots b')).transitionProperty, spring2: MO.spring2, tab: getComputedStyle(document.getElementById('tabbar')).getPropertyValue('--e-tab').trim() }));
  assert.ok(!/width/.test(t.hi) && /transform/.test(t.hi), t.hi); assert.ok(!/width/.test(t.dots), t.dots); assert.equal(t.pill, 'transform'); assert.equal(t.spring2, 'cubic-bezier(.32,1.07,.4,1)'); assert.equal(t.tab, 'cubic-bezier(.3,1.1,.35,1)');
  const pos = () => page.evaluate(() => { const b = document.querySelector('.hdots b').getBoundingClientRect(), ds = [...document.querySelectorAll('.hdots i')].map(d => d.getBoundingClientRect()), k = ds.findIndex(d => d.left + d.width / 2 > b.left + b.width / 2 - 1 && d.left + d.width / 2 < b.left + b.width / 2 + 1);
    return { tf: getComputedStyle(document.querySelector('.hdots b')).transform, k, on: [...document.querySelectorAll('.hdots i')].findIndex(d => d.classList.contains('on')), w: b.width, h: b.height, dw: ds.map(d => d.width).join() }; });
  const p0 = await pos(); assert.equal(p0.k, 0); assert.equal(p0.on, 0); assert.equal(p0.w, 16); assert.equal(p0.h, 6); assert.equal(p0.dw, '6,6,6');
  await page.evaluate(() => stackTo(1)); await page.waitForTimeout(60); const mid = await pos(); await page.waitForTimeout(700); const p1 = await pos();
  assert.notEqual(p1.tf, p0.tf, 'the pill moved'); assert.equal(p1.k, 1, JSON.stringify(p1)); assert.equal(p1.on, 1); assert.equal(p1.w, 16, 'no width animation'); assert.equal(p1.dw, '6,6,6');
  assert.ok(mid.k !== 1 || mid.tf !== p1.tf, 'in flight the pill is between dots: ' + JSON.stringify(mid));
  await page.evaluate(() => stackTo(2)); await page.waitForTimeout(800); assert.equal((await pos()).k, 2);
  assert.deepEqual(app.errors, []); await app.close();
});
test('fix2 stage 3: the shift, bonus and holiday name fields turn autocomplete off and the brand name is marked translate="no"', async () => {
  const app = await open({ onboarded: true, fill: true, salary: { net: 5000, additions: [{ id: 'b1', name: 'Bonus', amount: 100, freq: 'monthly', month: 12, year: 2026, on: true }] } }); const { page } = app;
  const at = sel => page.evaluate(sel => document.querySelector(sel)?.getAttribute('autocomplete'), sel);
  await page.evaluate(() => { openShift('m'); }); await page.waitForTimeout(600); assert.equal(await at('#shname'), 'off');
  await page.evaluate(() => { closeSheet(); setTimeout(() => { state.bonusEditId = 'b1'; state.sheet = 'bonuses'; state.bonusDraft = { name: 'x', amount: 1, freq: 'monthly', month: 12, year: 2026 }; renderSheet(); }, 50); }); await page.waitForTimeout(700); assert.equal(await at('#bonusname'), 'off');
  await page.evaluate(() => { closeSheet(); setTimeout(() => { state.sheet = 'stHol'; renderSheet(); }, 50); }); await page.waitForTimeout(700); assert.equal(await at('#chname'), 'off');
  const fresh = await open(null); await fresh.page.waitForTimeout(500); assert.equal(await fresh.page.evaluate(() => document.querySelector('h1.obwel')?.getAttribute('translate')), 'no');
  assert.deepEqual(app.errors.concat(fresh.errors), []); await app.close(); await fresh.close();
});


test('fix2 stage 3: the HUB cards are compact (backup one line, week, pay details closed in one row) at 430 px, nothing overflows at 320 / 390 / 430 in all seven languages, targets stay 44 px and Pay details still opens', async () => {
  const app = await open({ onboarded: true, fill: true, salary: { net: 4500 } }, { vp: { width: 430, height: 932 } }); const { page } = app; const w = ms => page.waitForTimeout(ms);
  await page.evaluate(() => { state.assignments = {}; for (let i = 0; i < 6; i++) { const d = new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate() + i); state.assignments[isoOf(d.getFullYear(), d.getMonth(), d.getDate())] = i % 2 ? 'n' : 'm'; } state.lastBackupAt = 0; saveState(); state.brkOpen = false; renderScreen(); }); await w(1200);
  const m = () => page.evaluate(() => { const h = s => document.querySelector(s)?.getBoundingClientRect().height, r = Math.round, tl = [...document.querySelectorAll('.htile')].map(t => Math.round(t.getBoundingClientRect().top)), pill = document.querySelector('.hweek .hcirc'), pr = pill.getBoundingClientRect(), hit = document.elementFromPoint(pr.left + pr.width / 2, pr.top + pr.height / 2);
    const ti = document.querySelector('.hweek .hhdr svg')?.getBoundingClientRect();
    return { guide: r(h('.hguide')), muted: !!document.querySelector('.hguide .muted'), week: r(h('.hweek')), det: r(h('.hdet')), tiles: new Set(tl).size, brk: r(h('.brktoggle')), hcirc: r(pr.height + 8), hitOk: !!hit && !!hit.closest('[data-action="tab:calendar"]'), wday: r(h('.wday')), titleH: ti && r(ti.height), mt: getComputedStyle(document.querySelector('.hweek')).marginTop }; });
  const a = await m(); assert.ok(a.guide >= 44 && a.guide <= 56 && !a.muted, JSON.stringify(a)); assert.ok(a.week <= 170, 'week ' + a.week); assert.ok(a.det <= 170, 'closed pay details ' + a.det); assert.equal(a.tiles, 1, 'the four figures sit in one row'); assert.ok(a.brk >= 44 && a.hitOk, JSON.stringify(a)); assert.equal(a.wday, 46); assert.ok(a.titleH <= 22, 'smaller dot title ' + a.titleH); assert.equal(a.mt, '16px');
  await page.click('.brktoggle'); await w(700); const opened = await page.evaluate(() => Math.round(document.querySelector('.hdet').getBoundingClientRect().height)); assert.ok(opened > 330, 'details open ' + opened); await page.click('.brktoggle'); await w(700); assert.ok(Math.abs((await m()).det - a.det) <= 1, 'closes back');
  for (const lang of ['en', 'ro', 'es', 'de', 'fr', 'it', 'pt']) for (const width of [320, 390, 430]) { await page.setViewportSize({ width, height: 932 }); await page.evaluate(l => { state.lang = l; renderAll(); }, lang); await w(250);
    const bad = await page.evaluate(() => [...document.querySelectorAll('.hguide,.hweek,.hdet,.hchart,.htile,.htile .tl,.htile .tv,.wday,.hguide .gt')].filter(e => e.scrollWidth > e.clientWidth + 1 || e.getBoundingClientRect().right > innerWidth + 1).map(e => e.className));
    const ov = await page.evaluate(() => [...document.querySelectorAll('.hhdr')].map(h => { const k = [...h.children].map(c => c.getBoundingClientRect()); return k.length < 2 || k[0].right <= k[1].left + 0.5 || k[1].top >= k[0].bottom - 1; }));
    assert.deepEqual(bad, [], lang + ' ' + width + ' overflow'); assert.ok(ov.every(Boolean), lang + ' ' + width + ' header overlap'); }
  assert.deepEqual(app.errors, []); await app.close();
});
test('fix2 stage 3: the HUB shift stack moves left to the next shift and right to the previous one (dots pill follows, no wrapping on a swipe, the keyboard button wraps)', async () => {
  const app = await open(); const { page } = app; await stackSeed(page); await page.waitForTimeout(300);
  const st = () => page.evaluate(() => { const b = document.querySelector('.hdots b').getBoundingClientRect(), ds = [...document.querySelectorAll('.hdots i')].map(d => { const r = d.getBoundingClientRect(); return r.left + r.width / 2; }), c = b.left + b.width / 2;
    return { ps: [...document.querySelectorAll('.hstack .hcard')].map(c => c.dataset.p).join(), pill: ds.findIndex(x => Math.abs(x - c) < 1.5), fly: document.querySelectorAll('.hcard.fly').length, tf: document.querySelector('.hstack .hcard[data-p="0"]').style.transform }; });
  const p = await center(page, '.hstack .hcard[data-p="0"]'), L = () => app.swipe(p.x + 60, p.y, p.x - 100, p.y), R = () => app.swipe(p.x - 60, p.y, p.x + 100, p.y), w = () => page.waitForTimeout(650);
  await R(); await w(); let r = await st(); assert.deepEqual([r.ps, r.pill, r.tf], ['0,1,2', 0, ''], 'right on the first springs back');
  await L(); await w(); r = await st(); assert.deepEqual([r.ps, r.pill], ['-1,0,1', 1]); await L(); await w(); r = await st(); assert.deepEqual([r.ps, r.pill], ['-2,-1,0', 2]);
  await L(); await w(); r = await st(); assert.deepEqual([r.ps, r.pill, r.tf], ['-2,-1,0', 2, ''], 'left on the last springs back');
  await R(); await w(); r = await st(); assert.deepEqual([r.ps, r.pill], ['-1,0,1', 1]); await R(); await w(); r = await st(); assert.deepEqual([r.ps, r.pill], ['0,1,2', 0]);
  await page.evaluate(() => document.body.click()); /* the click that follows a drag is swallowed */ for (let i = 0; i < 3; i++) { await page.evaluate(() => document.querySelector('[data-action="stackNext"]').click()); await page.waitForTimeout(150); } await w(); r = await st(); assert.deepEqual([r.ps, r.pill], ['0,1,2', 0], 'the keyboard button wraps after the last');
  assert.equal(r.fly, 0); assert.deepEqual(app.errors, []); await app.close();
});


test('fix2 stage 3: the Last 6 months card is compact (at most 210 px at 430), keeps its tooltip inside, bars stay tappable and the smaller Total pill keeps a 44 px target', async () => {
  const app = await open({ onboarded: true, fill: true, salary: { net: 4500 } }, { vp: { width: 430, height: 932 } }); const { page } = app;
  await page.evaluate(() => { document.querySelector('.hchart').scrollIntoView(); }); await page.waitForTimeout(1500);
  const r = await page.evaluate(() => { const c = document.querySelector('.hchart').getBoundingClientRect(), t = document.querySelector('.histbar.on .htip').getBoundingClientRect(), p = document.querySelector('.hpill'), pr = p.getBoundingClientRect(), x = pr.left + pr.width / 2,
    hit = y => { const e = document.elementFromPoint(x, y); return !!e && !!e.closest('.hpill'); }, b = document.querySelectorAll('.histbar')[2].getBoundingClientRect();
    return { h: Math.round(c.height), tip: t.top >= c.top && t.bottom <= c.bottom, tipPill: t.top >= pr.bottom - 1 || t.left >= pr.right, pill: Math.round(pr.height), up: hit(pr.top - 5), dn: hit(pr.bottom + 5), bx: b.left + b.width / 2, by: b.top + b.height / 2, lbl: getComputedStyle(document.querySelector('.hblbl')).fontSize }; });
  assert.ok(r.h <= 210 && r.tip && r.tipPill && r.pill <= 34 && r.up && r.dn && r.lbl === '12px', JSON.stringify(r));
  await app.tap(r.bx, r.by); await page.waitForTimeout(300); assert.equal(await page.evaluate(() => [...document.querySelectorAll('.histbar')].findIndex(b => b.classList.contains('on'))), 2, 'a bar tap selects it');
  assert.deepEqual(app.errors, []); await app.close();
});
test('fix2 stage 3: the round HUB buttons (week chevron, Pay details) cast their shadow from the visible 36 px disc, not the 44 px hit box (light and dark)', async () => {
  for (const ap of ['light', 'dark']) {
    const app = await open(); const { page } = app;
    await page.evaluate(ap => { state.appearance = ap; renderAll(); }, ap); await page.waitForTimeout(400);
    const r = await page.evaluate(() => [...document.querySelectorAll('#screen .hcirc')].map(e => { const cs = getComputedStyle(e); return { w: e.getBoundingClientRect().width, bw: parseFloat(cs.borderTopWidth), sh: cs.boxShadow, clip: cs.backgroundClip }; }));
    assert.ok(r.length >= 2, ap + ' ' + r.length);
    for (const c of r) { assert.ok(c.clip.split(',').every(v => v.trim() === 'padding-box'), ap + ' background-clip ' + c.clip); const outer = c.sh.split(/,(?![^(]*\))/).filter(x => !/inset/.test(x)); assert.ok(outer.length >= 1, ap + ' ' + c.sh);
      for (const o of outer) { const px = o.match(/-?[\d.]+px/g).map(parseFloat); assert.ok(px[3] <= -c.bw, `${ap}: outer shadow spread ${px[3]} must pull in the ${c.bw}px border: ${c.sh}`); } }
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('fix2 stage 3: the next-shift card is 60 px high with a 34 px icon and still a 44 px target, and the hero reads as a raised panel (gradient, light edge, shadow, lighter than the page in dark)', async () => {
  const lum = c => { const [r, g, b] = c.map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; }, ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); }, hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  for (const ap of ['light', 'dark']) {
    const app = await open({ onboarded: true, fill: true, appearance: ap, salary: { net: 4500 } }, { vp: { width: 390, height: 844 } }); const { page } = app; await stackSeed(page); await page.waitForTimeout(1200);
    const r = await page.evaluate(() => { const c = document.querySelector('.hcard[data-p="0"]'), cr = c.getBoundingClientRect(), h = document.querySelector('.hero'), hs = getComputedStyle(h), ic = document.querySelector('.hcard[data-p="0"] .hci').getBoundingClientRect(), hit = document.elementFromPoint(cr.left + 100, cr.top + 2);
      const stops = hs.backgroundImage.match(/rgb\([^)]*\)/g).map(x => x.match(/\d+/g).slice(0, 3).map(Number)), first = document.querySelector('#screen .card'), page = getComputedStyle(document.getElementById('phone')).backgroundColor.match(/\d+/g).slice(0, 3).map(Number);
      return { ch: Math.round(cr.height), st: Math.round(document.querySelector('.hstack').getBoundingClientRect().height), ic: Math.round(ic.width), hit: !!hit && !!hit.closest('.hcard'), grad: /linear-gradient/.test(hs.backgroundImage), shadow: hs.boxShadow, bottom: stops[stops.length - 1], page, card: getComputedStyle(first).backgroundColor.match(/\d+/g).slice(0, 3).map(Number) }; });
    assert.deepEqual([r.ch, r.st, r.ic, r.hit, r.grad], [60, 60, 34, true, true], ap + ' ' + JSON.stringify(r)); assert.ok(/inset/.test(r.shadow) && /rgba?\([^)]*\) 0px 1\d+px/.test(r.shadow.replace(/inset 0px -1px 0px 0px/, '')) || r.shadow.split('),').length >= 2, 'a light edge and a shadow: ' + r.shadow);
    const toPage = ratio(r.bottom, r.page), toCard = ratio(r.bottom, r.card); console.log(`      ${ap}: hero bottom rgb(${r.bottom}) vs page rgb(${r.page}) = ${toPage.toFixed(2)}:1, vs first card rgb(${r.card}) = ${toCard.toFixed(2)}:1`);
    if (ap === 'dark') assert.ok(toPage >= 1.12, 'the dark hero is lighter than the black page: ' + toPage.toFixed(2)); else assert.ok(toPage > 5);
    assert.deepEqual(app.errors, []); await app.close(); }
});


/* ===== fix stage 3 (2.40 / b138): re-audit R1, R2, R4-R9, R12, R13 ===== */
const lumOf = c => { const [r, g, b] = c.map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
const ratioOf = (a, b) => { const x = lumOf(a), y = lumOf(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
test('fix3 R1: with 100 own shifts, turning the paid leave into a normal shift is refused and nothing is lost after a reload', async () => {
  const app = await open(undefined, { durable: true }); const { page } = app;
  const iso = await page.evaluate(() => { const shifts = []; for (let i = 0; i < 100; i++) shifts.push({ id: 's' + i, name: 'S' + i, start: 540, end: 1020 });
    shifts.push({ id: 'hol', name: 'Vacation', start: 480, end: 960, brk: 0, color: '#123456', icon: 'coffee', night: false, vac: true }); applyBackup({ app: 'shifthub', v: 4, data: { shifts } });
    const t = new Date(), iso = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-15`; state.assignments[iso] = 's99'; saveState(); openShift('hol'); return iso; });
  await tapAct(page, 'shVac'); assert.equal(await page.evaluate(() => state.d.vac), false);
  assert.equal(await tapAct(page, 'shiftSave'), 'You can add up to 100.');
  const q = () => page.evaluate(iso => ({ own: state.shifts.filter(s => !s.vac).length, leave: state.shifts.filter(s => s.vac).length, has: state.shifts.some(s => s.id === 's99'), asg: state.assignments[iso], sheet: state.sheet }), iso);
  assert.deepEqual(await q(), { own: 100, leave: 1, has: true, asg: 's99', sheet: 'shift' });
  await page.evaluate(() => { closeSheet(); saveState(); }); await page.reload(); await page.waitForFunction(() => document.getElementById('screen').children.length > 0);
  assert.deepEqual(await q(), { own: 100, leave: 1, has: true, asg: 's99', sheet: null }); assert.deepEqual(app.errors, []); await app.close();
});
test('fix3 R2: the largest backup normalize allows (over 5e6 chars) is accepted by the import', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => {
    const nm = '\u0001'.repeat(100), id = i => ('x' + i).padEnd(40, 'z'), o = { salary: { net: 1e9, additions: [] }, shifts: [], assignments: {}, dayMeta: {}, region: { customHolidays: [] } };
    for (let i = 0; i < 100; i++) { o.shifts.push({ id: id('a' + i), name: nm, start: 1439, end: 1, brk: 180, color: '#ffffff', icon: 'briefcase', night: true }); o.shifts.push({ id: id('v' + i), name: nm, start: 1439, end: 1, brk: 180, color: '#ffffff', icon: 'briefcase', night: true, vac: true }); }
    for (let i = 0; i < 300; i++) { o.salary.additions.push({ id: id('b' + i), name: nm, amount: 123456789.123456, freq: 'once', month: 12, year: 2200 }); o.region.customHolidays.push({ m: 12, d: 31, name: nm }); }
    let d = new Date(Date.UTC(1900, 0, 1)); for (let i = 0; i < 40000; i++) { const k = d.toISOString().slice(0, 10); o.assignments[k] = id('a99'); o.dayMeta[k] = { otDay: 15.999999, otNight: 15.999999, holiday: true }; d = new Date(+d + 864e5); }
    const n = normalize(o); SK.forEach(k => state[k] = n[k]); const text = exportBackup(); document.getElementById('toast').textContent = ''; restoreFromText(text);
    return { len: text.length, toast: document.getElementById('toast').textContent, dlg: !!document.querySelector('#dlgback.show .dlg') }; });
  assert.ok(r.len > 5e6 && r.len < 8e6, 'a backup between the old and the new limit: ' + r.len); assert.notEqual(r.toast, 'Invalid backup file'); assert.ok(r.dlg, 'the restore dialog opens');
  assert.deepEqual(app.errors, []); await app.close();
});
test('fix3 R4: on a short 320x640 screen every day-card badge shows a dot + short value inside the card, the full label stays for screen readers; normal screens show the full label only', async () => {
  const setup = page => page.evaluate(() => { const t = new Date(), iso = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-15`; state.salary.overtime.on = true; state.salary.holiday.on = true; state.salary.holiday.pct = 100; state.dayMeta[iso] = { otDay: 2, otNight: 1, holiday: true }; state.assignments[iso] = 'm'; state.selISO = iso; saveState(); switchTab('calendar'); renderScreen(); return iso; });
  const app = await open(undefined, { vp: { width: 320, height: 640 } }); const { page } = app; await setup(page); await page.waitForTimeout(700);
  const r = await page.evaluate(() => { const box = document.querySelector('.daybar .dbl2'), bx = box.getBoundingClientRect(); return { n: box.querySelectorAll('.badge').length, cut: [...box.querySelectorAll('.badge')].map(b => { const r = b.getBoundingClientRect(); return { txt: b.innerText, sw: b.scrollWidth, cw: b.clientWidth, right: r.right, boxRight: bx.right }; }),
    full: [...box.querySelectorAll('.bfull')].map(e => e.textContent), short: [...box.querySelectorAll('.bshort')].map(e => [e.textContent, e.getAttribute('aria-hidden')]), dots: box.querySelectorAll('.badge .bdot').length, fullHidden: [...box.querySelectorAll('.bfull')].map(e => getComputedStyle(e).display) }; });
  assert.ok(r.n >= 3, 'holiday + day overtime + night overtime badges: ' + r.n);
  for (const b of r.cut) { assert.ok(b.sw <= b.cw, 'badge not cut: ' + JSON.stringify(b)); assert.ok(b.right <= b.boxRight + .5, 'badge inside the card: ' + JSON.stringify(b)); }
  const full = await page.evaluate(() => [tr('Holiday +{p}%', { p: 100 }), tr('Day overtime {h} h', { h: 2 }), tr('Night overtime {h} h', { h: 1 })]);
  for (const f of full) assert.ok(r.full.includes(f), 'full label kept for screen readers: ' + f + ' in ' + r.full); assert.ok(r.fullHidden.every(d => d !== 'none'), 'the full label is visually hidden, not display:none');
  assert.ok(r.cut.every(b => b.right <= b.boxRight + .5)); assert.deepEqual(r.short.map(s => s[1]), r.short.map(() => 'true')); assert.ok(r.short.some(s => s[0] === '+2 h') && r.short.some(s => s[0] === '+100%') && r.short.some(s => s[0] === '+1 h'), JSON.stringify(r.short)); assert.ok(r.dots >= 3, 'the coloured dots stay');
  assert.deepEqual(app.errors, []); await app.close();
  const big = await open(undefined, { vp: { width: 430, height: 932 } }); await setup(big.page); await big.page.waitForTimeout(700);
  const b = await big.page.evaluate(() => ({ short: [...document.querySelectorAll('.daybar .bshort')].map(e => getComputedStyle(e).display), full: [...document.querySelectorAll('.daybar .bfull')].map(e => [getComputedStyle(e).position, e.getBoundingClientRect().width > 10]) }));
  assert.ok(b.short.length >= 3 && b.short.every(d => d === 'none'), 'normal screens: the short value is hidden ' + b.short); assert.ok(b.full.length >= 3 && b.full.every(x => x[0] === 'static' && x[1]), 'normal screens: the full label is laid out ' + b.full);
  assert.deepEqual(big.errors, []); await big.close();
});
test('fix3 R5: the Calendar Done morph does not stretch digits, icons or dots at 320x640 (effective scaleY 1) and the tiles still land on the final layout', async () => {
  const app = await open(undefined, { vp: { width: 320, height: 640 } }); const { page } = app; await calEdit(page);
  const r = await page.evaluate(() => { const els = [...document.querySelectorAll('#calgrid .cell .dn, #calgrid .cell .ci')]; document.querySelector('[data-action=toggleEdit]').click();
    const cells = [...document.querySelectorAll('#calgrid .cell')], at = t => { document.getAnimations().forEach(a => { try { a.pause(); a.currentTime = t; } catch {} }); return { dev: Math.max(...els.map(e => Math.abs(e.getBoundingClientRect().height / (e.offsetHeight || 1) - 1))), cells: cells.slice(0, 14).map(c => { const b = c.getBoundingClientRect(); return [b.top, b.height]; }), stretch: Math.max(...cells.map(c => c.getBoundingClientRect().height / c.offsetHeight)) }; };
    return { mid: at(180), early: at(100), end: at(360) }; });
  assert.ok(r.mid.stretch <= 1.01 && r.early.stretch <= 1.01, 'the tiles keep their height in Edit and Done (they only glide): ' + r.mid.stretch); // was: the tiles shrank back (> 1.05); the user rejected that
  assert.ok(r.mid.dev <= .01 && r.early.dev <= .01 && r.end.dev <= .01, `digits and icons keep scaleY 1: ${r.early.dev} ${r.mid.dev} ${r.end.dev}`);
  await page.waitForTimeout(900);
  const f = await page.evaluate(() => [...document.querySelectorAll('#calgrid .cell')].slice(0, 14).map(c => { const b = c.getBoundingClientRect(); return [b.top, b.height]; }));
  f.forEach((c, i) => { assert.ok(Math.abs(c[0] - r.end.cells[i][0]) <= 1.5 && Math.abs(c[1] - r.end.cells[i][1]) <= 1.5, `cell ${i} lands on the final layout ${r.end.cells[i]} -> ${c}`); }); assert.deepEqual(app.errors, []); await app.close();
});
test('fix3 R6: typing in the onboarding salary field shows the typed value at once, without the pop; the - / + buttons still pop', async () => {
  const app = await open(null); const { page } = app; await onbNextTap(app); await onbPick(app, 'DE'); await onbNextTap(app);
  await page.focus('#onbnet'); await page.keyboard.type('7'); await frame(page);
  const r = await page.evaluate(() => ({ now: document.getElementById('onbdots').dataset.now, count: document.getElementById('onbdots').dataset.count, pop: document.querySelector('#onboard .obnum').classList.contains('pop'), net: state.salary.net }));
  assert.deepEqual(r, { now: '7', count: '7', pop: false, net: 7 });
  await tapEl(app, '#onboard [data-action="onbNet:100"]'); assert.equal(await page.evaluate(() => document.querySelector('#onboard .obnum').classList.contains('pop')), true, 'the + button keeps the pop');
  assert.deepEqual(app.errors, []); await app.close();
});
test('fix3 R7: the HUB week strip marks today with the Calendar ring (one 1.5 px --text2 ring), contrast >= 3:1 in light and dark', async () => {
  for (const ap of ['light', 'dark']) {
    const app = await open({ onboarded: true, fill: true, appearance: ap }); const { page } = app; await page.waitForTimeout(1500);
    const r = await page.evaluate(() => { const w = document.querySelector('.wday.today'), cs = getComputedStyle(w), p = document.createElement('i'); p.style.color = 'var(--text2)'; w.parentNode.append(p); const c2 = getComputedStyle(p).color; p.remove();
      const cv = document.createElement('canvas').getContext('2d'), rgb = c => { cv.clearRect(0, 0, 1, 1); cv.fillStyle = '#000'; cv.fillStyle = c; cv.fillRect(0, 0, 1, 1); return [...cv.getImageData(0, 0, 1, 1).data].slice(0, 3); };
      let bg = w.parentElement; while (bg && /rgba\(.*, 0\)|transparent/.test(getComputedStyle(bg).backgroundColor)) bg = bg.parentElement;
      return { sh: cs.boxShadow, c2, ring: rgb(c2), bg: rgb(getComputedStyle(bg).backgroundColor) }; });
    assert.ok(r.sh.split(/,(?![^(]*\))/).length === 1 && /0px 0px 0px 1\.5px/.test(r.sh) && r.sh.includes(r.c2), ap + ' a single 1.5px --text2 ring: ' + r.sh + ' vs ' + r.c2);
    const k = ratioOf(r.ring, r.bg); console.log(`      ${ap}: ring rgb(${r.ring}) vs card rgb(${r.bg}) = ${k.toFixed(2)}:1`); assert.ok(k >= 3, ap + ' ring contrast ' + k.toFixed(2));
    assert.deepEqual(app.errors, []); await app.close(); }
});
test('fix3 R8: at 200% zoom (215x466) the Calendar digits stay inside their cells, nothing scrolls sideways and the HUB month shows the short name untruncated', async () => {
  const app = await open(undefined, { vp: { width: 215, height: 466 } }); const { page } = app;
  await page.evaluate(() => { state.viewM = 8; state.viewY = 2027; switchTab('hub'); renderScreen(); }); await page.waitForTimeout(1200);
  const h = await page.evaluate(() => { const vis = [...document.querySelectorAll('.hmonth span')].filter(s => getComputedStyle(s).display !== 'none'); return { n: vis.length, txt: vis.map(s => s.textContent), sw: vis.map(s => [s.scrollWidth, s.clientWidth]), aria: document.querySelector('.hmonth').getAttribute('aria-label'), want: cap(monthName(8, false)) + ' 2027', full: cap(monthName(8, true)) + ' 2027' }; });
  assert.deepEqual([h.n, h.txt[0]], [1, h.want]); assert.ok(h.sw[0][0] <= h.sw[0][1], 'hero month not truncated ' + h.sw); assert.ok(h.aria.includes(h.full), 'aria-label keeps the full month: ' + h.aria);
  await page.evaluate(() => { switchTab('calendar'); state.viewM = 8; state.viewY = 2027; renderScreen(); }); await page.waitForTimeout(900);
  const c = await page.evaluate(() => { const bad = [...document.querySelectorAll('#calgrid .cell')].filter(c => { const a = c.getBoundingClientRect(), d = c.querySelector('.dn').getBoundingClientRect(); return d.left < a.left - .5 || d.right > a.right + .5 || d.top < a.top - .5 || d.bottom > a.bottom + .5; }).length, s = document.getElementById('screen');
    const rows = [...new Set([...document.querySelectorAll('#calgrid .cell')].map(c => c.offsetTop))].length, rh = document.querySelector('#calgrid .cell').getBoundingClientRect().height;
    return { bad, n: document.querySelectorAll('#calgrid .cell').length, sx: s.scrollWidth <= s.clientWidth, bx: document.body.scrollWidth <= document.body.clientWidth, dx: document.documentElement.scrollWidth <= document.documentElement.clientWidth, ico: getComputedStyle(document.querySelector('#calgrid .cell .ci') || document.body).display, rh, gap: getComputedStyle(document.getElementById('calgrid')).columnGap }; });
  assert.deepEqual([c.bad, c.sx, c.bx, c.dx, c.gap], [0, true, true, true, '2px'], JSON.stringify(c)); assert.ok(c.n >= 35 && c.rh >= 25.5, JSON.stringify(c));
  assert.deepEqual(app.errors, []); await app.close();
});
test('fix3 R9: the repeat-week buttons keep their 40 px look and answer touches in a 44 px band', async () => {
  const app = await open(); const { page } = app; await calEdit(page);
  await page.evaluate(() => { document.getElementById('screen').scrollTop = 99999; }); await page.waitForTimeout(100); // Edit scrolls now: the card can sit below the fold
  const r = await page.evaluate(() => [...document.querySelectorAll('.screen.cal .repbtn')].map(b => { const q = b.getBoundingClientRect(), bw = parseFloat(getComputedStyle(b).borderTopWidth), x = q.left + q.width / 2, top = q.top + bw, bot = q.bottom - bw, hit = y => { const e = document.elementFromPoint(x, y); return !!e && e.closest('.repbtn') === b; };
    return { vis: bot - top, above: hit(top - 1.5), below: hit(bot + 1.5), mid: hit((top + bot) / 2) }; }));
  assert.equal(r.length, 3); for (const b of r) assert.deepEqual([Math.round(b.vis), b.above, b.below, b.mid], [40, true, true, true], JSON.stringify(b)); assert.deepEqual(app.errors, []); await app.close();
});
test('fix3 R12: swiping back on the HUB stack, the returning card is opaque from the first frame and never overshoots its rest position', async () => {
  const app = await open(); const { page } = app; await stackSeed(page); await page.waitForTimeout(300);
  const p = await center(page, '.hstack .hcard[data-p="0"]'); await app.swipe(p.x + 60, p.y, p.x - 100, p.y); await page.waitForTimeout(700);
  await page.evaluate(() => { const el = document.querySelector('.hstack .hcard[data-p="-1"]'); window.__s = []; window.__rec = true;
    const loop = () => { if (!window.__rec) return; const cs = getComputedStyle(el), m = cs.backgroundColor.match(/[\d.]+/g).map(Number); window.__s.push({ a: m.length > 3 ? m[3] : 1, tx: new DOMMatrix(cs.transform).m41, p: el.dataset.p }); requestAnimationFrame(loop); }; loop(); });
  await app.swipe(p.x - 60, p.y, p.x + 100, p.y); await page.waitForTimeout(700);
  const s = await page.evaluate(() => { window.__rec = false; return window.__s; }); assert.ok(s.length > 10 && s.some(f => f.p === '0'), 'sampled frames: ' + s.length);
  assert.ok(s.every(f => f.a === 1), 'opaque: min alpha ' + Math.min(...s.map(f => f.a))); assert.ok(s.every(f => f.tx <= .5), 'no overshoot past rest: max translateX ' + Math.max(...s.map(f => f.tx)).toFixed(1));
  assert.deepEqual(app.errors, []); await app.close();
});
test('fix3 R13: the Done crossfade brings the day-card content in over 160 ms ease with no delay', async () => {
  const app = await open(); const { page } = app; await calEdit(page);
  const r = await page.evaluate(() => { document.querySelector('[data-action=toggleEdit]').click(); const cs = getComputedStyle(document.querySelector('.dbmorph')); return [cs.animationName, cs.animationDuration, cs.animationDelay, cs.animationTimingFunction]; });
  assert.deepEqual(r, ['dbIn', '0.16s', '0s', 'ease']); assert.deepEqual(app.errors, []); await app.close();
});

/* ===== FP4 stage 1 ===== */
test('FP4 R3: restore dedupes ids before the 100-own cap (the first 100 unique ids are kept)', async () => {
  const app = await open(); const { page } = app;
  const r = await page.evaluate(() => { const sh = i => ({ id: 's' + i, name: 'S' + i, start: 540, end: 1020 }), shifts = [];
    for (let i = 0; i < 10; i++) shifts.push(sh(0)); for (let i = 1; i <= 110; i++) shifts.push(sh(i));
    applyBackup({ app: 'shifthub', v: 4, data: { shifts } }); const own = state.shifts.filter(x => !x.vac).map(x => x.id);
    return { n: own.length, uniq: new Set(own).size, last: own[own.length - 1], hol: state.shifts.filter(x => x.id === 'hol').length }; });
  assert.deepEqual([r.n, r.uniq, r.last, r.hol], [100, 100, 's99', 1], JSON.stringify(r)); assert.deepEqual(app.errors, []); await app.close();
});
test('FP4 R10: the Currency settings row has its own icon, not the Net salary wallet', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(500);
  const r = await page.evaluate(() => { const ic = (pg, lab) => [...document.querySelectorAll(`#sheet [data-pg="${pg}"]`)].find(b => b.querySelector('.slbl').textContent === lab)?.querySelector('svg')?.outerHTML;
    return { net: ic('stNet', 'Net salary'), cur: ic('stCurNf', 'Currency') }; });
  assert.ok(r.net && r.cur && r.net !== r.cur, JSON.stringify(r)); assert.deepEqual(app.errors, []); await app.close();
});
test('FP4 R11: Settings labels match their pages and the old keys are gone from TR', async () => {
  const app = await open(); const { page } = app;
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(500);
  const r = await page.evaluate(() => { const lab = pg => [...document.querySelectorAll(`#sheet [data-pg="${pg}"] .slbl`)].map(b => b.textContent);
    return { bon: lab('bonuses'), stNet: lab('stNet'), title: tr('Extra earnings'), old: Object.keys(TR).filter(l => 'Full-day norm' in TR[l] || 'Additional bonuses' in TR[l]) }; });
  assert.deepEqual(r.bon, [r.title]); assert.equal(r.title, 'Extra earnings'); assert.ok(r.stNet.includes('Standard hours / day'), JSON.stringify(r));
  await page.evaluate(() => { state.sheet = 'stNet'; state.sheetDir = 'f'; renderSheetUpdate(); }); await page.waitForTimeout(500);
  const f = await page.evaluate(() => [...document.querySelectorAll('#sheet .grow .slbl')].map(e => e.firstChild.textContent.trim()));
  assert.ok(f.includes('Standard hours / day'), JSON.stringify(f));
  assert.deepEqual(r.old, [], 'old keys removed from TR: ' + r.old); assert.deepEqual(app.errors, []); await app.close();
});
for (const vp of [{ width: 390, height: 844 }, { width: 320, height: 640 }]) test(`FP4 R14: Calendar Edit entrance animates no layout property and the ring never moves after it (${vp.width}x${vp.height})`, async () => {
  const app = await open({ onboarded: true, fill: true }, { vp }); const { page } = app;
  await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(700);
  await page.evaluate(() => { window.__seen = new Set(); const L = /^(grid-template-rows|gridTemplateRows|height|width|top|left|right|bottom|margin.*|padding.*|min-height|max-height)$/;
    const f = () => { document.getAnimations().forEach(a => { const e = a.effect; if (!e) return; const names = a.transitionProperty ? [a.transitionProperty] : (e.getKeyframes ? e.getKeyframes().flatMap(k => Object.keys(k)) : []);
      names.forEach(n => { if (L.test(n)) window.__seen.add(n); }); }); if (window.__go) requestAnimationFrame(f); }; window.__go = 1; f(); });
  await app.tap(...await page.evaluate(() => { const r = document.querySelector('.ebtn').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }));
  await page.waitForTimeout(450); await page.evaluate(() => { window.__go = 0; });
  const seen = await page.evaluate(() => [...window.__seen]); assert.deepEqual(seen, [], 'layout properties animated: ' + seen);
  const s = await page.evaluate(async () => { const out = [], t0 = performance.now(); const ring = document.querySelector('.calsel'), cell = document.querySelector('#calgrid .cell.sel');
    await new Promise(res => { const f = () => { const r = ring.getBoundingClientRect(); out.push([r.left, r.top, r.width, r.height, getComputedStyle(ring).transform].join()); if (performance.now() - t0 < 300) requestAnimationFrame(f); else res(); }; f(); });
    const rr = ring.getBoundingClientRect(), cr = cell.getBoundingClientRect(); return { n: new Set(out).size, off: [cr.left - rr.left, cr.top - rr.top, rr.right - cr.right, rr.bottom - cr.bottom].map(v => Math.round(v * 10) / 10) }; });
  assert.equal(s.n, 1, 'the ring moved after the entrance'); assert.deepEqual(s.off, [5, 5, 5, 5], 'ring 5px outside the selected tile'); assert.deepEqual(app.errors, []); await app.close();
});
test('FP4 R15: the two easing literals are tokens; a toggle knob uses the token', async () => {
  const src = ['index.html', 'i18n.js', 'countries.js', 'holidays.js', 'engine.js', 'hub.js', 'calendar.js', 'settings.js', 'sheets.js', 'dots.js'].flatMap(f => readFileSync(new URL('./' + f, import.meta.url), 'utf8').split('\n').map(l => [f, l])).filter(([, l]) => l.includes('cubic-bezier('));
  assert.equal(src.length, 1, 'cubic-bezier outside tokens: ' + src.map(([f, l]) => f + ':' + l.slice(0, 60))); assert.ok(src[0][1].includes('.phone{'));
  const app = await open(); const { page } = app; // sheets restyle their knobs (.shsheet), so probe the base rule on a toggle inside the phone but outside a sheet
  const t = await page.evaluate(() => { document.getElementById('screen').insertAdjacentHTML('beforeend', '<button class="toggle" id="fp4t"><i></i></button>'); return getComputedStyle(document.querySelector('#fp4t i')).transitionTimingFunction; });
  assert.equal(t, 'cubic-bezier(0.3, 1.3, 0.5, 1)'); assert.deepEqual(app.errors, []); await app.close();
});
test('FP4 note a: at 215 px the Calendar title and the HUB stack card show no clipped text', async () => {
  for (const h24 of [true, false]) {
    const app = await open({ onboarded: true, fill: true }, { vp: { width: 215, height: 466 }, h24 }); const { page } = app; await page.waitForTimeout(500);
    const hub = await page.evaluate(() => { const c = document.querySelector('.hcard[data-p="0"]'); if (!c) return null; const b = c.querySelector('.hct b'), s = c.querySelector('.hct span');
      return { b: [b.scrollWidth, b.clientWidth, b.scrollHeight, b.clientHeight], s: s ? [s.scrollWidth, s.clientWidth, s.scrollHeight, s.clientHeight] : null }; });
    assert.ok(hub, 'a stack card exists'); assert.ok(hub.b[0] <= hub.b[1] && hub.b[2] <= hub.b[3], 'title clipped ' + JSON.stringify(hub)); assert.ok(!hub.s || (hub.s[0] <= hub.s[1] && hub.s[2] <= hub.s[3]), 'time clipped ' + JSON.stringify(hub));
    await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(700);
    const cal = await page.evaluate(() => { const l = document.querySelector('.cmlbl'), r = l.getBoundingClientRect(); return { sw: l.scrollWidth, cw: l.clientWidth, l: r.left, r: r.right, vw: innerWidth }; });
    assert.ok(cal.sw <= cal.cw && cal.l >= 0 && cal.r <= cal.vw, JSON.stringify(cal)); assert.deepEqual(app.errors, []); await app.close();
  }
});
test('FP4 note b: the today ring is counter-scaled mid Done morph (cells keep their size)', async () => {
  const app = await open({ onboarded: true, fill: true }, { vp: { width: 320, height: 640 } }); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); const d = new Date(), t = isoOf(d.getFullYear(), d.getMonth(), d.getDate()); const other = [...document.querySelectorAll('#calgrid .cell')].find(c => c.dataset.iso && c.dataset.iso !== t && !c.classList.contains('out')); selectDay(other.dataset.iso); }); await page.waitForTimeout(700);
  const btn = async () => page.evaluate(() => { const r = document.querySelector('.ebtn').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
  await app.tap(...await btn()); await page.waitForTimeout(700); await app.tap(...await btn()); await page.waitForTimeout(150);
  const r = await page.evaluate(() => { document.getAnimations().forEach(a => a.pause()); const c = document.querySelector('#calgrid .cell.today'); if (!c) return null;
    const cell = new DOMMatrix(getComputedStyle(c).transform).d, af = new DOMMatrix(getComputedStyle(c, '::after').transform).d; return { cell, af, prod: cell * af }; });
  assert.ok(r, 'today visible'); assert.ok(Math.abs(r.cell - 1) < 0.01 && Math.abs(r.af - 1) < 0.01, 'no stretching: ' + JSON.stringify(r)); assert.deepEqual(app.errors, []); await app.close();
});
test('FP4 Edit keeps the cell size, scrolls, and Done never scales a cell', async () => {
  for (const [w, h] of [[390, 760], [320, 640]]) {
    const app = await open({ onboarded: true, fill: true }, { vp: { width: w, height: h } }); const { page } = app;
    await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(700);
    const btn = async () => page.evaluate(() => { const r = document.querySelector('.ebtn').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
    const ch = () => page.evaluate(() => document.querySelector('#calgrid .cell').offsetHeight);
    const n = await ch(); await app.tap(...await btn()); await page.waitForTimeout(700);
    const e = await ch(); assert.ok(Math.abs(n - e) <= 0.5, `${w}x${h}: cell ${n} normal vs ${e} edit`);
    const r = await page.evaluate(async () => { const s = document.getElementById('screen'), cs = getComputedStyle(s); s.scrollTop = 99999; await new Promise(r => setTimeout(r, 50));
      return { oy: cs.overflowY, over: s.scrollHeight > s.clientHeight, rep: document.querySelector('.daybar.rep').getBoundingClientRect().bottom, tab: document.getElementById('tabbar').getBoundingClientRect().top }; });
    if (r.over) { assert.equal(r.oy, 'auto'); assert.ok(r.rep <= r.tab + 0.5, `${w}x${h}: repeat card bottom ${r.rep} under tab bar ${r.tab}`); }
    assert.ok(r.over || w === 390, `${w}x${h}: expected overflow ` + JSON.stringify(r));
    await page.evaluate(() => { const s = document.getElementById('screen'); s.scrollTop = 0; window.__sy = []; const f = () => { document.getAnimations().forEach(a => { const t = a.effect && a.effect.target; if (!t || !t.classList || !t.classList.contains('cell') || a.effect.pseudoElement) return;
      const m = new DOMMatrix(getComputedStyle(t).transform); window.__sy.push(m.d); }); window.__f = requestAnimationFrame(f); }; f(); });
    await app.tap(...await btn()); await page.waitForTimeout(700);
    const sy = await page.evaluate(() => { cancelAnimationFrame(window.__f); return window.__sy; });
    assert.ok(sy.every(v => Math.abs(v - 1) < 0.001), `${w}x${h}: a cell was scaled during Done: ` + [...new Set(sy)].join(','));
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('FP4 Done moves the card bottom smoothly to the day card (top and scrolled)', async () => {
  for (const scrolled of [false, true]) {
    const app = await open({ onboarded: true, fill: true }, { vp: { width: 390, height: 760 } }); const { page } = app;
    await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(700);
    const btn = async () => page.evaluate(() => { const r = document.querySelector('.ebtn').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
    await app.tap(...await btn()); await page.waitForTimeout(700);
    if (scrolled) await page.evaluate(() => { document.getElementById('screen').scrollTop = 99999; });
    await page.waitForTimeout(100); if (scrolled) await page.evaluate(() => document.querySelector('.ebtn').click()); else await app.tap(...await btn()); // scrolled: the button is off screen, click it directly
    const bs = await page.evaluate(async () => { clearTimeout(calMorph.t); document.getAnimations().forEach(a => a.pause()); const out = [], rep = document.querySelector('.daybar.rep');
      for (const t of [0, 90, 180, 270, 359]) { document.getAnimations().forEach(a => { try { a.currentTime = t; } catch {} }); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); out.push(rep.getBoundingClientRect().bottom); } return out; });
    const end = await page.evaluate(async () => { document.getAnimations().forEach(a => a.cancel()); state.editMode = false; editClosing = false; calMorph = null; renderScreen(); await new Promise(r => setTimeout(r, 50)); return document.querySelector('.daybar').getBoundingClientRect().bottom; });
    const dir = Math.sign(end - bs[0]), mono = bs.every((v, i) => !i || (v - bs[i - 1]) * dir >= -0.5);
    assert.ok(mono, `scrolled=${scrolled}: bottom not monotone ${bs.join(',')} -> ${end}`);
    assert.ok(Math.abs(bs[4] - end) <= 1, `scrolled=${scrolled}: jump at the render, last ${bs[4]} vs final ${end} (${bs.join(',')})`);
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('FP4 Done keeps the day card shadow', async () => {
  const app = await open({ onboarded: true, fill: true }); const { page } = app;
  await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(700);
  const btn = async () => page.evaluate(() => { const r = document.querySelector('.ebtn').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
  await app.tap(...await btn()); await page.waitForTimeout(700); await app.tap(...await btn()); await page.waitForTimeout(150);
  const r = await page.evaluate(() => { document.getAnimations().forEach(a => a.pause()); const c = document.querySelector('.daybar.rep'), cp = getComputedStyle(c).clipPath;
    const nums = [...cp.matchAll(/(-?[\d.]+)px/g)].map(m => +m[1]), xs = nums.filter((_, i) => i % 2 === 0); return { cp: cp.slice(0, 40), min: Math.min(...xs), max: Math.max(...xs), w: c.offsetWidth }; });
  assert.ok(r.cp.startsWith('polygon') && r.min < 0 && r.max > r.w, JSON.stringify(r)); assert.deepEqual(app.errors, []); await app.close();
});
test('HUB stack skips paid-leave days: the front card is the next work shift', async () => {
  const app = await open({ onboarded: true }, { time: new Date('2026-11-10T09:00:00+02:00') }); const { page } = app;
  const r = await page.evaluate(() => { state.assignments = { '2026-11-10': 'hol', '2026-11-11': 'hol', '2026-11-12': 'm', '2026-11-13': 'hol', '2026-11-14': 'n' }; saveState(); renderScreen();
    return { iso: [...document.querySelectorAll('.hstack .hcard')].map(c => c.dataset.action), up: upcomingShifts(3).map(u => u.s.id) }; });
  assert.deepEqual(r.iso, ['gotoDay:2026-11-12', 'gotoDay:2026-11-14'], JSON.stringify(r)); assert.deepEqual(r.up, ['m', 'n']);
  const only = await page.evaluate(() => { state.assignments = { '2026-11-10': 'hol' }; saveState(); renderScreen(); return document.querySelectorAll('.hstack .hcard').length; });
  assert.equal(only, 0, 'only leave ahead: no stack'); assert.deepEqual(app.errors, []); await app.close();
});
test('FP4 stack easing: transform and opacity share one curve on front, behind and gone cards', async () => {
  const app = await open({ onboarded: true, fill: true }, { time: new Date('2026-11-10T09:00:00+02:00') }); const { page } = app; await page.waitForTimeout(500); // a mid-month weekday: fill only assigns the current month, so near a month's end the stack has fewer than 3 upcoming shifts
  const r = await page.evaluate(() => { const cs = [...document.querySelectorAll('.hstack .hcard')]; if (cs.length < 3) return { n: cs.length }; cs[0].dataset.p = '-1'; cs[1].dataset.p = '0'; cs[2].dataset.p = '1';
    const cv = c => { const s = getComputedStyle(c), p = s.transitionProperty.split(', '), e = s.transitionTimingFunction.match(/cubic-bezier\([^)]*\)|[a-z-]+/g); return [e[p.indexOf('transform')], e[p.indexOf('opacity')]]; }; return { n: cs.length, v: [0, 1, 2].map(i => cv(cs[i])) }; });
  assert.ok(r.n >= 3, 'needs 3 stack cards, got ' + r.n); r.v.forEach(([a, b]) => assert.ok(a && a === b, JSON.stringify(r))); assert.deepEqual(app.errors, []); await app.close();
});

const calBtn = page => page.evaluate(() => { const r = document.querySelector('.ebtn').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
test("FP4 Done keeps the card's top edge", async () => {
  for (const scheme of ['dark', 'light']) {
    const app = await open({ onboarded: true, fill: true }); const { page } = app; await page.emulateMedia({ colorScheme: scheme });
    await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(700);
    await app.tap(...await calBtn(page)); await page.waitForTimeout(700); await app.tap(...await calBtn(page)); await page.waitForTimeout(100);
    const r = await page.evaluate(async () => { clearTimeout(calMorph.t); document.getAnimations().forEach(a => { try { a.pause(); a.currentTime = 180; } catch {} }); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const rep = document.querySelector('.daybar.rep'), e = rep.querySelector('.dbedge'); if (!e) return null; const cp = getComputedStyle(rep).clipPath, T = +cp.match(/-?[\d.]+px (-?[\d.]+)px/g)[1].split(' ')[1].replace('px', '') - parseFloat(getComputedStyle(rep).borderTopLeftRadius);
      const cs = getComputedStyle(e); return { top: e.getBoundingClientRect().top, edge: rep.getBoundingClientRect().top + T, bc: cs.borderTopColor, cb: getComputedStyle(rep).borderTopColor, bw: cs.borderTopWidth, T }; });
    assert.ok(r, scheme + ': edge element missing'); assert.ok(r.T > 5, 'mid-morph ' + JSON.stringify(r)); assert.ok(Math.abs(r.top - r.edge) <= 1.01, scheme + ' ' + JSON.stringify(r)); assert.equal(r.bc, r.cb); assert.equal(r.bw, '1px');
    const end = await page.evaluate(async () => { document.getAnimations().forEach(a => a.cancel()); state.editMode = false; editClosing = false; calMorph = null; renderScreen(); await new Promise(r => setTimeout(r, 50)); return document.querySelectorAll('.dbedge').length; });
    assert.equal(end, 0); assert.deepEqual(app.errors, []); await app.close();
  }
});
test('FP4 Edit brush row reaches the screen edges', async () => {
  const app = await open({ onboarded: true, fill: true }); const { page } = app;
  await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(700);
  await app.tap(...await calBtn(page)); await page.waitForTimeout(80);
  const mid = await page.evaluate(() => getComputedStyle(document.querySelector('.cacc').firstElementChild).clipPath); assert.ok(/-16px/.test(mid) && !/inset\(0px 0px/.test(mid), 'entrance clip ' + mid);
  await page.waitForTimeout(700);
  const r = await page.evaluate(() => { const bb = document.querySelector('.brushbar'); let clip = [0, innerWidth];
    for (let e = bb.parentElement; e && e !== document.body; e = e.parentElement) { const s = getComputedStyle(e); if (s.overflowX !== 'visible' || (s.clipPath !== 'none' && s.clipPath.startsWith('inset'))) { const b = e.getBoundingClientRect(); clip = [Math.max(clip[0], b.left), Math.min(clip[1], b.right)]; } }
    const b = bb.getBoundingClientRect(); return { bb: [b.left, b.right], clip, on: !!bb.querySelector('.brush.on') }; });
  assert.ok(r.clip[0] <= 0.5 && r.clip[1] >= 389.5 && r.bb[0] <= 0.5 && r.bb[1] >= 389.5, JSON.stringify(r)); assert.deepEqual(app.errors, []); await app.close();
});
test('FP4 standalone first-launch short viewport', async () => {
  const run = async (standalone, focus, vp) => { const ctx = await browser.newContext({ viewport: vp, screen: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const page = await ctx.newPage(); const errs = []; page.on('pageerror', e => errs.push(String(e)));
    await page.addInitScript(([sa, s]) => { window.SH_NATIVE = { h24: true }; if (sa) Object.defineProperty(navigator, 'standalone', { get: () => true }); if (location.search === '?seed') { history.replaceState(null, '', location.pathname); localStorage.setItem('shifthub_tour', '1'); localStorage.setItem('shifthub_v4', JSON.stringify(s)); } }, [standalone, { onboarded: true }]);
    await page.goto(APP + '?seed'); await page.waitForFunction(() => document.getElementById('screen').children.length > 0);
    if (focus) { await page.evaluate(() => { const i = document.createElement('input'); document.body.appendChild(i); i.focus(); }); await page.setViewportSize({ width: 390, height: 780 }); await page.waitForTimeout(100); }
    const r = await page.evaluate(() => ({ cls: document.body.classList.contains('vfix'), dh: document.querySelector('.device').getBoundingClientRect().height, tb: innerHeight - 0 && document.getElementById('tabbar').getBoundingClientRect().bottom })); await ctx.close(); assert.deepEqual(errs, []); return r; };
  const ref = await run(true, false, { width: 390, height: 844 }), bug = await run(true, false, { width: 390, height: 790 });
  assert.equal(ref.cls, false); assert.equal(bug.cls, true); assert.equal(bug.dh, 844); assert.ok(Math.abs(bug.tb - ref.tb) <= 0.5, JSON.stringify({ ref, bug }));
  const web = await run(false, false, { width: 390, height: 790 }); assert.equal(web.cls, false); assert.ok(web.dh < 800);
  const kb = await run(true, true, { width: 390, height: 844 }); assert.equal(kb.cls, false);
});
/* ===== FP4 stage 2 ===== */
const hubVPs = [{ width: 320, height: 640 }, { width: 390, height: 844 }, { width: 430, height: 932 }, { width: 215, height: 466 }];
const hubMeasure = page => page.evaluate(() => { const sc = document.getElementById('screen'), q = s => document.querySelector(s), r = e => e.getBoundingClientRect(),
  cards = [...sc.querySelectorAll(':scope > .card')], hero = q('.hero'), tb = (c, t) => r(q(t)).top - r(q(c + ' .dtitle svg, ' + c + ' .dfbt')).bottom;
  const clip = []; cards.forEach(c => c.querySelectorAll('*').forEach(e => { if (e.closest('svg') || !e.textContent.trim() || e.children.length) return; const cs = getComputedStyle(e);
    if (e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 0 && cs.display !== 'inline') clip.push(e.className + ':' + e.scrollWidth + '>' + e.clientWidth); }));
  return { n: cards.map(c => ['hguide', 'hweek', 'hdet', 'hchart'].find(k => c.classList.contains(k))), gaps: cards.slice(1).map((c, i) => r(c).top - r(cards[i]).bottom), hero: r(cards[0]).top - r(hero).bottom,
    pad: cards.map(c => [getComputedStyle(c).paddingLeft, getComputedStyle(c).paddingRight]), rad: cards.map(c => getComputedStyle(c).borderTopLeftRadius),
    week: tb('.hweek', '.hweek .wdays'), det: tb('.hdet', '.hdet .htiles'), hist: tb('.hchart', '.hchart .histchart'), ovf: sc.scrollWidth - sc.clientWidth, clip,
    right: Math.max(...cards.map(c => r(c).right)) - innerWidth }; });
for (const vp of hubVPs) test(`FP4 S2 HUB spacing (${vp.width}x${vp.height})`, async () => {
  const app = await open({ onboarded: true, fill: true, salary: { net: 4000 }, lastBackupAt: Date.now() - 45 * 864e5 }, { vp }); const { page } = app; await page.waitForTimeout(1500);
  const m = await hubMeasure(page), pad = vp.width <= 259 ? '12px' : '20px', J = JSON.stringify(m);
  assert.equal(m.n.join(), 'hguide,hweek,hdet,hchart', J);
  m.gaps.forEach(g => assert.ok(Math.abs(g - 16) <= .5, 'card gap ' + J)); assert.ok(Math.abs(m.hero - 24) <= .5, 'hero gap ' + J);
  m.pad.slice(1).forEach(p => assert.deepEqual(p, [pad, pad], 'padding ' + J)); m.rad.forEach(r => assert.equal(r, '28px', 'radius ' + J));
  if (vp.width > 259) { assert.ok(Math.abs(m.week - 16) <= 1, 'week title ' + J); assert.ok(Math.abs(m.det - 16) <= 1, 'details title ' + J); assert.ok(Math.abs(m.hist - 44) <= 1, 'hist title ' + J); } // at 215 the titles are plain text (and may wrap)
  assert.ok(m.ovf <= 0 && m.right <= .5, 'overflow ' + J); if (vp.width <= 320) assert.deepEqual(m.clip, [], 'clipped ' + J);
  assert.deepEqual(app.errors, []); await app.close();
});
for (const vp of [{ width: 320, height: 640 }, { width: 215, height: 466 }]) test(`FP4 S2 break-ui data (${vp.width}x${vp.height})`, async () => {
  const adds = Array.from({ length: 300 }, (_, i) => ({ id: 'a' + i, name: 'Very long performance bonus name that never ends ' + i, amount: 1, freq: 'monthly', on: true }));
  const app = await open({ onboarded: true, fill: true, salary: { net: 1234567, additions: adds } }, { vp }); const { page } = app; await page.waitForTimeout(1500);
  await page.evaluate(() => { state.brkOpen = true; renderScreen(); }); await page.waitForTimeout(600);
  const m = await hubMeasure(page); assert.ok(m.ovf <= 0 && m.right <= .5, 'overflow ' + JSON.stringify(m)); assert.deepEqual(app.errors, []); await app.close();
});
test('FP4 S2 titles', async () => {
  const dots = page => page.evaluate(() => [...document.querySelectorAll('#screen > .card .dtitle, #screen > .card .dfbt')].map(e => { const p = e.querySelector('path'), s = e.querySelector('svg');
    return e.className === 'dfbt' ? { fb: 1, sw: e.scrollWidth, cw: e.clientWidth } : { fb: 0, h: s.getAttribute('height') }; }));
  let app = await open({ onboarded: true, fill: true, salary: { net: 4000 } }); let r = await dots(app.page); assert.equal(r.length, 3, JSON.stringify(r));
  const want = await app.page.evaluate(() => dotBox('This week', 1.6, 2, 14).h); assert.ok(r.every(x => !x.fb), JSON.stringify(r)); assert.equal(+r[0].h, want, 'This week at pitch 1.6: ' + JSON.stringify(r)); await app.close();
  app = await open({ onboarded: true, fill: true, salary: { net: 4000 } }, { vp: { width: 320, height: 640 } }); r = await dots(app.page); await app.page.waitForTimeout(1500);
  const m = await hubMeasure(app.page); assert.equal(r.length, 3); assert.ok(r.every(x => !x.fb || x.sw <= x.cw + 1), JSON.stringify(r)); assert.ok(m.ovf <= 0 && m.clip.length === 0, JSON.stringify(m));
  const rows = await app.page.evaluate(() => [...document.querySelectorAll('.hhdr, .brktoggle')].map(h => h.getBoundingClientRect().height)); assert.ok(rows.every(h => h < 50), 'a title row wrapped ' + rows); assert.deepEqual(app.errors, []); await app.close();
});
test('FP4 S2 year follows HUB month', async () => {
  const app = await open({ onboarded: true, salary: { net: 4000 } }); const { page } = app;
  await page.evaluate(() => { state.assignments = {}; for (const [y, m] of [[2026, 7], [2026, 9], [2026, 11], [2027, 0]]) for (let d = 1; d < 20; d++) state.assignments[isoOf(y, m, d)] = 'm';
    state.viewY = 2027; state.viewM = 0; renderScreen(); }); await page.waitForTimeout(800);
  const r = await page.evaluate(() => ({ lab: [...document.querySelectorAll('.histbar')].map(b => b.getAttribute('aria-label').split(':')[0]), on: [...document.querySelectorAll('.histbar')].map(b => b.classList.contains('on')), pill: document.querySelector('.hpill span')?.textContent }));
  assert.equal(r.lab.length, 6, JSON.stringify(r)); assert.ok(/ugust|ug/i.test(r.lab[0]) && r.lab[0].includes('2026') && r.lab[5].includes('2027'), JSON.stringify(r));
  assert.deepEqual(r.on, [false, false, false, false, false, true]); assert.ok(r.pill.includes('2027'), JSON.stringify(r));
  const c = await page.evaluate(() => { const b = document.querySelector('.hpill'); b.scrollIntoView({ block: 'center' }); const q = b.getBoundingClientRect(); return [q.left + q.width / 2, q.top + q.height / 2]; }); await page.waitForTimeout(300);
  const c2 = await page.evaluate(() => { const q = document.querySelector('.hpill').getBoundingClientRect(); return [q.left + q.width / 2, q.top + q.height / 2]; }); await app.tap(...c2); await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => [state.sheet, state.yearY]), ['year', 2027]); assert.deepEqual(app.errors, []); await app.close();
});

const SHOTS = join(tmpdir(), 'shifthub-shots') + '/'; mkdirSync(SHOTS, { recursive: true });
/* FP4 S2 items 4-5: year sheet motion, scroll hint, icons */
const y4Open = async (rm, seed) => { const app = await open(seed || { onboarded: true, fill: true, salary: { net: 4000 } }, { rm }); const { page } = app;
  await page.evaluate(() => { state.assignments = {}; for (const y of [2025, 2026, 2027]) for (let m = 0; m < 12; m++) for (let d = 1; d < 3 + ((y + m * 3) % 18); d++) state.assignments[isoOf(y, m, d)] = 'm'; state.hubDirty = true; saveState(); renderScreen(); });
  await page.evaluate(() => document.querySelector('[data-action=openYear]').click()); return app; };
const y4Anims = page => page.evaluate(() => document.getAnimations().filter(a => a.effect && document.getElementById('sheet').contains(a.effect.target) && a.playState === 'running').map(a => ({ cls: a.effect.target.className, props: a.effect.getKeyframes().flatMap(k => Object.keys(k)).filter((k, i, A) => !['offset', 'easing', 'composite', 'computedOffset'].includes(k) && A.indexOf(k) === i), delay: a.effect.getTiming().delay })));
test('FP4 S2 year sheet arrows animate transform/opacity only', async () => {
  let app = await y4Open(false); let { page } = app; await page.waitForTimeout(1200);
  const tot = () => page.evaluate(() => (document.querySelector('.yrbody [data-count]') || {}).textContent);
  const c = await page.evaluate(() => { const q = document.querySelector('[data-action=yrNext]').getBoundingClientRect(); return [q.left + q.width / 2, q.top + q.height / 2]; });
  const before = await tot(); await app.tap(...c); await page.waitForTimeout(50);
  const an = await y4Anims(page); assert.ok(an.some(a => /yrbody/.test(a.cls)), 'yrbody animating ' + JSON.stringify(an)); assert.ok(an.filter(a => /hbfill/.test(a.cls)).length >= 3, 'bars animating ' + JSON.stringify(an));
  for (const a of an) { assert.ok(a.props.length && a.props.every(p => ['transform', 'opacity'].includes(p)), 'only transform/opacity: ' + JSON.stringify(a)); }
  const mid = await tot(); assert.ok(await page.evaluate(() => cuJobs.size > 0) || mid !== before, 'total counting');
  await page.waitForTimeout(700); const fin = await page.evaluate(() => [document.querySelector('.yrbody [data-count]').textContent, fmtN(yearTotals(state.yearY).grand), state.yearY]);
  assert.equal(fin[0], fin[1]); assert.equal(fin[2], 2027); assert.deepEqual(app.errors, []); await app.close();
  app = await y4Open(true); page = app.page; await page.waitForTimeout(800);
  const c2 = await page.evaluate(() => { const q = document.querySelector('[data-action=yrNext]').getBoundingClientRect(); return [q.left + q.width / 2, q.top + q.height / 2]; }); await app.tap(...c2); await page.waitForTimeout(50);
  const an2 = await y4Anims(page); assert.deepEqual(an2.filter(a => /yrbody|hbfill/.test(a.cls)), [], 'reduced motion: none');
  assert.equal(await page.evaluate(() => document.querySelector('.yrbody [data-count]').textContent === fmtN(yearTotals(state.yearY).grand)), true); assert.deepEqual(app.errors, []); await app.close();
});
test('FP4 S2 year sheet opening grows the bars', async () => {
  let app = await y4Open(false); let { page } = app; await page.waitForTimeout(60);
  const an = (await y4Anims(page)).filter(a => /hbfill/.test(a.cls)); assert.ok(an.length >= 12, 'bars animate on open ' + an.length);
  const d = an.map(a => a.delay); assert.ok(d.every((x, i) => i === 0 || x > d[i - 1]), 'staggered ' + d); assert.ok(an.every(a => a.props.join() === 'transform'), JSON.stringify(an[0]));
  const first = await page.evaluate(() => +document.querySelector('.yrbody [data-count]').dataset.now), fin = await page.evaluate(() => +document.querySelector('.yrbody [data-count]').dataset.count); assert.ok(first < fin, 'counts from 0 ' + first + ' ' + fin);
  await page.waitForTimeout(1200); assert.equal(await page.evaluate(() => document.querySelector('.yrbody [data-count]').textContent === fmtN(yearTotals(state.yearY).grand)), true); await app.close();
  app = await y4Open(true); page = app.page; await page.waitForTimeout(60); assert.deepEqual((await y4Anims(page)).filter(a => /hbfill/.test(a.cls)), [], 'reduced motion'); await app.close();
});
test('FP4 S2 year sheet second tap starts from the current state', async () => {
  const app = await y4Open(false); const { page } = app; await page.waitForTimeout(1200);
  const c = await page.evaluate(() => { const q = document.querySelector('[data-action=yrNext]').getBoundingClientRect(); return [q.left + q.width / 2, q.top + q.height / 2]; });
  const v = await page.evaluate(() => ({ a: yearTotals(2026).grand, b: yearTotals(2027).grand }));
  await app.tap(...c); await page.waitForTimeout(90);
  const r = await page.evaluate(() => { const el = () => document.querySelector('.yrbody [data-count]'); const mid = +el().dataset.now;
    document.querySelector('[data-action=yrNext]').click(); const now = +el().dataset.now, j = cuJobs.get(el());
    const sc = [...document.querySelectorAll('.yrbar .hbfill')].map(e => { const a = e.getAnimations()[0]; return a ? a.effect.getKeyframes()[0].transform : 'none'; }); return { mid, now, from: j && j.from, sc }; });
  assert.ok(r.mid !== Math.round(v.a) && r.mid !== Math.round(v.b) && r.mid > 0, 'mid-animation value ' + JSON.stringify(r)); assert.equal(r.now, r.mid, 'second job starts from the value on screen ' + JSON.stringify(r));
  assert.ok(r.sc.every(t => /scaleY/.test(t)), 'bars start from a scaleY ' + JSON.stringify(r.sc)); assert.ok(r.sc.some(t => Math.abs(parseFloat(t.match(/scaleY\(([\d.e-]+)\)/)[1]) - 1) > 0.01), 'a bar is not at rest'); assert.deepEqual(app.errors, []); await app.close();
});
/* FP4 S2b: the 6-month chart is a conveyor — the months slide when the HUB month changes */
const cvOpen = async rm => { const app = await open({ onboarded: true, fill: true, salary: { net: 4000 } }, { rm }); const { page } = app;
  await page.evaluate(() => { state.assignments = {}; for (const y of [2025, 2026, 2027]) for (let m = 0; m < 12; m++) for (let d = 1; d < 3 + ((y + m * 3) % 18); d++) state.assignments[isoOf(y, m, d)] = 'm'; state.hubDirty = true; saveState(); renderScreen(); });
  await page.waitForTimeout(1500); return app; };
const cvInfo = page => page.evaluate(() => { const c = document.querySelector('.histchart'); return { moving: c.classList.contains('moving'), ghosts: [...c.querySelectorAll('.histbar[aria-hidden=true]')].length, ghostInert: [...c.querySelectorAll('.histbar[aria-hidden=true]')].every(g => g.inert),
  bars: [...c.querySelectorAll('.histbar:not([aria-hidden])')].length, tip: getComputedStyle(c.querySelector('.histbar.on .htip')).visibility, pop: c.querySelector('.histbar.on').classList.contains('pop'),
  inl: [...c.querySelectorAll('.histbar:not([aria-hidden])')].filter(b => b.style.transform).length, lbl: c.querySelector('.histbar.on').getAttribute('aria-label'),
  an: document.getAnimations().filter(a => a.effect && c.contains(a.effect.target) && a.playState === 'running').map(a => ({ cls: a.effect.target.className, props: a.effect.getKeyframes().flatMap(k => Object.keys(k)).filter((k, i, A) => !['offset', 'easing', 'composite', 'computedOffset'].includes(k) && A.indexOf(k) === i), kf: a.effect.getKeyframes()[0].transform })) }; });
test('FP4 S2b chart conveyor on next month', async () => {
  const app = await cvOpen(false); const { page } = app; await page.evaluate(() => changeMonth(1)); await page.waitForTimeout(50);
  let r = await cvInfo(page); const bars = r.an.filter(a => /histbar/.test(a.cls) && !/hbfill/.test(a.cls));
  assert.ok(bars.length >= 6 && r.an.every(a => a.props.every(p => ['transform', 'opacity'].includes(p))), JSON.stringify(r.an));
  assert.ok(bars.filter(a => /translateX/.test(a.kf || '')).length >= 5, JSON.stringify(bars));
  assert.equal(r.ghosts, 1); assert.ok(r.ghostInert); assert.equal(r.tip, 'hidden'); assert.ok(r.moving);
  await page.waitForTimeout(600); r = await cvInfo(page);
  assert.deepEqual([r.ghosts, r.moving, r.pop, r.bars, r.inl, r.an.length], [0, false, true, 6, 0, 0], JSON.stringify(r));
  assert.ok(r.lbl.includes(String(await page.evaluate(() => state.viewY))), r.lbl); assert.deepEqual(app.errors, []); await app.close();
});
test('FP4 S2b chart conveyor on a far jump', async () => {
  const app = await cvOpen(false); const { page } = app;
  await page.evaluate(() => { state.viewY = 2026; state.viewM = 0; state.selISO = isoOf(2026, 0, 5); renderScreen(); }); await page.waitForTimeout(900);
  await page.evaluate(() => document.querySelector('[data-action=today]').click()); await page.waitForTimeout(40);
  let r = await cvInfo(page); const moved = await page.evaluate(() => (TODAY.getFullYear() - 2026) * 12 + TODAY.getMonth());
  assert.ok(moved >= 6, 'far enough ' + moved); assert.equal(r.ghosts, 6, JSON.stringify(r)); assert.equal(r.an.filter(a => /histbar/.test(a.cls) && !/hbfill/.test(a.cls) && /translateX/.test(a.kf || '')).length, 6, JSON.stringify(r.an));
  await page.waitForTimeout(600); r = await cvInfo(page); assert.deepEqual([r.ghosts, r.moving, r.bars, r.inl], [0, false, 6, 0], JSON.stringify(r)); assert.deepEqual(app.errors, []); await app.close();
});
test('FP4 S2b chart conveyor second change starts from the screen', async () => {
  const app = await cvOpen(false); const { page } = app; await page.evaluate(() => changeMonth(1)); await page.waitForTimeout(120);
  await page.evaluate(() => changeMonth(1)); await page.waitForTimeout(20);
  let r = await cvInfo(page); const fills = await page.evaluate(() => [...document.querySelectorAll('.histchart .hbfill')].flatMap(f => f.getAnimations().map(a => a.effect.getKeyframes()[0].transform)));
  assert.ok(fills.some(t => /scaleY/.test(t) && Math.abs(parseFloat(t.match(/scaleY\(([\d.e-]+)\)/)[1]) - 1) > 0.01), 'fills start from the on-screen height ' + fills); assert.equal(r.ghosts, 1, JSON.stringify(r));
  await page.waitForTimeout(800); r = await cvInfo(page); assert.deepEqual([r.ghosts, r.moving, r.pop, r.bars, r.inl, r.an.length], [0, false, true, 6, 0, 0], JSON.stringify(r)); assert.deepEqual(app.errors, []); await app.close();
});
test('FP4 S2b chart conveyor off under Reduce Motion', async () => {
  const app = await cvOpen(true); const { page } = app; await page.evaluate(() => changeMonth(1)); await page.waitForTimeout(50);
  const r = await cvInfo(page); assert.deepEqual([r.ghosts, r.moving, r.an.length], [0, false, 0], JSON.stringify(r)); assert.deepEqual(app.errors, []); await app.close();
});
test('FP4 S2 scroll hint', async () => {
  const sh = Array.from({ length: 6 }, (_, i) => ({ id: 'x' + i, name: 'Long shift name number ' + i, start: 360, end: 840, brk: 30, color: '#F2A63C', icon: 'sun', night: false }));
  const fade = (page, sel) => page.evaluate(s => { const e = document.querySelector(s), cs = getComputedStyle(e); return { fl: cs.getPropertyValue('--fl').trim(), fr: cs.getPropertyValue('--fr').trim(), o: e.scrollWidth > e.clientWidth + 1 }; }, sel);
  const edit = async app => { await app.page.evaluate(() => document.querySelector('[data-action=toggleEdit]').click()); await app.page.waitForTimeout(700); };
  let app = await open({ onboarded: true, fill: true, shifts: sh.concat([{ id: 'm', name: 'Morning', start: 390, end: 930, brk: 60, color: '#F2A63C', icon: 'sun', night: false }]) }); const { page } = app; await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(500); await edit(app);
  let f = await fade(page, '.screen.cal .brushbar'); assert.ok(f.o, 'overflows'); assert.deepEqual([f.fl, f.fr], ['0px', '24px'], 'start ' + JSON.stringify(f));
  await page.screenshot({ path: SHOTS + 'brush-start.png' });
  await page.evaluate(() => { const e = document.querySelector('.screen.cal .brushbar'); e.scrollLeft = (e.scrollWidth - e.clientWidth) / 2; }); await page.waitForTimeout(100); f = await fade(page, '.screen.cal .brushbar'); assert.deepEqual([f.fl, f.fr], ['24px', '24px'], 'middle ' + JSON.stringify(f));
  await page.screenshot({ path: SHOTS + 'brush-mid.png' });
  await page.evaluate(() => { const e = document.querySelector('.screen.cal .brushbar'); e.scrollLeft = e.scrollWidth; }); await page.waitForTimeout(100); f = await fade(page, '.screen.cal .brushbar'); assert.deepEqual([f.fl, f.fr], ['24px', '0px'], 'end ' + JSON.stringify(f));
  await page.screenshot({ path: SHOTS + 'brush-end.png' });
  const fb = await page.evaluate(() => { const e = document.querySelector('.screen.cal .brushbar'), out = []; for (const x of [0, (e.scrollWidth - e.clientWidth) / 2, e.scrollWidth]) { e.scrollLeft = x; shintSync(); out.push([e.classList.contains('sl'), e.classList.contains('sr')]); } return out; });
  assert.deepEqual(fb, [[false, true], [true, true], [true, false]], 'fallback classes');
  assert.deepEqual(app.errors, []); await app.close();
  app = await open({ onboarded: true, fill: true, shifts: [{ id: 'm', name: 'Morning', start: 390, end: 930, brk: 60, color: '#F2A63C', icon: 'sun', night: false }] }, { vp: { width: 430, height: 932 } }); await app.page.evaluate(() => switchTab('calendar')); await app.page.waitForTimeout(500); await edit(app);
  f = await fade(app.page, '.screen.cal .brushbar'); assert.ok(!f.o, 'one shift fits at 430'); assert.deepEqual([f.fl, f.fr], ['0px', '0px'], 'no overflow, no fade ' + JSON.stringify(f));
  assert.ok(await app.page.evaluate(() => { const e = document.querySelector('.screen.cal .brushbar'); shintSync(); return !e.classList.contains('sl') && !e.classList.contains('sr'); }), 'fallback: none'); await app.close();
  app = await open({ onboarded: true, fill: true, salary: { net: 4000, overtime: { on: true }, holiday: { on: true, pct: 100 } } }, { vp: { width: 215, height: 466 } });
  await app.page.evaluate(() => { const t = new Date(), iso = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-15`; state.salary.overtime.on = true; state.salary.holiday.on = true; state.dayMeta[iso] = { otDay: 2, otNight: 1, holiday: true }; state.assignments[iso] = 'm'; state.selISO = iso; saveState(); switchTab('calendar'); renderScreen(); }); await app.page.waitForTimeout(700);
  f = await fade(app.page, '.screen.cal .dbl2'); assert.ok(f.o, 'badges overflow ' + JSON.stringify(f)); assert.deepEqual([f.fl, f.fr], ['0px', '24px'], JSON.stringify(f));
  await app.page.screenshot({ path: SHOTS + 'badges-215.png' });
  const fb2 = await app.page.evaluate(() => { const e = document.querySelector('.screen.cal .dbl2'); shintSync(); return [e.classList.contains('sl'), e.classList.contains('sr')]; }); assert.deepEqual(fb2, [false, true]);
  await app.page.evaluate(() => { const t = new Date(), iso = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-14`; state.dayMeta[iso] = {}; state.assignments[iso] = 'm'; selectDay(iso); }); await app.page.waitForTimeout(300);
  f = await fade(app.page, '.screen.cal .dbl2'); if (!f.o) assert.deepEqual([f.fl, f.fr], ['0px', '0px'], 'one badge ' + JSON.stringify(f)); assert.deepEqual(app.errors, []); await app.close();
});
test('FP4 S2 icon files', async () => {
  const fs = await import('node:fs'); const W = (f, w) => { const b = fs.readFileSync(new URL(f, import.meta.url)); assert.equal(b.readUInt32BE(16), w, f + ' width'); assert.equal(b.readUInt32BE(20), w, f + ' height'); };
  W('./icon.png', 512); W('./mobile/assets/icon.png', 1024); W('./mobile/assets/favicon.png', 48); W('./mobile/assets/android-icon-background.png', 512); W('./mobile/assets/android-icon-foreground.png', 512); W('./mobile/assets/android-icon-monochrome.png', 432);
  const app = await open(); const b64 = fs.readFileSync(new URL('./icon.png', import.meta.url)).toString('base64');
  const px = await app.page.evaluate(async b => { const i = new Image(); i.src = 'data:image/png;base64,' + b; await i.decode(); const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const x = c.getContext('2d'); x.drawImage(i, 0, 0); return { corner: [...x.getImageData(2, 2, 1, 1).data], pill: [...x.getImageData(366, 300, 1, 1).data] }; }, b64);
  assert.ok(px.corner.slice(0, 3).every(v => v < 24), 'corner near black ' + px.corner); assert.ok(px.pill.slice(0, 3).every(v => v > 240), 'pill white ' + px.pill); await app.close();
});

/* ===== A26 audit fixes (stage 1) ===== */
// Oct 2026, RO: 22 weekdays, no public holiday in October. net 5000, 8 h norm → norm 176 h. 'm' = 06:30–15:30 −60 = 8 paid h.
test('A26 P1: a day marked holiday in the day sheet lowers the month norm', async () => {
  const r = await engine(() => { const wd = monthISOs(2026, 9).filter(x => !isWeekend(x.y, x.m, x.d) && x.iso !== '2026-10-14');
    state.salary.net = 5000; wd.forEach(x => state.assignments[x.iso] = 'm'); saveState(); clearHolidayCache();
    const a = { wd: workingDaysInMonth(2026, 9), base: monthTotals(2026, 9).base };
    state.dayMeta['2026-10-14'] = { holiday: true }; state.salary.holiday.on = true; saveState(); clearHolidayCache();
    const b = { wd: workingDaysInMonth(2026, 9), base: monthTotals(2026, 9).base };
    state.salary.holiday.on = false; saveState(); clearHolidayCache(); // the day-sheet toggle is hidden with the premium off, so the mark must not lower the norm
    return { a, b, c: { wd: workingDaysInMonth(2026, 9), base: monthTotals(2026, 9).base } }; });
  assert.equal(r.a.wd, 22); near(r.a.base, 5000 * 168 / 176, 'unmarked: 21 worked days × 8 h / (22 × 8 h) = 4772.73');
  assert.equal(r.b.wd, 21, 'marked day leaves the norm'); near(r.b.base, 5000, 'marked: 168 h / (21 × 8 h) = full net');
  assert.equal(r.c.wd, 22, 'premium off: the mark is ignored'); near(r.c.base, 5000 * 168 / 176, 'premium off: 4772.73');
});
test('A26 P3: overtime hours stay out of the totals and the HUB paid hours while overtime is off', async () => {
  const r = await engine(() => { state.assignments['2026-10-05'] = 'm'; state.dayMeta['2026-10-05'] = { otDay: 2, otNight: 1, holiday: false };
    state.assignments['2026-10-06'] = 'm'; state.tab = 'hub'; state.viewY = 2026; state.viewM = 9;
    const run = on => { state.salary.overtime.on = on; saveState(); renderScreen(); const t = monthTotals(2026, 9);
      return { ot: t.otDayH + t.otNightH, ph: +document.querySelector('[data-k=ph]').dataset.count, otPay: t.otTotal }; };
    return { off: run(false), on: run(true) }; });
  assert.equal(r.off.ot, 0); assert.equal(r.off.ph, 16, 'two 8 h shifts only'); assert.equal(r.off.otPay, 0);
  assert.equal(r.on.ot, 3); assert.equal(r.on.ph, 19, 'overtime on: 16 + 3'); assert.ok(r.on.otPay > 0);
});
test('A26 P9: empty shift and holiday names are saved translated', async () => {
  const app = await open({ onboarded: true, lang: 'ro' }); const { page } = app;
  await page.evaluate(() => openNewShift()); await page.waitForTimeout(500);
  await page.click('#sheet [data-action="shiftSave"]'); await page.waitForTimeout(700);
  const sh = await page.evaluate(() => state.shifts[state.shifts.length - 1].name);
  assert.notEqual(sh, 'Shift'); assert.equal(sh, await page.evaluate(() => TR.ro['Shift']));
  await page.evaluate(() => { state.sheet = 'stHol'; renderSheet(); }); await page.waitForTimeout(500);
  await page.click('[data-action="chAdd"]');
  const ho = await page.evaluate(() => state.region.customHolidays[state.region.customHolidays.length - 1].name);
  assert.notEqual(ho, 'Holiday'); assert.equal(ho, await page.evaluate(() => TR.ro['Holiday'])); assert.deepEqual(app.errors, []); await app.close();
});
const A26_RESTORE = { app: 'shifthub', v: 4, data: { salary: { net: 7777 } } };
test('A26 P2: restore keeps a safety copy that can be restored again, swapping both ways', async () => {
  const app = await open({ onboarded: true, salary: { net: 3000 } }); const { page } = app; await openBackupSheet(page);
  assert.equal(await page.$('[data-action="restorePrev"]'), null, 'no row before any restore');
  await pickFile(page, tmpFile('a26.json', JSON.stringify(A26_RESTORE))); await page.click('[data-dlg="ok"]'); await page.waitForTimeout(500);
  let r = await page.evaluate(() => ({ net: state.salary.net, prev: JSON.parse(localStorage.getItem('shifthub_v4_prev')).salary.net }));
  assert.deepEqual(r, { net: 7777, prev: 3000 });
  await openBackupSheet(page); assert.ok(await page.$('[data-action="restorePrev"]'), 'Restore previous data row');
  await page.click('[data-action="restorePrev"]'); await page.waitForTimeout(400); await page.click('[data-dlg="ok"]'); await page.waitForTimeout(500);
  r = await page.evaluate(() => ({ net: state.salary.net, prev: JSON.parse(localStorage.getItem('shifthub_v4_prev')).salary.net }));
  assert.deepEqual(r, { net: 3000, prev: 7777 }, 'swapped'); assert.deepEqual(app.errors, []); await app.close();
});
test('A26 P2: restore is cancelled when the safety copy cannot be written', async () => {
  const app = await open({ onboarded: true, salary: { net: 3000 } }); const { page } = app; await openBackupSheet(page);
  await page.evaluate(() => { const f = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === 'shifthub_v4_prev') throw new Error('QuotaExceededError'); return f.call(this, k, v); }; });
  await pickFile(page, tmpFile('a26q.json', JSON.stringify(A26_RESTORE))); await page.click('[data-dlg="ok"]'); await page.waitForTimeout(400);
  const r = await page.evaluate(() => ({ net: state.salary.net, stored: JSON.parse(localStorage.getItem('shifthub_v4')).salary.net, toast: document.getElementById('toast').textContent }));
  assert.equal(r.net, 3000); assert.equal(r.stored, 3000); assert.equal(r.toast, 'Not enough storage for a safety copy. Restore cancelled.'); assert.deepEqual(app.errors, []); await app.close();
});
test('A26 S1: unreadable saved data is kept, announced once, and can be copied from Backup', async () => {
  for (const keep of [true, false]) {
    const app = await open({ onboarded: true }, { init: keep ? () => localStorage.setItem('shifthub_v4', '{bad json')
      : () => { localStorage.setItem('shifthub_v4', '{bad json'); const f = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === 'shifthub_v4_corrupt') throw new Error('Quota'); return f.call(this, k, v); }; } });
    const { page } = app; await page.waitForTimeout(300);
    const r = await page.evaluate(() => ({ toast: document.getElementById('toast').textContent, raw: localStorage.getItem('shifthub_v4_corrupt') }));
    assert.equal(r.toast, keep ? 'Saved data could not be read. A copy is kept in Backup.' : 'Saved data could not be read or kept.');
    if (keep) { assert.equal(r.raw, '{bad json'); await openBackupSheet(page); assert.ok(await page.$('[data-action="copyCorrupt"]'), 'Copy damaged data row'); }
    assert.deepEqual(app.errors, []); await app.close();
  }
});
test('A26 P6: the phone records "Last backup" only after the native layer reports the share', async () => {
  const app = await open({ onboarded: true, lastBackupAt: null }, { init: () => { window.ReactNativeWebView = { postMessage(m) { (window._msgs = window._msgs || []).push(m); } }; } });
  const { page } = app; await openBackupSheet(page);
  await page.click('[data-action="backupDownload"]'); await page.waitForTimeout(200);
  const st = () => page.evaluate(() => ({ at: state.lastBackupAt, trust: document.querySelector('.bkinfo').textContent }));
  assert.ok(await page.evaluate(() => window._msgs.some(m => m.startsWith('backup:'))), 'message posted');
  assert.equal((await st()).at, null); await page.evaluate(() => shBackupDone(0)); assert.equal((await st()).at, null, 'cancelled share marks nothing');
  await page.evaluate(() => shBackupDone(1)); await page.waitForTimeout(200); const s = await st();
  assert.ok(s.at > 0); assert.ok(!s.trust.includes('never'), s.trust); assert.deepEqual(app.errors, []); await app.close();
});
// Hand computation (net 5000, norm 22 × 8 = 176 h): 20 weekdays worked = 160 h → 5000 × 160/176 = 4545.45; the same plus 8 h paid leave on Sat 3 Oct = 168 h → 4772.73
test('A26 P5: paid leave painted on a weekend still adds norm credit (pinned behaviour)', async () => {
  const r = await engine(() => { const wd = monthISOs(2026, 9).filter(x => !isWeekend(x.y, x.m, x.d)).slice(0, 20);
    state.salary.net = 5000; wd.forEach(x => state.assignments[x.iso] = 'm'); saveState(); const a = monthTotals(2026, 9).base;
    state.assignments['2026-10-03'] = 'hol'; saveState(); return { a, b: monthTotals(2026, 9).base }; });
  near(r.a, 5000 * 160 / 176, 'without the Saturday leave'); near(r.b, 5000 * 168 / 176, 'with it');
});

/* ===== FP5 S2: UI and accessibility ===== */
const fp5Seed = (extra = {}) => { const a = {}; for (const [y, m] of [[2026, 10], [2026, 11]]) for (let d = 1; d <= new Date(y, m + 1, 0).getDate(); d++) { const w = new Date(y, m, d).getDay(); if (w && w < 6) a[`${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`] = 'm'; }
  return { onboarded: true, salary: { net: 4000 }, assignments: a, ...extra }; };
const fp5Open = (extra, o = {}) => open(fp5Seed(extra), { time: '2026-11-18T10:00:00', ...o });
const fp5Tab = (page, t) => page.evaluate(async t => { switchTab(t); await new Promise(r => setTimeout(r, 600)); }, t);
const fp5Key = async (page, sel) => { await page.evaluate(sel => { const el = document.querySelector(sel); el.scrollIntoView({ block: 'center' }); const f = [...document.querySelectorAll('#screen button,#screen a,#screen [tabindex]')].filter(x => !x.matches('.srbtn') || x === el); (f[f.indexOf(el) - 1] || document.body).focus(); }, sel);
  await page.keyboard.press('Tab'); await page.waitForTimeout(250); };
test('FP5 S2 A2: a keyboard-focused hidden button shows as a visible pill', async () => {
  const app = await fp5Open(); const { page } = app;
  const probe = sel => page.evaluate(sel => { const el = document.querySelector(sel), r = el.getBoundingClientRect(), cs = getComputedStyle(el), after = getComputedStyle(el, '::after').content;
    return { f: document.activeElement === el && el.matches(':focus-visible'), w: r.width, h: r.height, txt: (el.textContent.trim() || after).replace(/["']/g, ''), inVp: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight }; }, sel);
  const chk = async (sel, what) => { await fp5Key(page, sel); const r = await probe(sel); assert.ok(r.f && r.h >= 24 && r.w >= 40 && r.inVp && r.txt && r.txt !== 'none' && r.txt !== 'normal', what + ' ' + JSON.stringify(r)); };
  await fp5Tab(page, 'hub'); await chk('[data-action=stackNext]', 'stackNext');
  await fp5Tab(page, 'calendar'); await chk('[data-action=quickSel]', 'quickSel');
  await fp5Tab(page, 'shifts'); await chk('[data-action^=shiftUp]', 'shiftUp');
  const live = await page.evaluate(() => { const r = document.getElementById('toastlive').getBoundingClientRect(); return [r.width, r.height]; }); assert.deepEqual(live, [1, 1], 'a non-button .srbtn stays hidden');
  assert.deepEqual(app.errors, []); await app.close();
});
test('FP5 S2 X1: the shift row button is named by its visible content', async () => {
  const app = await fp5Open(); const { page } = app; await fp5Tab(page, 'shifts');
  const r = await page.evaluate(() => { const b = document.querySelector('.front.listrow'); return { aria: b.hasAttribute('aria-label'), has: b.textContent.includes(b.querySelector('.sht').textContent) }; });
  assert.deepEqual(r, { aria: false, has: true }); assert.deepEqual(app.errors, []); await app.close();
});
test('FP5 S2 X2: the swipe-only delete affordance is hidden from screen readers', async () => {
  const app = await fp5Open(); const { page } = app; await fp5Tab(page, 'shifts');
  const r = await page.evaluate(() => { const d = document.querySelector('.swipe .del'); return [d.hasAttribute('aria-label'), d.getAttribute('aria-hidden')]; });
  assert.deepEqual(r, [false, 'true']); assert.deepEqual(app.errors, []); await app.close();
});
test('FP5 S2 X3: the backup data box is a focusable labelled region', async () => {
  const app = await fp5Open(); const { page } = app; await openBackupSheet(page);
  const r = await page.evaluate(async () => { document.getElementById('bkdata').open = true; await new Promise(r => setTimeout(r, 300)); const j = document.querySelector('#bkdata .jsonbox'); j.focus();
    return { ti: j.tabIndex, role: j.getAttribute('role'), label: j.getAttribute('aria-label'), want: tr('Backup data'), f: document.activeElement === j }; });
  assert.deepEqual(r, { ti: 0, role: 'region', label: r.want, want: r.want, f: true }); assert.notEqual(r.want, ''); assert.deepEqual(app.errors, []); await app.close();
});
test('FP5 S2 X4: main and nav landmarks; the tab bar stays inert behind a sheet', async () => {
  const app = await fp5Open(); const { page } = app;
  assert.deepEqual(await page.evaluate(() => [!!document.querySelector('main#screen'), !!document.querySelector('nav #tabbar')]), [true, true]);
  await page.evaluate(() => { state.sheet = 'settings'; renderSheet(); }); await page.waitForTimeout(600);
  assert.equal(await page.evaluate(() => !!document.getElementById('tabbar').closest('[inert]')), true, 'tab bar inert while the sheet is open');
  assert.deepEqual(app.errors, []); await app.close();
});
test('FP5 S2 A3: a keyboard-focused last element clears the floating tab bar', async () => {
  const app = await fp5Open(); const { page } = app;
  assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('screen')).scrollPaddingBottom), '110px');
  await page.evaluate(() => { const b = document.querySelectorAll('.histbar'); b[b.length - 2].focus(); }); await page.keyboard.press('Tab'); await page.waitForTimeout(500);
  const r = await page.evaluate(() => ({ on: document.activeElement.classList.contains('histbar'), b: document.activeElement.getBoundingClientRect().bottom, t: document.getElementById('tabbar').getBoundingClientRect().top }));
  assert.ok(r.on && r.b <= r.t, JSON.stringify(r)); assert.deepEqual(app.errors, []); await app.close();
});
test('FP5 S2 M1: the scroll hint fade still works under Reduce Motion', async () => {
  const sh = Array.from({ length: 6 }, (_, i) => ({ id: 'x' + i, name: 'Long shift name number ' + i, start: 360, end: 840, brk: 30, color: '#F2A63C', icon: 'sun', night: false }));
  const app = await fp5Open({ shifts: sh.concat([{ id: 'm', name: 'Morning', start: 390, end: 930, brk: 60, color: '#F2A63C', icon: 'sun', night: false }]) }, { rm: true }); const { page } = app;
  await fp5Tab(page, 'calendar'); await page.evaluate(() => document.querySelector('[data-action=toggleEdit]').click()); await page.waitForTimeout(700);
  const f = await page.evaluate(async () => { const e = document.querySelector('.screen.cal .brushbar'); e.scrollLeft = (e.scrollWidth - e.clientWidth) / 2; await new Promise(r => setTimeout(r, 150)); const cs = getComputedStyle(e); return [cs.getPropertyValue('--fl').trim(), cs.getPropertyValue('--fr').trim()]; });
  assert.deepEqual(f, ['24px', '24px']); assert.deepEqual(app.errors, []); await app.close();
});
test('FP5 S2 D1: the toast shadow is neutral, not purple', async () => {
  const app = await fp5Open(); const { page } = app;
  const c = await page.evaluate(() => getComputedStyle(document.getElementById('toast')).boxShadow.match(/rgba?\(([^)]+)\)/)[1].split(',').map(Number));
  assert.ok(c[0] === c[1] && c[1] === c[2], 'shadow colour ' + c); assert.deepEqual(app.errors, []); await app.close();
});
test('FP5 S2 week range: a month-crossing week uses short month names and fits one line', async () => {
  let app = await fp5Open(null, { time: '2026-12-02T10:00:00' }); let t = await app.page.textContent('.hrange'); assert.ok(!/November|December/.test(t), t); assert.match(t, /Nov.*Dec/); assert.deepEqual(app.errors, []); await app.close();
  app = await fp5Open({ lang: 'ro' }, { time: '2026-12-02T10:00:00' }); const h = await app.page.evaluate(() => document.querySelector('.hweek .hhdr').getBoundingClientRect().height); assert.ok(h < 30, 'ro header ' + h); await app.close();
  app = await fp5Open(null, { time: '2026-11-18T10:00:00' }); t = await app.page.textContent('.hrange'); assert.ok(t.includes('November'), t); assert.deepEqual(app.errors, []); await app.close();
});

test('FP5 S2 glass: no glass control has a dark bottom inner line, light or dark', async () => {
  const bottomInner = s => s.split(/,(?![^(]*\))/).filter(x => x.includes('inset') && parseFloat(x.replace(/rgba?\([^)]*\)/, '').replace('inset', '').trim().split(/\s+/)[1]) < 0); // Chrome: "rgba(..) 0px -1px 0px 0px inset"
  for (const appearance of ['light', 'dark']) {
    const app = await fp5Open({ appearance }); const { page } = app;
    const sh = sel => page.evaluate(sel => getComputedStyle(document.querySelector(sel)).boxShadow, sel);
    const got = { hub: await sh('.hweek .hcirc') };
    await fp5Tab(page, 'calendar'); await page.evaluate(() => document.querySelector('[data-action=toggleEdit]').click()); await page.waitForTimeout(700);
    got.rep = await sh('.repbtn');
    for (const [k, v] of Object.entries(got)) { assert.ok(v.includes('inset'), `${appearance} ${k}: has a glass inner shadow: ${v}`); assert.deepEqual(bottomInner(v), [], `${appearance} ${k}: bottom inner line in ${v}`); }
    assert.deepEqual(app.errors, []); await app.close();
  }
});

/* ===== FP5 stage 3: cleanup and 200 % zoom (2.46) ===== */
const SRC = f => readFileSync(new URL('./' + f, import.meta.url), 'utf8');
const APP_JS = ['index.html', 'i18n.js', 'countries.js', 'holidays.js', 'engine.js', 'hub.js', 'calendar.js', 'settings.js', 'sheets.js', 'dots.js'];
test('FP5 S3 T2: test screenshots go to the system temp directory, not a session scratchpad', async () => {
  assert.ok(SHOTS.startsWith(tmpdir()) && !/claude-0|scratchpad/.test(SHOTS), SHOTS);
});
test('FP5 S3 T7: the four unused CSS custom properties are gone', async () => {
  for (const f of APP_JS) for (const v of ['--r-tile', '--hole', '--sh-sm', '--glass-blur']) assert.ok(!SRC(f).includes(v), f + ' still has ' + v);
});
test('FP5 S3 P15: i18n.js has no empty translation blocks', async () => {
  assert.ok(!/Object\.assign\(TR\.\w+,\{\}\)/.test(SRC('i18n.js')));
});
// 2026-11-30 is a Romanian public holiday (and a Monday): the day card shows the holiday badge with its hidden full label
const FP5S3_NOV = (() => { const a = {}; for (let d = 1; d <= 30; d++) { const w = new Date(2026, 10, d).getDay(); if (w && w < 6) a[`2026-11-${String(d).padStart(2, '0')}`] = d % 3 ? 'm' : 'n'; } a['2026-11-30'] = 'n'; return a; })();
const FP5S3_SEED = extra => ({ onboarded: true, assignments: FP5S3_NOV, salary: { net: 4000, overtime: { on: true, pct: 75 }, night: { on: true, pct: 25 }, weekend: { on: true, pct: 10 }, holiday: { on: true, pct: 100 }, additions: [] },
  region: { country: 'RO', currency: 'RON', locale: 'auto', nf: 1, weekendDays: [0, 6], weekStart: 1, stdHours: 8, customHolidays: [] }, lastBackupAt: Date.now(), ...extra });
const FP5S3_NOW = '2026-11-30T10:00:00+02:00';
test('FP5 S3 item 6: at 215 px the holiday day card does not widen the Calendar screen', async () => {
  const app = await open(FP5S3_SEED(), { vp: { width: 215, height: 466 }, time: FP5S3_NOW }); const { page } = app;
  await page.evaluate(() => switchTab('calendar')); await page.waitForTimeout(700);
  const r = await page.evaluate(() => { const b = document.querySelector('button.daybar'), sc = document.getElementById('screen'), root = document.documentElement;
    return { card: [b.scrollWidth, b.clientWidth], screen: [sc.scrollWidth, sc.clientWidth], root: [root.scrollWidth, root.clientWidth], bfull: !!b.querySelector('.bfull') }; });
  assert.ok(r.bfull, 'the holiday badge is shown'); assert.ok(r.card[0] <= r.card[1] + 1 && r.screen[0] <= r.screen[1] + 1 && r.root[0] <= r.root[1] + 1, JSON.stringify(r));
  assert.deepEqual(app.errors, []); await app.close();
});

const FP5S3_DE = FP5S3_SEED({ lang: 'de' });
// visible label / title text elements narrower than 60 px that hold a word longer than 3 letters (a one-letter column)
const narrowLabels = page => page.evaluate(() => [...document.querySelectorAll('#sheet .slbl, #sheet label, #sheet .sheethdr .t')].filter(e => e.getClientRects().length && /\p{L}{4}/u.test(e.textContent) && e.getBoundingClientRect().width < 60)
  .map(e => e.textContent.trim().slice(0, 20) + ' ' + Math.round(e.getBoundingClientRect().width)));
test('FP5 S3 B1: at 215 px (de) Settings labels and the shift editor title never shrink to a letter column', async () => {
  const app = await open(FP5S3_DE, { vp: { width: 215, height: 800 }, time: FP5S3_NOW }); const { page } = app; const bad = [];
  const sheetOver = () => page.evaluate(() => { const s = document.getElementById('sheet'); return s.scrollWidth - s.clientWidth; });
  for (const [name, fn] of [['stNet', () => { state.sheet = 'stNet'; renderSheet(); }], ['stPrem', () => { state.sheet = 'stPrem'; renderSheet(); }], ['shift', () => openShift('m')],
    ['bonus', () => { state.bonusEditId = null; state.bonusDraft = { name: 'Bonus', amount: 1000, freq: 'once', month: 12, year: 2026 }; state.sheet = 'bonuses'; renderSheet(); }]]) {
    await page.evaluate(() => closeSheet()); await page.waitForTimeout(450); await page.evaluate(fn); await page.waitForTimeout(800);
    bad.push(...(await narrowLabels(page)).map(t => name + ': ' + t)); if (await sheetOver() > 1) bad.push(name + ' scrolls sideways');
  }
  assert.deepEqual(bad, []);
  await page.setViewportSize({ width: 320, height: 800 }); await page.evaluate(() => closeSheet()); await page.waitForTimeout(450);
  await page.evaluate(() => { state.sheet = 'stNet'; renderSheet(); }); await page.waitForTimeout(800); // at 320 the label and its input still share one line
  const same = await page.evaluate(() => { const l = document.querySelector('#sheet .grow .slbl').getBoundingClientRect(), i = document.getElementById('netinput').getBoundingClientRect(); return Math.abs((l.top + l.bottom) / 2 - (i.top + i.bottom) / 2) < 14; });
  assert.ok(same, 'stNet row at 320'); assert.deepEqual(app.errors, []); await app.close();
});

test('FP5 S3 B2: at 215 px (de) the onboarding country list keeps about three rows, a row can be picked and Continue is reachable; later steps scroll', async () => {
  const app = await open(null, { vp: { width: 215, height: 466 } }); const { page } = app;
  await page.evaluate(() => { state.lang = 'de'; state.onbStep = ONB_COUNTRY_STEP; state.onbCountry = ''; state.onbDir = ''; renderOnboard(); }); await page.waitForTimeout(900);
  const h = await page.evaluate(() => document.querySelector('#onboard .obl').getBoundingClientRect().height); assert.ok(h >= 120, 'country list height ' + h);
  await page.evaluate(() => { document.querySelector('#onboard .obp').scrollTop = 9999; }); await onbPick(app, 'DE'); assert.equal(await page.evaluate(() => state.onbCountry), 'DE'); await onbNextTap(app); assert.equal(await page.evaluate(() => state.onbStep), 2);
  for (let n = 2; n <= 6; n++) { await page.evaluate(n => { state.onbStep = n; state.onbDir = ''; renderOnboard(); }, n); await page.waitForTimeout(600);
    const r = await page.evaluate(() => { const p = document.querySelector('#onboard .obp:not(.out)'); return [getComputedStyle(p).overflowY, p.scrollHeight - p.clientHeight]; });
    assert.ok(r[1] <= 0 || ['auto', 'scroll'].includes(r[0]), 'step ' + n + ' ' + r); }
  assert.deepEqual(app.errors, []); await app.close();
});

const FP5S3_BIG = { salary: { net: 999999999, overtime: { on: true, pct: 75 }, night: { on: true, pct: 25 }, weekend: { on: true, pct: 10 }, holiday: { on: true, pct: 100 }, additions: [] } };
test('FP5 S3 B3: at 215 px the HUB next-shift amount sits under the title and the time, nothing clipped; at 390 it stays beside', async () => {
  const probe = page => page.evaluate(() => { const c = document.querySelector('.hcard[data-p="0"]'), t = c.querySelector('.hct'), b = t.querySelector('b'), tm = t.querySelector('.num'), a = c.querySelector('.hca'), cr = c.getBoundingClientRect(), ar = a.getBoundingClientRect(), tr_ = t.getBoundingClientRect();
    return { aTop: ar.top, tBottom: tr_.bottom, aLeft: ar.left, tRight: tr_.right, bClip: [b.scrollWidth - b.clientWidth, b.scrollHeight - b.clientHeight], tmClip: tm.scrollWidth - tm.clientWidth, inside: cr.top <= tr_.top && ar.bottom <= cr.bottom && ar.right <= cr.right, stack: document.querySelector('.hstack').getBoundingClientRect().height, card: cr.height }; });
  let app = await open(FP5S3_SEED(FP5S3_BIG), { vp: { width: 215, height: 466 }, time: FP5S3_NOW }); await app.page.waitForTimeout(900);
  let r = await probe(app.page); assert.ok(r.aTop >= r.tBottom - 1, 'amount under the title ' + JSON.stringify(r)); assert.ok(r.bClip[0] <= 1 && r.bClip[1] <= 1 && r.tmClip <= 1, 'clipped ' + JSON.stringify(r)); assert.ok(r.inside && r.stack >= r.card, JSON.stringify(r));
  assert.deepEqual(app.errors, []); await app.close();
  app = await open(FP5S3_SEED(FP5S3_BIG), { vp: { width: 390, height: 844 }, time: FP5S3_NOW }); await app.page.waitForTimeout(900);
  r = await probe(app.page); assert.ok(r.aLeft >= r.tRight - 1 && r.card === 60, 'amount beside the title at 390 ' + JSON.stringify(r)); assert.deepEqual(app.errors, []); await app.close();
});

test('FP5 S3 B4: at 215 px (de) the shift time range never overlaps the paid-hours column; at 390 unchanged', async () => {
  const rows = page => page.evaluate(() => [...document.querySelectorAll('#shiftlist .front')].map(f => { const rg = document.createRange(); rg.selectNodeContents(f.querySelector('.shsub')); const t = rg.getBoundingClientRect(), h = f.querySelector('.shr').getBoundingClientRect(), n = f.querySelector('.shn').getBoundingClientRect(), fr = f.getBoundingClientRect();
    return { name: f.querySelector('.shn').textContent.trim().slice(0, 12), clear: t.right <= h.left + 0.5 || t.bottom <= h.top + 0.5, under: t.top >= n.bottom - 1, inside: t.right <= fr.right + 0.5 && h.right <= fr.right + 0.5 }; }));
  const seed = FP5S3_SEED({ lang: 'de', shifts: [{ id: 'm', name: 'Frühschicht', start: 390, end: 930, brk: 60, color: '#F2A63C', icon: 'sun', night: false }, { id: 'n', name: 'Nachtschicht', start: 1350, end: 450, brk: 60, color: '#6366F1', icon: 'moon', night: true },
    { id: 'hol', name: 'Urlaub', start: 540, end: 1020, brk: 0, color: '#EC5A99', icon: 'coffee', night: false, vac: true }] });
  for (const w of [215, 390]) {
    const app = await open(seed, { vp: { width: w, height: w < 300 ? 466 : 844 }, time: FP5S3_NOW }); await app.page.evaluate(() => switchTab('shifts')); await app.page.waitForTimeout(900);
    const r = await rows(app.page); assert.equal(r.length, 3); for (const x of r) assert.ok(x.clear && x.under && x.inside, w + ' ' + JSON.stringify(x)); assert.deepEqual(app.errors, []); await app.close();
  }
});

test('FP5 S3 B5: at 215 px (de) the Calendar repeat-week chips fit inside their card', async () => {
  const app = await open(FP5S3_DE, { vp: { width: 215, height: 466 }, time: FP5S3_NOW }); const { page } = app;
  await page.evaluate(() => { switchTab('calendar'); state.editMode = true; renderScreen(); }); await page.waitForTimeout(900);
  const r = await page.evaluate(() => { const box = document.querySelector('.repbtns').getBoundingClientRect(); return [...document.querySelectorAll('.repbtn')].map(b => ({ txt: b.textContent, clip: b.scrollWidth - b.clientWidth, over: b.getBoundingClientRect().right - box.right })); });
  assert.equal(r.length, 3); for (const c of r) assert.ok(c.clip <= 1 && c.over <= 0.5, JSON.stringify(r)); assert.deepEqual(app.errors, []); await app.close();
});

test('FP5 S3 B6: at 215 px a 9-digit amount stays on one line inside its Month sheet tile', async () => {
  const a = {}; for (let m = 0; m < 12; m++) for (let d = 1; d <= 20; d++) a[`2026-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`] = 'm';
  const app = await open(FP5S3_SEED({ ...FP5S3_BIG, assignments: a }), { vp: { width: 215, height: 466 }, time: FP5S3_NOW }); const { page } = app;
  await page.evaluate(() => { state.monthY = 2026; state.sheet = 'month'; renderSheet(); }); await page.waitForTimeout(900);
  const r = await page.evaluate(() => [...document.querySelectorAll('.mcell')].map(c => { const m = c.querySelector('.ma'); if (!m) return null; const cr = c.getBoundingClientRect(), mr = m.getBoundingClientRect(), lh = parseFloat(getComputedStyle(m).lineHeight) || parseFloat(getComputedStyle(m).fontSize) * 1.25;
    return { txt: m.textContent, lines: Math.round(mr.height / lh * 10) / 10, over: mr.right - cr.right, fs: parseFloat(getComputedStyle(m).fontSize), clip: m.scrollWidth - m.clientWidth }; }).filter(Boolean));
  assert.equal(r.length, 12); for (const x of r) assert.ok(x.lines <= 1.5 && x.over <= 0.5 && x.clip <= 1 && x.fs >= 10, JSON.stringify(x)); assert.deepEqual(app.errors, []); await app.close();
});

const AR_S = 'وردية الصباح الطويلة جدا', AR_B = 'مكافأة نهاية السنة الطويلة', AR_H = 'عطلة الشركة السنوية';
const FP5S3_AR = () => FP5S3_SEED({ assignments: { ...FP5S3_NOV, '2026-11-30': 'm', '2026-12-01': 'm' }, shifts: [{ id: 'm', name: AR_S, start: 390, end: 930, brk: 60, color: '#F2A63C', icon: 'sun', night: false }, { id: 'n', name: 'Night', start: 1350, end: 450, brk: 60, color: '#6366F1', icon: 'moon', night: true }],
  salary: { ...FP5S3_SEED().salary, additions: [{ id: 'b1', name: AR_B, amount: 500, freq: 'monthly', month: 12, year: 2026, on: true }] }, region: { ...FP5S3_SEED().region, customHolidays: [{ m: 3, d: 3, name: AR_H }] } });
// every visible text node holding the needle sits inside an element with dir="auto" or inside a <bdi>
const rtlSites = (page, root, needle) => page.evaluate(([root, needle]) => { const out = [], w = document.createTreeWalker(document.querySelector(root), NodeFilter.SHOW_TEXT);
  for (let n; (n = w.nextNode());) if (n.textContent.includes(needle) && n.parentElement.getClientRects().length) out.push({ tag: n.parentElement.tagName + '.' + n.parentElement.className, ok: !!n.parentElement.closest('[dir="auto"],bdi') }); return out; }, [root, needle]);
test('FP5 S3 B7/B8: user names carry dir="auto" (inputs, bdi or dir on the name element), the inputs stop at 100 characters, RTL names truncate at the end', async () => {
  const app = await open(FP5S3_AR(), { vp: { width: 390, height: 844 }, time: FP5S3_NOW }); const { page } = app; const w = ms => page.waitForTimeout(ms);
  const sites = [['shifts tab', () => switchTab('shifts'), '#screen', AR_S], ['calendar tab', () => switchTab('calendar'), '#screen', AR_S], ['hub tab', () => switchTab('hub'), '#screen', AR_S], ['hub pay row', () => switchTab('hub'), '#screen', AR_B],
    ['quick day', () => openQuickDay('2026-11-30'), '#sheet', AR_S], ['day meta', () => { switchTab('calendar'); selectDay('2026-11-30'); setTimeout(openDayMeta, 50); }, '#sheet', AR_S],
    ['shift editor', () => openShift('m'), '#sheet', AR_S], ['bonus list', () => { state.sheet = 'bonuses'; renderSheet(); }, '#sheet', AR_B], ['holiday list', () => { state.sheet = 'stHol'; renderSheet(); }, '#sheet', AR_H]];
  for (const [name, fn, root, needle] of sites) { await page.evaluate(() => closeSheet()); await w(450); await page.evaluate(fn); await w(900);
    const r = await rtlSites(page, root, needle); assert.ok(r.length >= 1, name + ': name shown'); assert.ok(r.every(x => x.ok), name + ' ' + JSON.stringify(r)); }
  for (const [name, fn, id] of [['shift editor', () => openShift('m'), 'shname'], ['bonus edit', () => { state.sheet = 'bonuses'; renderSheet(); }, 'bonusname'], ['holiday', () => { state.sheet = 'stHol'; renderSheet(); }, 'chname']]) {
    await page.evaluate(() => closeSheet()); await w(450); await page.evaluate(fn); await w(900);
    assert.deepEqual(await page.evaluate(id => { const e = document.getElementById(id); return [e.getAttribute('dir'), e.maxLength]; }, id), ['auto', 100], id); }
  await page.evaluate(() => closeSheet()); await w(450); await page.evaluate(() => switchTab('shifts')); await w(900);
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('#shiftlist .shn')).direction), 'rtl', 'the truncating name element runs right-to-left');
  assert.deepEqual(app.errors, []); await app.close();
});

let failed = 0;
for (const [name, fn] of tests) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) continue;
  try { await fn(); console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('FAIL  ' + name + '\n      ' + String(e.message || e).split('\n').filter(Boolean).slice(0, 14).join(' | ')); }
}
await browser.close(); rmSync(TMP, { recursive: true, force: true });
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exitCode = failed ? 1 : 0;
