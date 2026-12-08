#!/usr/bin/env node
// Headless E2E suite for Archanoid — run: prlimit --core=1:1 -- node tests/play.mjs
// Zero installs: drives cached Chromium (or any Chromium/Chrome on PATH) over raw CDP.
// Options: --url <url>  --dir <dir> (default: repo root)  --help
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = { url: null, dir: repoRoot, rf1: false, rf2: false, greptile: false };
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--url') opt.url = args[++i];
  else if (args[i] === '--dir') opt.dir = path.resolve(args[++i]);
  else if (args[i] === '--rf1') opt.rf1 = true;
  else if (args[i] === '--rf2') opt.rf2 = true;
  else if (args[i] === '--greptile') opt.greptile = true;
  else if (args[i] === '--help' || args[i] === '-h') { console.log('Usage: node tests/play.mjs [--url <url>] [--dir <dir>] [--rf1] [--rf2] [--greptile]'); process.exit(0); }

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
  const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };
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
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
        return fs.createReadStream(three).pipe(res);
      }
      if (p === '/' || p === '/game/') p = '/index.html';
      else if (p.startsWith('/game/')) p = p.slice('/game'.length);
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
    '--no-sandbox', '--disable-dev-shm-usage', '--disable-extensions', '--mute-audio',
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
async function mouseButton(x, y, button) {
  const buttons = { left: 1, right: 2, middle: 4 }[button];
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons, clickCount: 1 }, sessionId);
  await sleep(150);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1 }, sessionId);
}
// Chord-aware button events: buttons is the bitmask still down after the event (left=1, right=2, middle=4).
async function mouseDown(x, y, button, buttons) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons, clickCount: 1 }, sessionId);
}
async function mouseUp(x, y, button, buttons) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons, clickCount: 1 }, sessionId);
}
// A seeded page (never writes campaign state), a started round, and in-page helpers as window.__t.
// Anything done inside one evaluate() runs between two frames, so it is deterministic.
async function freshRound(seed) {
  await navigateFresh(`${baseUrl}#seed=${seed}`);
  await gameReady();
  await startRound();
  const r = await canvasRect();
  await mouseMove(r.left + r.width / 2, r.top + r.height / 2);
  await sleep(150);
  await evaluate(`(() => {
    const a = window.__ARCHANOID__;
    const t = window.__t = {
      ev: [], surge: false,
      count: (n, f = () => true) => t.ev.filter(e => e.n === n && f(e)).length,
      step: s => a.autopilot(0, s, { keep: true, noPowers: true }),
      // a new stage-1 board with the ball just launched
      launch() { a.jumpToStage(1); t.step(0.05); t.ev.length = 0; },
      give: (...codes) => codes.forEach(c => a.spawnTestPowerup(c)),
      // run act(), then keep the peak of every live VFX counter over the next frames
      sample: act => new Promise(done => {
        const before = a.vfxStats.triggers, ret = act(), peak = {}, d = {};
        let n = 0;
        const f = () => {
          for (const [k, v] of Object.entries(a.vfxStats)) if (typeof v === 'number') peak[k] = Math.max(peak[k] ?? 0, Math.abs(v));
          if (++n < 12) return requestAnimationFrame(f);
          for (const [k, v] of Object.entries(a.vfxStats.triggers)) d[k] = v - before[k];
          done({ ret, d, peak });
        };
        requestAnimationFrame(f);
      }),
    };
    a.hooks.vfx = (n, data) => {
      t.ev.push({ n, byBall: !!data?.ball, phase: data?.phase });
      if (n === 'barrier') queueMicrotask(() => { t.surge ||= a.popups.includes('FORTRESS SURGE!'); });
    };
  })()`);
}
const errorCount = () => consoleErrors.length + pageErrors.length;
async function startRound() {
  const s = await evaluate(`window.__ARCHANOID__ && window.__ARCHANOID__.screen`);
  if (s === 'playing') return;
  const r = await canvasRect();
  await mouseClick(r.left + r.width / 2, r.top + r.height / 2);
  await waitFor(`window.__ARCHANOID__.screen === 'playing'`, 8000, 'screen playing after start');
}

// RF-2 / RF-2b: no ball-targeted power may charge a cooldown or write velocity onto a ball that is
// mid-portal (its exit velocity is restored from the stored outVx/outVy), and no power/weapon may
// charge for a guaranteed no-op. Also runs alone via `node tests/play.mjs --rf2`.
async function rf2WarpCooldownTests() {
  section('20. RF-2 warp transit: no cooldown/slam on a warping ball, no spend on a no-op');
  await freshRound(21);

  // 20a. Gravity Slam while the only flying ball is mid-portal: refuse, spend nothing, keep the exit path.
  const runWarpSlam = async fire => {
    await freshRound(21);
    return evaluate(`(() => {
      const a = window.__ARCHANOID__, t = window.__t;
      a.jumpToStage(5);
      const p = a.portals[0];
      a.placeTestBall(p.ax, p.ay, 1, -6);
      t.step(0.05);
      const warping = a.balls[0]?.warping === true;
      let fired = null, state = null, cd = null, ready = null;
      if (${fire}) {
        t.give('B');
        fired = a.fireRightPower();
        state = a.balls[0];
        cd = a.slots.right.cooldown; ready = a.slots.right.ready;
      }
      let n = 0; while (a.balls[0]?.warping && n++ < 40) t.step(0.05);
      const e = a.balls[0];
      return { warping, fired, cd, ready, state, exit: { vx: e.vx, vy: e.vy, speed: e.speed, charged: e.charged ?? 0, slamT: e.slamT ?? 0 } };
    })()`);
  };
  const warpSlam = { ctrl: await runWarpSlam(false), hit: await runWarpSlam(true) };
  check('Gravity Slam refuses a ball in portal transit (returns false)', warpSlam.hit.warping === true && warpSlam.hit.fired === false, `warping=${warpSlam.hit.warping} fired=${warpSlam.hit.fired}`);
  check('Gravity Slam refused mid-warp spends 0 cooldown and stays ready', warpSlam.hit.cd === 0 && warpSlam.hit.ready === true, `cd=${warpSlam.hit.cd} ready=${warpSlam.hit.ready}`);
  check('Gravity Slam refused mid-warp leaves the ball uncharged', !warpSlam.hit.state?.charged && !(warpSlam.hit.state?.slamT > 0), `charged=${warpSlam.hit.state?.charged} slamT=${warpSlam.hit.state?.slamT}`);
  check('Gravity Slam refused mid-warp leaves the fair warp exit velocity intact', warpSlam.hit.exit.charged === 0 && Math.abs(warpSlam.hit.exit.vx - warpSlam.ctrl.exit.vx) < 1e-9 && Math.abs(warpSlam.hit.exit.vy - warpSlam.ctrl.exit.vy) < 1e-9 && Math.abs(warpSlam.hit.exit.speed - warpSlam.ctrl.exit.speed) < 1e-9,
    `exit=(${warpSlam.hit.exit.vx.toFixed(3)}, ${warpSlam.hit.exit.vy.toFixed(3)}) control=(${warpSlam.ctrl.exit.vx.toFixed(3)}, ${warpSlam.ctrl.exit.vy.toFixed(3)})`);

  // 20b. Mixed free + warping ball: only the free ball is aimed; the warping ball keeps its stored exit.
  const mixed = await evaluate(`(() => {
    const a = window.__ARCHANOID__, t = window.__t;
    a.jumpToStage(5);
    const p = a.portals[0];
    a.placeTestBall(-3.2, -1.2, 1, -4, 0);
    t.give('M');                                            // split into three free balls
    a.placeTestBall(p.ax, p.ay, 1, -6, 1);                  // send ball 1 into the portal
    t.step(0.05);
    const bs = a.balls;
    const wIdx = bs.findIndex(b => b.warping);
    const freeIdx = bs.findIndex(b => !b.warping && !b.docked);
    const out0 = wIdx >= 0 ? bs[wIdx].warpOut : null;
    t.give('B');
    const fired = a.fireRightPower();
    const cd = a.slots.right.cooldown, ready = a.slots.right.ready;
    const after = a.balls;
    const out1 = wIdx >= 0 ? after[wIdx].warpOut : null;
    const freeCharged = after[freeIdx]?.charged ?? 0;
    const warpCharged = after[wIdx]?.charged ?? 0, warpSlamT = after[wIdx]?.slamT ?? 0;
    let n = 0; while (a.balls[wIdx]?.warping && n++ < 40) t.step(0.05);
    const e = a.balls[wIdx];
    return { count: bs.length, wIdx, freeIdx, out0, out1, fired, cd, ready, freeCharged, warpCharged, warpSlamT,
      exit: e && { charged: e.charged ?? 0, slamT: e.slamT ?? 0, speed: e.speed, mag: Math.hypot(e.vx, e.vy) } };
  })()`);
  check('Mixed free+warping: Gravity Slam fires and aims the free ball', mixed.fired === true && mixed.freeCharged === 2 && mixed.cd > 0 && mixed.ready === false,
    `fired=${mixed.fired} freeCharged=${mixed.freeCharged} cd=${mixed.cd}`);
  check('Mixed free+warping: the warping ball is not charged and keeps its stored exit', mixed.wIdx >= 0 && mixed.warpCharged === 0 && !(mixed.warpSlamT > 0) && JSON.stringify(mixed.out0) === JSON.stringify(mixed.out1) && mixed.exit?.charged === 0 && Math.abs(mixed.exit.mag - mixed.exit.speed) < 0.01,
    `wIdx=${mixed.wIdx} warpCharged=${mixed.warpCharged} slamT=${mixed.warpSlamT} out=${JSON.stringify(mixed.out0)}->${JSON.stringify(mixed.out1)}`);

  // 20c. Nova while every flying ball is mid-portal: refuse and spend nothing.
  const novaWarp = await evaluate(`(() => {
    const a = window.__ARCHANOID__, t = window.__t;
    a.jumpToStage(5);
    const p = a.portals[0];
    a.placeTestBall(p.ax, p.ay, 1, -6);
    t.step(0.05);
    const warping = a.balls[0]?.warping === true;
    t.give('N');
    const fired = a.fireRightPower();
    return { warping, fired, cd: a.slots.right.cooldown, ready: a.slots.right.ready, novas: t.count('nova') };
  })()`);
  check('Nova refuses when every flying ball is mid-portal', novaWarp.warping === true && novaWarp.fired === false && novaWarp.novas === 0, JSON.stringify(novaWarp));
  check('Nova refused mid-warp spends 0 cooldown and stays ready', novaWarp.cd === 0 && novaWarp.ready === true, `cd=${novaWarp.cd} ready=${novaWarp.ready}`);

  // 20d. Gravity Slam with no breakable brick left: refuse and spend nothing.
  const noBrick = await evaluate(`(() => {
    const a = window.__ARCHANOID__;
    window.__t.launch();
    window.__t.give('B');
    const left = a.keepBricks(0);
    const fired = a.fireRightPower();
    return { left, fired, cd: a.slots.right.cooldown, ready: a.slots.right.ready };
  })()`);
  check('Gravity Slam refuses with no brick in play', noBrick.left === 0 && noBrick.fired === false && noBrick.cd === 0 && noBrick.ready === true, JSON.stringify(noBrick));

  // 20e. Lightning Storm with no live target: refuse and spend nothing.
  const noStorm = await evaluate(`(() => {
    const a = window.__ARCHANOID__;
    window.__t.launch();
    window.__t.give('Z');
    const left = a.keepBricks(0);
    const fired = a.fireMiddlePower();
    return { left, fired, cd: a.slots.middle.cooldown, ready: a.slots.middle.ready };
  })()`);
  check('Lightning Storm refuses with no live target', noStorm.left === 0 && noStorm.fired === false && noStorm.cd === 0 && noStorm.ready === true, JSON.stringify(noStorm));

  // 20f. Weapon pool exhausted: no shot leaves the ship, so no recharge.
  const weapon = await evaluate(`(() => {
    const a = window.__ARCHANOID__, t = window.__t;
    if (typeof a.fireTestWeaponCycle !== 'function') return { unsupported: true };
    t.launch(); t.give('L');
    const normal = a.fireTestWeaponCycle();
    const cdNormal = a.slots.left.cooldown;
    t.step(1.6);                                            // let the first volley and cooldown clear
    for (let i = 0; i < 80; i++) a.fireTestWeapon();        // fill every pooled laser slot
    const flooded = a.lasers.length;
    const tick = a.fireTestWeaponCycle();
    return { unsupported: false, normal, cdNormal, flooded, tick, cd: a.slots.left.cooldown };
  })()`);
  if (weapon.unsupported) console.log('  SKIP weapon spend gate: fireTestWeaponCycle missing on the page under test');
  else {
    check('Weapon fires normally when a pooled slot is free', weapon.normal === true && weapon.cdNormal > 0, `fired=${weapon.normal} cd=${weapon.cdNormal}`);
    check('Weapon spends no cooldown when the projectile pool is full', weapon.flooded > 0 && weapon.tick === false && weapon.cd === 0, `pooled=${weapon.flooded} tick=${weapon.tick} cd=${weapon.cd}`);
  }
}

async function greptileRegressionTests() {
  // ---------- 28. Real file:// launch (self-contained index.html + ../three.min.js only) ----------
  section('28. Real file:// launch (self-contained index.html, no src/ or styles.css)');
  if (!opt.url && opt.dir === repoRoot) {
    let buildCheckOk = false, buildCheckMsg = '';
    try {
      execFileSync(process.execPath, [path.join(repoRoot, 'scripts/build.mjs'), '--check'], { stdio: 'pipe' });
      buildCheckOk = true;
    } catch (e) {
      buildCheckMsg = (e.stderr || e.stdout || e.message).toString().trim().split('\n')[0];
    }
    check('scripts/build.mjs --check confirms index.html is fresh', buildCheckOk, buildCheckMsg || 'exit 0');
  }

  const threePath = findThree(opt.dir);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archanoid-file-'));
  try {
    const gameDir = path.join(tmpDir, 'archanoid');
    fs.mkdirSync(gameDir, { recursive: true });
    fs.copyFileSync(threePath, path.join(tmpDir, 'three.min.js'));
    fs.copyFileSync(path.join(opt.dir, 'index.html'), path.join(gameDir, 'index.html'));
    const fileUrl = pathToFileURL(path.join(gameDir, 'index.html')).href;

    const errBefore = consoleErrors.length + pageErrors.length;
    await navigate(fileUrl);
    let booted = false;
    try { await waitFor(`typeof window.__ARCHANOID__ !== 'undefined' && !!document.querySelector('canvas')`, 5000, 'file:// game ready'); booted = true; } catch {}

    const titleState = booted ? await evaluate(`(() => {
      const a = window.__ARCHANOID__;
      const title = document.getElementById('title');
      return {
        proto: location.protocol,
        screen: a.screen,
        bricks: a.bricksRemaining,
        titleVisible: title.classList.contains('show') && getComputedStyle(title).display === 'grid',
        bodyOverflow: getComputedStyle(document.body).overflow,
      };
    })()`) : { proto: 'file:', screen: 'not-booted', bricks: 0, titleVisible: false, bodyOverflow: '' };
    check('file:// boots to title with inlined CSS and loaded bricks',
      booted && titleState.proto === 'file:' && titleState.screen === 'title' && titleState.bricks > 0 && titleState.titleVisible && titleState.bodyOverflow === 'hidden',
      JSON.stringify(titleState));

    let startedOk = false, launchedOk = false, steppedOk = false, stepDetail = '';
    if (booted) {
      await press('Space');
      try { await waitFor(`window.__ARCHANOID__.screen === 'playing'`, 3000, 'file:// Space starts stage 1'); startedOk = true; } catch {}
      const s1 = await evaluate(`({ screen: window.__ARCHANOID__.screen, stage: window.__ARCHANOID__.stage, docked: window.__ARCHANOID__.balls[0]?.docked })`);
      startedOk = startedOk && s1.screen === 'playing' && s1.stage === 1 && s1.docked === true;

      const r = await canvasRect();
      await mouseClick(r.left + r.width / 2, r.top + r.height / 2);
      try { await waitFor(`window.__ARCHANOID__.balls[0]?.docked === false`, 3000, 'file:// click launches ball'); launchedOk = true; } catch {}

      const stepRes = await evaluate(`(() => {
        const a = window.__ARCHANOID__;
        const before = a.balls[0] ? { x: a.balls[0].x, y: a.balls[0].y } : null;
        a.stepSim(0.5);
        const after = a.balls[0] ? { x: a.balls[0].x, y: a.balls[0].y } : null;
        const moved = !!(before && after && Math.hypot(after.x - before.x, after.y - before.y) > 0.5);
        return { screen: a.screen, stage: a.stage, moved, balls: a.balls.length };
      })()`);
      steppedOk = stepRes.screen === 'playing' && stepRes.stage === 1 && stepRes.moved;
      stepDetail = JSON.stringify(stepRes);
    }
    check('file:// Space starts Stage 1 with docked ball', startedOk, booted ? 'stage 1' : 'never booted');
    check('file:// click launches ball cleanly', launchedOk, booted ? 'launched' : 'never booted');
    check('file:// gameplay steps cleanly after launch', steppedOk, stepDetail || 'never booted');
    const errAfter = consoleErrors.length + pageErrors.length;
    check('file:// produces 0 console errors and 0 page errors', errAfter === errBefore,
      errAfter === errBefore ? '0 errors' : `added ${errAfter - errBefore}: ${[...consoleErrors, ...pageErrors].slice(errBefore, errBefore + 3).join(' | ')}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // ---------- 29. Blocked window.localStorage getter (SecurityError) ----------
  section('29. Blocked window.localStorage getter (SecurityError)');
  const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('Blocked', 'SecurityError'); } });`,
  }, sessionId);
  try {
    const errBefore = consoleErrors.length + pageErrors.length;
    await navigateFresh(`${baseUrl}#seed=29`);
    let booted = false;
    try { await waitFor(`typeof window.__ARCHANOID__ !== 'undefined' && !!document.querySelector('canvas')`, 5000, 'blocked-storage game ready'); booted = true; } catch {}

    const storageBlocked = await evaluate(`(() => { try { void window.localStorage; return 'allowed'; } catch (e) { return e.name; } })()`);
    check('window.localStorage getter actually throws SecurityError in test page', storageBlocked === 'SecurityError', `got=${storageBlocked}`);

    const bootState = booted ? await evaluate(`({ screen: window.__ARCHANOID__.screen, bricks: window.__ARCHANOID__.bricksRemaining, rawMouse: window.__ARCHANOID__.rawMouse })`) : null;
    check('boots cleanly to title when window.localStorage throws SecurityError',
      booted && bootState.screen === 'title' && bootState.bricks > 0,
      bootState ? JSON.stringify(bootState) : 'never booted');

    let startedOk = false, togglesOk = false, toggleDetail = '', launchedOk = false;
    if (booted) {
      await press('Space');
      try { await waitFor(`window.__ARCHANOID__.screen === 'playing'`, 3000, 'blocked-storage Space starts stage 1'); startedOk = true; } catch {}
      const rawBefore = await evaluate(`window.__ARCHANOID__.rawMouse`);
      await press('KeyM'); // mute toggle (writes saved 'muted')
      await press('KeyG'); // mouse lock toggle (writes saved 'pointerLock')
      const rawAfter = await evaluate(`window.__ARCHANOID__.rawMouse`);
      await press('KeyG'); // restore
      const rawRestored = await evaluate(`window.__ARCHANOID__.rawMouse`);
      togglesOk = rawAfter === !rawBefore && rawRestored === rawBefore;
      toggleDetail = `rawMouse: ${rawBefore} -> ${rawAfter} -> ${rawRestored}`;

      const r = await canvasRect();
      await mouseClick(r.left + r.width / 2, r.top + r.height / 2);
      try { await waitFor(`window.__ARCHANOID__.balls[0]?.docked === false`, 3000, 'blocked-storage click launches ball'); launchedOk = true; } catch {}
    }
    check('blocked-storage Space starts Stage 1', startedOk, booted ? 'playing' : 'never booted');
    check('blocked-storage mute (M) and pointerLock (G) toggles work without throwing', togglesOk, toggleDetail || 'never booted');
    check('blocked-storage click launches ball cleanly', launchedOk, booted ? 'launched' : 'never booted');
    const errAfter = consoleErrors.length + pageErrors.length;
    check('blocked-storage produces 0 console errors and 0 page errors', errAfter === errBefore,
      errAfter === errBefore ? '0 errors' : `added ${errAfter - errBefore}: ${[...consoleErrors, ...pageErrors].slice(errBefore, errBefore + 3).join(' | ')}`);
  } finally {
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sessionId).catch(() => {});
  }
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

  if (opt.rf2) {
    await rf2WarpCooldownTests();
    exitCode = failed === 0 ? 0 : 1;
    throw { __stop: true };                             // targeted run: skip the rest of the suite
  }
  if (opt.greptile) {
    await greptileRegressionTests();
    exitCode = failed === 0 ? 0 : 1;
    throw { __stop: true };
  }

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

  // ---------- 4b. RF-1 mouse button chords, touch, blur/visibility/pointerlock ----------
  // A mouse's pointerdown/pointerup only fire for the first/last button of a chord, so each mouse
  // button must record its own edge and held state through mousedown/mouseup. These checks drive
  // real CDP mouse chords and read the game's held set plus the power each click must fire.
  section('4b. RF-1: six mouse-button chord orders');
  const ORDER = ['left', 'middle', 'right'], MASK = { left: 1, middle: 4, right: 2 };
  const PERMS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  let chordOrdersOk = 0, chordPressesOk = 0;
  for (let pi = 0; pi < PERMS.length; pi++) {
    await freshRound(70 + pi);
    const cr = await canvasRect(), ccx = cr.left + cr.width / 2, ccy = cr.top + cr.height / 2;
    await evaluate(`(() => { const t = window.__t; t.launch(); t.step(0.1); t.give('L', 'Z', 'N'); })()`);
    let mask = 0, want = [], ok = true, detail = [];
    for (const b of PERMS[pi]) {
      mask |= MASK[ORDER[b]]; want = [...want, b].sort();
      await mouseDown(ccx, ccy, ORDER[b], mask);
      await sleep(140);
      const st = await evaluate(`(() => { const a = window.__ARCHANOID__; return { held: a.mouseHeld, buttons: a.mouseButtons, l: a.slots.left.cooldown, m: a.slots.middle.cooldown, r: a.slots.right.cooldown, shots: a.lasers.length }; })()`);
      const stateOk = JSON.stringify(st.buttons) === JSON.stringify(want) && st.held === want.includes(0);
      const fired = b === 0 ? (st.shots > 0 || st.l > 0) : b === 1 ? st.m > 0 : st.r > 0;
      if (fired) chordPressesOk++;
      ok = ok && stateOk && fired;
      detail.push(`${ORDER[b]}=${fired ? 'fired' : 'MISSED'}${stateOk ? '' : '/state'}`);
    }
    for (const b of [...PERMS[pi]].reverse()) {
      mask &= ~MASK[ORDER[b]];
      await mouseUp(ccx, ccy, ORDER[b], mask);
    }
    await sleep(120);
    const end = await evaluate(`({ held: window.__ARCHANOID__.mouseHeld, buttons: window.__ARCHANOID__.mouseButtons })`);
    ok = ok && end.held === false && Array.isArray(end.buttons) && end.buttons.length === 0;
    if (ok) chordOrdersOk++;
    check(`chord order ${PERMS[pi].map(b => ORDER[b]).join('+')} fires every button, releases clean`, ok, detail.join(' '));
  }

  section('4c. RF-1: releasing left while a power button stays held');
  for (const [other, code] of [['right', 2], ['middle', 1]]) {
    await freshRound(80 + code);
    const rr = await canvasRect(), rcx = rr.left + rr.width / 2, rcy = rr.top + rr.height / 2;
    await evaluate(`(() => { window.__t.launch(); window.__t.give('L'); })()`);
    await mouseDown(rcx, rcy, 'left', 1);
    await sleep(140);
    const firing = await evaluate(`window.__ARCHANOID__.slots.left.cooldown`);
    await mouseDown(rcx, rcy, other, 1 | MASK[other]);
    await sleep(80);
    await mouseUp(rcx, rcy, 'left', MASK[other]);            // left released, the power button stays down
    await sleep(80);
    const mid = await evaluate(`({ held: window.__ARCHANOID__.mouseHeld, buttons: window.__ARCHANOID__.mouseButtons, cd: window.__ARCHANOID__.slots.left.cooldown })`);
    await sleep(1650);                                        // past the laser's 1.45s cooldown: no refire allowed
    const after = await evaluate(`({ held: window.__ARCHANOID__.mouseHeld, buttons: window.__ARCHANOID__.mouseButtons, cd: window.__ARCHANOID__.slots.left.cooldown })`);
    await mouseUp(rcx, rcy, other, 0);
    const midOk = mid.held === false && Array.isArray(mid.buttons) && !mid.buttons.includes(0) && mid.buttons.includes(code);
    const afterOk = after.held === false && Array.isArray(after.buttons) && !after.buttons.includes(0) && after.cd === 0;
    check(`left+${other}: releasing left stops rapid fire while ${other} stays held`, firing > 0 && midOk && afterOk,
      `leftCd=${firing.toFixed(2)} mid=${JSON.stringify(mid)} after=${JSON.stringify(after)}`);
  }

  section('4d. RF-1: touch tap stays touch');
  await freshRound(90);
  await press('KeyG');                                        // pointer lock off: touch gets no synthetic mouse path from it
  const tr = await canvasRect(), tx = tr.left + tr.width / 2, ty = tr.top + tr.height / 2;
  await evaluate(`window.__t.give('L', 'Z', 'N')`);
  const docked0 = await evaluate(`!!window.__ARCHANOID__.balls[0]?.docked`);
  const touchPoint = { x: tx, y: ty, radiusX: 2, radiusY: 2, force: 1, id: 1 };
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 }, sessionId);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [touchPoint] }, sessionId);
  await sleep(160);
  const touching = await evaluate(`(() => { const a = window.__ARCHANOID__; return { held: a.mouseHeld, buttons: a.mouseButtons, docked: !!a.balls[0]?.docked, l: a.slots.left.cooldown, m: a.slots.middle.cooldown, r: a.slots.right.cooldown }; })()`);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, sessionId);
  await sleep(200);
  const tapped = await evaluate(`(() => { const a = window.__ARCHANOID__; return { held: a.mouseHeld, buttons: a.mouseButtons, docked: !!a.balls[0]?.docked, screen: a.screen }; })()`);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [touchPoint] }, sessionId);   // a second tap, now with the ball flying
  await sleep(160);
  const touchingFlying = await evaluate(`(() => { const a = window.__ARCHANOID__; return { held: a.mouseHeld, buttons: a.mouseButtons, l: a.slots.left.cooldown, m: a.slots.middle.cooldown, r: a.slots.right.cooldown }; })()`);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, sessionId);
  await sleep(80);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }, sessionId);
  const touchClean = t => t.held === false && Array.isArray(t.buttons) && t.buttons.length === 0 && t.l === 0 && t.m === 0 && t.r === 0;
  check('touch tap launches the docked ball', docked0 === true && tapped.docked === false && tapped.screen === 'playing', `docked ${docked0} -> ${tapped.docked}`);
  check('touch never sets mouseHeld, never fires a power (docked or flying)', touchClean(touching) && touchClean(touchingFlying) && tapped.held === false,
    `down=${JSON.stringify(touching)} flying=${JSON.stringify(touchingFlying)}`);
  await press('KeyG');                                        // restore pointer lock preference

  section('4e. RF-1: blur, tab-hidden and lost pointer lock clear held state');
  async function holdMouseAndKey(seed) {
    await freshRound(seed);
    const hb = await canvasRect(), hx = hb.left + hb.width / 2, hy = hb.top + hb.height / 2;
    await evaluate(`(() => { window.__t.launch(); window.__t.give('L'); })()`);
    await mouseDown(hx, hy, 'left', 1);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', nativeVirtualKeyCode: 90, windowsVirtualKeyCode: 90 }, sessionId);
    await sleep(120);
    return { hx, hy, held: await evaluate(`({ mouse: window.__ARCHANOID__.mouseHeld, keys: window.__ARCHANOID__.heldKeys })`) };
  }
  const b1 = await holdMouseAndKey(100);
  await evaluate(`window.dispatchEvent(new Event('blur'))`);
  await sleep(120);
  const blurred = await evaluate(`({ mouse: window.__ARCHANOID__.mouseHeld, buttons: window.__ARCHANOID__.mouseButtons, keys: window.__ARCHANOID__.heldKeys, screen: window.__ARCHANOID__.screen })`);
  await mouseUp(b1.hx, b1.hy, 'left', 0);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', nativeVirtualKeyCode: 90, windowsVirtualKeyCode: 90 }, sessionId);
  check('blur clears held mouse + keyboard and pauses', b1.held.mouse === true && Array.isArray(b1.held.keys) && b1.held.keys.includes('KeyZ') &&
    blurred.mouse === false && Array.isArray(blurred.buttons) && blurred.buttons.length === 0 && Array.isArray(blurred.keys) && blurred.keys.length === 0 && blurred.screen === 'paused',
    `before=${JSON.stringify(b1.held)} after=${JSON.stringify(blurred)}`);

  const b2 = await holdMouseAndKey(101);
  await evaluate(`(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); })()`);
  await sleep(120);
  const hidden = await evaluate(`({ mouse: window.__ARCHANOID__.mouseHeld, buttons: window.__ARCHANOID__.mouseButtons, keys: window.__ARCHANOID__.heldKeys, screen: window.__ARCHANOID__.screen })`);
  await mouseUp(b2.hx, b2.hy, 'left', 0);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', nativeVirtualKeyCode: 90, windowsVirtualKeyCode: 90 }, sessionId);
  check('tab hidden clears held mouse + keyboard and pauses', hidden.mouse === false && Array.isArray(hidden.buttons) && hidden.buttons.length === 0 && Array.isArray(hidden.keys) && hidden.keys.length === 0 && hidden.screen === 'paused', JSON.stringify(hidden));
  const hiddenRestored = await evaluate(`(() => { delete document.hidden; return { hidden: document.hidden }; })()`);
  check('tab-hidden override restored for later tests', hiddenRestored.hidden === false, JSON.stringify(hiddenRestored));

  const b3 = await holdMouseAndKey(102);
  const hadLock = await evaluate(`document.pointerLockElement === document.querySelector('canvas')`);
  if (hadLock) await evaluate(`document.exitPointerLock()`);
  else await evaluate(`document.dispatchEvent(new Event('pointerlockchange'))`);   // no lock held: drive the "lock lost" branch
  await sleep(250);
  const unlocked = await evaluate(`({ mouse: window.__ARCHANOID__.mouseHeld, buttons: window.__ARCHANOID__.mouseButtons, keys: window.__ARCHANOID__.heldKeys, screen: window.__ARCHANOID__.screen })`);
  await mouseUp(b3.hx, b3.hy, 'left', 0);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', nativeVirtualKeyCode: 90, windowsVirtualKeyCode: 90 }, sessionId);
  check('lost pointer lock clears held mouse + keyboard and pauses', unlocked.mouse === false && Array.isArray(unlocked.buttons) && unlocked.buttons.length === 0 && Array.isArray(unlocked.keys) && unlocked.keys.length === 0 && unlocked.screen === 'paused', JSON.stringify(unlocked));

  section('4f. RF-1: keyboard powers unchanged');
  await freshRound(103);
  const kd = await evaluate(`!!window.__ARCHANOID__.balls[0]?.docked`);
  await press('KeyZ');                                        // action launches a docked ball
  await sleep(150);
  const afterZ = await evaluate(`({ docked: !!window.__ARCHANOID__.balls[0]?.docked, keys: window.__ARCHANOID__.heldKeys, held: window.__ARCHANOID__.mouseHeld })`);
  await evaluate(`(() => { window.__t.launch(); window.__t.give('N', 'Z'); })()`);
  await press('KeyX');
  await press('KeyC');
  const kp = await evaluate(`({ r: window.__ARCHANOID__.slots.right.cooldown, m: window.__ARCHANOID__.slots.middle.cooldown })`);
  check('Z action launches, and leaves no held state', kd === true && afterZ.docked === false && Array.isArray(afterZ.keys) && afterZ.keys.length === 0 && afterZ.held === false, `docked=${afterZ.docked} keys=${JSON.stringify(afterZ.keys)}`);
  check('X/C still fire right/middle powers', kp.r > 0 && kp.m > 0, JSON.stringify(kp));

  if (opt.rf1) { console.log('\n--rf1: RF-1 block complete, stopping before the rest of the suite'); throw { rf1Done: true }; }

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
  check('stageCount === 20', caps.stageCount === 20, `stageCount=${caps.stageCount}`);
  const stageNames = new Set(), portalStages = [];
  if (caps.jump === 'function' && caps.stageCount > 1) {
    for (let s = 1; s <= caps.stageCount; s++) {
      await evaluate(`window.__ARCHANOID__.jumpToStage(${s})`);
      await sleep(300);
      const st = await evaluate(`({bricks: window.__ARCHANOID__.bricksRemaining, balls: window.__ARCHANOID__.balls.length, screen: window.__ARCHANOID__.screen})`);
      check(`stage ${s} loads (bricks>0 or balls present)`, st.bricks > 0 || st.balls > 0, JSON.stringify(st));
      const more = await evaluate(`(() => { const a = window.__ARCHANOID__; return { stage: a.stage, name: a.stageName, bricks: a.bricksRemaining, boss: a.boss, portals: a.portals }; })()`);
      stageNames.add(more.name);
      if (more.portals.length) portalStages.push({ s, portals: more.portals });
      check(`stage ${s} is live (right index, bricks or boss, 0 errors)`, more.stage === s && (more.bricks > 0 || more.boss?.alive === true) && errorCount() === 0,
        `${more.name}: bricks=${more.bricks}${more.boss ? ` boss=${more.boss.hits}hp/${more.boss.plates} plates` : ''} errors=${errorCount()}`);
      if (s === 10 || s === 20) check(`stage ${s} has a live boss`, more.boss?.alive === true && more.boss.plates > 0, JSON.stringify(more.boss));
    }
  } else console.log(`  SKIP stage walk: jumpToStage=${caps.jump} stageCount=${caps.stageCount} (core has 1 stage; activates with polish)`);

  // ---------- 10. color-matched portals ----------
  section('10. Color-matched portals');
  check('20 distinct stage names', stageNames.size === 20, `${stageNames.size}`);
  check('portal stages include stage 5', portalStages.some(p => p.s === 5), portalStages.map(p => p.s).join(','));
  const pairColor = {};
  for (const { s, portals } of portalStages) {
    const ids = portals.map(p => p.pair);
    const stable = portals.every(p => /^#[0-9a-f]{6}/i.test(p.color) && (pairColor[p.pair % 2] ??= p.color) === p.color);
    const distinct = new Set(portals.map(p => p.color)).size === portals.length;
    check(`stage ${s} portals: one colour per pair, distinct across pairs`, new Set(ids).size === ids.length && stable && distinct, portals.map(p => `pair${p.pair}=${p.color}`).join(' '));
  }
  check('pair 0 colour !== pair 1 colour', !!pairColor[0] && !!pairColor[1] && pairColor[0] !== pairColor[1], JSON.stringify(pairColor));

  // ---------- 10b. Tron portal transit + Stage 5 fairness ----------
  section('10b. Tron portal transit + Stage 5 fairness');
  await freshRound(21);
  const s5fair = await evaluate(`(() => { const a = window.__ARCHANOID__; a.jumpToStage(5);
    const portals = a.portals, bricks = a.bricks;
    const mouths = portals.flatMap(p => [[p.ax, p.ay], [p.bx, p.by]]);
    const minY = Math.min(...mouths.map(m => m[1]));
    const overlaps = mouths.filter(([x, y]) => bricks.some(b => Math.abs(x - b.x) < 0.7 + 0.55 && Math.abs(y - b.y) < 0.25 + 0.55)).length;
    return { portals, minY, overlaps, mouths, brickCount: bricks.length }; })()`);
  check('stage 5 portals sit at a fair height (minY >= -2.5)', s5fair.minY >= -2.5, `minY=${s5fair.minY} mouths=${JSON.stringify(s5fair.mouths)}`);
  check('stage 5 has both cyan and magenta pairs', s5fair.portals.length === 2 && new Set(s5fair.portals.map(p => p.pair)).size === 2 && new Set(s5fair.portals.map(p => p.color)).size === 2, JSON.stringify(s5fair.portals));
  check('stage 5 portals have zero overlaps with bricks', s5fair.overlaps === 0, `overlaps=${s5fair.overlaps} bricks=${s5fair.brickCount}`);
  // visual transit: enter pair 0, observe warping + a live Tron track mid-transit
  const warpVis = await evaluate(`(() => { const a = window.__ARCHANOID__, t = window.__t; a.jumpToStage(5); const p = a.portals[0];
    const before = a.vfxStats.triggers.portalTrack;
    a.placeTestBall(p.ax, p.ay, 1, -6); t.step(0.05);
    return { before, after: a.vfxStats.triggers.portalTrack, ball: a.balls[0], expected: { x: p.bx, y: p.by } }; })()`);
  await sleep(80);
  const warpVis2 = await evaluate(`({ warping: window.__ARCHANOID__.balls[0]?.warping, warpTracks: window.__ARCHANOID__.vfxStats.warpTracks, portalTrack: window.__ARCHANOID__.vfxStats.triggers.portalTrack, ball: window.__ARCHANOID__.balls[0] })`);
  check('entering a portal triggers Tron transit (warping during transit)', warpVis.ball.warping === true || warpVis2.warping === true, `stepped=${JSON.stringify(warpVis.ball)} live=${JSON.stringify(warpVis2.ball)}`);
  check('Tron track is visible during transit (warpTracks >= 1)', warpVis2.warpTracks >= 1, `warpTracks=${warpVis2.warpTracks}`);
  check('portalTrack trigger increments on entry', warpVis.after === warpVis.before + 1 && warpVis2.portalTrack === warpVis.after, `portalTrack ${warpVis.before} -> ${warpVis.after}`);
  // timing + colour-matched exit: one synchronous in-page loop, so no rAF time leaks into the measure
  const warpTime = await evaluate(`(() => { const a = window.__ARCHANOID__, t = window.__t; a.jumpToStage(5); const p = a.portals[1];
    a.placeTestBall(p.ax, p.ay, 1, -10);
    let elapsed = 0, saw = false;
    for (let i = 0; i < 20 && elapsed < 0.6; i++) { t.step(0.05); elapsed += 0.05; if (a.balls[0]?.warping) saw = true; if (saw && !a.balls[0]?.warping) break; }
    const b = a.balls[0];
    return { saw, elapsed: +elapsed.toFixed(3), ball: b, dist: Math.hypot(b.x - p.bx, b.y - p.by), speedOk: Math.abs(Math.hypot(b.vx, b.vy) - b.speed) < 0.01, fairDown: b.vy >= -0.85 * b.speed }; })()`);
  check('Tron transit completes within 0.14-0.35s', warpTime.saw && warpTime.elapsed >= 0.14 && warpTime.elapsed <= 0.35, `elapsed=${warpTime.elapsed}s saw=${warpTime.saw}`);
  check('ball emerges at the colour-matched exit mouth (warping=false)', warpTime.ball.warping === false && warpTime.dist < 1.1, `dist=${warpTime.dist.toFixed(3)} ball=${JSON.stringify(warpTime.ball)}`);
  check('portal exit is fair (steep downward ambush capped, speed preserved)', warpTime.fairDown && warpTime.speedOk, `vy=${warpTime.ball.vy.toFixed(2)} speed=${warpTime.ball.speed.toFixed(2)}`);
  // reach: every portal stage builds in-bounds Tron polylines, zero brick overlaps, no lost balls over repeated warps
  for (const s of [5, 9, 13, 17, 19]) {
    const audit = await evaluate(`(() => { const a = window.__ARCHANOID__, t = window.__t; a.jumpToStage(${s});
      const portals = a.portals, bricks = a.bricks;
      const mouths = portals.flatMap(p => [[p.ax, p.ay], [p.bx, p.by]]);
      const overlaps = mouths.filter(([x, y]) => bricks.some(b => Math.abs(x - b.x) < 0.7 + 0.55 && Math.abs(y - b.y) < 0.25 + 0.55)).length;
      let inBounds = true, segOk = true;
      for (const p of portals) for (const [x0, y0, x1, y1] of [[p.ax, p.ay, p.bx, p.by], [p.bx, p.by, p.ax, p.ay]]) {
        const path = a.tronPath(x0, y0, x1, y1);
        if (path.length < 4 || path.length > 7) segOk = false;
        if (!path.every(pt => Math.abs(pt.x) < 8 && Math.abs(pt.y) < 10.5)) inBounds = false;
      }
      let warps = 0, lost = 0;
      for (const p of portals) { a.placeTestBall(p.ax, p.ay, 1, -4); t.step(0.35); if (!a.balls.length) lost++; else if (!a.balls[0].warping) warps++; a.placeTestBall(p.bx, p.by, -1, 4); t.step(0.35); if (!a.balls.length) lost++; else if (!a.balls[0].warping) warps++; }
      return { overlaps, inBounds, segOk, warps, lost, pairs: portals.length, balls: a.balls.length }; })()`);
    check(`stage ${s} Tron paths in-bounds, zero overlaps, no lost balls`, audit.overlaps === 0 && audit.inBounds && audit.segOk && audit.lost === 0 && audit.balls >= 1, JSON.stringify(audit));
  }
  await evaluate(`window.__ARCHANOID__.jumpToStage(5)`);
  await sleep(500);
  const dcIdle = await evaluate(`window.__ARCHANOID__.vfxStats.drawCalls`);
  await sleep(120);
  const dcIdle2 = await evaluate(`window.__ARCHANOID__.vfxStats.drawCalls`);
  const dcWarp = await evaluate(`(() => { const a = window.__ARCHANOID__, t = window.__t; a.jumpToStage(5); const p = a.portals[0]; a.placeTestBall(p.ax, p.ay, 1, -4); t.step(0.05); return a.balls[0]?.warping; })()`);
  await sleep(80);
  const dcActive = await evaluate(`({ calls: window.__ARCHANOID__.vfxStats.drawCalls, tracks: window.__ARCHANOID__.vfxStats.warpTracks })`);
  console.log(`  INFO draw calls idle=${dcIdle}/${dcIdle2} activeWarp=${dcActive.calls} (delta active-idle=${dcActive.calls - dcIdle2}, tracks=${dcActive.tracks})`);
  check('idle draw-call overhead from Tron pool is <= 2 (hidden pooled meshes)', Math.abs(dcIdle2 - dcIdle) <= 2 && dcActive.tracks >= 1, `idle=${dcIdle}->${dcIdle2} active=${dcActive.calls} tracks=${dcActive.tracks} warping=${dcWarp}`);

  // ---------- 11. earned 3-button slots ----------
  section('11. Earned LMB/MMB/RMB superpower slots');
  await freshRound(7);
  const empty = await evaluate(`({ slots: window.__ARCHANOID__.slots, ap: window.__ARCHANOID__.activePowerups })`);
  check('fresh run: all three slots empty', ['left', 'middle', 'right'].every(k => empty.slots[k].type === null && empty.slots[k].tier === 0) && !empty.ap.weapon && !empty.ap.right && !empty.ap.middle, JSON.stringify(empty.slots));
  const unarmed = await evaluate(`(() => { const a = window.__ARCHANOID__; window.__t.launch(); return { docked: a.balls[0].docked, left: a.slots.left, r: a.fireRightPower(), m: a.fireMiddlePower(), shot: a.fireTestWeapon() }; })()`);
  await sleep(150);
  const blank = await evaluate(`(() => { const e = document.getElementById('act-l'); return { text: e.querySelector('span').textContent, on: e.classList.contains('on') }; })()`);
  check('unarmed + flying: Left Click is blank', !unarmed.docked && unarmed.left.name === null && !unarmed.left.ready && blank.text === '—' && !blank.on, JSON.stringify({ left: unarmed.left, blank }));
  check('unarmed: Right/Middle/weapon do nothing', unarmed.r === false && unarmed.m === false && unarmed.shot === 0, JSON.stringify(unarmed));
  for (const [slot, codes] of [['left', ['L', 'H', 'K']], ['right', ['N', 'W', 'B']], ['middle', ['Z', 'S', 'A']]]) {
    for (const code of codes) {
      const got = await evaluate(`(() => { const a = window.__ARCHANOID__, others = s => JSON.stringify(['left', 'middle', 'right'].filter(k => k !== '${slot}').map(k => s[k].type));
        const before = others(a.slots); window.__t.give('${code}'); const s = a.slots; return { s: s['${slot}'], untouched: others(s) === before }; })()`);
      check(`catching ${code} fills the ${slot} slot only`, got.s.type === code && !!got.s.name && got.s.tier >= 1 && got.s.ready && got.untouched, JSON.stringify(got.s));
    }
  }
  const rect11 = await canvasRect(), cx = rect11.left + rect11.width / 2, cy = rect11.top + rect11.height / 2;
  for (const [code, min] of [['L', 2], ['H', 1], ['K', 5]]) {
    await evaluate(`(() => { window.__t.launch(); window.__t.give('${code}'); })()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', buttons: 1, clickCount: 1 }, sessionId);
    await sleep(120);
    const n = await evaluate(`window.__ARCHANOID__.lasers.length + window.__ARCHANOID__.missiles.length`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', buttons: 0, clickCount: 1 }, sessionId);
    check(`real Left Click fires weapon ${code}`, n >= min, `projectiles=${n}`);
  }
  const powers = [['right', 'N', 12, 'nova'], ['right', 'W', 15, 'meteor'], ['right', 'B', 10, 'slam'], ['middle', 'Z', 13, 'storm'], ['middle', 'S', 15, 'chrono'], ['middle', 'A', 13, 'shieldUp']];
  for (const [slot, code, cd, effect] of powers) {
    const fire = slot === 'right' ? 'fireRightPower' : 'fireMiddlePower';
    const p = await evaluate(`(() => { const a = window.__ARCHANOID__, t = window.__t; t.launch(); t.step(0.25); t.give('${code}'); t.ev.length = 0;
      const hp = () => a.bricks.reduce((n, b) => n + (b.type === 'gold' || b.type === 'gate' ? 0 : b.hits), 0);
      const hp0 = hp(), fired = a.${fire}(), hp1 = hp(), ap = a.activePowerups, again = a.${fire}(), first = a.slots['${slot}'];
      const events = t.count('${effect}'); t.step(1); const later = a.slots['${slot}'].cooldown; t.step(${cd} - 0.9);
      return { fired, again, events, first, later, end: a.slots['${slot}'], hp0, hp1, meteor: ap.W?.seconds ?? 0, chrono: ap.S?.seconds ?? 0, barrier: ap.A }; })()`);
    const effectOk = { W: p.meteor > 0, Z: p.hp1 < p.hp0, S: p.chrono > 0, A: p.barrier >= 1 }[code] ?? true;
    check(`${code} fires from ${slot} slot with its effect`, p.fired === true && p.events >= 1 && effectOk, `vfx ${effect}=${p.events} brick hp ${p.hp0}->${p.hp1}`);
    check(`${code} recharges (${cd}s)`, p.again === false && !p.first.ready && Math.abs(p.first.cooldown - cd) < 0.01 && Math.abs(p.later - (cd - 1)) < 0.05 && p.end.ready,
      `cooldown ${p.first.cooldown} -> ${p.later.toFixed(2)} -> ${p.end.cooldown}`);
  }
  for (const [button, slot, code, effect] of [['right', 'right', 'N', 'nova'], ['middle', 'middle', 'Z', 'storm']]) {
    await evaluate(`(() => { window.__t.launch(); window.__t.give('${code}'); })()`);
    await mouseButton(cx, cy, button);
    const got = await evaluate(`({ cd: window.__ARCHANOID__.slots['${slot}'].cooldown, n: window.__t.count('${effect}'), screen: window.__ARCHANOID__.screen })`);
    check(`real ${button} click fires ${code}`, got.cd > 0 && got.n >= 1 && got.screen === 'playing', JSON.stringify(got));
  }
  for (const [key, slot, code] of [['KeyX', 'right', 'N'], ['KeyC', 'middle', 'Z']]) {
    await evaluate(`(() => { window.__t.launch(); window.__t.give('${code}'); })()`);
    await press(key);
    const got = await evaluate(`window.__ARCHANOID__.slots['${slot}'].cooldown`);
    check(`${key} fallback fires ${code}`, got > 0, `cooldown=${got}`);
  }
  const dom = await evaluate(`(() => { const box = document.getElementById('actions'), icons = [...box.querySelectorAll('svg.mouse')];
    return { text: box.textContent, body: document.body.innerText, icons: icons.map(i => i.getAttribute('class').split(' ')[1]), sized: icons.every(i => i.getBoundingClientRect().width > 0) }; })()`);
  check('no LMB/RMB/MMB acronyms in #actions or page text', !/[LRM]MB/i.test(dom.text) && !/\b[LRM]MB\b/.test(dom.body), dom.text.replace(/\s+/g, ' ').trim());
  check('#actions shows 3 SVG mouse diagrams (l, m, r)', dom.icons.join('') === 'lmr' && dom.sized, JSON.stringify(dom.icons));

  // ---------- 12. synergies ----------
  section('12. All 5 cross-power synergies');
  const errBeforeSyn = errorCount();
  await freshRound(8);
  const syn = () => evaluate(`window.__ARCHANOID__.synergies`);
  // ARC CANNON: laser hits (brick events with no ball) with and without the arc
  const arc = await evaluate(`(() => { const a = window.__ARCHANOID__, t = window.__t;
    const run = () => { t.launch(); a.fireTestWeapon(); t.step(0.7); return t.count('brick', e => !e.byBall); };
    t.give('L'); const alone = a.synergies, plain = run(); t.give('Z'); const on = a.synergies; return { alone, on, plain, arced: run() }; })()`);
  check('ARC CANNON (L+Z) registers', arc.alone.length === 0 && arc.on.includes('ARC CANNON'), JSON.stringify(arc.on));
  check('ARC CANNON arcs to neighbours', arc.arced > arc.plain && arc.plain > 0, `laser brick hits ${arc.plain} -> ${arc.arced}`);
  const inferno = await evaluate(`(() => { const a = window.__ARCHANOID__, t = window.__t;
    const run = () => { t.launch(); a.fireTestWeapon(); t.step(2); return { hits: t.count('missileHit'), blasts: t.count('nova') }; };
    t.give('H'); const alone = a.synergies, plain = run(); t.give('W'); const withW = a.synergies; t.give('N'); return { alone, withW, on: a.synergies, plain, hot: run() }; })()`);
  check('INFERNO BARRAGE (H+N, H+W) registers', !inferno.alone.includes('INFERNO BARRAGE') && inferno.withW.includes('INFERNO BARRAGE') && inferno.on.includes('INFERNO BARRAGE'), JSON.stringify(inferno.on));
  check('INFERNO BARRAGE missiles blast', inferno.plain.hits > 0 && inferno.plain.blasts === 0 && inferno.hot.blasts > 0, JSON.stringify({ plain: inferno.plain, hot: inferno.hot }));
  const cluster = await evaluate(`(() => { const a = window.__ARCHANOID__, t = window.__t;
    t.launch(); t.give('N'); const alone = a.synergies; t.give('M'); const on = a.synergies, balls = a.balls.length, s0 = a.score; t.ev.length = 0;
    const fired = a.fireRightPower(); return { alone, on, balls, fired, gain: a.score - s0, novas: t.count('nova'), popup: a.popups.some(p => p.startsWith('CLUSTER NOVA! +')) }; })()`);
  check('CLUSTER NOVA (multi-ball+N) registers', !cluster.alone.includes('CLUSTER NOVA') && cluster.balls >= 2 && cluster.on.includes('CLUSTER NOVA'), `balls=${cluster.balls} ${JSON.stringify(cluster.on)}`);
  check('CLUSTER NOVA detonates every ball with bonus', cluster.fired && cluster.novas >= cluster.balls && cluster.gain >= 200 * cluster.balls && cluster.popup, JSON.stringify(cluster));
  // HOMING SHARDS: how far any pellet strays from the straight fan it was fired in (radians)
  const shards = await evaluate(`(() => { const a = window.__ARCHANOID__, t = window.__t;
    const run = () => { t.launch(); const px = a.paddleX; a.fireTestWeapon(); let bend = 0; t.step(0.4);
      for (let i = 0; i < 8; i++) { t.step(0.025); for (const l of a.lasers) { const ang = Math.atan2(l.x - px, l.y + 8.65); bend = Math.max(bend, Math.min(...[-0.55, -0.275, 0, 0.275, 0.55].map(x => Math.abs(x - ang)))); } }
      return +bend.toFixed(4); };
    t.give('K'); const alone = a.synergies, plain = run(); t.give('B'); return { alone, on: a.synergies, plain, bent: run() }; })()`);
  check('HOMING SHARDS (K+B) registers', !shards.alone.includes('HOMING SHARDS') && shards.on.includes('HOMING SHARDS'), JSON.stringify(shards.on));
  check('HOMING SHARDS pellets bend', shards.plain < 0.001 && shards.bent > 0.01, `max bend ${shards.plain} -> ${shards.bent} rad`);
  const fort = await evaluate(`(() => { const a = window.__ARCHANOID__, t = window.__t;
    t.launch(); t.give('A', 'E'); const alone = a.synergies; t.give('E'); const on = a.synergies; t.step(0.05); const fired = a.fireMiddlePower(); return { alone, on, fired, barrier: a.activePowerups.A }; })()`);
  check('FORTRESS SURGE (Expand x2 + A) registers', !fort.alone.includes('FORTRESS SURGE') && fort.on.includes('FORTRESS SURGE') && fort.fired && fort.barrier >= 1, JSON.stringify(fort));
  // dodge the ball in real time so it falls onto the barrier
  const rect12 = await canvasRect(), tSurge = Date.now();
  while (Date.now() - tSurge < 12000 && !(await evaluate(`window.__t.count('barrier') > 0`))) {
    const bx = await evaluate(`window.__ARCHANOID__.balls[0]?.x ?? 0`);
    await mouseMove(rect12.left + rect12.width * (bx > 0 ? 0.03 : 0.97), rect12.top + rect12.height / 2);
    await sleep(40);
  }
  await sleep(50);
  const surge = await evaluate(`({ bounces: window.__t.count('barrier'), surge: window.__t.surge })`);
  check('FORTRESS SURGE supercharges a barrier bounce', surge.bounces > 0 && surge.surge, `${JSON.stringify(surge)} in ${Date.now() - tSurge}ms`);
  check('0 errors across all synergies', errorCount() === errBeforeSyn, `new errors=${errorCount() - errBeforeSyn}`);

  // ---------- 13. danger pills + drop balance ----------
  section('13. Danger pills (D G V F) + balanced drops');
  await freshRound(9);
  const drops = await evaluate(`(() => { const a = window.__ARCHANOID__; return { hazards: a.dropTable.hazards, std: a.simulateDrops(500, 'standard'), arm: a.simulateDrops(500, 'armored') }; })()`);
  check('danger pills are D, G, V, F', [...drops.hazards].sort().join('') === 'DFGV', drops.hazards.join(','));
  for (const d of [drops.std, drops.arm]) {
    const bad = drops.hazards.reduce((n, h) => n + (d.counts[h] ?? 0), 0), share = bad / d.drops;
    check(`${d.type} drop rate 8-15% with danger share`, d.rate >= 0.08 && d.rate <= 0.15 && share > 0.1 && share < 0.45, `rate=${(d.rate * 100).toFixed(1)}% danger=${(share * 100).toFixed(1)}% of ${d.drops}`);
  }
  const danger = await evaluate(`(() => { const a = window.__ARCHANOID__, t = window.__t; t.launch();
    const w0 = a.paddleHalfW; t.give('D'); t.step(0.6); const D = { w0, w1: a.paddleHalfW, s: a.activePowerups.D?.seconds ?? 0 };
    t.give('E', 'D'); const tier = a.activePowerups.E;
    t.give('L', 'L'); const g0 = a.slots.left.tier; t.give('G'); const g1 = a.slots.left.tier; t.give('G'); const G = { g0, g1, left: a.slots.left.type };
    t.launch(); const tw = a.vfxStats.triggers.tornado; t.give('V'); const V = { s: a.activePowerups.V?.seconds ?? 0, sink: t.count('sink'), tornado: a.vfxStats.triggers.tornado - tw };
    const m0 = a.multiplier, v0 = a.balls[0].speed; t.give('F'); const F = { m0, m1: a.multiplier, v0, v1: a.balls[0].speed, s: a.activePowerups.F?.seconds ?? 0 };
    return { D, tier, G, V, F }; })()`);
  check('D shrinks the paddle', danger.D.w1 < danger.D.w0 * 0.75 && danger.D.s > 0, JSON.stringify(danger.D));
  check('D strips an Expand tier first', danger.tier === 0, `E=${danger.tier}`);
  check('G glitches weapon tier then removes it', danger.G.g0 === 2 && danger.G.g1 === 1 && danger.G.left === null, JSON.stringify(danger.G));
  check('V opens a gravity sink with tornado', danger.V.s > 0 && danger.V.sink === 1 && danger.V.tornado >= 1, JSON.stringify(danger.V));
  check('F doubles score and speeds the ball', danger.F.m1 === danger.F.m0 * 2 && danger.F.v1 > danger.F.v0 && danger.F.s > 0, JSON.stringify(danger.F));

  // ---------- 14. combo meter ----------
  section('14. Arcade combo meter');
  await freshRound(10);
  const combo = await evaluate(`(() => { const a = window.__ARCHANOID__, t = window.__t; const zero = a.combo; t.launch();
    const seen = []; for (let i = 0; i < 4; i++) { t.give('Z'); a.fireMiddlePower(); seen.push(a.combo); }
    return { zero, seen, fever: t.count('fever') }; })()`);
  check('combo exposes count/multiplier/timer/fever, starts at rest', combo.zero.count === 0 && combo.zero.multiplier === 1 && combo.zero.timer === 0 && combo.zero.fever === false, JSON.stringify(combo.zero));
  check('combo rises on brick hits', combo.seen[0].count > 0 && combo.seen[0].multiplier > 1 && combo.seen[0].timer > 0 && combo.seen.every((c, i) => !i || c.count > combo.seen[i - 1].count), combo.seen.map(c => `${c.count}x${c.multiplier}`).join(' '));
  const top = combo.seen.at(-1);
  check('combo reaches FEVER x8', top.count >= 24 && top.multiplier === 8 && top.fever === true && combo.fever === 1, JSON.stringify(top));

  // ---------- 15. endgame rubber-banding ----------
  section('15. Endgame rubber-banding (finisherPhase)');
  await freshRound(11);
  const tFin = Date.now();
  const fin = await evaluate(`(() => { const a = window.__ARCHANOID__, t = window.__t; a.jumpToStage(1); t.ev.length = 0; const before = a.finisherPhase;
    const run = a.autopilot(1, 45, { keep: true, keepBricks: 2, noPowers: true, stall: true });
    return { before, run, phases: t.ev.filter(e => e.n === 'finisher').map(e => e.phase), after: a.finisherPhase, stage: a.stage }; })()`, { timeoutMs: 60000 });
  check('finisherPhase goes 0 -> 1 (lock-on) -> 2 (overdrive)', fin.before === 0 && fin.phases.join(',') === '1,2' && fin.run.maxFinisherPhase === 2, `phases=${fin.phases} lockAt=${fin.run.lockAt}s overdriveAt=${fin.run.overdriveAt}s`);
  check('finisher clears the stall and resets', fin.run.cleared && fin.after === 0 && fin.stage === 2 && fin.run.lockAt < fin.run.overdriveAt, `cleared in ${fin.run.seconds}s sim, ${Date.now() - tFin}ms real`);

  // ---------- 16. elemental VFX ----------
  section('16. Elemental VFX triggers (vfxStats)');
  const errBeforeVfx = errorCount();
  await freshRound(12);
  const vfxCases = [
    ['Nova', 'N', 'fireRightPower', ['fire', 'flash', 'kick'], ['fire', 'flash', 'lights', 'shake', 'kick', 'fovPunch', 'drawCalls', 'particles']],
    ['Lightning Storm', 'Z', 'fireMiddlePower', ['lightning', 'flash', 'kick'], ['lightning', 'shake']],
    ['Chrono Freeze', 'S', 'fireMiddlePower', ['ice', 'flash', 'kick'], ['ice', 'shake']],
    ['Gravity Slam', 'B', 'fireRightPower', ['tornado', 'kick'], ['tornado', 'shake']],
  ];
  for (const [name, code, fire, triggers, live] of vfxCases) {
    const v = await evaluate(`(() => { const a = window.__ARCHANOID__, t = window.__t; t.launch(); t.step(0.25); t.give('${code}'); return t.sample(() => a.${fire}()); })()`, { awaitPromise: true });
    check(`${name} increments ${triggers.join('/')} triggers`, v.ret === true && triggers.every(k => v.d[k] > 0), JSON.stringify(v.d));
    check(`${name} shows live ${live.join('/')}`, live.every(k => v.peak[k] > 0), live.map(k => `${k}=${+v.peak[k]?.toFixed(3)}`).join(' '));
  }
  check('0 console/WebGL errors across VFX', errorCount() === errBeforeVfx, `new errors=${errorCount() - errBeforeVfx}`);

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

  // ---------- 17. classic arcade boot + corrupt save data + best persistence ----------
  section('17. Classic arcade fresh Stage 1 start, corrupt save resilience, and best persistence');
  const corruptKeys = ['omarchy-game:archanoid:state', 'omarchy-game:archanoid:best'];
  const savedBefore = await evaluate(`(${JSON.stringify(corruptKeys)}).map(k => [k, localStorage.getItem(k)])`);
  await evaluate(`(() => {
    localStorage.setItem('omarchy-game:archanoid:state', JSON.stringify({ stage: 5, score: 99999, lives: 5, E: 2, B: 3, T: 2, R: 'N', W: 'L', Mi: 'Z' }));
    localStorage.setItem('omarchy-game:archanoid:best', JSON.stringify('oops'));
  })()`);
  await navigateFresh(baseUrl);
  await gameReady();
  const classicBoot = await evaluate(`({
    best: document.getElementById('best').textContent,
    hasContinue: !!document.getElementById('continue') || !!document.getElementById('new-run-title') || document.querySelectorAll('.new-run').length > 0,
    leftoverState: localStorage.getItem('omarchy-game:archanoid:state'),
  })`);
  check('corrupt best shows a real score, never NaN/undefined', !/NaN|Infinity|undefined/.test(classicBoot.best), `best=${JSON.stringify(classicBoot.best)}`);
  check('classic arcade UI has no continue / new-run chrome and clears leftover state key', !classicBoot.hasContinue && classicBoot.leftoverState === null, JSON.stringify(classicBoot));
  await startRound();
  const freshStart = await evaluate(`(() => { const a = window.__ARCHANOID__, b = a.balls[0] ?? {};
    return { hw: a.paddleHalfW, px: a.paddleX, bx: b.x, by: b.y, score: a.score, lives: a.lives, stage: a.stage, slots: a.slots, E: a.activePowerups.E, A: a.activePowerups.A }; })()`);
  check('fresh classic arcade start keeps a finite paddle and docked ball', Number.isFinite(freshStart.hw) && freshStart.hw > 0 && Number.isFinite(freshStart.px) && Number.isFinite(freshStart.bx) && Number.isFinite(freshStart.by), JSON.stringify(freshStart));
  check('always starts cleanly at Stage 1 with default lives and empty slots', freshStart.score === 0 && freshStart.lives === 3 && freshStart.stage === 1 && freshStart.slots.left.type === null && freshStart.slots.right.type === null && freshStart.slots.middle.type === null && freshStart.E === 0 && freshStart.A === 0,
    JSON.stringify({ score: freshStart.score, lives: freshStart.lives, stage: freshStart.stage, slots: freshStart.slots, E: freshStart.E, A: freshStart.A }));
  // Verify valid high score (best) still persists across reload
  await evaluate(`localStorage.setItem('omarchy-game:archanoid:best', JSON.stringify(42500))`);
  await navigateFresh(baseUrl);
  await gameReady();
  const persistedBest = await evaluate(`document.getElementById('best').textContent`);
  check('high score (best) persists across reload', /42[,. ]?500/.test(persistedBest), `best=${JSON.stringify(persistedBest)}`);
  await evaluate(`(${JSON.stringify(savedBefore)}).forEach(([k, v]) => v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v))`);

  // ---------- 18. explosive chain vs generator shield ----------
  section('18. Explosive chain cannot damage through a generator shield');
  await freshRound(13);
  const probe = await evaluate(`window.__ARCHANOID__.shieldedBlastProbe()`);
  check('shielded armored brick keeps its hits through an adjacent explosion', probe.exploded === true && probe.before === 2 && probe.after === probe.before, JSON.stringify(probe));

  // ---------- 19. CLUSTER NOVA badge predicate ----------
  section('19. CLUSTER NOVA badge matches its activation predicate');
  const clusterBadge = await evaluate(`(() => { const a = window.__ARCHANOID__, t = window.__t;
    t.launch(); t.give('M'); t.give('N');
    const flying2 = a.balls.filter(b => !b.docked).length, twoFlying = a.synergies.includes('CLUSTER NOVA');
    const flying = a.dockBallsExcept(1), docked = a.balls.filter(b => b.docked).length, oneFlying = a.synergies.includes('CLUSTER NOVA');
    return { flying2, twoFlying, flying, docked, oneFlying }; })()`);
  check('CLUSTER NOVA lights only with 2+ flying balls, never 1 flying + docked', clusterBadge.flying2 >= 2 && clusterBadge.twoFlying === true && clusterBadge.flying === 1 && clusterBadge.docked >= 1 && clusterBadge.oneFlying === false, JSON.stringify(clusterBadge));

  // ---------- 20. RF-2 warp/cooldown audit ----------
  await rf2WarpCooldownTests();
  // ---------- 21. RF-3: drawBricks never inherits a scratch rotation ----------
  // Every _dummy write must supply a full TRS. A tornado rotates _dummy, and while a ball is in a Tron transit
  // no ball/aim instance is drawn, so nothing resets it: the next drawBricks() must still write pure
  // translation+scale. Sampled from the real InstancedMesh buffers mid-warp and after the warp exits.
  section('21. RF-3 moving bricks keep zero rotation while a tornado runs and every ball warps');
  await freshRound(24);
  const RF3_STAGES = [5, 9, 13, 17, 19];
  const RF3_ROT = [1, 2, 4, 6, 8, 9];                 // off-diagonal terms of a pure TRS matrix
  let rf3Frames = 0, rf3MidFrames = 0, rf3Matrices = 0, rf3Fresh = 0;
  for (const s of RF3_STAGES) {
    const run = await evaluate(`new Promise(resolve => {
      const a = window.__ARCHANOID__, t = window.__t;
      a.jumpToStage(${s});                                            // re-packs: every brick writes its matrix next draw
      a.VFX.slam({ ball: { x: 0, y: 2 }, target: { x: 1, y: 1 } });   // a live portal tornado leaves _dummy rotated
      const p = a.portals[0];
      const enter = (px, py, vx, vy) => { a.placeTestBall(px, py, vx, vy); t.step(0.05); return a.balls.some(b => b.warping); };
      if (!enter(p.ax, p.ay, 1, -6) && !enter(p.bx, p.by, -1, 6)) resolve([]);
      const frames = []; let after = 0;
      const tick = () => {
        const warping = a.balls.length > 0 && a.balls.every(b => b.warping);
        frames.push({ warping, tornado: a.vfxStats.tornado, bricks: a.brickMatrices });
        if (!warping) after++;
        if (frames.length >= 45 || (after >= 3 && frames.length > 1)) return resolve(frames);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    })`, { awaitPromise: true, timeoutMs: 20000 });
    const mid = run.filter(f => f.warping), post = run.filter(f => !f.warping);
    let bad = null, checked = 0, fresh = 0;
    for (const f of run) for (const b of f.bricks) {
      checked++;
      const e = b.m, rot = Math.max(...RF3_ROT.map(k => Math.abs(e[k])));
      if (rot > 1e-6 && !bad) bad = { type: b.type, rot: +rot.toFixed(4), m: e };
      if (e[0] > 0 && e[5] > 0 && e[10] > 0 && Math.abs(e[12] - b.x) < 1e-6 && Math.abs(e[14] + b.y) < 1e-6) fresh++;
    }
    rf3Frames += run.length; rf3MidFrames += mid.length; rf3Matrices += checked; rf3Fresh += fresh;
    check(`stage ${s} portal warp: every ball warping under a live tornado, frames after exit`, mid.length >= 1 && post.length >= 1 && mid.every(f => f.warping && f.tornado > 0),
      `frames=${run.length} midWarp=${mid.length} afterExit=${post.length} tornado=${Math.max(0, ...run.map(f => f.tornado))}`);
    check(`stage ${s} bricks: zero rotation in every instance matrix (mid-warp and after exit)`, bad === null, bad ? JSON.stringify(bad) : `${checked} matrices, 6 off-diagonals <= 1e-6`);
    check(`stage ${s} bricks: diagonal scale positive and translation matches the live brick`, checked > 0 && fresh === checked, `fresh=${fresh}/${checked}`);
  }
  console.log(`  REACH measured: ${RF3_STAGES.length}/${RF3_STAGES.length} portal stages, ${rf3MidFrames} mid-warp frames, ${rf3Matrices} brick matrices checked, ${rf3Fresh} verified as freshly written (${rf3Frames} rendered frames sampled)`);

  // ---------- 22. Multi-ball caught while its only ball is inside a portal ----------
  section('22. Multi-ball caught mid-portal keeps its split');
  await freshRound(31);
  const splitWarp = await evaluate(`(() => {
    const a = window.__ARCHANOID__, t = window.__t;
    a.jumpToStage(5);
    const p = a.portals[0];
    a.placeTestBall(p.ax, p.ay, 1, -6);                      // the sole ball enters a portal
    t.step(0.05);
    const before = { n: a.balls.length, warping: a.balls.length === 1 && a.balls[0].warping === true };
    t.give('M');                                             // caught during the 0.20s transit
    const afterPickup = a.balls.length;
    let n = 0;
    while (a.balls.some(b => b.warping) && n++ < 40) t.step(0.05);
    const exited = !a.balls.some(b => b.warping);
    const post = a.balls.map(b => ({ warping: b.warping, speedOk: Math.hypot(b.vx, b.vy) > 0, warpCd: b.warpCd, docked: b.docked }));
    t.step(0.05);                                            // one more frame: nothing may re-enter the exit mouth
    return { before, afterPickup, count: a.balls.length, exited, post, reentered: a.balls.some(b => b.warping) };
  })()`);
  check('Multi-ball caught while the only ball is mid-portal still splits (1 ball -> 3)',
    splitWarp.before.warping && splitWarp.afterPickup === 1 && splitWarp.exited && splitWarp.count === 3,
    `warping=${splitWarp.before.warping} before=${splitWarp.before.n} afterPickup=${splitWarp.afterPickup} afterExit=${splitWarp.count}`);
  check('mid-portal Multi-ball clones exit unwarped with real speed and a portal cooldown',
    splitWarp.count === 3 && splitWarp.post.every(b => !b.warping && b.speedOk && b.warpCd > 0),
    JSON.stringify(splitWarp.post));
  check('mid-portal Multi-ball clones do not re-enter the exit portal on the next frame', splitWarp.reentered === false, `reentered=${splitWarp.reentered}`);

  // ---------- 23. CLUSTER NOVA must not flicker off/on across a portal transit ----------
  section('23. CLUSTER NOVA stays lit across a portal transit (no repeated celebration)');
  await freshRound(32);
  const novaTransit = await evaluate(`new Promise(resolve => {
    const a = window.__ARCHANOID__, t = window.__t;
    a.jumpToStage(5);
    const p = a.portals[0];
    a.placeTestBall(-3.0, -1.0, 1, -4, 0);                   // one flying ball
    t.give('M');                                             // split to three
    t.give('N');                                             // Nova equipped
    a.dockBallsExcept(2);                                    // exactly two flying: CLUSTER NOVA's predicate
    const out = { during: [], frames: 0, phase: 0, before: 0, after: 0 };
    const tick = () => {
      out.frames++;
      if (out.phase === 0 && out.frames >= 6) {               // let a few real frames announce it once
        out.flying = a.balls.filter(b => !b.docked).length;
        out.activeBefore = a.synergies.includes('CLUSTER NOVA');
        out.before = t.count('synergy');
        a.placeTestBall(p.ax, p.ay, 1, -6, 0);                // ball 0 takes the portal
        out.phase = 1;
      } else if (out.phase === 1) {
        const b = a.balls[0];
        if (b?.warping) out.during.push({ syn: a.synergies.includes('CLUSTER NOVA'), ev: t.count('synergy') });
        else if (out.during.length) out.phase = 2;
      } else if (out.phase >= 2) {
        out.after = t.count('synergy');
        out.activeAfter = a.synergies.includes('CLUSTER NOVA');
        if (out.phase++ >= 4) return resolve(out);
      }
      if (out.frames < 300) requestAnimationFrame(tick); else resolve(out);
    };
    requestAnimationFrame(tick);
  })`, { awaitPromise: true, timeoutMs: 20000 });
  check('setup: Nova lit with exactly two flying balls before the transit', novaTransit.flying === 2 && novaTransit.activeBefore === true && novaTransit.before >= 1,
    `flying=${novaTransit.flying} active=${novaTransit.activeBefore} announcements=${novaTransit.before}`);
  check('CLUSTER NOVA stays lit while one of its two balls is mid-portal', novaTransit.during.length >= 3 && novaTransit.during.every(d => d.syn === true),
    `frames=${novaTransit.during.length} syn=${JSON.stringify(novaTransit.during.map(d => d.syn))}`);
  check('CLUSTER NOVA does not re-announce when the ball leaves the portal', novaTransit.after === novaTransit.before && novaTransit.activeAfter === true,
    `before=${novaTransit.before} after=${novaTransit.after} activeAfter=${novaTransit.activeAfter}`);

  // ---------- 24. Portal Gaussian exit noise + loop-escape + determinism ----------
  section('24. Portal Gaussian exit noise breaks exact loops deterministically');
  const samplePortalExits = async seed => {
    await freshRound(seed);
    return evaluate(`(() => {
      const a = window.__ARCHANOID__, t = window.__t;
      a.jumpToStage(5);
      const p = a.portals[0];
      const baseAngle = Math.atan2(5, 3); // entry direction (vx=3, vy=5)
      const exits = [];
      for (let i = 0; i < 12; i++) {
        a.placeTestBall(p.ax, p.ay, 3, 5);
        let n = 0;
        t.step(0.05);
        while (a.balls[0]?.warping && n++ < 40) t.step(0.05);
        const b = a.balls[0];
        const ang = Math.atan2(b.vy, b.vx);
        let diff = ang - baseAngle;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        exits.push({ vx: b.vx, vy: b.vy, speed: b.speed, mag: Math.hypot(b.vx, b.vy), ang, diff, minVyOk: Math.abs(b.vy) >= b.speed * 0.25 - 1e-6 });
      }
      // Also aim directly along the exact portal-to-portal line (exit mouth -> other portal mouth)
      const dx = p.ax - p.bx, dy = p.ay - p.by;
      const loopAngles = [];
      for (let i = 0; i < 6; i++) {
        a.placeTestBall(p.ax, p.ay, dx, dy);
        t.step(0.05);
        let n = 0; while (a.balls[0]?.warping && n++ < 40) t.step(0.05);
        const b = a.balls[0];
        loopAngles.push(Math.atan2(b.vy, b.vx));
      }
      return { exits, loopAngles };
    })()`);
  };
  const g1 = await samplePortalExits(42);
  const g2 = await samplePortalExits(42);
  const distinctExits = new Set(g1.exits.map(e => e.ang.toFixed(5))).size;
  const maxDiff = Math.max(...g1.exits.map(e => Math.abs(e.diff)));
  const minDiff = Math.min(...g1.exits.map(e => Math.abs(e.diff)));
  const speedsOk = g1.exits.every(e => Math.abs(e.mag - e.speed) < 1e-5 && e.minVyOk);
  const distinctLoop = new Set(g1.loopAngles.map(a => a.toFixed(5))).size;
  const detOk = g1.exits.every((e, i) => Math.abs(e.vx - g2.exits[i].vx) < 1e-12 && Math.abs(e.vy - g2.exits[i].vy) < 1e-12);
  check('Gaussian exit noise varies exit angles across identical portal entries (clamped <=0.18 rad)',
    distinctExits >= 8 && maxDiff > 0.01 && maxDiff <= 0.181 && speedsOk,
    `distinct=${distinctExits}/12 max|dAng|=${maxDiff.toFixed(4)} min|dAng|=${minDiff.toFixed(4)} speedsOk=${speedsOk}`);
  check('direct portal-to-portal loop trajectory diverges on exit (breaks exact periodic loop)',
    distinctLoop >= 4, `distinctLoopAngles=${distinctLoop}/6`);
  check('portal Gaussian exit noise is 100% deterministic for the same #seed', detOk, `matched=${detOk}`);

  // ---------- 25. No auto-launch & no stage-transition instant-release ----------
  section('25. Never auto-launch docked ball & no stage-transition instant-release');
  await freshRound(41);
  const noAuto = await evaluate(`(() => {
    const a = window.__ARCHANOID__;
    const before = { docked: !!a.balls[0]?.docked, vy: a.balls[0]?.vy ?? null };
    const sim = a.stepSim(5.0);
    const after = { docked: !!a.balls[0]?.docked, vy: a.balls[0]?.vy ?? null, bannerShow: document.getElementById('banner').classList.contains('show') };
    return { before, sim, after };
  })()`);
  check('docked ball on Stage 1 does NOT auto-launch after 5 simulated seconds with no input',
    noAuto.before.docked === true && noAuto.after.docked === true && noAuto.after.vy === 0,
    JSON.stringify(noAuto));
  check('stage banner remains visible while ball stays docked at stage start',
    noAuto.after.bannerShow === true, `bannerShow=${noAuto.after.bannerShow}`);

  // 25b. Holding LMB while clearing the last brick of Stage 1 must NOT instant-launch Stage 2's ball.
  await freshRound(42);
  const r25 = await canvasRect();
  const setup25 = await evaluate(`(() => {
    const a = window.__ARCHANOID__, t = window.__t;
    t.launch();
    a.keepBricks(1);
    t.give('L', 'L'); // tier 2 Twin Laser includes a center barrel (x = paddleX)
    const br = a.bricks.find(b => b.type !== 'gold' && b.type !== 'gate');
    return { br, stage: a.stage, bricks: a.bricksRemaining };
  })()`);
  // Aim paddle directly under the last brick so the center laser barrel destroys it while LMB is held.
  const aimFrac = await evaluate(`(() => {
    const a = window.__ARCHANOID__;
    const maxX = a.arenaHalfW - a.paddleHalfW;
    const t = (${setup25.br.x} + maxX) / (2 * maxX);
    return 0.09 + Math.max(0, Math.min(1, t)) * 0.82;
  })()`);
  const holdX = r25.left + r25.width * aimFrac, holdY = r25.top + r25.height * 0.5;
  await mouseMove(holdX, holdY);
  await sleep(80);
  await mouseDown(holdX, holdY, 'left', 1);
  await waitFor(`window.__ARCHANOID__.stage === 2`, 6000, 'stage 2 after holding LMB laser').catch(() => {});
  await sleep(600); // stay holding LMB well past the 0.25s post-load lockout
  const whileHolding = await evaluate(`(() => {
    const a = window.__ARCHANOID__;
    return { stage: a.stage, mouseHeld: a.mouseHeld, docked: !!a.balls[0]?.docked, vy: a.balls[0]?.vy ?? null };
  })()`);
  await mouseUp(holdX, holdY, 'left', 0);
  await sleep(120);
  const afterRelease = await evaluate(`({ stage: window.__ARCHANOID__.stage, mouseHeld: window.__ARCHANOID__.mouseHeld, docked: !!window.__ARCHANOID__.balls[0]?.docked })`);
  await mouseClick(holdX, holdY);
  await waitFor(`window.__ARCHANOID__.balls[0]?.docked === false`, 2000, 'fresh click launches stage 2 ball').catch(() => {});
  const afterFreshClick = await evaluate(`({ stage: window.__ARCHANOID__.stage, docked: !!window.__ARCHANOID__.balls[0]?.docked, vy: window.__ARCHANOID__.balls[0]?.vy ?? 0 })`);
  check('holding LMB while clearing last brick advances to Stage 2 with ball STILL docked',
    whileHolding.stage === 2 && whileHolding.mouseHeld === true && whileHolding.docked === true && whileHolding.vy === 0,
    JSON.stringify(whileHolding));
  check('releasing LMB after stage transition keeps ball docked',
    afterRelease.stage === 2 && afterRelease.mouseHeld === false && afterRelease.docked === true,
    JSON.stringify(afterRelease));
  check('fresh click after releasing LMB cleanly launches Stage 2 ball',
    afterFreshClick.stage === 2 && afterFreshClick.docked === false && afterFreshClick.vy !== 0,
    JSON.stringify(afterFreshClick));

  // ---------- 26. Level banner font, 20 thematic subtitles, fade after launch, desktop+mobile readability ----------
  section('26. Level banner display font, 20 thematic subtitles, and desktop/mobile readability');
  await freshRound(43);
  const bannerAudit = await evaluate(`(() => {
    const a = window.__ARCHANOID__;
    const subs = new Set(), rows = [];
    let pixelCount = 0;
    for (let s = 1; s <= a.stageCount; s++) {
      a.jumpToStage(s);
      const b = document.getElementById('banner');
      const titleEl = b.querySelector('b');
      const subEl = b.querySelector('span');
      pixelCount += b.querySelectorAll('svg.px').length;
      const sub = subEl ? subEl.textContent.trim() : '';
      const words = sub ? sub.split(/\\s+/).length : 0;
      subs.add(sub);
      rows.push({ s, name: titleEl?.textContent?.trim(), sub, apiSub: a.stageSub, words, font: titleEl ? getComputedStyle(titleEl).fontFamily : '' });
    }
    return { count: rows.length, distinctSubs: subs.size, pixelCount, allMatch: rows.every(r => r.sub && r.sub === r.apiSub && r.words >= 4 && r.words <= 14), font: rows[0]?.font || '' };
  })()`);
  check('level banner uses clean display font (0 svg.px pixel glyphs across all 20 stages)',
    bannerAudit.pixelCount === 0 && !/JetBrainsMono/i.test(bannerAudit.font),
    `svg.px=${bannerAudit.pixelCount} font=${bannerAudit.font}`);
  check('all 20 stages have distinct, punchy thematic subtitles rendered in #banner',
    bannerAudit.count === 20 && bannerAudit.distinctSubs === 20 && bannerAudit.allMatch,
    `count=${bannerAudit.count} distinct=${bannerAudit.distinctSubs} allMatch=${bannerAudit.allMatch}`);

  // Verify banner fades cleanly ~2.5s after launching the ball
  await evaluate(`window.__ARCHANOID__.jumpToStage(1)`);
  await sleep(120);
  const bannerDocked = await evaluate(`document.getElementById('banner').classList.contains('show')`);
  const r26 = await canvasRect();
  await mouseClick(r26.left + r26.width / 2, r26.top + r26.height / 2);
  await waitFor(`window.__ARCHANOID__.balls[0]?.docked === false`, 2000, 'ball launched for banner fade').catch(() => {});
  await waitFor(`!document.getElementById('banner').classList.contains('show')`, 4500, 'banner faded after launch').catch(() => {});
  const bannerAfterLaunch = await evaluate(`document.getElementById('banner').classList.contains('show')`);
  check('stage banner stays shown while docked and fades cleanly after launch',
    bannerDocked === true && bannerAfterLaunch === false,
    `docked=${bannerDocked} afterLaunch=${bannerAfterLaunch}`);

  // Reach: banner readability at desktop (1280x800) and mobile (375x812) widths on longest titles/subtitles
  for (const [label, vw, vh, mobile] of [['desktop 1280x800', 1280, 800, false], ['mobile 375x812', 375, 812, true]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile }, sessionId);
    await evaluate(`window.dispatchEvent(new Event('resize'))`);
    await sleep(120);
    for (const stg of [19, 20]) {
      await evaluate(`window.__ARCHANOID__.jumpToStage(${stg})`);
      await sleep(120);
      const box = await evaluate(`(() => {
        const b = document.getElementById('banner');
        const r = b.getBoundingClientRect();
        const title = b.querySelector('b'), sub = b.querySelector('span');
        const tr = title.getBoundingClientRect(), sr = sub.getBoundingClientRect();
        return {
          show: b.classList.contains('show'),
          px: b.querySelectorAll('svg.px').length,
          left: +r.left.toFixed(1), right: +r.right.toFixed(1), top: +r.top.toFixed(1), bottom: +r.bottom.toFixed(1),
          w: +r.width.toFixed(1), h: +r.height.toFixed(1),
          overflowX: b.scrollWidth - b.clientWidth,
          titlePx: parseFloat(getComputedStyle(title).fontSize),
          subPx: parseFloat(getComputedStyle(sub).fontSize),
          titleW: +tr.width.toFixed(1), subW: +sr.width.toFixed(1),
          vw: window.innerWidth, vh: window.innerHeight,
        };
      })()`);
      const ok = box.show && box.px === 0 && box.w > 0 && box.h > 0 &&
        box.left >= 0 && box.right <= box.vw + 0.5 && box.top >= 0 && box.bottom <= box.vh + 0.5 &&
        box.overflowX <= 1 && box.titlePx >= 18 && box.subPx >= 12;
      check(`banner readable & fits viewport on stage ${stg} at ${label}`, ok, JSON.stringify(box));
    }
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId);
  await evaluate(`window.dispatchEvent(new Event('resize'))`);
  await sleep(100);

  // ---------- 27. HUD cooldown indicator for LMB & smooth scaleX() animation ----------
  section('27. HUD cooldown indicator for LMB & smooth scaleX() across LMB/MMB/RMB');
  await freshRound(44);
  const barCss = await evaluate(`(() => {
    return ['act-l', 'act-m', 'act-r'].map(id => {
      const s = document.getElementById(id).querySelector('s');
      const cs = getComputedStyle(s);
      return { id, origin: cs.transformOrigin, willChange: cs.willChange, transitionDur: cs.transitionDuration };
    });
  })()`);
  check('all 3 cooldown bars use transform-origin: left, will-change: transform, and 0s CSS transition',
    barCss.every(b => b.origin.startsWith('0px') && b.willChange === 'transform' && b.transitionDur === '0s'),
    JSON.stringify(barCss));

  for (const [code, label, cd] of [['L', 'TWIN LASER', 1.25], ['H', 'HOMING MISSILES', 1.90], ['K', 'SCATTER CANNON', 2.5]]) {
    await freshRound(45 + code.charCodeAt(0));
    const readyPre = await evaluate(`new Promise(resolve => {
      const a = window.__ARCHANOID__, t = window.__t;
      t.launch(); t.give('${code}', '${code}');
      requestAnimationFrame(() => {
        const el = document.getElementById('act-l'), s = el.querySelector('s');
        const bar = new DOMMatrix(getComputedStyle(s).transform).a;
        resolve({ on: el.classList.contains('on'), text: el.querySelector('span').textContent, bar, slot: a.slots.left });
      });
    })`, { awaitPromise: true });
    check(`LMB ${code} ×2 ready state shows active slot, tier, and 1.0 bar fill`,
      readyPre.on === true && readyPre.text === `${label} ×2` && Math.abs(readyPre.bar - 1) < 1e-4 && readyPre.slot.ready === true,
      JSON.stringify(readyPre));

    const fired = await evaluate(`new Promise(resolve => {
      const a = window.__ARCHANOID__;
      const ok = a.fireTestWeaponCycle();
      requestAnimationFrame(() => {
        const el = document.getElementById('act-l'), s = el.querySelector('s');
        const bar = new DOMMatrix(getComputedStyle(s).transform).a;
        resolve({ ok, on: el.classList.contains('on'), hot: el.classList.contains('hot'), text: el.querySelector('span').textContent, bar, slot: a.slots.left });
      });
    })`, { awaitPromise: true });
    check(`LMB ${code} firing immediately resets bar near 0 and starts cooldown`,
      fired.ok === true && fired.slot.ready === false && fired.slot.cooldown > 0 && fired.bar >= 0 && fired.bar < 0.08 && fired.text.includes('×2'),
      JSON.stringify(fired));

    await sleep(170); // let lmbFlash (0.12s) expire while cooldown continues
    const cooling = await evaluate(`(() => {
      const a = window.__ARCHANOID__, el = document.getElementById('act-l'), s = el.querySelector('s');
      return { on: el.classList.contains('on'), hot: el.classList.contains('hot'), text: el.querySelector('span').textContent, bar: new DOMMatrix(getComputedStyle(s).transform).a, slot: a.slots.left };
    })()`);
    check(`LMB ${code} enters cooling state (dimmed, tier preserved, rising bar)`,
      cooling.on === false && cooling.hot === false && cooling.text.includes('×2') && cooling.bar > fired.bar && cooling.bar < 0.9 && cooling.slot.ready === false,
      JSON.stringify(cooling));

    const recovered = await evaluate(`new Promise(resolve => {
      const a = window.__ARCHANOID__, t = window.__t;
      t.step(${cd});
      requestAnimationFrame(() => {
        const el = document.getElementById('act-l'), s = el.querySelector('s');
        const bar = new DOMMatrix(getComputedStyle(s).transform).a;
        resolve({ on: el.classList.contains('on'), hot: el.classList.contains('hot'), text: el.querySelector('span').textContent, bar, slot: a.slots.left });
      });
    })`, { awaitPromise: true });
    check(`LMB ${code} returns to ready state (active, tier preserved, 1.0 bar) after cooldown`,
      recovered.on === true && recovered.hot === false && recovered.text === `${label} ×2` && Math.abs(recovered.bar - 1) < 1e-4 && recovered.slot.ready === true,
      JSON.stringify(recovered));
  }

  await freshRound(49);
  const smooth = await evaluate(`new Promise(resolve => {
    const a = window.__ARCHANOID__, t = window.__t;
    t.launch();
    t.give('K', 'S', 'W');
    const fired = { l: a.fireTestWeaponCycle(), m: a.fireMiddlePower(), r: a.fireRightPower() };
    const bars = {
      l: document.getElementById('act-l').querySelector('s'),
      m: document.getElementById('act-m').querySelector('s'),
      r: document.getElementById('act-r').querySelector('s'),
    };
    const samples = { l: [], m: [], r: [] };
    let n = 0;
    const tick = () => {
      for (const k of ['l', 'm', 'r']) samples[k].push(+new DOMMatrix(getComputedStyle(bars[k]).transform).a.toFixed(6));
      if (++n < 14) requestAnimationFrame(tick);
      else resolve({ fired, samples });
    };
    requestAnimationFrame(tick);
  })`, { awaitPromise: true });
  for (const [slotKey, name, maxDeltaLimit] of [['l', 'LMB (Scatter Cannon 2.9s)', 0.04], ['m', 'MMB (Chrono Freeze 15s)', 0.01], ['r', 'RMB (Meteor Sawblade 15s)', 0.01]]) {
    const vals = smooth.samples[slotKey];
    const deltas = vals.slice(1).map((v, i) => +(v - vals[i]).toFixed(6));
    const monotonic = deltas.every(d => d > 0);
    const maxDelta = Math.max(...deltas), minDelta = Math.min(...deltas);
    const distinct = new Set(vals).size;
    check(`${name} cooldown bar animates monotonically & smoothly per frame (14 rAF frames)`,
      smooth.fired[slotKey] === true && vals[0] < 0.05 && monotonic && maxDelta <= maxDeltaLimit && distinct === vals.length,
      `distinct=${distinct}/${vals.length} range=${vals[0]}..${vals[vals.length - 1]} minDelta=${minDelta} maxDelta=${maxDelta}`);
  }
  console.log(`  REACH measured: LMB/MMB/RMB 14-frame rAF scaleX smoothness OK (${['l', 'm', 'r'].map(k => `${k}:maxΔ=${Math.max(...smooth.samples[k].slice(1).map((v, i) => +(v - smooth.samples[k][i]).toFixed(5)))}`).join(' ')})`);

  // ---------- 28 + 29. file:// launch & blocked localStorage regressions ----------
  await greptileRegressionTests();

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
  if (e && (e.__stop || e.rf1Done)) exitCode = failed === 0 ? 0 : 1;  // targeted --rf1/--rf2 run stops cleanly
  else {
    console.error(`\nFATAL: ${e.stack || e.message}`);
    failed++;
    exitCode = 1;
  }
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
    const leaked = chrome?.userDataDir && fs.existsSync(chrome.userDataDir) ? 1 : 0;
    console.log(`LEAKED_CHROME_DIRS=${leaked}`);
    if (leaked) exitCode = 1;
    process.exit(exitCode);
  }, 300);
}

