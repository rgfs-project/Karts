/* KART RUSH — mouse-only 2D top-down kart racer.
   Steering: the player kart auto-drives toward the cursor.
   Click = turbo boost. AI rivals follow the racing line. 3 laps. */

const canvas = document.getElementById("game");
const ctx = canvas.getContext("2d");
let W, H, DPR = 1;
function resize() {
  // render at device resolution so it stays sharp on high-DPI screens; game code works in CSS pixels
  DPR = Math.min(window.devicePixelRatio || 1, 2);
  W = window.innerWidth;
  H = window.innerHeight;
  canvas.width = Math.round(W * DPR);
  canvas.height = Math.round(H * DPR);
}
window.addEventListener("resize", resize);
resize();

/* storage can be unavailable (blocked cookies, some private modes): never let it stop the game */
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* not persisted */ } },
};

/* older browsers lack roundRect: fall back to a plain rect instead of throwing every frame */
if (!CanvasRenderingContext2D.prototype.roundRect) {
  CanvasRenderingContext2D.prototype.roundRect = function (x, y, w, h) { this.rect(x, y, w, h); };
}

/* game clock (ms): advances only while the game loop runs, so a background tab or a slow
   frame rate can't inflate lap times the way the wall clock did */
let gameMs = 0;

/* ================= sound (procedural WebAudio) ================= */
const SFX = (() => {
  let ac = null, engOsc = null, engOsc2 = null, engGain = null, engFilter = null;
  let muted = store.get("kartRushMuted") === "1";

  function init() {
    if (ac) return;
    ac = new (window.AudioContext || window.webkitAudioContext)();
    engGain = ac.createGain();
    engGain.gain.value = 0;
    engFilter = ac.createBiquadFilter();
    engFilter.type = "lowpass";
    engFilter.frequency.value = 900;
    engOsc = ac.createOscillator();
    engOsc.type = "sawtooth";
    engOsc2 = ac.createOscillator();
    engOsc2.type = "square";
    engOsc.connect(engFilter); engOsc2.connect(engFilter);
    engFilter.connect(engGain); engGain.connect(ac.destination);
    engOsc.start(); engOsc2.start();
  }
  function engine(speed01, boosting, on) {
    if (!ac || muted || !on) { if (engGain) engGain.gain.value = 0; return; }
    const f = 55 + speed01 * 130 + (boosting ? 45 : 0);
    engOsc.frequency.setTargetAtTime(f, ac.currentTime, 0.05);
    engOsc2.frequency.setTargetAtTime(f * 0.5, ac.currentTime, 0.05);
    engFilter.frequency.setTargetAtTime(500 + speed01 * 1800, ac.currentTime, 0.08);
    engGain.gain.setTargetAtTime(boosting ? 0.09 : 0.05, ac.currentTime, 0.1);
  }
  function blip(freq, dur = 0.12, type = "sine", vol = 0.15) {
    if (!ac || muted) return;
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = type; o.frequency.value = freq;
    g.gain.setValueAtTime(vol, ac.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + dur);
    o.connect(g); g.connect(ac.destination);
    o.start(); o.stop(ac.currentTime + dur);
  }
  let thudBuf = null; // noise buffer built once, reused on every impact
  function thud() {
    if (!ac || muted) return;
    if (!thudBuf) {
      const len = Math.floor(ac.sampleRate * 0.15);
      thudBuf = ac.createBuffer(1, len, ac.sampleRate);
      const d = thudBuf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
    }
    const s = ac.createBufferSource(), g = ac.createGain();
    s.buffer = thudBuf; g.gain.value = 0.25;
    s.connect(g); g.connect(ac.destination); s.start();
  }
  function toggle() {
    muted = !muted;
    store.set("kartRushMuted", muted ? "1" : "0");
    return muted;
  }
  function setPaused(p) { if (ac) p ? ac.suspend() : ac.resume(); } // hidden tab: no engine drone
  return { init, engine, blip, thud, toggle, setPaused, get muted() { return muted; } };
})();

/* ================= track ================= */
/* control points of a closed loop (world coords) */
const CTRL = [
  [400, 300], [1000, 180], [1650, 300], [1850, 720],
  [1620, 1120], [1000, 1280], [560, 1180], [280, 780],
];
const ROAD_HALF = 70;      // half road width
const LAPS = 3;

/* all tunable game-feel numbers in one place */
const T = {
  maxSpeed: 4.6,        // top speed on asphalt
  boostSpeed: 7.2,      // top speed while boosting (also engine-HUD scale ref)
  offRoadMul: 0.45,     // grass speed penalty
  draftMul: 1.16,       // slipstream bonus
  finishMul: 0.4,       // cool-down lap speed after finishing
  accel: 0.14,          // engine acceleration per frame
  maxTurn: 0.085,       // steering rate, rad per frame
  boostTime: 0.9,       // seconds of boost per click
  boostCd: 3.2,         // seconds between boosts
  pickupBoost: 1.1,     // seconds of boost from a turbo box
  pickupRespawnMs: 6000,
  spinTime: 0.55,       // oil-slick spin-out duration (s)
  spinImmunity: 3,      // seconds of oil immunity after a spin
  countdown: 3,         // pre-race countdown (s): 3, 2, 1
  goTime: 0.7,          // how long GO! stays up after the start (s)
};

/* cached best-lap record — avoids hitting localStorage every frame */
let storedBest = +(store.get("kartRushBest") || 0);

/* Catmull-Rom closed spline sampling */
function buildTrack(ctrl, perSeg = 40) {
  const pts = [];
  const n = ctrl.length;
  for (let i = 0; i < n; i++) {
    const p0 = ctrl[(i - 1 + n) % n], p1 = ctrl[i],
          p2 = ctrl[(i + 1) % n], p3 = ctrl[(i + 2) % n];
    for (let t = 0; t < perSeg; t++) {
      const s = t / perSeg, s2 = s * s, s3 = s2 * s;
      const x = 0.5 * ((2 * p1[0]) + (-p0[0] + p2[0]) * s +
        (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * s2 +
        (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * s3);
      const y = 0.5 * ((2 * p1[1]) + (-p0[1] + p2[1]) * s +
        (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * s2 +
        (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * s3);
      pts.push([x, y]);
    }
  }
  return pts;
}
const track = buildTrack(CTRL);
const N = track.length;

/* world limit: bounding box around the track + grass margin */
const WORLD = (() => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of track) {
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  const m = ROAD_HALF + 220; // grass runoff before the wall
  return { x0: x0 - m, y0: y0 - m, x1: x1 + m, y1: y1 + m };
})();

/* track bounding box, computed once (the minimap used to re-scan every frame) */
const TRACK_BBOX = (() => {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  for (const [x, y] of track) {
    if (x < minx) minx = x; if (x > maxx) maxx = x;
    if (y < miny) miny = y; if (y > maxy) maxy = y;
  }
  return { minx, miny, maxx, maxy };
})();

/* nearest track sample for a world position (coarse scan every 4th, refine) */
function nearestTrack(x, y) {
  let best = 0, bd = Infinity;
  for (let i = 0; i < N; i += 4) {
    const dx = x - track[i][0], dy = y - track[i][1];
    const d = dx * dx + dy * dy;
    if (d < bd) { bd = d; best = i; }
  }
  for (let k = -4; k <= 4; k++) {
    const i = (best + k + N) % N;
    const dx = x - track[i][0], dy = y - track[i][1];
    const d = dx * dx + dy * dy;
    if (d < bd) { bd = d; best = i; }
  }
  return { idx: best, dist: Math.sqrt(bd) };
}

/* ================= karts ================= */
const KART_COLORS = ["#ff4757", "#3e7bff", "#a55eea", "#ffa502"];
const KART_NAMES = ["YOU", "TURBO TIM", "DRIFT DIA", "SPEEDY SAL"];

class Kart {
  constructor(i, isPlayer) {
    this.isPlayer = isPlayer;
    this.color = KART_COLORS[i];
    this.name = KART_NAMES[i];
    this.size = 13;
    this.lap = 0;
    this.prevIdx = 0;
    this.progress = 0;       // total distance along track for ranking
    this.finished = false;
    this.finishTime = 0;
    this.boostT = 0;         // remaining boost time
    this.boostCd = 0;
    this.spinT = 0;          // oil-slick spin-out timer
    this.spinCd = 0;         // oil immunity after a spin
    this.drafting = false;   // slipstreaming behind a rival
    this.lapTimeStart = 0;
    this.lastLap = 0;
    this.bestLap = 0;
    this.aiSkill = isPlayer ? 1 : 0.86 + Math.random() * 0.1;
    this.aiLook = 8 + (Math.random() * 4 | 0);
    this.rowIdx = i === 0 ? 3 : i - 1; // player starts last on the grid
    this.reset();
  }
  reset() {
    // grid behind the start line (sample 0), staggered rows
    const base = track[0];
    const nxt = track[6];
    const ang = Math.atan2(nxt[1] - base[1], nxt[0] - base[0]);
    const r = this.rowIdx;
    const bx = base[0] - Math.cos(ang) * (30 + r * 26);
    const by = base[1] - Math.sin(ang) * (30 + r * 26);
    const off = ((r % 2) ? 22 : -22);
    this.x = bx - Math.sin(ang) * off;
    this.y = by + Math.cos(ang) * off;
    this.heading = ang;
    this.vx = 0; this.vy = 0;
    this.lap = -1; // grid sits just behind the line; first crossing starts lap 1
    this.prevIdx = nearestTrack(this.x, this.y).idx; // actual grid sample — was 0, which sat "ahead" of the kart and tripped the reverse-lap check on frame 1
    this.progress = this.lap * N + this.prevIdx; this.cp = 0; // grid order counts before the start; cp = halfway-gate bitmask
    this.finished = false; this.boostT = 0; this.boostCd = 0;
    this.spinT = 0; this.spinCd = 0; this.drafting = false;
    this.lastLap = 0; this.bestLap = 0; this.finishTime = 0; // per-race stats
    this.lapTimeStart = gameMs;
  }
  get speed() { return Math.hypot(this.vx, this.vy); }

  boost() {
    if (this.boostCd <= 0 && !this.finished) {
      this.boostT = T.boostTime;
      this.boostCd = T.boostCd;
      return true;
    }
    return false;
  }

  steerTarget(mouse) {
    // mouse is in screen coords → convert to world via camera
    if (this.isPlayer && !this.finished && !demoMode) return { x: mouse.x + cam.x, y: mouse.y + cam.y };
    // AI (and finished player): aim ahead on the racing line with personal wobble
    return this.raceLine();
  }

  raceLine() {
    const ahead = track[(this.prevIdx + this.aiLook) % N];
    const wobble = Math.sin(gameMs / 900 + this.rowIdx * 2.1) * 26;
    const near = nearestTrack(this.x, this.y);
    const c = track[near.idx];
    const nx = track[(near.idx + 1) % N];
    const tx = nx[1] - c[1], ty = -(nx[0] - c[0]);
    const tl = Math.hypot(tx, ty) || 1;
    return { x: ahead[0] + (tx / tl) * wobble, y: ahead[1] + (ty / tl) * wobble };
  }

  step(dt, mouse) {
    // oil-slick spin-out: no steering, just tumble
    if (this.spinT > 0) {
      this.spinT -= dt / 60;
      if (this.spinCd > 0) this.spinCd -= dt / 60;
      this.heading += 0.32 * dt;
      this.vx *= Math.pow(0.95, dt);
      this.vy *= Math.pow(0.95, dt);
      this.x += this.vx * dt * 1.6;
      this.y += this.vy * dt * 1.6;
      // leave prevIdx alone: the normal step must still see a start-line crossing that happened mid-spin
      this.progress = this.lap * N + nearestTrack(this.x, this.y).idx;
      return { onRoad: true, boosting: false, lateral: 0, spinning: true };
    }
    if (this.spinCd > 0) this.spinCd -= dt / 60;

    const tgt = this.steerTarget(mouse);
    const want = Math.atan2(tgt.y - this.y, tgt.x - this.x);
    // turn rate limit
    let da = want - this.heading;
    while (da > Math.PI) da -= Math.PI * 2;
    while (da < -Math.PI) da += Math.PI * 2;
    const maxTurn = T.maxTurn * dt;
    this.heading += Math.max(-maxTurn, Math.min(maxTurn, da));
    if (this.heading > Math.PI) this.heading -= Math.PI * 2;
    if (this.heading < -Math.PI) this.heading += Math.PI * 2;

    const near = nearestTrack(this.x, this.y);
    const onRoad = near.dist < ROAD_HALF;

    const boosting = this.boostT > 0;
    const skill = this.isPlayer ? 1 : this.aiSkill;
    let maxSp = (boosting ? T.boostSpeed : T.maxSpeed) * skill;
    if (!onRoad) maxSp *= T.offRoadMul;
    if (this.drafting) maxSp *= T.draftMul; // slipstream bonus
    if (this.finished) maxSp *= T.finishMul; // cool-down lap after finishing

    // engine: accelerate along heading
    const ax = Math.cos(this.heading), ay = Math.sin(this.heading);
    this.vx += ax * T.accel * dt;
    this.vy += ay * T.accel * dt;

    // grip: kill lateral velocity (drifty when boosting / off-road)
    const fwd = this.vx * ax + this.vy * ay;
    const lx = this.vx - fwd * ax, ly = this.vy - fwd * ay;
    const grip = boosting ? 0.86 : (onRoad ? 0.72 : 0.82);
    this.vx -= lx * (1 - grip) * dt;
    this.vy -= ly * (1 - grip) * dt;

    // clamp + friction
    const sp = this.speed;
    if (sp > maxSp) { this.vx = this.vx / sp * maxSp; this.vy = this.vy / sp * maxSp; }
    this.vx *= Math.pow(0.995, dt);
    this.vy *= Math.pow(0.995, dt);

    this.x += this.vx * dt * 1.6;
    this.y += this.vy * dt * 1.6;

    // world limit: soft walls bounce karts back inside
    const wm = 26;
    let wallHit = false;
    if (this.x < WORLD.x0 + wm) { this.x = WORLD.x0 + wm; if (this.vx < 0) { this.vx *= -0.4; wallHit = true; } }
    if (this.x > WORLD.x1 - wm) { this.x = WORLD.x1 - wm; if (this.vx > 0) { this.vx *= -0.4; wallHit = true; } }
    if (this.y < WORLD.y0 + wm) { this.y = WORLD.y0 + wm; if (this.vy < 0) { this.vy *= -0.4; wallHit = true; } }
    if (this.y > WORLD.y1 - wm) { this.y = WORLD.y1 - wm; if (this.vy > 0) { this.vy *= -0.4; wallHit = true; } }
    if (wallHit) {
      this.vx *= 0.6; this.vy *= 0.6; // scrub speed on impact
      if (this.isPlayer && this.speed > 2) { SFX.thud(); shake = 5; spawnDust(this); }
    }

    if (this.boostT > 0) this.boostT -= dt / 60;
    if (this.boostCd > 0) this.boostCd -= dt / 60;

    // lap counting: sample-index wrap near start, gated by two halfway checkpoints
    const idx = near.idx;
    if (idx > N * 0.3 && idx < N * 0.4) this.cp |= 1;
    else if (idx > N * 0.6 && idx < N * 0.7) this.cp |= 2;
    if (!this.finished && this.prevIdx > N * 0.85 && idx < N * 0.15) {
      if (this.cp === 3 || this.lap === -1) { // both gates passed since last lap (or first crossing = race start)
        this.lap++;
        // lap timer
        const nowMs = gameMs;
        const lt = (nowMs - this.lapTimeStart) / 1000;
        this.lapTimeStart = nowMs;
        // lap 0 is the run from the grid to the line, not a full lap: never time it
        if (this.lap >= 1 && lt > 3) {
          this.lastLap = lt;
          if (!this.bestLap || lt < this.bestLap) this.bestLap = lt;
          if (this.isPlayer && !demoMode && (!storedBest || lt < storedBest)) {
            storedBest = lt;
            store.set("kartRushBest", lt.toFixed(2));
            SFX.blip(880, 0.15, "triangle", 0.2);
          }
        }
      }
      this.cp = 0;
      if (this.lap >= LAPS && !this.finished) {
        this.finished = true;
        this.finishTime = gameMs;
        if (this.isPlayer) endRace();
      }
    } else if (this.prevIdx < N * 0.15 && idx > N * 0.85) {
      this.lap--; this.cp = 0; // prevent reverse-driving lap cheat
    }
    this.progress = this.lap * N + idx;
    this.prevIdx = idx;

    return { onRoad, boosting, lateral: Math.hypot(lx, ly) };
  }

  draw(g) {
    g.save();
    g.translate(this.x, this.y);
    g.rotate(this.heading);

    // boost flame
    if (this.boostT > 0) {
      g.fillStyle = "rgba(255,170,40,.9)";
      g.beginPath();
      g.moveTo(-this.size - 2, -5);
      g.lineTo(-this.size - 14 - Math.random() * 8, 0);
      g.lineTo(-this.size - 2, 5);
      g.fill();
    }
    // shadow
    g.fillStyle = "rgba(0,0,0,.35)";
    g.beginPath(); g.ellipse(1, 3, this.size + 2, this.size - 3, 0, 0, Math.PI * 2); g.fill();
    // wheels
    g.fillStyle = "#151515";
    for (const [wx, wy] of [[-8, -9], [8, -9], [-8, 9], [8, 9]]) {
      g.fillRect(wx - 3, wy - 2.5, 7, 5);
    }
    // body
    g.fillStyle = this.color;
    g.beginPath();
    g.roundRect(-this.size, -this.size + 3, this.size * 2, this.size * 2 - 6, 5);
    g.fill();
    // nose stripe + cockpit
    g.fillStyle = "rgba(255,255,255,.85)";
    g.fillRect(this.size - 6, -3, 5, 6);
    g.fillStyle = "#101820";
    g.beginPath(); g.arc(-2, 0, 4.5, 0, Math.PI * 2); g.fill();
    g.restore();

    // player marker ring
    if (this.isPlayer) {
      g.strokeStyle = "rgba(255,255,255,.35)";
      g.lineWidth = 1.5;
      g.beginPath(); g.arc(this.x, this.y, this.size + 8, 0, Math.PI * 2); g.stroke();
    }
  }
}

const karts = [0, 1, 2, 3].map(i => new Kart(i, i === 0));

/* finished karts rank by finish time; a finished kart's progress stops growing
   (and wraps on its cool-down lap), so it can't be compared by progress alone */
function standings() {
  return [...karts].sort((a, b) => {
    if (a.finished && b.finished) return a.finishTime - b.finishTime;
    if (a.finished) return -1;
    if (b.finished) return 1;
    return b.progress - a.progress;
  });
}

/* soft kart-vs-kart separation */
function separateKarts() {
  for (let i = 0; i < karts.length; i++) for (let j = i + 1; j < karts.length; j++) {
    const a = karts[i], b = karts[j];
    const dx = b.x - a.x, dy = b.y - a.y;
    const d = Math.hypot(dx, dy), min = 26;
    if (d < min && d > 0.01) {
      const push = (min - d) / 2;
      const nx = dx / d, ny = dy / d;
      a.x -= nx * push; a.y -= ny * push;
      b.x += nx * push; b.y += ny * push;
      a.vx -= nx * 0.15; a.vy -= ny * 0.15;
      b.vx += nx * 0.15; b.vy += ny * 0.15;
    }
  }
}

/* ================= items & hazards ================= */
const pickups = []; // turbo boxes
const slicks = [];  // oil slicks (static)

function placeTrackItems() {
  pickups.length = 0; slicks.length = 0;
  // turbo boxes: 6 around the lap, alternating sides
  for (let i = 0; i < 6; i++) {
    const idx = Math.round(((i + 0.5) * N / 6)) % N;
    const c = track[idx], nx = track[(idx + 3) % N];
    const tx = nx[0] - c[0], ty = nx[1] - c[1];
    const tl = Math.hypot(tx, ty) || 1;
    const off = (i % 2 ? 44 : -44);
    pickups.push({
      x: c[0] + (-ty / tl) * off, y: c[1] + (tx / tl) * off,
      alive: true, respawnAt: 0, spin: Math.random() * 6,
    });
  }
  // oil slicks: 4, spread out and clear of the start straight
  for (let i = 0; i < 4; i++) {
    const idx = Math.round(((i + 0.35) * N / 4 + N * 0.08)) % N;
    const c = track[idx], nx = track[(idx + 3) % N];
    const tx = nx[0] - c[0], ty = nx[1] - c[1];
    const tl = Math.hypot(tx, ty) || 1;
    // hug one side of the road — avoidable, punishes lazy center-liners
    let off = (i % 2 ? 1 : -1) * (40 + Math.random() * 14);
    const at = o => ({ x: c[0] + (-ty / tl) * o, y: c[1] + (tx / tl) * o });
    // never drop a slick on a turbo box: switch to the other side of the road if they'd overlap
    if (pickups.some(pk => Math.hypot(pk.x - at(off).x, pk.y - at(off).y) < 70)) off = -off;
    slicks.push({ ...at(off), r: 20 });
  }
}

function updateItems(now) {
  for (const it of pickups) {
    if (!it.alive) { if (now > it.respawnAt) it.alive = true; continue; }
    for (const k of karts) {
      if (k.finished || k.spinT > 0) continue;
      if (Math.hypot(k.x - it.x, k.y - it.y) < 24) {
        it.alive = false; it.respawnAt = now + T.pickupRespawnMs;
        k.boostT = Math.max(k.boostT, T.pickupBoost); // free turbo, no cooldown
        spawnFlame(k); spawnFlame(k);
        if (k.isPlayer) { SFX.blip(1200, 0.18, "square", 0.15); shake = 4; }
      }
    }
  }
  for (const s of slicks) {
    for (const k of karts) {
      if (k.spinCd > 0 || k.spinT > 0 || k.finished) continue;
      if (Math.hypot(k.x - s.x, k.y - s.y) < s.r + 8) {
        k.spinT = T.spinTime; k.spinCd = T.spinImmunity;
        if (k.isPlayer) { SFX.thud(); shake = 8; }
      }
    }
  }
}

function drawTrackItems(g) {
  // oil slicks (under everything else)
  for (const s of slicks) {
    g.fillStyle = "rgba(8,8,14,.85)";
    g.beginPath(); g.ellipse(s.x, s.y, s.r, s.r * 0.7, 0.5, 0, Math.PI * 2); g.fill();
    g.fillStyle = "rgba(130,95,210,.28)"; // iridescent sheen
    g.beginPath(); g.ellipse(s.x - 4, s.y - 3, s.r * 0.5, s.r * 0.32, 0.5, 0, Math.PI * 2); g.fill();
  }
  // turbo boxes
  for (const it of pickups) {
    if (!it.alive) continue;
    g.save();
    g.translate(it.x, it.y);
    g.shadowColor = "#ffd23e"; g.shadowBlur = 14;
    g.fillStyle = "rgba(255,210,62,.92)";
    g.fillRect(-11, -11, 22, 22);
    g.shadowBlur = 0;
    g.restore();
    g.fillStyle = "#08130b";
    g.font = "900 15px 'Segoe UI', sans-serif";
    g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText("⚡", it.x, it.y + 1);
  }
}

/* slipstream: is b tucked directly behind a? */
function updateDrafts() {
  for (const k of karts) k.drafting = false;
  for (const a of karts) {
    if (a.finished) continue;
    const fx = Math.cos(a.heading), fy = Math.sin(a.heading);
    for (const b of karts) {
      if (a === b) continue;
      const dx = b.x - a.x, dy = b.y - a.y;
      const d = Math.hypot(dx, dy);
      if (d > 8 && d < 110 && (-dx / d) * fx + (-dy / d) * fy > 0.88) b.drafting = true;
    }
  }
}

/* ================= effects ================= */
const particles = [];
const skids = []; // {x,y,a,alpha}

function spawnFlame(k) {
  const back = k.heading + Math.PI;
  particles.push({
    x: k.x + Math.cos(back) * 14, y: k.y + Math.sin(back) * 14,
    vx: Math.cos(back) * 2 + (Math.random() - .5), vy: Math.sin(back) * 2 + (Math.random() - .5),
    life: 1, size: 3 + Math.random() * 3, hue: 30 + Math.random() * 25,
  });
}
function spawnDust(k) {
  particles.push({
    x: k.x + (Math.random() - .5) * 10, y: k.y + (Math.random() - .5) * 10,
    vx: (Math.random() - .5) * .6, vy: (Math.random() - .5) * .6,
    life: 0.7, size: 4 + Math.random() * 4, hue: 90, dust: true,
  });
}

/* ================= input (mouse only) ================= */
const mouse = { x: W / 2, y: H / 2 - 150 };
window.addEventListener("pointermove", e => { mouse.x = e.clientX; mouse.y = e.clientY; });
window.addEventListener("pointerdown", e => {
  if (e.target.tagName === "BUTTON") return;
  mouse.x = e.clientX; mouse.y = e.clientY; // touch has no hover: a tap also sets the steering target
  if (demoMode) { endDemo(); return; } // any click exits the screensaver
  if (state === "racing" && karts[0].boost()) shake = 6;
});

/* ================= camera & state ================= */
const cam = { x: 0, y: 0 };
let shake = 0;
let state = "menu"; // menu | countdown | racing | done
let demoMode = false; // screensaver: the player kart is AI-driven
let countdown = 0;
let goT = 0; // GO! banner timer
let raceStart = 0;

const hud = document.getElementById("hud");
const overlay = document.getElementById("overlay");
const results = document.getElementById("results");
const posEl = document.getElementById("pos");
const lapEl = document.getElementById("lap");
const speedEl = document.getElementById("speed");
const boostEl = document.getElementById("boost");
const laptimeEl = document.getElementById("laptime");
const muteBtn = document.getElementById("muteBtn");
muteBtn.textContent = SFX.muted ? "🔇" : "🔊";
muteBtn.addEventListener("click", () => {
  SFX.init();
  muteBtn.textContent = SFX.toggle() ? "🔇" : "🔊";
});

const demoBadge = document.getElementById("demoBadge");

function startRace(demo) {
  SFX.init();
  demoMode = demo;
  overlay.classList.add("hidden");
  results.classList.add("hidden");
  hud.classList.remove("hidden");
  demoBadge.classList.toggle("hidden", !demo);
  for (const k of karts) k.reset();
  placeTrackItems();
  particles.length = 0; skids.length = 0;
  state = "countdown"; countdown = T.countdown; goT = 0; raceStart = gameMs;
}
function endDemo() {
  demoMode = false;
  state = "menu";
  SFX.engine(0, false, false); // the main loop stops driving the engine in the menu, so silence it here
  hud.classList.add("hidden");
  demoBadge.classList.add("hidden");
  results.classList.add("hidden");
  overlay.classList.remove("hidden");
}

document.getElementById("startBtn").addEventListener("click", () => startRace(false));
document.getElementById("retryBtn").addEventListener("click", () => startRace(false));
document.getElementById("demoBtn").addEventListener("click", () => startRace(true));

function endRace() {
  state = "done";
  if (demoMode) {
    // screensaver loops forever: quietly restart after a pause
    setTimeout(() => { if (demoMode && state === "done") startRace(true); }, 3000);
    return;
  }
  const place = standings().indexOf(karts[0]) + 1;
  const t = ((karts[0].finishTime - raceStart) / 1000).toFixed(1);
  const title = document.getElementById("resultTitle");
  const detail = document.getElementById("resultDetail");
  const suffix = ["st", "nd", "rd", "th"][place - 1];
  title.textContent = place === 1 ? "🏆 YOU WIN!" : "FINISHED";
  title.className = place === 1 ? "win" : "lose";
  detail.textContent = `you placed ${place}${suffix} — ${t}s`;
  hud.classList.add("hidden");
  setTimeout(() => results.classList.remove("hidden"), 900);
}

/* ================= rendering ================= */
function drawTrackWorld(g) {
  // grass
  g.fillStyle = "#173a20";
  g.fillRect(cam.x - 50, cam.y - 50, W + 100, H + 100);
  // grass texture dots
  g.fillStyle = "rgba(255,255,255,.03)";
  const step = 90;
  const x0 = Math.floor((cam.x) / step) * step, y0 = Math.floor((cam.y) / step) * step;
  for (let x = x0; x < cam.x + W + step; x += step)
    for (let y = y0; y < cam.y + H + step; y += step)
      g.fillRect(x + ((y * 7) % 40), y + ((x * 13) % 40), 3, 3);

  // world limit fence (dashed, only visible near the edges)
  g.strokeStyle = "rgba(255,255,255,.35)";
  g.lineWidth = 4;
  g.setLineDash([26, 18]);
  g.strokeRect(WORLD.x0, WORLD.y0, WORLD.x1 - WORLD.x0, WORLD.y1 - WORLD.y0);
  g.setLineDash([]);

  // asphalt
  g.lineJoin = g.lineCap = "round";
  g.strokeStyle = "#2b2f33";
  g.lineWidth = ROAD_HALF * 2;
  g.beginPath();
  g.moveTo(track[0][0], track[0][1]);
  for (let i = 1; i <= N; i++) g.lineTo(track[i % N][0], track[i % N][1]);
  g.stroke();
  // edge lines (red/white rumble strips via dashes)
  for (const [off, col] of [[ROAD_HALF - 3, "#e74c3c"], [-ROAD_HALF + 3, "#ecf0f1"]]) {
    g.strokeStyle = col;
    g.lineWidth = 6;
    g.setLineDash([14, 14]);
    g.beginPath();
    for (let i = 0; i <= N; i++) {
      const idx = i % N;
      const c = track[idx], nx = track[(idx + 1) % N];
      const tx = nx[1] - c[1], ty = -(nx[0] - c[0]);
      const tl = Math.hypot(tx, ty) || 1;
      const px = c[0] + (tx / tl) * off, py = c[1] + (ty / tl) * off;
      i === 0 ? g.moveTo(px, py) : g.lineTo(px, py);
    }
    g.stroke();
  }
  g.setLineDash([]);
  // center dashed line
  g.strokeStyle = "rgba(255,255,255,.25)";
  g.lineWidth = 3;
  g.setLineDash([20, 26]);
  g.beginPath();
  g.moveTo(track[0][0], track[0][1]);
  for (let i = 1; i <= N; i++) g.lineTo(track[i % N][0], track[i % N][1]);
  g.stroke();
  g.setLineDash([]);

  // start/finish checker line (perpendicular to track at sample 0)
  const c = track[0], nx2 = track[2];
  const dxT = nx2[0] - c[0], dyT = nx2[1] - c[1];
  const tl = Math.hypot(dxT, dyT) || 1;
  const ux = dxT / tl, uy = dyT / tl;      // along track
  const px = -uy, py = ux;                 // across track (normal)
  const sq = 10, depth = 16;
  const half = Math.floor(ROAD_HALF / sq);
  for (let r = 0; r < 2; r++) {
    for (let k = -half; k < half; k++) {
      g.fillStyle = (r + k) % 2 ? "#111" : "#eee";
      const bx = c[0] + px * k * sq - ux * depth / 2;
      const by = c[1] + py * k * sq - uy * depth / 2;
      g.beginPath();
      g.moveTo(bx, by);
      g.lineTo(bx + px * sq, by + py * sq);
      g.lineTo(bx + px * sq + ux * depth, by + py * sq + uy * depth);
      g.lineTo(bx + ux * depth, by + uy * depth);
      g.closePath();
      g.fill();
    }
  }
}

function drawSkids(g) {
  for (const s of skids) {
    g.fillStyle = `rgba(20,20,20,${s.alpha})`;
    g.beginPath(); g.arc(s.x, s.y, 3, 0, Math.PI * 2); g.fill();
  }
}
function drawParticles(g) {
  for (const p of particles) {
    if (p.dust) {
      g.fillStyle = `rgba(120,160,90,${p.life * 0.4})`;
    } else {
      g.fillStyle = `hsla(${p.hue},100%,60%,${p.life})`;
    }
    g.beginPath(); g.arc(p.x, p.y, p.size * p.life, 0, Math.PI * 2); g.fill();
  }
}

function drawMinimap(g) {
  const mw = 170, mh = 130, pad = 14;
  const ox = W - mw - pad, oy = H - mh - pad;
  // fit track bbox (precomputed once — was re-scanned every frame)
  const { minx, miny, maxx, maxy } = TRACK_BBOX;
  const sc = Math.min((mw - 20) / (maxx - minx), (mh - 20) / (maxy - miny));
  const fx = x => ox + 10 + (x - minx) * sc + ((mw - 20) - (maxx - minx) * sc) / 2;
  const fy = y => oy + 10 + (y - miny) * sc + ((mh - 20) - (maxy - miny) * sc) / 2;

  g.fillStyle = "rgba(6,12,8,.72)";
  g.beginPath(); g.roundRect(ox, oy, mw, mh, 10); g.fill();
  g.strokeStyle = "rgba(255,255,255,.15)";
  g.stroke();

  g.strokeStyle = "#5a6a5e";
  g.lineWidth = 4;
  g.beginPath();
  g.moveTo(fx(track[0][0]), fy(track[0][1]));
  for (let i = 2; i < N; i += 2) g.lineTo(fx(track[i][0]), fy(track[i][1]));
  g.closePath(); g.stroke();

  for (const k of karts) {
    g.fillStyle = k.color;
    g.beginPath(); g.arc(fx(k.x), fy(k.y), k.isPlayer ? 4.5 : 3.5, 0, Math.PI * 2); g.fill();
    if (k.isPlayer) { g.strokeStyle = "#fff"; g.lineWidth = 1.5; g.stroke(); }
  }
}

function drawCursor(g) {
  // custom cursor: small steering reticle at mouse
  g.save();
  g.translate(mouse.x, mouse.y);
  g.strokeStyle = "rgba(88,255,155,.9)";
  g.lineWidth = 2;
  g.beginPath(); g.arc(0, 0, 10, 0, Math.PI * 2); g.stroke();
  g.beginPath(); g.moveTo(-16, 0); g.lineTo(-6, 0); g.moveTo(6, 0); g.lineTo(16, 0); g.stroke();
  g.fillStyle = "rgba(88,255,155,.9)";
  g.beginPath(); g.arc(0, 0, 2.5, 0, Math.PI * 2); g.fill();
  g.restore();
}

/* ================= HUD update ================= */
function updateHud() {
  const place = standings().indexOf(karts[0]) + 1;
  const suffix = ["st", "nd", "rd", "th"][place - 1];
  posEl.innerHTML = `${place}<span>${suffix}</span>`;
  const p = karts[0];
  lapEl.textContent = `LAP ${Math.max(1, Math.min(p.lap + 1, LAPS))}/${LAPS}`;
  speedEl.textContent = Math.round(p.speed * 22) + " km/h";
  const curLap = state === "countdown" ? 0 : (gameMs - p.lapTimeStart) / 1000;
  laptimeEl.textContent = `⏱ ${curLap.toFixed(1)}s` + (storedBest ? ` · best ${storedBest.toFixed(2)}s` : "");
  if (p.boostCd <= 0) { boostEl.textContent = "BOOST READY"; boostEl.classList.remove("cooling"); }
  else { boostEl.textContent = "boost " + p.boostCd.toFixed(1) + "s"; boostEl.classList.add("cooling"); }
}

/* ================= main loop ================= */
let last = performance.now();
function frame(now) {
  const dt = Math.min((now - last) / 16.67, 3);
  last = now;
  gameMs += dt * 16.67;

  // camera follows player with look-ahead
  const p = karts[0];
  const lookX = p.x + p.vx * 22, lookY = p.y + p.vy * 22;
  cam.x += (lookX - W / 2 - cam.x) * 0.06 * dt;
  cam.y += (lookY - H / 2 - cam.y) * 0.06 * dt;
  if (shake > 0) {
    cam.x += (Math.random() - .5) * shake;
    cam.y += (Math.random() - .5) * shake;
    shake *= 0.85;
  }

  if (state !== "menu") {
    if (state === "countdown") {
      countdown -= dt / 60;
      if (countdown <= 0) {
        state = "racing";
        // timers start at the green light, not when startRace() was called
        raceStart = gameMs;
        for (const k of karts) k.lapTimeStart = gameMs;
        goT = T.goTime;
      }
    }
    if (state === "racing" || state === "done") {
      updateDrafts();
      updateItems(gameMs);
      SFX.engine(p.speed / T.boostSpeed, p.boostT > 0, state === "racing");
      for (const k of karts) {
        const info = k.step(dt, mouse);
        if (state === "racing") {
          if (k.boostT > 0) spawnFlame(k);
          if (!info.onRoad && k.speed > 1) spawnDust(k);
          if (info.lateral > 1.6 && k.speed > 2) {
            skids.push({ x: k.x, y: k.y, alpha: 0.25 });
            if (skids.length > 600) skids.shift();
          }
        }
      }
      separateKarts();
    }
    for (let i = particles.length - 1; i >= 0; i--) {
      const pt = particles[i];
      pt.x += pt.vx * dt; pt.y += pt.vy * dt; pt.life -= 0.03 * dt;
      if (pt.life <= 0) particles.splice(i, 1);
    }
    for (let i = skids.length - 1; i >= 0; i--) {
      skids[i].alpha -= 0.0008 * dt;
      if (skids[i].alpha <= 0) skids.splice(i, 1); // drop faded marks instead of drawing them forever
    }
    if (goT > 0) goT -= dt / 60;
  }

  /* ---- render ---- */
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.fillStyle = "#173a20";
  ctx.fillRect(0, 0, W, H);
  ctx.save();
  ctx.translate(-cam.x, -cam.y);
  drawTrackWorld(ctx);
  drawTrackItems(ctx);
  drawSkids(ctx);
  drawParticles(ctx);
  for (const k of karts) k.draw(ctx);
  ctx.restore();

  if (state === "racing" || state === "countdown") updateHud(); // countdown too, or the last race's numbers linger
  if (state !== "menu") drawMinimap(ctx);

  if (state === "countdown" || goT > 0) {
    // 3, 2, 1 during the countdown, then GO! once the race has actually started
    const go = state !== "countdown";
    ctx.font = "900 120px 'Segoe UI', sans-serif";
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillStyle = go ? "#58ff9b" : "#ffd23e";
    ctx.fillText(go ? "GO!" : Math.max(1, Math.ceil(countdown)), W / 2, H / 2);
  }

  if (state !== "menu") drawCursor(ctx); // steering reticle only in-game
  requestAnimationFrame(frame); // re-schedule next frame
}
/* hidden tab: rAF stops (so the game clock pauses); pause audio too */
document.addEventListener("visibilitychange", () => SFX.setPaused(document.hidden));

placeTrackItems(); // show items behind the menu too
requestAnimationFrame(frame);