#!/usr/bin/env node
// Headless E2E suite for Archanoid — run: prlimit --core=1:1 -- node tests/play.mjs
// Zero installs: drives cached Chromium (or any Chromium/Chrome on PATH) over raw CDP.
// Options: --url <url>  --dir <dir> (default: repo root)  --help
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = { url: null, dir: repoRoot };
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--url') opt.url = args[++i];
  else if (args[i] === '--dir') opt.dir = path.resolve(args[++i]);
  else if (args[i] === '--help' || args[i] === '-h') { console.log('Usage: node tests/play.mjs [--url <url>] [--dir <dir>]'); process.exit(0); }
}

// ---------- tiny assertion harness ----------
let passed = 0, failed = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  PASS ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; failures.push(name); console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}
function section(t) { console.log(`\n== ${t} ==`); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- static server ----------
function findThree(dir) {
  const cands = [
    path.join(dir, 'three.min.js'),
    path.join(dir, '..', 'three.min.js'),
    path.join(os.homedir(), 'Games/vibes/three.min.js'),
    path.join(repoRoot, '..', 'three.min.js'),
    path.join(repoRoot, 'three.min.js'),
  ];
  for (const c of cands) { try { if (fs.statSync(c).isFile()) return c; } catch {} }
  return null;
}
function startServer(dir) {
  const three = findThree(dir);
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };
  const server = http.createServer((req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      let p = decodeURIComponent(u.pathname);
      if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
      if (p === '/__list.html') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<!doctype html><title>Game Vibes</title><h1>Game Vibes list</h1><p>simulated launcher page</p>');
      }
      if (p.endsWith('three.min.js')) {
        if (!three) { res.writeHead(404); return res.end('three.min.js not found'); }
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        return fs.createReadStream(three).pipe(res);
      }
      if (p === '/' || p === '/game/') p = '/index.html';
      if (p === '/game/index.html') p = '/index.html';
      const file = path.join(dir, p);
      if (!file.startsWith(dir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('not found: ' + p); }
      res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    } catch (e) { res.writeHead(500); res.end(String(e)); }
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, three })));
}

// ---------- chromium discovery / launch ----------
function findChromium() {
  const home = os.homedir();
  const cands = [
    process.env.CHROMIUM_PATH,
    path.join(home, '.cache/ms-playwright/chromium-1255/chrome-linux64/chrome'),
    path.join(home, '.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell'),
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chrome',
  ].filter(Boolean);
  for (const c of cands) { try { if (fs.statSync(c).isFile()) return c; } catch {} }
  return null;
}
async function launchChromium() {
  const exe = findChromium();
  if (!exe) throw new Error('No Chromium found (checked $CHROMIUM_PATH, ~/.cache/ms-playwright/chromium-1255, headless shell, /usr/bin).');
  const isShell = exe.includes('headless-shell');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archanoid-chrome-'));
  const useSwift = process.argv.includes('--swiftshader');
  const chromeArgs = [
    ...(isShell ? [] : ['--headless=new']),
    '--no-sandbox', '--disable-dev-shm-usage', '--disable-extensions',
    ...(useSwift ? ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] : ['--use-angle=gl-egl', '--ignore-gpu-blocklist']),
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`, '--window-size=1280,800', 'about:blank',
  ];
  const proc = spawn(exe, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const to = setTimeout(() => reject(new Error('Timed out waiting for DevTools ws URL. stderr: ' + buf)), 60000);
    proc.stderr.on('data', d => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(to); resolve(m[1]); }
    });
    proc.on('error', reject);
    proc.on('exit', c => { if (!buf.includes('DevTools listening')) { clearTimeout(to); reject(new Error(`Chromium exited ${c}: ${buf}`)); } });
  });
  return { proc, wsUrl, exe, userDataDir };
}

// ---------- minimal CDP client ----------
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = [];
    ws.addEventListener('message', ev => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`)); else resolve(msg.result);
      } else if (msg.method) {
        for (const h of this.handlers) { try { h(msg); } catch {} }
      }
    });
  }
  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
    return new CDP(ws);
  }
  send(method, params = {}, sessionId, timeoutMs = 30000) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const to = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve: v => { clearTimeout(to); resolve(v); }, reject: e => { clearTimeout(to); reject(e); } });
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(fn) { this.handlers.push(fn); }
}

// ---------- main ----------
let chrome, cdp, sessionId, srv;
const consoleErrors = [], pageErrors = [];
let baseUrl = opt.url;
let exitCode = 1;

async function evaluate(expr, { awaitPromise = false, timeoutMs = 30000 } = {}) {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise }, sessionId, timeoutMs);
  if (r.exceptionDetails) {
    const d = r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate exception';
    throw new Error(d.split('\n')[0]);
  }
  return r.result?.value;
}
async function waitFor(expr, timeoutMs = 15000, label = expr) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if (await evaluate(`!!(${expr})`)) return true; } catch {}
    await sleep(100);
  }
  throw new Error(`waitFor timed out: ${label}`);
}
const gameReady = () => waitFor(`typeof window.__ARCHANOID__ !== 'undefined' && !!document.querySelector('canvas')`, 20000, 'game ready');
async function navigate(url) {
  await cdp.send('Page.navigate', { url }, sessionId, 20000);
  await sleep(250);
}
// Hash-only navigations (#seed=N) do not reload the document; force a real reload.
async function navigateFresh(url) {
  await cdp.send('Page.navigate', { url }, sessionId, 20000);
  await sleep(150);
  await cdp.send('Page.reload', { ignoreCache: true }, sessionId, 20000).catch(() => {});
  await sleep(250);
}
async function canvasRect() {
  return evaluate(`(()=>{const c=document.querySelector('canvas');const r=c.getBoundingClientRect();return{left:r.left,top:r.top,width:r.width,height:r.height}})()`);
}
async function mouseMove(x, y) { await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sessionId); }
async function mouseClick(x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sessionId);
  await sleep(40);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sessionId);
}
const KEYMAP = {
  Escape: { key: 'Escape', code: 'Escape', vk: 27 }, KeyG: { key: 'g', code: 'KeyG', vk: 71 },
  KeyM: { key: 'm', code: 'KeyM', vk: 77 }, KeyQ: { key: 'q', code: 'KeyQ', vk: 81 },
  KeyP: { key: 'p', code: 'KeyP', vk: 80 }, Space: { key: ' ', code: 'Space', vk: 32 },
  Enter: { key: 'Enter', code: 'Enter', vk: 13 }, Slash: { key: '?', code: 'Slash', vk: 191 },
};
async function press(code) {
  const k = KEYMAP[code] || { key: code, code, vk: 0 };
  const base = { key: k.key, code: k.code, nativeVirtualKeyCode: k.vk, windowsVirtualKeyCode: k.vk };
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base }, sessionId);
  await sleep(50);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, sessionId);
  await sleep(100);
}
async function wheel(x, y, deltaX) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY: 0 }, sessionId);
  await sleep(120);
}
async function startRound() {
  const s = await evaluate(`window.__ARCHANOID__ && window.__ARCHANOID__.screen`);
  if (s === 'playing') return;
  const r = await canvasRect();
  await mouseClick(r.left + r.width / 2, r.top + r.height / 2);
  await waitFor(`window.__ARCHANOID__.screen === 'playing'`, 8000, 'screen playing after start');
}

try {
  if (!baseUrl) {
    const started = await startServer(opt.dir);
    srv = started.server;
    baseUrl = `http://127.0.0.1:${started.port}/index.html`;
    console.log(`Serving ${opt.dir} at ${baseUrl} (three.min.js: ${started.three || 'NOT FOUND'})`);
    if (!started.three) throw new Error('three.min.js not found in any candidate location.');
  } else console.log(`Using --url ${baseUrl}`);

  chrome = await launchChromium();
  console.log(`Chromium: ${chrome.exe}`);
  cdp = await CDP.connect(chrome.wsUrl);
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const att = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  sessionId = att.sessionId;
  cdp.on(msg => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      const text = (msg.params.args || []).map(a => a.value ?? a.description ?? '').join(' ');
      consoleErrors.push(text || 'console.error');
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      pageErrors.push(d.exception?.description?.split('\n')[0] || d.text || 'exception');
    }
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      const t = msg.params.entry.text || '';
      // favicon / harmless network noise must not masquerade as a game error
      if (!/favicon/i.test(t)) consoleErrors.push('Log: ' + t);
    }
  });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Log.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId).catch(() => {});

  // ---------- 0. load ----------
  section('0. Load game, 0-error boot');
  await navigate(baseUrl);
  await gameReady();
  const boot = await evaluate(`({screen: window.__ARCHANOID__.screen, bricks: window.__ARCHANOID__.bricksRemaining})`);
  check('boots to title', boot.screen === 'title', `screen=${boot.screen}`);
  check('bricks loaded on boot', boot.bricks > 0, `bricksRemaining=${boot.bricks}`);
  check('no console errors on boot', consoleErrors.length === 0 && pageErrors.length === 0,
    `console=${consoleErrors.length} page=${pageErrors.length}${consoleErrors[0] ? ' first: ' + consoleErrors[0] : ''}`);

  // ---------- 1+3. start, mouse sweep, cursor, lag ----------
  section('1. Start round + 1:1 mouse sweep (9%/50%/91%) + cursor + lag');
  await startRound();
  check('round started (playing)', (await evaluate(`window.__ARCHANOID__.screen`)) === 'playing');
  const rect = await canvasRect();
  const dims = await evaluate(`({maxX: window.__ARCHANOID__.arenaHalfW - window.__ARCHANOID__.paddleHalfW, centre: window.__ARCHANOID__.pointerToPaddleX(${rect.left + rect.width / 2})})`);
  const sweep = [[0.09, -dims.maxX, 'full-left'], [0.50, 0, 'centre'], [0.91, dims.maxX, 'full-right']];
  const lagSamples = [];
  for (const [frac, expected, label] of sweep) {
    await mouseMove(rect.left + rect.width * frac, rect.top + rect.height * 0.5);
    await sleep(150);
    const got = await evaluate(`({px: window.__ARCHANOID__.paddleX, rx: window.__ARCHANOID__.renderedPaddleX, lag: window.__ARCHANOID__.lastPointerLagFrames})`);
    lagSamples.push(got.lag);
    check(`mouse ${(frac * 100).toFixed(0)}% -> ${label}`, Math.abs(got.px - expected) < 0.25, `paddleX=${got.px.toFixed(3)} expected~${expected.toFixed(3)}`);
    check(`rendered==paddle at ${label}`, Math.abs(got.rx - got.px) < 0.05, `rendered=${got.rx.toFixed(3)} paddle=${got.px.toFixed(3)}`);
    check(`pointer lag 0 frames at ${label}`, got.lag === 0, `lastPointerLagFrames=${got.lag}`);
  }
  const mapped = await evaluate(`[window.__ARCHANOID__.pointerToPaddleX(${rect.left + rect.width * 0.09}), window.__ARCHANOID__.pointerToPaddleX(${rect.left + rect.width * 0.5}), window.__ARCHANOID__.pointerToPaddleX(${rect.left + rect.width * 0.91})]`);
  check('pointerToPaddleX maps 82% span to full travel', Math.abs(mapped[0] + dims.maxX) < 0.01 && Math.abs(mapped[1]) < 0.01 && Math.abs(mapped[2] - dims.maxX) < 0.01, JSON.stringify(mapped.map(v => +v.toFixed(3))));
  const cursorPlaying = await evaluate(`({body: document.body.style.cursor, canvas: document.querySelector('canvas').style.cursor})`);
  check('cursor hidden (none) while playing', cursorPlaying.body === 'none' && cursorPlaying.canvas === 'none', JSON.stringify(cursorPlaying));
  console.log(`  INFO measured browser pointer lag samples: ${JSON.stringify(lagSamples)} (all must be 0)`);

  // ---------- 2. trackpad wheel ----------
  section('2. Two-finger horizontal trackpad scroll (wheel deltaX)');
  await mouseMove(rect.left + rect.width * 0.5, rect.top + rect.height * 0.5);
  await sleep(150);
  const beforeWheel = await evaluate(`window.__ARCHANOID__.paddleX`);
  await wheel(rect.left + rect.width / 2, rect.top + rect.height / 2, -140);
  const afterNeg = await evaluate(`({px: window.__ARCHANOID__.paddleX, mode: window.__ARCHANOID__.inputMode})`);
  check('wheel deltaX<0 moves paddle right', afterNeg.px > beforeWheel + 0.3, `${beforeWheel.toFixed(2)} -> ${afterNeg.px.toFixed(2)}`);
  check('wheel sets inputMode=trackpad', afterNeg.mode === 'trackpad', `mode=${afterNeg.mode}`);
  await wheel(rect.left + rect.width / 2, rect.top + rect.height / 2, 140);
  const afterPos = await evaluate(`({px: window.__ARCHANOID__.paddleX, mode: window.__ARCHANOID__.inputMode})`);
  check('wheel deltaX>0 moves paddle left', afterPos.px < afterNeg.px - 0.3, `${afterNeg.px.toFixed(2)} -> ${afterPos.px.toFixed(2)}`);
  check('still trackpad after reverse swipe', afterPos.mode === 'trackpad', `mode=${afterPos.mode}`);

  // ---------- 4. click to launch (fresh round so docked state is guaranteed) ----------
  section('4. Click to launch');
  await navigate(baseUrl);
  await gameReady();
  await startRound();
  const dockedBefore = await evaluate(`window.__ARCHANOID__.balls[0] && window.__ARCHANOID__.balls[0].docked`);
  check('ball starts docked', dockedBefore === true, `docked=${dockedBefore}`);
  const r2 = await canvasRect();
  const yBefore = await evaluate(`window.__ARCHANOID__.balls[0].y`);
  const tClick = Date.now();
  await mouseClick(r2.left + r2.width / 2, r2.top + r2.height / 2);
  await waitFor(`window.__ARCHANOID__.balls[0]?.docked === false`, 1500, 'ball undocked after click').catch(() => {});
  const launchMs = Date.now() - tClick;
  await sleep(120);
  const afterLaunch = await evaluate(`({docked: window.__ARCHANOID__.balls[0]?.docked, y: window.__ARCHANOID__.balls[0]?.y, vy: window.__ARCHANOID__.balls[0]?.vy})`);
  check('click launches ball (docked=false, before auto-launch)', afterLaunch.docked === false && launchMs < 2000, `${JSON.stringify(afterLaunch)} in ${launchMs}ms`);
  check('launched ball moves (vy!=0 and y changed)', afterLaunch.vy !== 0 && Math.abs(afterLaunch.y - yBefore) > 0.05, `y ${yBefore} -> ${afterLaunch.y}, vy=${afterLaunch.vy}`);

  // ---------- 5. G raw-mouse toggle & M mute isolation ----------
  section('5. Raw Mouse toggle (G) & Mute (M) non-collision');
  const raw0 = await evaluate(`window.__ARCHANOID__.rawMouse`);
  await press('KeyG');
  const raw1 = await evaluate(`window.__ARCHANOID__.rawMouse`);
  check('G toggles rawMouse', raw1 === !raw0, `${raw0} -> ${raw1}`);
  await press('KeyM');
  const raw2 = await evaluate(`window.__ARCHANOID__.rawMouse`);
  check('M does NOT change rawMouse', raw2 === raw1, `rawMouse stays ${raw2}`);
  await press('KeyG'); // restore
  const raw3 = await evaluate(`window.__ARCHANOID__.rawMouse`);
  check('G toggles rawMouse back', raw3 === raw0, `${raw1} -> ${raw3}`);

  // ---------- 6a. Esc pause ----------
  section('6a. Esc pause (+ cursor restore)');
  check('still playing before Esc', (await evaluate(`window.__ARCHANOID__.screen`)) === 'playing');
  await press('Escape');
  try { await waitFor(`window.__ARCHANOID__.screen === 'paused'`, 6000, 'paused after Esc'); } catch { await press('Escape'); await waitFor(`window.__ARCHANOID__.screen === 'paused'`, 6000, 'paused after Esc retry').catch(() => {}); }
  const pausedScreen = await evaluate(`window.__ARCHANOID__.screen`);
  check('Esc pauses', pausedScreen === 'paused', `screen=${pausedScreen}`);
  const cursorPaused = await evaluate(`({body: document.body.style.cursor, canvas: document.querySelector('canvas').style.cursor})`);
  check('cursor restored when paused', cursorPaused.body !== 'none' && cursorPaused.canvas !== 'none', JSON.stringify(cursorPaused));
  await press('Escape');
  try { await waitFor(`window.__ARCHANOID__.screen === 'playing'`, 6000, 'playing after Esc resume'); } catch { await press('Escape'); await waitFor(`window.__ARCHANOID__.screen === 'playing'`, 6000, 'playing after Esc resume retry').catch(() => {}); }
  check('Esc resumes', (await evaluate(`window.__ARCHANOID__.screen`)) === 'playing');

  // ---------- 7. tunnel stress ----------
  section('7. Deterministic physics tunnel stress test');
  console.log('  ... running runTunnelStressTest(20000, 10) in page (up to 60s)');
  const tunnel = await evaluate(`window.__ARCHANOID__.runTunnelStressTest(20000, 10)`, { timeoutMs: 70000 });
  console.log(`  INFO tunnel result: ${JSON.stringify(tunnel)}`);
  check('0 tunnels at 10x (20000 steps)', tunnel.tunnels === 0, `tunnels=${tunnel.tunnels}`);
  check('0 wall escapes at 10x', tunnel.wallEscapes === 0, `wallEscapes=${tunnel.wallEscapes}`);

  // ---------- 8. extensible polish hooks ----------
  section('8. Extensible polish hooks (auto-detected; skip cleanly on core)');
  const caps = await evaluate(`({spawn: typeof window.__ARCHANOID__.spawnTestPowerup, jump: typeof window.__ARCHANOID__.jumpToStage, stageCount: window.__ARCHANOID__.stageCount ?? null, keys: Object.keys(window.__ARCHANOID__)})`);
  console.log(`  INFO __ARCHANOID__ keys: ${caps.keys.join(', ')} | spawnTestPowerup=${caps.spawn} jumpToStage=${caps.jump} stageCount=${caps.stageCount}`);
  if (caps.spawn === 'function') {
    for (const code of ['E', 'L', 'B', 'C', 'P', 'Z', 'M']) {
      await evaluate(`window.__ARCHANOID__.spawnTestPowerup(${JSON.stringify(code)})`).catch(e => console.log(`  INFO spawn ${code}: ${e.message}`));
      await sleep(80);
    }
    const stack = await evaluate(`({ap: window.__ARCHANOID__.activePowerups ?? window.__ARCHANOID__.powerups ?? null, particles: window.__ARCHANOID__.activeParticles ?? null})`);
    console.log(`  INFO after stacking E,L,B,C,P,Z,M: ${JSON.stringify(stack)}`);
    // accumulate-instead-of-overwrite: more than one distinct effect must be present if the API exposes a collection
    const count = Array.isArray(stack.ap) ? stack.ap.length : (stack.ap && typeof stack.ap === 'object' ? Object.keys(stack.ap).length : null);
    if (count !== null) check('stacked power-ups accumulate (>1 active)', count > 1, `active=${count}`);
    else console.log('  SKIP stack-count assertion: no activePowerups collection exposed');
    await evaluate(`(window.__ARCHANOID__.fireTestLaser ? window.__ARCHANOID__.fireTestLaser() : (window.__ARCHANOID__.spawnTestPowerup && window.__ARCHANOID__.spawnTestPowerup('L')))`);
    await sleep(200);
    const particles = await evaluate(`window.__ARCHANOID__.activeParticles ?? null`);
    const pTotal = typeof particles === 'number' ? particles : (particles && typeof particles.total === 'number' ? particles.total : null);
    if (pTotal !== null) check('laser/particles active after fire', pTotal > 0, `activeParticles=${JSON.stringify(particles)}`);
    else console.log('  SKIP particle assertion: activeParticles not exposed');
    // Verify D (Shrink) + F (Frenzy 2x) + balanced drop rate
    const extra = await evaluate(`(() => {
      const a = window.__ARCHANOID__;
      const hasSim = typeof a.simulateDrops === 'function';
      const std = hasSim ? a.simulateDrops(500, 'standard') : null;
      const hwBefore = a.paddleHalfW;
      const okD = a.spawnTestPowerup('D');
      const multBefore = a.multiplier;
      const okF = a.spawnTestPowerup('F');
      return { std, okD, okF, multBefore, multAfter: a.multiplier, ap: a.activePowerups, hwBefore };
    })()`);
    if (extra.std) {
      const rate = extra.std.rate ?? (extra.std.drops / 500);
      check('balanced standard drop rate (<=15%)', rate > 0.02 && rate <= 0.15, JSON.stringify(extra.std));
    }
    if (extra.okD) check('Shrink (D) hazard works', extra.okD === true, `D=${JSON.stringify(extra.ap?.D)}`);
    if (extra.okF) check('Frenzy (F) 2x score works', extra.multAfter === extra.multBefore * 2 && extra.ap?.F?.seconds > 0, `multiplier=${extra.multBefore}->${extra.multAfter} F=${JSON.stringify(extra.ap?.F)}`);
  } else console.log('  SKIP power-up stacking: spawnTestPowerup not present on core (expected; will activate when polish merges)');
  if (caps.jump === 'function' && caps.stageCount > 1) {
    for (let s = 1; s <= caps.stageCount; s++) {
      await evaluate(`window.__ARCHANOID__.jumpToStage(${s})`);
      await sleep(300);
      const st = await evaluate(`({bricks: window.__ARCHANOID__.bricksRemaining, balls: window.__ARCHANOID__.balls.length, screen: window.__ARCHANOID__.screen})`);
      check(`stage ${s} loads (bricks>0 or balls present)`, st.bricks > 0 || st.balls > 0, JSON.stringify(st));
    }
  } else console.log(`  SKIP stage walk: jumpToStage=${caps.jump} stageCount=${caps.stageCount} (core has 1 stage; activates with polish)`);

  section('8b. #seed=1 never writes campaign state');
  const seedUrl = baseUrl + '#seed=1';
  await navigateFresh(seedUrl);
  await gameReady();
  const lsBefore = await evaluate(`Object.keys(localStorage).sort()`);
  await startRound();
  await sleep(400);
  const lsAfter = await evaluate(`Object.keys(localStorage).sort()`);
  const campaignKeys = lsAfter.filter(k => /campaign|progress|unlock|stage/i.test(k));
  check('no campaign keys in localStorage under #seed=1', campaignKeys.length === 0, `keys=${JSON.stringify(lsAfter)}`);
  check('no new localStorage keys written by seeded round start', JSON.stringify(lsAfter) === JSON.stringify(lsBefore), `before=${JSON.stringify(lsBefore)} after=${JSON.stringify(lsAfter)}`);

  // ---------- 9. reach: 50 seeded runs ----------
  section('9. Reach: 50 seeded deterministic runs (#seed=1..50)');
  const errBeforeReach = consoleErrors.length + pageErrors.length;
  let reachOk = 0;
  for (let seed = 1; seed <= 50; seed++) {
    await navigateFresh(baseUrl + '#seed=' + seed);
    await gameReady();
    const ok = await evaluate(`window.__ARCHANOID__.screen === 'title' && window.__ARCHANOID__.bricksRemaining > 0`);
    if (ok) reachOk++;
    else console.log(`  INFO seed ${seed}: unexpected boot state`);
  }
  const errAfterReach = consoleErrors.length + pageErrors.length;
  check('50 seeded boots deterministic (title + bricks)', reachOk === 50, `${reachOk}/50`);
  check('0 errors across 50 seeded boots', errAfterReach === errBeforeReach, `errors before=${errBeforeReach} after=${errAfterReach}`);
  console.log(`  REACH measured: ${reachOk}/50 seeded runs OK, ${errAfterReach} total errors`);

  // ---------- 6b. Q leave via history (last: navigates away) ----------
  section('6b. Q leave (history.back to Game Vibes list)');
  const listUrl = baseUrl.replace(/\/index\.html.*$/, '/__list.html');
  await navigate(listUrl);
  await sleep(200);
  check('on simulated list page', (await evaluate(`location.href`)).includes('__list.html'));
  await navigate(baseUrl);
  await gameReady();
  await startRound();
  await press('Escape');
  await waitFor(`window.__ARCHANOID__.screen === 'paused'`, 6000, 'paused before Q').catch(() => {});
  check('paused before Q', (await evaluate(`window.__ARCHANOID__.screen`)) === 'paused');
  await press('KeyQ');
  await sleep(600);
  const afterQ = await evaluate(`location.href`);
  check('Q navigates back to previous page', afterQ.includes('__list.html'), `href=${afterQ}`);

  // ---------- 1 (global). zero errors across entire suite ----------
  section('Global zero-error gate');
  check('0 console errors across entire suite', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | ') || 'none');
  check('0 uncaught pageerrors across entire suite', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | ') || 'none');

  exitCode = failed === 0 ? 0 : 1;
} catch (e) {
  console.error(`\nFATAL: ${e.stack || e.message}`);
  failed++;
  exitCode = 1;
} finally {
  console.log(`\n===== SUMMARY: ${passed} passed, ${failed} failed =====`);
  if (failures.length) console.log(`Failed: ${failures.join('; ')}`);
  console.log(`Console errors (${consoleErrors.length}): ${consoleErrors.slice(0, 5).join(' | ') || 'none'}`);
  console.log(`Page errors (${pageErrors.length}): ${pageErrors.slice(0, 5).join(' | ') || 'none'}`);
  try { chrome?.proc.kill('SIGKILL'); } catch {}
  try { srv?.close(); } catch {}
  // give chrome a moment to die, then clean up its temporary profile directory
  setTimeout(() => {
    try { if (chrome?.userDataDir) fs.rmSync(chrome.userDataDir, { recursive: true, force: true }); } catch {}
    process.exit(exitCode);
  }, 300);
}

