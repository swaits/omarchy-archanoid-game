#!/usr/bin/env node
// Headless deterministic "perfect player" balance simulator for Archanoid.
// Executes the real <script type="module"> logic from index.html in an isolated
// Node vm context per seed with lightweight THREE + DOM stubs (zero edits to index.html).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance as nodePerf } from 'node:perf_hooks';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const INDEX_PATH = path.resolve(__dirname, '../index.html');

export const TARGETS = [
  { stage: 1,  name: 'LAUNCH BAY',                target: 40,  lo: 35,  hi: 48  },
  { stage: 2,  name: 'ARMORED BASTION',           target: 48,  lo: 42,  hi: 56  },
  { stage: 3,  name: 'SHIFTING RAILS',            target: 52,  lo: 45,  hi: 62  },
  { stage: 4,  name: 'SHIELD CONDUITS',           target: 58,  lo: 50,  hi: 68  },
  { stage: 5,  name: 'TWIN PORTALS',              target: 62,  lo: 54,  hi: 72  },
  { stage: 6,  name: 'REGEN VAULT',               target: 72,  lo: 62,  hi: 84  },
  { stage: 7,  name: 'PINBALL BUMPERS',           target: 66,  lo: 56,  hi: 78  },
  { stage: 8,  name: 'PRISM SPLITTER',            target: 74,  lo: 64,  hi: 86  },
  { stage: 9,  name: 'RAIL PORTALS',              target: 80,  lo: 68,  hi: 92  },
  { stage: 10, name: 'MID-BOSS: SENTINEL',        target: 105, lo: 90,  hi: 120 },
  { stage: 11, name: 'PULSE GATES',               target: 82,  lo: 70,  hi: 95  },
  { stage: 12, name: 'CHAIN REACTOR',             target: 86,  lo: 74,  hi: 100 },
  { stage: 13, name: 'BUMPER WARP',               target: 90,  lo: 78,  hi: 104 },
  { stage: 14, name: 'PHASE TILES',               target: 95,  lo: 82,  hi: 110 },
  { stage: 15, name: 'CONDUIT CITADEL',           target: 102, lo: 88,  hi: 118 },
  { stage: 16, name: 'GRAVITY VORTEX',            target: 108, lo: 92,  hi: 124 },
  { stage: 17, name: 'REGEN PORTALS',             target: 114, lo: 98,  hi: 132 },
  { stage: 18, name: 'ORBITAL RING',              target: 118, lo: 102, hi: 136 },
  { stage: 19, name: 'GRAND GAUNTLET',            target: 128, lo: 110, hi: 148 },
  { stage: 20, name: 'FINAL BOSS: ARCH MONOLITH', target: 150, lo: 130, hi: 170 },
];

const MAX_STAGE_TIME = 300;        // seconds before declaring a stage TIMEOUT
const MAX_PADDLE_SPEED = 45;       // legal fast mouse speed (units / second)
const BENEFICIAL_CAPSULES = new Set(['E', 'L', 'H', 'K', 'M', 'N', 'W', 'P', 'B', 'Z', 'S', 'A', 'C', '+']);
const HAZARD_CAPSULES = new Set(['D', 'G', 'V']);
const CAPSULE_PRIORITY = {
  '+': 100, M: 95, E: 85, H: 82, K: 80, L: 78, W: 76, N: 75, Z: 74, B: 70, A: 68, P: 65, C: 45, S: 40,
};

// ---- Mulberry32 PRNG for deterministic Math.random inside the VM context ----
function makePrngBox(seed) {
  const initial = (Number(seed) ^ 0x9e3779b9) >>> 0;
  const box = {
    s: initial,
    snapshot: initial,
    next() {
      box.s = (box.s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(box.s ^ (box.s >>> 15), box.s | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    save() { box.snapshot = box.s; },
    restore() { box.s = box.snapshot; },
  };
  return box;
}

// ---- Lightweight THREE.js stub (module-level classes so V8 keeps monomorphic hidden classes) ----
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const lerp = (x, y, t) => (1 - t) * x + t * y;
const damp = (x, y, lambda, dt) => lerp(x, y, 1 - Math.exp(-lambda * dt));

class StubVector2 {
  constructor(x = 0, y = 0) { this.x = x; this.y = y; }
  set(x, y) { this.x = x; this.y = y; return this; }
  copy(v) { this.x = v.x; this.y = v.y; return this; }
  clone() { return new StubVector2(this.x, this.y); }
}

class StubVector3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  setScalar(s) { this.x = s; this.y = s; this.z = s; return this; }
  copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
  clone() { return new StubVector3(this.x, this.y, this.z); }
  applyMatrix4() { this.z = -10; return this; }
  project() { this.x = 0; this.y = 0; this.z = 0; return this; }
}

class StubMatrix4 {
  constructor() {
    this.elements = new Float32Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ]);
  }
  identity() { return this; }
  copy(m) { this.elements.set(m.elements); return this; }
  clone() { return new StubMatrix4().copy(this); }
}
const SHARED_IDENTITY_M4 = new StubMatrix4();

class StubQuaternion {
  constructor(x = 0, y = 0, z = 0, w = 1) { this.x = x; this.y = y; this.z = z; this.w = w; }
  set(x, y, z, w) { this.x = x; this.y = y; this.z = z; this.w = w; return this; }
  copy(q) { this.x = q.x; this.y = q.y; this.z = q.z; this.w = q.w; return this; }
}
const SHARED_QUAT = new StubQuaternion();

class StubColor {
  constructor(r, g, b) {
    this.r = 1; this.g = 1; this.b = 1;
    if (g !== undefined && b !== undefined) {
      this.r = r; this.g = g; this.b = b;
    } else if (r !== undefined) {
      this.set(r);
    }
  }
  set(v) {
    if (v instanceof StubColor || (v && typeof v === 'object' && 'r' in v)) {
      this.r = v.r; this.g = v.g; this.b = v.b;
    } else if (typeof v === 'number') {
      const hex = Math.floor(v);
      this.r = ((hex >> 16) & 255) / 255;
      this.g = ((hex >> 8) & 255) / 255;
      this.b = (hex & 255) / 255;
    } else if (typeof v === 'string') {
      let s = v.trim();
      if (s[0] === '#') s = s.slice(1);
      if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
      const hex = parseInt(s, 16) || 0;
      this.r = ((hex >> 16) & 255) / 255;
      this.g = ((hex >> 8) & 255) / 255;
      this.b = (hex & 255) / 255;
    }
    return this;
  }
  copy(c) { this.r = c.r; this.g = c.g; this.b = c.b; return this; }
  clone() { return new StubColor(this.r, this.g, this.b); }
  lerp(c, t) {
    this.r += (c.r - this.r) * t;
    this.g += (c.g - this.g) * t;
    this.b += (c.b - this.b) * t;
    return this;
  }
  multiplyScalar(s) { this.r *= s; this.g *= s; this.b *= s; return this; }
  getHexString() {
    const r = clamp(Math.round(this.r * 255), 0, 255);
    const g = clamp(Math.round(this.g * 255), 0, 255);
    const b = clamp(Math.round(this.b * 255), 0, 255);
    return ((r << 16) | (g << 8) | b).toString(16).padStart(6, '0');
  }
}

class StubObject3D {
  constructor() {
    this.position = new StubVector3();
    this.rotation = new StubVector3();
    this.scale = new StubVector3(1, 1, 1);
    this.quaternion = SHARED_QUAT;
    this.matrix = SHARED_IDENTITY_M4;
    this.matrixWorld = SHARED_IDENTITY_M4;
    this.matrixWorldInverse = SHARED_IDENTITY_M4;
    this.children = [];
    this.userData = {};
    this.visible = true;
    this.frustumCulled = true;
    this.castShadow = false;
    this.matrixAutoUpdate = true;
  }
  add(...objs) { for (const o of objs) if (o) this.children.push(o); return this; }
  remove(...objs) {
    for (const o of objs) {
      const i = this.children.indexOf(o);
      if (i !== -1) this.children.splice(i, 1);
    }
    return this;
  }
  lookAt() {}
  updateMatrix() {}
  updateMatrixWorld() {}
}

class StubGroup extends StubObject3D {}
class StubScene extends StubObject3D {
  constructor() { super(); this.background = null; this.fog = null; }
}
class StubPerspectiveCamera extends StubObject3D {
  constructor(fov = 50, aspect = 1, near = 0.1, far = 2000) {
    super();
    this.fov = fov; this.aspect = aspect; this.near = near; this.far = far;
  }
  updateProjectionMatrix() {}
}
class StubLight extends StubObject3D {}

class StubBufferAttribute {
  constructor(array, itemSize) {
    this.array = array;
    this.itemSize = itemSize;
    this.count = array ? array.length / itemSize : 0;
    this.needsUpdate = false;
  }
  setUsage() { return this; }
  setXYZ(i, x, y, z) { const o = i * 3; this.array[o] = x; this.array[o + 1] = y; this.array[o + 2] = z; }
  setXY(i, x, y) { const o = i * this.itemSize; this.array[o] = x; this.array[o + 1] = y; }
  getX(i) { return this.array[i * this.itemSize]; }
  getY(i) { return this.array[i * this.itemSize + 1]; }
  clearUpdateRanges() {}
  addUpdateRange() {}
}

class StubBufferGeometry {
  constructor() { this.attributes = {}; this.drawRange = { start: 0, count: Infinity }; }
  setAttribute(name, attr) { this.attributes[name] = attr; return this; }
  setIndex() { return this; }
  setDrawRange(start, count) { this.drawRange.start = start; this.drawRange.count = count; }
  rotateX() { return this; }
  rotateY() { return this; }
  rotateZ() { return this; }
  scale() { return this; }
  translate() { return this; }
  clone() {
    const g = new StubBufferGeometry();
    for (const [k, v] of Object.entries(this.attributes)) g.attributes[k] = v;
    return g;
  }
}
class StubShape { moveTo() {} lineTo() {} }

class StubMaterial {
  constructor(opts = {}) {
    Object.assign(this, opts);
    this.color = new StubColor(opts.color ?? 0xffffff);
    this.emissive = new StubColor(opts.emissive ?? 0x000000);
    this.emissiveIntensity = opts.emissiveIntensity ?? 1;
    this.opacity = opts.opacity ?? 1;
  }
}

class StubMesh extends StubObject3D {
  constructor(geometry = new StubBufferGeometry(), material = new StubMaterial()) {
    super();
    this.geometry = geometry;
    this.material = material;
  }
}

const EMPTY_F32 = new Float32Array(0);
class StubInstancedMesh extends StubMesh {
  constructor(geometry, material, count = 0) {
    super(geometry, material);
    this.count = count;
    this.instanceMatrix = {
      array: EMPTY_F32,
      count,
      needsUpdate: false,
      setUsage() { return this; },
    };
    this.instanceColor = {
      array: EMPTY_F32,
      count,
      needsUpdate: false,
      setUsage() { return this; },
    };
  }
  setMatrixAt() {}
  setColorAt() {}
}

class StubCanvasTexture {
  constructor(image) { this.image = image; this.colorSpace = ''; this.anisotropy = 1; }
}
class StubFog { constructor(color, near, far) { this.color = color; this.near = near; this.far = far; } }
class StubPlane { constructor(normal, constant) { this.normal = normal; this.constant = constant; } }
class StubRaycaster {
  constructor() { this.ray = { intersectPlane: () => new StubVector3() }; }
  setFromCamera() {}
  intersectObjects() { return []; }
}
class StubClock { getDelta() { return 1 / 120; } }
class StubEffectComposer { addPass() {} setSize() {} setPixelRatio() {} render() {} }
class StubRenderPass {}
class StubUnrealBloomPass { setSize() {} }
class StubOutputPass {}

function createThreeStub(document) {
  class WebGLRenderer {
    constructor() {
      this.domElement = document.createElement('canvas');
      this.outputColorSpace = '';
      this.shadowMap = { enabled: false };
      this.info = { autoReset: true, render: { calls: 0 }, reset() { this.render.calls = 0; } };
      this._pr = 1;
    }
    setPixelRatio(r) { this._pr = r; }
    getPixelRatio() { return this._pr; }
    setSize() {}
    render() {}
    setAnimationLoop() {}
  }

  return {
    SRGBColorSpace: 'srgb',
    AdditiveBlending: 2,
    DoubleSide: 2,
    DynamicDrawUsage: 35048,
    MathUtils: { clamp, lerp, damp },
    Vector2: StubVector2, Vector3: StubVector3, Matrix4: StubMatrix4, Quaternion: StubQuaternion, Color: StubColor,
    Object3D: StubObject3D, Group: StubGroup, Scene: StubScene, PerspectiveCamera: StubPerspectiveCamera,
    HemisphereLight: StubLight, DirectionalLight: StubLight,
    BufferAttribute: StubBufferAttribute, InstancedBufferAttribute: StubBufferAttribute,
    BufferGeometry: StubBufferGeometry, BoxGeometry: StubBufferGeometry, SphereGeometry: StubBufferGeometry,
    CapsuleGeometry: StubBufferGeometry, CylinderGeometry: StubBufferGeometry, ConeGeometry: StubBufferGeometry,
    PlaneGeometry: StubBufferGeometry, RingGeometry: StubBufferGeometry, CircleGeometry: StubBufferGeometry,
    TorusGeometry: StubBufferGeometry, OctahedronGeometry: StubBufferGeometry,
    IcosahedronGeometry: StubBufferGeometry, ExtrudeGeometry: StubBufferGeometry, Shape: StubShape,
    MeshBasicMaterial: StubMaterial, MeshStandardMaterial: StubMaterial,
    LineBasicMaterial: StubMaterial, ShaderMaterial: StubMaterial,
    Mesh: StubMesh, Points: StubMesh, LineSegments: StubMesh, InstancedMesh: StubInstancedMesh,
    CanvasTexture: StubCanvasTexture, Fog: StubFog, Plane: StubPlane, Raycaster: StubRaycaster, Clock: StubClock,
    WebGLRenderer, EffectComposer: StubEffectComposer, RenderPass: StubRenderPass,
    UnrealBloomPass: StubUnrealBloomPass, OutputPass: StubOutputPass,
  };
}

// ---- Lightweight DOM stub (module-level classes for monomorphic shapes) ----
const NOOP_GRAD = { addColorStop() {} };
const NOOP_2D = {
  fillStyle: '', strokeStyle: '', lineWidth: 1, lineJoin: 'miter',
  fillRect() {}, strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
  closePath() {}, arc() {}, rect() {}, fill() {}, stroke() {},
  save() {}, restore() {}, clip() {},
  createLinearGradient() { return NOOP_GRAD; },
  createRadialGradient() { return NOOP_GRAD; },
};

class FakeClassList {
  constructor() { this._set = new Set(); }
  add(...cls) { for (const c of cls) this._set.add(c); }
  remove(...cls) { for (const c of cls) this._set.delete(c); }
  contains(c) { return this._set.has(c); }
  toggle(c, force) {
    if (force === undefined) {
      if (this._set.has(c)) { this._set.delete(c); return false; }
      this._set.add(c); return true;
    }
    if (force) this._set.add(c); else this._set.delete(c);
    return !!force;
  }
}

class FakeElement {
  constructor(tag = 'div', id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.className = '';
    this.textContent = '';
    this._innerHTML = '';
    this.hidden = false;
    this.width = 128;
    this.height = 128;
    this.children = [];
    this.style = { setProperty() {}, transform: '', opacity: '', cursor: '', top: '', left: '', right: '', maxHeight: '' };
    this.classList = new FakeClassList();
    this._selCache = new Map();
    this._firstChild = null;
  }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(v) { this._innerHTML = String(v); }
  get firstChild() {
    if (!this._firstChild) this._firstChild = new FakeElement('span');
    return this._firstChild;
  }
  addEventListener() {}
  removeEventListener() {}
  append(...els) { this.children.push(...els); }
  prepend(...els) { this.children.unshift(...els); }
  remove() {}
  closest() { return null; }
  animate() {}
  requestPointerLock() { return Promise.resolve(); }
  getBoundingClientRect() { return { left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720 }; }
  getContext() { return NOOP_2D; }
  querySelector(sel) {
    let el = this._selCache.get(sel);
    if (!el) { el = new FakeElement('span'); this._selCache.set(sel, el); }
    return el;
  }
  querySelectorAll() { return []; }
}

function createDomStub() {
  const byId = new Map();
  const getById = id => {
    let el = byId.get(id);
    if (!el) { el = new FakeElement('div', id); byId.set(id, el); }
    return el;
  };

  return {
    documentElement: new FakeElement('html'),
    body: new FakeElement('body'),
    hidden: false,
    pointerLockElement: null,
    exitPointerLock() {},
    addEventListener() {},
    removeEventListener() {},
    getElementById: getById,
    createElement: tag => new FakeElement(tag),
    querySelector: () => new FakeElement('div'),
    querySelectorAll: () => [],
  };
}

// ---- Extract and compile real index.html module script once ----
// Compiled as a strict Function factory so every seed runs in a 100% fresh isolated
// lexical scope with its own seeded Math/performance/DOM/THREE/world and native V8 speed.
let _compiledFactory = null;
function getCompiledFactory() {
  if (_compiledFactory) return _compiledFactory;
  const html = fs.readFileSync(INDEX_PATH, 'utf8');
  const match = html.match(/<script\s+type="module">([\s\S]*?)<\/script>/);
  if (!match) throw new Error(`Could not locate <script type="module"> in ${INDEX_PATH}`);
  let src = match[1];
  // Strip any ES module import statements if present
  src = src.replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '');
  // Route Math.random() inside the in-memory copy to our per-seed deterministic PRNG
  // without touching or shadowing the global Math object (preserves V8 Math intrinsics!).
  src = src.replace(/\bMath\.random\b/g, '__rand');
  const bridge = `
return {
  STEP,
  STAGES,
  ARENA_HALF_W,
  ARENA_HALF_H,
  BALL_RADIUS,
  PADDLE_Y,
  PADDLE_HALF_W,
  PADDLE_HALF_H,
  MAX_BOUNCE,
  MAX_ANGLE,
  BARRIER_Y,
  CAPSULE_FALL,
  HAZARDS,
  WEAPON_CD,
  RIGHT_CD,
  MID_CD,
  world,
  paddle,
  capsules,
  missiles,
  update,
  loadStage,
  startRound,
  reset,
  serveBall,
  launchDocked,
  setPaddleX,
  holdPaddle,
  paddleMaxX,
  fireRight,
  fireMid,
  tryFireWeapon,
  bricksLeft,
  nearestBrick,
  get state() { return state; },
  get stageIndex() { return stageIndex; },
  get lives() { return lives; },
  get score() { return score; },
  get combo() { return combo; },
  get weapon() { return weapon; },
  get weaponTier() { return weaponTier; },
  get weaponCd() { return weaponCd; },
  get rightPow() { return rightPow; },
  get rightCd() { return rightCd; },
  get midPow() { return midPow; },
  get midCd() { return midCd; },
  get expandTier() { return expandTier; },
  get shrinkT() { return shrinkT; },
  get frenzyT() { return frenzyT; },
  get synMask() { return synMask; },
  get finisherPhase() { return finisherPhase; },
  get stalledT() { return stalledT; },
  get sinceKill() { return sinceKill; },
  get gameTime() { return gameTime; },
  setMouseHeld(v) { mouseHeld = !!v; },
  resetClean(seed) {
    _seed = Number(seed) >>> 0;
    gameTime = 0;
    mouseHeld = false;
    recoil = 0; bannerT = 0; rightFlash = 0; midFlash = 0; lmbFlash = 0; strikeFlash = 0;
    oeLastT = 0; inputMode = 'mouse';
    pCursor = 0; pActive = 0;
    combo = 0; dockTimer = 0; stageDrops = 0; dropCd = 0;
    finisherCd = 0; reticleT = 0; _apAim = 0;
    world._zapping = false; world._zapId = 0; world.substeps = 0; world.solidLock = false; world.grip = false;
  },
  api: window.__ARCHANOID__,
};
`;
  const wrapped = `'use strict';\n${src}\n${bridge}`;
  _compiledFactory = new Function(
    'window', 'document', 'THREE', 'localStorage', 'location', 'history',
    'innerWidth', 'innerHeight', 'devicePixelRatio', 'performance',
    'AudioContext', 'addEventListener', 'removeEventListener',
    'setTimeout', 'clearTimeout', 'requestAnimationFrame', '__rand',
    wrapped,
  );
  return _compiledFactory;
}

class StubAudioContext {
  constructor() { this.state = 'suspended'; this.currentTime = 0; this.sampleRate = 44100; }
  resume() {}
}

// ---- Create a fresh, isolated, deterministic game instance for one seed ----
function createGameInstance(seed) {
  const simClock = { ms: 0 };
  const prng = makePrngBox(seed);
  const document = createDomStub();
  const THREE = createThreeStub(document);
  const storage = new Map();
  const localStorage = {
    getItem: k => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: k => { storage.delete(k); },
  };
  const win = {};
  const perf = { now: () => simClock.ms };
  const noop = () => {};
  const noopTimer = () => 0;
  const sim = getCompiledFactory()(
    win,
    document,
    THREE,
    localStorage,
    { hash: `#seed=${seed}` },
    { length: 1, back: noop },
    1280,
    720,
    1,
    perf,
    StubAudioContext,
    noop,
    noop,
    noopTimer,
    noop,
    noopTimer,
    prng.next,
  );
  // Save post-build() PRNG state so clean resets match a fresh context bit-for-bit
  prng.save();
  return { sim, simClock, prng };
}

function resetInstanceForStage(inst, seed, stageIdx) {
  inst.simClock.ms = 0;
  inst.prng.restore();
  inst.sim.resetClean(seed);
  inst.sim.startRound();
  if (stageIdx > 0) inst.sim.loadStage(stageIdx);
}

// ---- Ball landing prediction (exact folding, plus coarse integration under gravity well/sink) ----
function predictLanding(sim, b) {
  const w = sim.world;
  const p = sim.paddle;
  const R = sim.BALL_RADIUS;
  const catchY = p.y + p.hh + R;
  if (b.y < p.y - 0.5) return null; // already below paddle
  const minX = -w.halfW + R;
  const maxX = w.halfW - R;
  const span = maxX - minX;
  const ts = w.timeScale || 1;

  if (!w.well && w.sinkT <= 0) {
    if (b.vy >= 0) return null;
    const t = Math.max(0, (b.y - catchY) / (-b.vy * ts));
    let x = b.x - minX + b.vx * ts * t;
    const period = 2 * span;
    x = ((x % period) + period) % period;
    const landX = (x > span ? period - x : x) + minX;
    return { ball: b, t, landX };
  }

  // Coarse numerical integration for gravity well / gravity sink
  let x = b.x, y = b.y, vx = b.vx, vy = b.vy;
  const speed = b.speed;
  const minVy = speed * 0.25;
  const h = 0.025;
  const well = w.well;
  let sinkT = w.sinkT;
  let t = 0;
  for (let step = 0; step < 120; step++) {
    if (y <= catchY && vy < 0) return { ball: b, t, landX: Math.max(minX, Math.min(maxX, x)) };
    const bh = h * ts;
    if (well) {
      const dx = well.x - x, dy = well.y - y, d2 = dx * dx + dy * dy;
      if (d2 < 30) {
        const k = well.k * bh / Math.max(1.4, d2);
        vx += dx * k; vy += dy * k;
        if (Math.abs(vy) < minVy) { vy = (vy < 0 ? -1 : 1) * minVy; vx = (vx < 0 ? -1 : 1) * Math.sqrt(Math.max(0, speed * speed - minVy * minVy)); }
        else { const s = speed / (Math.hypot(vx, vy) || 1); vx *= s; vy *= s; }
      }
    }
    if (sinkT > 0) {
      vy -= 5 * bh;
      sinkT -= h;
      if (Math.abs(vy) < minVy) { vy = (vy < 0 ? -1 : 1) * minVy; vx = (vx < 0 ? -1 : 1) * Math.sqrt(Math.max(0, speed * speed - minVy * minVy)); }
      else { const s = speed / (Math.hypot(vx, vy) || 1); vx *= s; vy *= s; }
    }
    const prevY = y;
    x += vx * bh;
    y += vy * bh;
    t += h;
    if (x < minX) { x = 2 * minX - x; vx = Math.abs(vx); }
    else if (x > maxX) { x = 2 * maxX - x; vx = -Math.abs(vx); }
    if (y > w.halfH - R) { y = 2 * (w.halfH - R) - y; vy = -Math.abs(vy); }
    if (prevY > catchY && y <= catchY && vy < 0) {
      const frac = (prevY - catchY) / Math.max(1e-6, prevY - y);
      const tHit = t - h * (1 - frac);
      return { ball: b, t: Math.max(0, tHit), landX: Math.max(minX, Math.min(maxX, x)) };
    }
  }
  return null;
}

// Check if straight segment from (x0, y0) to (x1, y1) is blocked by a gold brick or solid gate
function isBlockedByGold(goldBricks, x0, y0, x1, y1) {
  if (!goldBricks.length) return false;
  const dx = x1 - x0, dy = y1 - y0;
  for (let i = 0; i < goldBricks.length; i++) {
    const br = goldBricks[i];
    if (br.y <= y0 || br.y >= y1) continue;
    const t = (br.y - y0) / (dy || 1e-6);
    if (t <= 0 || t >= 1) continue;
    const ix = x0 + dx * t;
    if (Math.abs(ix - br.x) < br.hw + 0.32) return true;
  }
  return false;
}

function fillSolidGoldBricks(world, out) {
  out.length = 0;
  const bricks = world.bricks;
  for (let i = 0; i < bricks.length; i++) {
    const br = bricks[i];
    if (br.alive && !br.ghost && br.hits === Infinity) out.push(br);
  }
  return out;
}

// Choose highest-value reachable breakable target for aimed bounce or laser alignment
function chooseTargetBrick(sim, fromX, fromY, golds) {
  const w = sim.world;
  const bricks = w.bricks;
  let best = null, bestScore = -Infinity;
  const stallCycle = sim.sinceKill > 4.0 ? Math.floor(sim.sinceKill * 0.7) : 0;
  let idx = 0;
  for (let i = 0; i < bricks.length; i++) {
    const br = bricks[i];
    if (!br.alive || br.hits === Infinity || br.brittle) continue;
    if (br.shield && br.shield.alive) continue;
    if (br.ghost) continue;
    let val = 200;
    const type = br.type;
    if (type === 'generator') val = 1000;
    else if (type === 'explosive' && br.blast) val = 960;
    else if (type === 'boss') val = 850;
    else if (type === 'regen') val = br.hits < br.maxHits ? 820 : 520;
    else if (type === 'explosive') val = 460;
    else if (type === 'prism') val = 420;
    else if (type === 'plate') val = 360;
    else if (type === 'phase' && br.peak) val = 300;
    else if (type === 'heavy' || type === 'armored') val = 240;

    // Prefer closer / lower bricks slightly, penalize direct gold occlusion
    const dist = Math.hypot(br.x - fromX, br.y - fromY);
    val -= dist * 7;
    if (golds.length && isBlockedByGold(golds, fromX, fromY, br.x, br.y)) val -= 140;
    // Slight deterministic rotation when stalled so we explore angles
    if (stallCycle > 0) val += ((idx + stallCycle) % 5) * 45;
    idx++;
    if (val > bestScore) { bestScore = val; best = br; }
  }
  if (!best) {
    // Fallback if all remaining breakables are currently ghosted phase tiles
    for (let i = 0; i < bricks.length; i++) {
      const br = bricks[i];
      if (!br.alive || br.hits === Infinity || br.brittle) continue;
      if (br.shield && br.shield.alive) continue;
      const dist = Math.hypot(br.x - fromX, br.y - fromY);
      const val = 200 - dist * 5;
      if (val > bestScore) { bestScore = val; best = br; }
    }
  }
  return best;
}

// Compute legal aimed paddle X for catching a falling ball and steering toward target
function computeAimedPaddleX(sim, landing, aiState) {
  const w = sim.world;
  const p = sim.paddle;
  const maxX = sim.paddleMaxX(w);
  const catchY = p.y + p.hh + sim.BALL_RADIUS;
  const golds = fillSolidGoldBricks(w, aiState.golds);
  const target = chooseTargetBrick(sim, landing.landX, catchY, golds);
  if (!target) {
    return Math.max(-maxX, Math.min(maxX, landing.landX));
  }

  let tx = target.x, ty = target.y;
  // If straight shot is blocked by gold/gate, bank off nearest clear side wall
  if (golds.length && isBlockedByGold(golds, landing.landX, catchY, tx, ty)) {
    const wallX = w.halfW - sim.BALL_RADIUS;
    const bankLeft = -2 * wallX - tx;
    const bankRight = 2 * wallX - tx;
    tx = Math.abs(bankLeft - landing.landX) < Math.abs(bankRight - landing.landX) ? bankLeft : bankRight;
  }

  let desiredAngle = Math.atan2(tx - landing.landX, Math.max(1.5, ty - catchY));
  // Anti-stall sweep if stuck without kills
  if (sim.sinceKill > 5.0) {
    desiredAngle += Math.sin(sim.gameTime * 2.3) * 0.45;
  }
  const offset = Math.max(-0.65, Math.min(0.65, desiredAngle / sim.MAX_BOUNCE));
  let aimX = landing.landX - offset * p.hw;
  aimX = Math.max(-maxX, Math.min(maxX, aimX));
  // Safety guarantee: never stray beyond 0.72 * hw of landing x if avoidable
  if (Math.abs(landing.landX - aimX) > p.hw * 0.72) {
    aimX = Math.max(-maxX, Math.min(maxX, landing.landX));
  }
  return aimX;
}

// Check whether firing LMB weapon right now is productive
function shouldFireWeapon(sim) {
  const w = sim.world;
  const p = sim.paddle;
  const weapon = sim.weapon;
  if (!weapon) return false;
  if (weapon === 'H') return sim.bricksLeft(w) > 0; // homing missiles always find a target

  // Check if boss orbs are above paddle
  for (const o of w.orbs) {
    if (!o.alive) continue;
    if (weapon === 'L') {
      const xs = sim.weaponTier >= 2 ? [-0.78, 0, 0.78] : [-0.78, 0.78];
      for (const k of xs) if (Math.abs((p.x + k * p.hw) - o.x) < 0.45) return true;
    } else if (weapon === 'K') {
      const dy = o.y - p.y;
      if (dy > 0 && Math.abs(o.x - p.x) < dy * 0.65 + 0.5) return true;
    }
  }

  if (weapon === 'L') {
    const xs = sim.weaponTier >= 2 ? [-0.78, 0, 0.78] : [-0.78, 0.78];
    for (const k of xs) {
      const bx = p.x + k * p.hw;
      // Find lowest non-ghost brick along this vertical ray
      let lowest = null;
      for (const br of w.bricks) {
        if (!br.alive || br.ghost) continue;
        if (Math.abs(bx - br.x) < br.hw + 0.05) {
          if (!lowest || br.y < lowest.y) lowest = br;
        }
      }
      if (lowest && lowest.hits !== Infinity && !(lowest.shield && lowest.shield.alive)) return true;
    }
    return false;
  }

  // Scatter cannon (K): fan ±0.55 rad (~tan 0.61), or always if Homing Shards synergy (bit 8)
  if (sim.synMask & 8) return sim.bricksLeft(w) > 0;
  for (const br of w.bricks) {
    if (!br.alive || br.ghost || br.hits === Infinity || br.brittle) continue;
    if (br.shield && br.shield.alive) continue;
    const dy = br.y - (p.y + 0.35);
    if (dy > 0 && Math.abs(br.x - p.x) <= dy * 0.62 + br.hw) return true;
  }
  return false;
}

// Decide whether to trigger RMB ball superpower
function maybeFireRight(sim, aiState, dt) {
  if (!sim.rightPow || sim.rightCd > 0) {
    aiState.rightReadyT = 0;
    return;
  }
  const w = sim.world;
  const flying = w.balls.filter(b => !b.docked);
  if (!flying.length) return;
  aiState.rightReadyT += dt;

  if (sim.rightPow === 'W') {
    // Meteor Sawblade: activate immediately off cooldown
    if (sim.bricksLeft(w) > 0) sim.fireRight();
    return;
  }

  const targets = flying.filter(b => !b.warp);
  if (!targets.length) return;

  if (sim.rightPow === 'N') {
    const k = targets.length >= 2 ? 1.45 : 1;
    let hits = 0;
    let hitsBoss = false;
    for (const b of targets) {
      for (const o of w.bricks) {
        if (!o.alive || o.hits === Infinity || o.brittle) continue;
        if (o.shield && o.shield.alive) continue;
        if (Math.abs(o.x - b.x) <= 1.6 * k + o.hw && Math.abs(o.y - b.y) <= 0.8 * k + o.hh) {
          if (o.type === 'boss') { hits += 3; hitsBoss = true; }
          else hits++;
        }
      }
    }
    const left = sim.bricksLeft(w);
    if (hits >= 2 || hitsBoss || (hits >= 1 && (left <= 5 || aiState.rightReadyT >= 2.0))) {
      sim.fireRight();
      aiState.rightReadyT = 0;
    }
    return;
  }

  if (sim.rightPow === 'B') {
    // Gravity Slam: fire when a ball is falling or near bricks (sends it straight into nearest brick with +2 damage)
    const goodBall = targets.some(b => (b.vy < 0 && b.y > sim.PADDLE_Y + 2) || b.y > -2);
    if (goodBall || aiState.rightReadyT >= 1.2) {
      sim.fireRight();
      aiState.rightReadyT = 0;
    }
  }
}

// Decide whether to trigger MMB arena superpower
function maybeFireMid(sim, landings) {
  if (!sim.midPow || sim.midCd > 0) return;
  const w = sim.world;
  const p = sim.paddle;

  if (sim.midPow === 'Z') {
    // Lightning Storm: fire immediately when breakable non-ghost bricks exist (and at least one of top 6 isn't shielded)
    const d = o => Math.hypot(o.x - p.x, o.y - p.y);
    const hits = w.bricks
      .filter(o => o.alive && o.hits !== Infinity && !o.brittle && !o.ghost)
      .sort((a, b) => d(a) - d(b))
      .slice(0, 6);
    if (hits.some(o => !(o.shield && o.shield.alive))) sim.fireMid();
    return;
  }

  if (sim.midPow === 'A') {
    // Shield Barrier: keep topped up to 3
    if (w.barrier < 3) sim.fireMid();
    return;
  }

  if (sim.midPow === 'S') {
    // Chrono Freeze: use defensively when fast multi-ball threatens a split miss or boss orbs crowd the paddle
    if (w.slowT > 0.1) return;
    let danger = false;
    if (landings.length >= 2) {
      const l0 = landings[0], l1 = landings[1];
      if (l1.t < 1.0 && Math.abs(l1.landX - l0.landX) > Math.max(p.hw * 1.8, (l1.t - l0.t) * MAX_PADDLE_SPEED * 0.85)) {
        danger = true;
      }
    }
    if (!danger && landings.length >= 1) {
      const l0 = landings[0];
      const needed = Math.abs(l0.landX - p.x) / MAX_PADDLE_SPEED;
      if (l0.t < 0.7 && needed > l0.t * 0.9) danger = true;
    }
    if (!danger && landings.length >= 1 && landings[0].t < 0.7) {
      for (const o of w.orbs) {
        if (o.alive && o.y < p.y + 3.2 && o.y > p.y - 0.4 && Math.abs(o.x - landings[0].landX) < p.hw + 0.7) {
          danger = true; break;
        }
      }
    }
    if (danger) sim.fireMid();
  }
}

// Compute one AI control step (strictly legal player actions)
function stepAI(sim, simClock, aiState, dt) {
  aiState.stepCount++;
  const w = sim.world;
  const p = sim.paddle;
  const maxX = sim.paddleMaxX(w);
  const balls = w.balls;

  // 1. Launch any docked balls immediately
  for (let i = 0; i < balls.length; i++) {
    if (balls[i].docked) { sim.launchDocked(); break; }
  }

  // 2. Predict landing time & X for all falling non-warping balls
  const landings = aiState.landings;
  landings.length = 0;
  for (let i = 0; i < balls.length; i++) {
    const b = balls[i];
    if (b.docked || b.warp) continue;
    if (b.vy < 0 || w.well || w.sinkT > 0) {
      const pred = predictLanding(sim, b);
      if (pred) landings.push(pred);
    }
  }
  if (landings.length > 1) landings.sort((a, b) => a.t - b.t);
  const urgent = landings.length ? landings[0] : null;

  // 3. Superpowers & weapon trigger
  maybeFireRight(sim, aiState, dt);
  maybeFireMid(sim, landings);
  sim.setMouseHeld(shouldFireWeapon(sim));

  // 4. Desired paddle X
  let desiredX = p.x;
  let chasedCapsule = false;

  if (urgent && urgent.t <= 0.45) {
    // Immediate ball interception with aimed rebound
    desiredX = computeAimedPaddleX(sim, urgent, aiState);
  } else {
    // Look for beneficial capsules we can safely intercept and still return to the urgent ball
    let bestCap = null, bestCapScore = -Infinity;
    const caps = sim.capsules;
    for (let i = 0; i < caps.length; i++) {
      const c = caps[i];
      if (!c.alive || !BENEFICIAL_CAPSULES.has(c.type)) continue;
      if (c.y < p.y - 0.1) continue;
      const tCap = Math.max(0, (c.y - (p.y + p.hh)) / sim.CAPSULE_FALL);
      const tGo = Math.abs(c.x - p.x) / MAX_PADDLE_SPEED;
      if (tGo > tCap + 0.05) continue; // cannot reach before it falls past
      if (urgent) {
        const tReturn = Math.abs(urgent.landX - c.x) / MAX_PADDLE_SPEED;
        if (Math.max(tGo, tCap) + tReturn > urgent.t - 0.14) continue; // would risk dropping the ball
      }
      const sc = (CAPSULE_PRIORITY[c.type] ?? 50) - tCap * 10;
      if (sc > bestCapScore) { bestCapScore = sc; bestCap = c; }
    }

    if (bestCap) {
      desiredX = Math.max(-maxX, Math.min(maxX, bestCap.x));
      chasedCapsule = true;
    } else if (urgent && urgent.t <= 0.95) {
      // Pre-position smoothly for the next landing
      desiredX = computeAimedPaddleX(sim, urgent, aiState);
    } else if (sim.weapon === 'L' || sim.weapon === 'K') {
      // Actively line up laser/scatter shots under priority breakable bricks while ball is high
      const golds = fillSolidGoldBricks(w, aiState.golds);
      const target = chooseTargetBrick(sim, p.x, p.y, golds);
      if (target) {
        let shootX = target.x;
        if (sim.weapon === 'L' && sim.weaponTier === 1) {
          // Twin laser fires from ±0.78 * hw, so align nearest barrel with target.x
          const leftOpt = target.x + 0.78 * p.hw;
          const rightOpt = target.x - 0.78 * p.hw;
          shootX = Math.abs(leftOpt - p.x) < Math.abs(rightOpt - p.x) ? leftOpt : rightOpt;
        }
        desiredX = Math.max(-maxX, Math.min(maxX, shootX));
      }
    } else if (urgent) {
      desiredX = computeAimedPaddleX(sim, urgent, aiState);
    } else {
      // Follow highest-y rising ball gently toward center-ish ready position
      let flying = null;
      for (let i = 0; i < balls.length; i++) {
        if (!balls[i].docked && !balls[i].warp) { flying = balls[i]; break; }
      }
      desiredX = flying ? Math.max(-maxX, Math.min(maxX, flying.x * 0.5)) : 0;
    }
  }

  // 5. Avoid falling hazards (D, G, V) and boss orbs when no ball is immediately about to drain
  if (!urgent || urgent.t > 0.30) {
    const threats = aiState.threats;
    threats.length = 0;
    const caps = sim.capsules;
    for (let i = 0; i < caps.length; i++) {
      const c = caps[i];
      if (c.alive && HAZARD_CAPSULES.has(c.type) && c.y < p.y + 3.0 && c.y > p.y - 0.5) {
        threats.push({ x: c.x, pad: p.hw + 0.65 });
      }
    }
    const orbs = w.orbs;
    for (let i = 0; i < orbs.length; i++) {
      const o = orbs[i];
      if (o.alive && o.y < p.y + 3.4 && o.y > p.y - 0.5) {
        threats.push({ x: o.x, pad: p.hw + 0.55 });
      }
    }
    if (threats.length) {
      const collides = x => threats.some(th => Math.abs(x - th.x) < th.pad);
      if (collides(desiredX)) {
        let bestSafe = null, bestDist = Infinity;
        for (const th of threats) {
          for (const cand of [th.x - th.pad - 0.15, th.x + th.pad + 0.15]) {
            if (cand < -maxX || cand > maxX) continue;
            if (collides(cand)) continue;
            const d = Math.abs(cand - desiredX);
            if (d < bestDist) { bestDist = d; bestSafe = cand; }
          }
        }
        if (bestSafe !== null) desiredX = bestSafe;
        else if (!chasedCapsule) {
          for (const cand of [-maxX, maxX]) {
            if (!collides(cand)) { desiredX = cand; break; }
          }
        }
      }
    }
  }

  // 6. Apply speed-limited legal paddle movement
  const maxStep = MAX_PADDLE_SPEED * dt;
  const nextX = Math.max(-maxX, Math.min(maxX, p.x + Math.max(-maxStep, Math.min(maxStep, desiredX - p.x))));
  sim.setPaddleX(nextX, 'mouse', simClock.ms);
  sim.holdPaddle();
}

// ---- Simulate one stage in an active game instance ----
function playStage(sim, simClock, stageIdx, maxTime = MAX_STAGE_TIME) {
  const dt = sim.STEP;
  const dtMs = dt * 1000;
  const aiState = {
    rightReadyT: 0,
    stepCount: 0,
    cachedTarget: null,
    targetStep: -100,
    targetBricksLeft: -1,
    landings: [],
    threats: [],
    golds: [],
  };
  let elapsed = 0;
  let deaths = 0;
  let prevLives = sim.lives;
  let maxFinisher = 0;

  while (elapsed < maxTime && sim.stageIndex === stageIdx && sim.state === 'playing') {
    stepAI(sim, simClock, aiState, dt);
    sim.update(dt);
    simClock.ms += dtMs;
    elapsed += dt;
    if (sim.lives < prevLives) deaths += (prevLives - sim.lives);
    prevLives = sim.lives;
    if (sim.finisherPhase > maxFinisher) maxFinisher = sim.finisherPhase;
  }

  const cleared = (sim.stageIndex !== stageIdx && sim.state === 'playing') || sim.state === 'won';
  let outcome = 'OK';
  if (!cleared) {
    outcome = sim.state === 'over' ? 'GAME_OVER' : 'TIMEOUT';
  }
  return {
    stage: stageIdx + 1,
    cleared,
    outcome,
    seconds: +elapsed.toFixed(2),
    deaths,
    livesAfter: sim.lives,
    maxFinisher,
    bricksRemaining: cleared ? 0 : sim.bricksLeft(sim.world),
  };
}

// ---- Run a full 1->20 continuous campaign for one seed ----
export function runContinuousSeed(seed) {
  const { sim, simClock } = createGameInstance(seed);
  sim.startRound();
  const stages = [];
  let aborted = null;

  for (let s = 0; s < TARGETS.length; s++) {
    if (aborted) {
      stages.push({
        stage: s + 1,
        cleared: false,
        outcome: aborted,
        seconds: null,
        deaths: 0,
        livesAfter: 0,
        maxFinisher: 0,
        bricksRemaining: null,
      });
      continue;
    }
    const res = playStage(sim, simClock, s);
    stages.push(res);
    if (!res.cleared) aborted = res.outcome;
  }
  return { seed, stages, won: sim.state === 'won', finalScore: sim.score, finalLives: sim.lives };
}

// ---- Run a single stage fresh (unpowered) for one seed ----
export function runFreshStage(seed, stageNum) {
  const inst = createGameInstance(seed);
  resetInstanceForStage(inst, seed, stageNum - 1);
  return playStage(inst.sim, inst.simClock, stageNum - 1);
}

// ---- Run a full seed bundle (continuous 1->20, plus optional fresh 1..20 on one hot JIT'd instance) ----
export function runSeedBundle(seed, includeFresh = false) {
  const inst = createGameInstance(seed);
  inst.sim.startRound();
  const stages = [];
  let aborted = null;

  for (let s = 0; s < TARGETS.length; s++) {
    if (aborted) {
      stages.push({
        stage: s + 1,
        cleared: false,
        outcome: aborted,
        seconds: null,
        deaths: 0,
        livesAfter: 0,
        maxFinisher: 0,
        bricksRemaining: null,
      });
      continue;
    }
    const res = playStage(inst.sim, inst.simClock, s);
    stages.push(res);
    if (!res.cleared) aborted = res.outcome;
  }

  const cont = { seed, stages, won: inst.sim.state === 'won', finalScore: inst.sim.score, finalLives: inst.sim.lives };
  if (!includeFresh) return { cont, fresh: null };

  const fresh = [];
  for (let s = 0; s < TARGETS.length; s++) {
    resetInstanceForStage(inst, seed, s);
    fresh.push(playStage(inst.sim, inst.simClock, s));
  }
  return { cont, fresh };
}

// ---- Statistics helpers ----
function median(vals) {
  if (!vals.length) return null;
  const a = [...vals].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : +((a[m - 1] + a[m]) / 2).toFixed(2);
}

function summarizeStage(targetInfo, contResults, freshResults = null) {
  const clearedCont = contResults.filter(r => r.cleared).map(r => r.seconds);
  const contDeaths = contResults.reduce((s, r) => s + r.deaths, 0);
  const contFails = contResults.filter(r => !r.cleared).map(r => r.outcome);
  const contMed = median(clearedCont);
  const contMin = clearedCont.length ? Math.min(...clearedCont) : null;
  const contMax = clearedCont.length ? Math.max(...clearedCont) : null;

  let freshMed = null, freshMin = null, freshMax = null, freshDeaths = 0, freshFails = [];
  if (freshResults) {
    const clearedFresh = freshResults.filter(r => r.cleared).map(r => r.seconds);
    freshDeaths = freshResults.reduce((s, r) => s + r.deaths, 0);
    freshFails = freshResults.filter(r => !r.cleared).map(r => r.outcome);
    freshMed = median(clearedFresh);
    freshMin = clearedFresh.length ? Math.min(...clearedFresh) : null;
    freshMax = clearedFresh.length ? Math.max(...clearedFresh) : null;
  }

  let status = 'OK';
  if (contFails.length > 0 || contMed === null) status = 'FAIL';
  else if (contMed < targetInfo.lo) status = 'FAST';
  else if (contMed > targetInfo.hi) status = 'SLOW';

  return {
    stage: targetInfo.stage,
    name: targetInfo.name,
    target: targetInfo.target,
    lo: targetInfo.lo,
    hi: targetInfo.hi,
    median: contMed,
    min: contMin,
    max: contMax,
    deaths: contDeaths,
    fails: contFails,
    status,
    ...(freshResults ? {
      freshMedian: freshMed,
      freshMin,
      freshMax,
      freshDeaths,
      freshFails,
    } : {}),
  };
}

// ---- Parallel task runner using worker_threads (work-stealing, deterministic) ----
function executeTask(task) {
  if (task.kind === 'bundle') return runSeedBundle(task.seed, task.fresh);
  if (task.kind === 'continuous') return runContinuousSeed(task.seed);
  if (task.kind === 'fresh') return runFreshStage(task.seed, task.stage);
  throw new Error(`Unknown task kind: ${task.kind}`);
}

async function runTasks(tasks, maxWorkers) {
  const numWorkers = Math.min(maxWorkers, tasks.length);
  if (numWorkers <= 1) {
    return tasks.map(executeTask);
  }
  return new Promise((resolve, reject) => {
    const results = new Array(tasks.length);
    let nextIdx = 0;
    let completed = 0;
    let failed = false;
    const workers = [];

    const dispatch = w => {
      if (nextIdx < tasks.length) {
        const idx = nextIdx++;
        w.postMessage({ idx, task: tasks[idx] });
      } else {
        w.postMessage(null);
      }
    };

    for (let i = 0; i < numWorkers; i++) {
      const w = new Worker(__filename);
      workers.push(w);
      w.on('message', msg => {
        if (failed) return;
        results[msg.idx] = msg.result;
        completed++;
        if (completed === tasks.length) {
          for (const wk of workers) wk.terminate();
          resolve(results);
        } else {
          dispatch(w);
        }
      });
      w.on('error', err => {
        if (failed) return;
        failed = true;
        for (const wk of workers) wk.terminate();
        reject(err);
      });
      dispatch(w);
    }
  });
}

// ---- CLI ----
function parseArgs(argv) {
  const defaultWorkers = Math.min(5, Math.max(1, os.availableParallelism ? os.availableParallelism() : os.cpus().length));
  const opts = { seeds: 5, fresh: false, stage: null, check: false, json: false, workers: defaultWorkers };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fresh') opts.fresh = true;
    else if (a === '--check') opts.check = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--seeds') { opts.seeds = Math.max(1, parseInt(argv[++i], 10) || 5); }
    else if (a.startsWith('--seeds=')) { opts.seeds = Math.max(1, parseInt(a.split('=')[1], 10) || 5); }
    else if (a === '--stage') { opts.stage = parseInt(argv[++i], 10); }
    else if (a.startsWith('--stage=')) { opts.stage = parseInt(a.split('=')[1], 10); }
    else if (a === '--workers') { opts.workers = Math.max(1, parseInt(argv[++i], 10) || 1); }
    else if (a.startsWith('--workers=')) { opts.workers = Math.max(1, parseInt(a.split('=')[1], 10) || 1); }
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: node tests/balance-sim.mjs [options]
  --seeds N    Number of deterministic seeds 1..N (default: 5)
  --fresh      Also run every stage fresh (unpowered) and report fresh median
  --stage K    Run only stage K (1..20) fresh across seeds
  --check      Exit 0 iff all 20 stages have continuous median in [lo, hi] with 0 failures
  --json       Output JSON report to stdout
  --workers N  Worker thread count (default: min(8, cores))`);
      process.exit(0);
    }
  }
  return opts;
}

function fmt(v, suffix = 's') {
  return v === null || v === undefined ? '—' : `${v.toFixed(1)}${suffix}`;
}

function printTable(report, showFresh) {
  const cols = showFresh
    ? ['Stg', 'Name', 'Target', 'Band', 'ContMed', 'Min', 'Max', 'FreshMed', 'Deaths', 'Status']
    : ['Stg', 'Name', 'Target', 'Band', 'Median', 'Min', 'Max', 'Deaths', 'Status'];

  const rows = report.stages.map(r => {
    const band = `[${r.lo},${r.hi}]`;
    const base = [
      String(r.stage).padStart(2),
      r.name,
      `${r.target}s`,
      band,
      fmt(r.median),
      fmt(r.min),
      fmt(r.max),
    ];
    if (showFresh) base.push(fmt(r.freshMedian));
    base.push(showFresh && r.freshDeaths ? `${r.deaths}/${r.freshDeaths}` : String(r.deaths));
    base.push(r.fails.length ? `${r.status}(${r.fails.length})` : r.status);
    return base;
  });

  const widths = cols.map((c, i) => Math.max(c.length, ...rows.map(r => r[i].length)));
  const alignRight = new Set([0, 2, 4, 5, 6, ...(showFresh ? [7, 8] : [7])]);
  const line = arr => '| ' + arr.map((v, i) => (alignRight.has(i) ? v.padStart(widths[i]) : v.padEnd(widths[i]))).join(' | ') + ' |';
  const sep = '|-' + widths.map(w => '-'.repeat(w)).join('-|-') + '-|';

  console.log(line(cols));
  console.log(sep);
  for (const r of rows) console.log(line(r));

  const totals = report.totals;
  console.log('');
  console.log(`Seeds: ${report.seeds} | Mode: ${report.mode} | Wall time: ${report.wallSeconds.toFixed(2)}s`);
  if (totals.targetSum !== null) {
    const label = report.stages.length === 1
      ? `Stage ${report.stages[0].stage} median clear time`
      : 'Total 1->20 median clear time';
    console.log(`${label}: ${fmt(totals.continuousSum)} vs target ${totals.targetSum}s (band [${totals.loSum}s, ${totals.hiSum}s])` +
      (showFresh && totals.freshSum !== null ? ` | Fresh sum: ${fmt(totals.freshSum)}` : ''));
  }
  const freshDeathNote = showFresh ? ` (fresh=${totals.freshDeaths ?? 0})` : '';
  console.log(`Summary: OK=${totals.ok} FAST=${totals.fast} SLOW=${totals.slow} FAIL=${totals.fail} | Total deaths=${totals.deaths}${freshDeathNote}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const t0 = nodePerf.now();
  const seedList = Array.from({ length: opts.seeds }, (_, i) => i + 1);

  if (opts.stage !== null) {
    if (!Number.isInteger(opts.stage) || opts.stage < 1 || opts.stage > TARGETS.length) {
      console.error(`Invalid --stage value: ${opts.stage} (expected 1..${TARGETS.length})`);
      process.exit(2);
    }
    const targetInfo = TARGETS[opts.stage - 1];
    const tasks = seedList.map(seed => ({ kind: 'fresh', seed, stage: opts.stage }));
    const results = await runTasks(tasks, opts.workers);
    const summary = summarizeStage(targetInfo, results);
    const wallSeconds = (nodePerf.now() - t0) / 1000;
    const report = {
      seeds: opts.seeds,
      mode: `fresh-stage-${opts.stage}`,
      wallSeconds: +wallSeconds.toFixed(3),
      stages: [summary],
      totals: {
        targetSum: targetInfo.target,
        loSum: targetInfo.lo,
        hiSum: targetInfo.hi,
        continuousSum: summary.median,
        freshSum: summary.median,
        ok: summary.status === 'OK' ? 1 : 0,
        fast: summary.status === 'FAST' ? 1 : 0,
        slow: summary.status === 'SLOW' ? 1 : 0,
        fail: summary.status === 'FAIL' ? 1 : 0,
        deaths: summary.deaths,
      },
      passed: summary.status === 'OK',
    };
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else printTable(report, false);
    if (opts.check) process.exit(report.passed ? 0 : 1);
    return;
  }

  // Run one bundle task per seed (reuses one hot JIT'd game instance with exact state reset per fresh stage)
  const tasks = seedList.map(seed => ({ kind: 'bundle', seed, fresh: opts.fresh }));
  const bundles = await runTasks(tasks, opts.workers);

  const contRuns = bundles.map(b => b.cont);
  let freshByStage = null;
  if (opts.fresh) {
    freshByStage = TARGETS.map((_, i) => bundles.map(b => b.fresh[i]));
  }

  const stageSummaries = TARGETS.map((t, i) => {
    const contRes = contRuns.map(r => r.stages[i]);
    const freshRes = freshByStage ? freshByStage[i] : null;
    return summarizeStage(t, contRes, freshRes);
  });

  const wallSeconds = (nodePerf.now() - t0) / 1000;
  const ok = stageSummaries.filter(s => s.status === 'OK').length;
  const fast = stageSummaries.filter(s => s.status === 'FAST').length;
  const slow = stageSummaries.filter(s => s.status === 'SLOW').length;
  const fail = stageSummaries.filter(s => s.status === 'FAIL').length;
  const deaths = stageSummaries.reduce((a, s) => a + s.deaths, 0);
  const freshDeaths = opts.fresh ? stageSummaries.reduce((a, s) => a + (s.freshDeaths ?? 0), 0) : 0;
  const allContHaveMed = stageSummaries.every(s => s.median !== null);
  const allFreshHaveMed = opts.fresh && stageSummaries.every(s => s.freshMedian !== null);

  const report = {
    seeds: opts.seeds,
    mode: opts.fresh ? 'continuous+fresh' : 'continuous',
    wallSeconds: +wallSeconds.toFixed(3),
    stages: stageSummaries,
    totals: {
      targetSum: TARGETS.reduce((a, t) => a + t.target, 0),
      loSum: TARGETS.reduce((a, t) => a + t.lo, 0),
      hiSum: TARGETS.reduce((a, t) => a + t.hi, 0),
      continuousSum: allContHaveMed ? +stageSummaries.reduce((a, s) => a + s.median, 0).toFixed(2) : null,
      freshSum: allFreshHaveMed ? +stageSummaries.reduce((a, s) => a + s.freshMedian, 0).toFixed(2) : null,
      ok, fast, slow, fail, deaths,
      ...(opts.fresh ? { freshDeaths } : {}),
    },
    passed: ok === TARGETS.length && fail === 0,
  };

  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else printTable(report, opts.fresh);

  if (opts.check) process.exit(report.passed ? 0 : 1);
}

if (!isMainThread && parentPort) {
  parentPort.on('message', msg => {
    if (msg === null) process.exit(0);
    const result = executeTask(msg.task);
    parentPort.postMessage({ idx: msg.idx, result });
  });
} else {
  const isDirect = process.argv[1] && path.resolve(process.argv[1]) === __filename;
  if (isDirect) main();
}
