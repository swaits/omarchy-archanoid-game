#!/usr/bin/env node
// Layout + touch-button E2E for Archanoid — run: prlimit --core=1:1 -- node tests/layout.mjs [--measure] [--shots <dir>]
// Offscreen headless Chromium over raw CDP (no installs). --measure prints boxes and never fails.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const measureOnly = argv.includes('--measure');
const shotsDir = argv.includes('--shots') ? path.resolve(argv[argv.indexOf('--shots') + 1]) : null;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (measureOnly) return;
  if (cond) { passed++; console.log(`  PASS ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};

const threeCands = [path.join(repoRoot, 'three.min.js'), path.join(repoRoot, '..', 'three.min.js'), path.join(os.homedir(), 'Games/vibes/three.min.js')];
const three = threeCands.find(p => { try { return fs.statSync(p).isFile(); } catch { return false; } });
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('three.min.js') && three) { res.writeHead(200, { 'content-type': 'application/javascript' }); return fs.createReadStream(three).pipe(res); }
  const file = path.join(repoRoot, p === '/' ? 'index.html' : p);
  if (!file.startsWith(repoRoot) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': file.endsWith('.html') ? 'text/html' : 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

const exe = [path.join(os.homedir(), '.cache/ms-playwright/chromium-1255/chrome-linux64/chrome'), '/usr/bin/chromium', '/usr/bin/google-chrome'].find(p => fs.existsSync(p));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'archanoid-layout-'));
const proc = spawn(exe, ['--headless=new', '--mute-audio', '--no-sandbox', '--disable-dev-shm-usage', '--disable-extensions', '--use-angle=gl-egl', '--ignore-gpu-blocklist',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1280,800', 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
const wsUrl = await new Promise((resolve, reject) => {
  let buf = ''; const to = setTimeout(() => reject(new Error('no devtools url: ' + buf)), 60000);
  proc.stderr.on('data', d => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(to); resolve(m[1]); } });
});
const ws = new WebSocket(wsUrl); await new Promise(r => ws.addEventListener('open', r, { once: true }));
let id = 0; const pending = new Map(), errors = [];
ws.addEventListener('message', ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { const { ok, bad } = pending.get(m.id); pending.delete(m.id); m.error ? bad(new Error(m.error.message)) : ok(m.result); }
  else if (m.method === 'Runtime.exceptionThrown') errors.push('page: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push('console: ' + m.params.args.map(a => a.value ?? a.description).join(' '));
});
const send = (method, params = {}, sessionId) => new Promise((ok, bad) => { const i = ++id; pending.set(i, { ok, bad }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); setTimeout(() => bad(new Error('timeout ' + method)), 30000); });
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const S = (m, p) => send(m, p, sessionId);
const ev = async (expr) => { const r = await S('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval failed'); return r.result.value; };
await S('Page.enable'); await S('Runtime.enable');

// One viewport: touch=false is a mouse desktop, touch=true a coarse-pointer phone/tablet.
async function setup(w, h, touch) {
  await S('Emulation.setTouchEmulationEnabled', touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
  await S('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: touch ? 2 : 1, mobile: touch });
  await S('Page.navigate', { url: base + '#seed=7' });
  await sleep(300); await S('Page.reload', { ignoreCache: true }); await sleep(300);
  for (let i = 0; i < 100 && !(await ev(`!!window.__ARCHANOID__ && !!document.querySelector('canvas')`)); i++) await sleep(100);
  const key = type => S('Input.dispatchKeyEvent', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
  await key('keyDown'); await sleep(50); await key('keyUp'); await sleep(400);
}
// Boxes of the wings, the button card, every button row and its parts; a part is clipped if it leaves its box.
const MEASURE = `(() => {
  const r = el => { const b = el.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height }; };
  const A = document.getElementById('actions'), K = document.getElementById('btn-key'), L = document.getElementById('wing-l');
  const acts = ['act-l', 'act-m', 'act-r'].map(i => document.getElementById(i));
  const clip = acts.map(a => { const ab = a.getBoundingClientRect(); let worst = 0;
    for (const c of a.querySelectorAll('svg:not([hidden]), span, kbd, u')) { const cs = getComputedStyle(c); if (cs.display === 'none' || cs.visibility === 'hidden') continue; const b = c.getBoundingClientRect(); if (!b.width) continue; worst = Math.max(worst, b.bottom - ab.bottom, ab.top - b.top, b.right - ab.right, ab.left - b.left); }
    return Math.round(worst * 10) / 10; });
  const kb = K.getBoundingClientRect(); const rowsOut = Math.max(...acts.map(a => Math.max(a.getBoundingClientRect().bottom - kb.bottom, kb.top - a.getBoundingClientRect().top)));
  return { vw: innerWidth, vh: innerHeight, touch: document.body.classList.contains('touch'), narrow: document.body.classList.contains('narrow'),
    actions: r(A), key: r(K), left: r(L), acts: acts.map(r), partClip: clip, rowsOut: Math.round(rowsOut * 10) / 10,
    safeBottom: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--safe-b')) || 0 };
})()`;
const fmt = m => `actions ${m.actions.t.toFixed(0)}..${m.actions.b.toFixed(0)} (h ${m.actions.h.toFixed(0)}) of ${m.vh}; left ${m.left.t.toFixed(0)}..${m.left.b.toFixed(0)}; act h ${m.acts.map(a => a.h.toFixed(0))}; partClip ${m.partClip}; rowsOut ${m.rowsOut}; narrow=${m.narrow} touch=${m.touch}`;

const desktops = [[1920, 1080], [1440, 900], [1366, 768], [1280, 720], [1280, 640], [1024, 768], [960, 1040], [860, 900], [1280, 560]];
const phones = [[390, 844], [375, 667], [412, 915], [844, 390], [320, 568]];
console.log('== desktop (mouse) ==');
for (const [w, h] of desktops) {
  await setup(w, h, false);
  const m = await ev(MEASURE);
  console.log(`  ${w}x${h}: ${fmt(m)}`);
  check(`desktop ${w}x${h}: #actions inside viewport, left wing too`, m.actions.t >= 0 && m.actions.b <= m.vh && m.left.t >= 0 && m.left.b <= m.vh, `actions.b=${m.actions.b.toFixed(1)} left.b=${m.left.b.toFixed(1)} vh=${m.vh}`);
  check(`desktop ${w}x${h}: rows inside card, parts inside rows`, m.rowsOut <= 0.5 && Math.max(...m.partClip) <= 0.5, `rowsOut=${m.rowsOut} partClip=${m.partClip}`);
  check(`desktop ${w}x${h}: body.touch is false`, m.touch === false);
  if (shotsDir && [[1280, 720], [960, 1040]].some(([a, b]) => a === w && b === h)) { fs.mkdirSync(shotsDir, { recursive: true }); const s = await S('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shotsDir, `desktop-${w}x${h}.png`), Buffer.from(s.data, 'base64')); }
}
console.log('== phone / touch ==');
for (const [w, h] of phones) {
  await setup(w, h, true);
  const m = await ev(MEASURE);
  console.log(`  ${w}x${h}: ${fmt(m)}`);
  const minH = h < 500 ? 40 : 48;
  check(`touch ${w}x${h}: body.touch true`, m.touch === true);
  check(`touch ${w}x${h}: 3 buttons >= ${minH}px tall, inside viewport`, m.acts.every(a => a.h >= minH - 0.5 && a.t >= 0 && a.b <= m.vh && a.l >= 0 && a.r <= m.vw), `h=${m.acts.map(a => a.h.toFixed(0))} bottom=${m.actions.b.toFixed(1)}/${m.vh}`);
  check(`touch ${w}x${h}: nothing clipped, wing-l inside viewport`, m.rowsOut <= 0.5 && Math.max(...m.partClip) <= 0.5 && m.left.b <= m.vh && m.left.t >= 0, `rowsOut=${m.rowsOut} partClip=${m.partClip} left.b=${m.left.b.toFixed(1)}`);
  if (m.touch) {
    const gap = await ev(`(() => { const a = document.getElementById('actions').getBoundingClientRect(), l = document.getElementById('wing-l').getBoundingClientRect(); return { top: a.top, leftBottom: l.bottom, narrow: document.body.classList.contains('narrow') }; })()`);
    if (gap.narrow) check(`touch ${w}x${h}: wings do not overlap`, gap.top >= gap.leftBottom - 0.5, `actions.top=${gap.top.toFixed(1)} left.bottom=${gap.leftBottom.toFixed(1)}`);
  }
  if (shotsDir && w === 390 && h === 844) { fs.mkdirSync(shotsDir, { recursive: true }); const s = await S('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shotsDir, `phone-${w}x${h}.png`), Buffer.from(s.data, 'base64')); }
}

if (!measureOnly) {
  console.log('== touch buttons: function + simultaneous paddle drag ==');
  for (const [w, h] of [[390, 844], [844, 390]]) {
    await setup(w, h, true);
    const A = `window.__ARCHANOID__`;
    const center = id => ev(`(() => { const b = document.getElementById('${id}').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
    const touch = (type, pts) => S('Input.dispatchTouchEvent', { type, touchPoints: pts });
    const pt = (idn, x, y) => ({ x, y, id: idn, radiusX: 2, radiusY: 2, force: 1 });
    // 1. docked ball: a stationary press on #act-l launches it; nothing launches on its own
    await sleep(1500);
    const docked0 = await ev(`!!${A}.balls[0]?.docked`);
    const l = await center('act-l'), m = await center('act-m'), r = await center('act-r');
    await touch('touchStart', [pt(1, l.x, l.y)]); await sleep(120); await touch('touchEnd', []); await sleep(200);
    const docked1 = await ev(`!!${A}.balls[0]?.docked`);
    check(`${w}x${h}: tap on LAUNCH launches the docked ball (and not before)`, docked0 === true && docked1 === false, `docked ${docked0} -> ${docked1}`);
    // 2. weapon: tap fires once, holding keeps firing
    await ev(`${A}.spawnTestPowerup('L')`); await sleep(100);
    const shots = () => ev(`${A}.fireTestWeapon ? (window.__shots ??= 0) : 0`);
    await ev(`(() => { window.__lasers = 0; const a = ${A}; a.hooks.vfx = (n) => { if (n === 'laser' || n === 'weapon') window.__lasers++; }; })()`);
    const cd0 = await ev(`${A}.slots.left.cooldown`);
    await touch('touchStart', [pt(1, l.x, l.y)]); await sleep(60);
    const cd1 = await ev(`${A}.slots.left.cooldown`);
    const held1 = await ev(`${A}.mouseHeld || ${A}.heldKeys.includes('KeyZ')`);
    await sleep(700);
    const lasers = await ev(`${A}.lasers ? ${A}.lasers.filter?.(x => x.alive).length : -1`);
    await touch('touchEnd', []); await sleep(100);
    const held2 = await ev(`${A}.heldKeys.includes('KeyZ')`);
    check(`${w}x${h}: tap on weapon button fires (cooldown starts)`, cd0 === 0 && cd1 > 0, `cd ${cd0} -> ${cd1}`);
    check(`${w}x${h}: weapon button reports held while pressed, released after`, held1 === true && held2 === false, `held ${held1} then ${held2}`);
    // 3. mid + right powers
    await ev(`${A}.spawnTestPowerup('S')`); await ev(`${A}.spawnTestPowerup('N')`); await sleep(100);
    const slots0 = await ev(`({ m: ${A}.slots.middle, r: ${A}.slots.right })`);
    await touch('touchStart', [pt(2, m.x, m.y)]); await sleep(100); await touch('touchEnd', []); await sleep(100);
    await touch('touchStart', [pt(3, r.x, r.y)]); await sleep(100); await touch('touchEnd', []); await sleep(100);
    const slots1 = await ev(`({ m: ${A}.slots.middle, r: ${A}.slots.right })`);
    console.log('   slots', JSON.stringify(slots0), JSON.stringify(slots1));
    check(`${w}x${h}: #act-m fires the middle power when armed`, slots0.m.ready === true && slots1.m.cooldown > 0, `cd ${slots0.m.cooldown} -> ${slots1.m.cooldown}`);
    check(`${w}x${h}: #act-r fires the right power when armed`, slots0.r.ready === true && slots1.r.cooldown > 0, `cd ${slots0.r.cooldown} -> ${slots1.r.cooldown}`);
    // 4. finger 1 drags the paddle on the canvas while finger 2 holds/taps buttons: paddle follows finger 1 only
    await ev(`${A}.spawnTestPowerup('L')`);
    const cv = await ev(`(() => { const b = document.querySelector('canvas').getBoundingClientRect(); return { l: b.left, w: b.width, t: b.top, h: b.height }; })()`);
    const y = cv.t + cv.h * 0.5, x0 = cv.l + cv.w * 0.3, x1 = cv.l + cv.w * 0.7;
    const xs = i => x0 + (x1 - x0) * i / 8, track = [];
    await touch('touchStart', [pt(10, x0, y)]); await sleep(80);
    const pX0 = await ev(`${A}.paddleX`);
    for (let i = 1; i <= 4; i++) { await touch('touchMove', [pt(10, xs(i), y)]); await sleep(30); track.push(await ev(`${A}.paddleX`)); }
    await touch('touchStart', [pt(10, xs(4), y), pt(11, l.x, l.y)]); await sleep(60);          // finger 2 presses the weapon button
    for (let i = 5; i <= 7; i++) { await touch('touchMove', [pt(10, xs(i), y), pt(11, l.x, l.y)]); await sleep(30); track.push(await ev(`${A}.paddleX`)); }
    await touch('touchStart', [pt(10, xs(7), y), pt(11, l.x, l.y), pt(12, r.x, r.y)]); await sleep(60);   // finger 3 presses the strike button
    for (let i = 8; i <= 8; i++) { await touch('touchMove', [pt(10, xs(i), y), pt(11, l.x, l.y), pt(12, r.x, r.y)]); await sleep(30); track.push(await ev(`${A}.paddleX`)); }
    const pEnd = track[track.length - 1];
    await touch('touchEnd', []); await sleep(100);
    const moved = track;
    const maxStep = Math.max(...moved.map((v, i) => Math.abs(v - (i ? moved[i - 1] : pX0))));
    const monotonic = moved.every((v, i) => i === 0 || v >= moved[i - 1] - 1e-6);
    const span = moved[moved.length - 1] - pX0;
    check(`${w}x${h}: paddle follows finger 1 smoothly while button fingers are down (no jump to button X)`, monotonic && span > 1 && maxStep < span * 0.6, `x ${pX0.toFixed(2)} -> ${moved[moved.length - 1].toFixed(2)}, max step ${maxStep.toFixed(2)}, end ${pEnd.toFixed(2)}`);
    const stuck = await ev(`${A}.heldKeys`);
    check(`${w}x${h}: all touch buttons released cleanly`, stuck.length === 0, JSON.stringify(stuck));
    // 5. hybrid touch+keyboard: releasing Z does not cancel held FIRE, and releasing FIRE does not cancel held Z
    await touch('touchStart', [pt(15, l.x, l.y)]); await sleep(60);
    await S('Input.dispatchKeyEvent', { type: 'keyDown', code: 'KeyZ', key: 'z' }); await sleep(40);
    await S('Input.dispatchKeyEvent', { type: 'keyUp', code: 'KeyZ', key: 'z' }); await sleep(40);
    const heldAfterKeyUp = await ev(`${A}.heldKeys.includes('KeyZ')`);
    await touch('touchEnd', []); await sleep(60);
    const heldAfterTouchUp = await ev(`${A}.heldKeys.includes('KeyZ')`);
    await S('Input.dispatchKeyEvent', { type: 'keyDown', code: 'KeyZ', key: 'z' }); await sleep(40);
    await touch('touchStart', [pt(16, l.x, l.y)]); await sleep(40);
    await touch('touchEnd', []); await sleep(40);
    const heldAfterTouchRelease = await ev(`${A}.heldKeys.includes('KeyZ')`);
    await S('Input.dispatchKeyEvent', { type: 'keyUp', code: 'KeyZ', key: 'z' }); await sleep(40);
    const heldAfterBothUp = await ev(`${A}.heldKeys.includes('KeyZ')`);
    check(`${w}x${h}: touch FIRE and keyboard Z holds are independent`,
      heldAfterKeyUp === true && heldAfterTouchUp === false && heldAfterTouchRelease === true && heldAfterBothUp === false,
      `afterKeyUp=${heldAfterKeyUp} afterTouchUp=${heldAfterTouchUp} afterTouchRel=${heldAfterTouchRelease} afterBothUp=${heldAfterBothUp}`);
    if (shotsDir && w === 844) { /* no shot */ }
  }
}
check('zero console/page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
console.log(measureOnly ? '\n(measure only)' : `\n${passed} passed, ${failed} failed`);
const gone = new Promise(r => proc.on('exit', r)); proc.kill(); await gone; server.close(); fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
process.exit(measureOnly || failed === 0 ? 0 : 1);
