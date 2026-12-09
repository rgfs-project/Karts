/* KART RUSH — simulation core.
   Deterministic and headless: no DOM, canvas, audio or clocks. One call to step() advances
   the race by one fixed 60 Hz tick; all randomness comes from a seeded generator, so the
   same seed and inputs always give the same race. The browser shell (game.js) draws it,
   the tests (test/race.test.js) drive it directly. See docs/adr/0001-simulation-core.md. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.KartRace = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const TICK_HZ = 60;
  const TICK = 1 / TICK_HZ;        // seconds per tick
  const TICK_MS = 1000 / TICK_HZ;

  /* every tunable game-feel number; speeds are px per tick before velScale */
  const T = Object.freeze({
    laps: 3,
    countdown: 3,           // s: 3, 2, 1
    maxSpeed: 4.6,          // top speed on asphalt
    boostSpeed: 7.2,        // top speed while boosting
    offRoadMul: 0.45,       // grass speed penalty
    draftMul: 1.16,         // slipstream bonus
    finishMul: 0.4,         // cool-down lap speed after finishing
    accel: 0.14,            // engine acceleration per tick
    maxTurn: 0.085,         // steering rate, rad per tick
    velScale: 1.6,          // velocity → distance per tick
    friction: 0.995,
    gripRoad: 0.72, gripGrass: 0.82, gripBoost: 0.86, // share of sideways speed kept per tick
    boostTime: 0.9,         // s of boost per press
    boostCd: 3.2,           // s between boosts
    pickupBoost: 1.1,       // s of boost from a turbo box (no cooldown)
    pickupRespawnMs: 6000,
    pickupRadius: 24,
    spinTime: 0.55,         // s of oil-slick spin-out
    spinImmunity: 3,        // s of oil immunity after a spin
    spinRate: 0.32,         // rad per tick while spinning
    spinDrag: 0.95,
    slickPad: 8,            // added to the slick radius for hits
    wallMargin: 26, wallBounce: 0.4, wallScrub: 0.6,
    kartSize: 13,
    separation: 26, bump: 0.15,                        // kart-vs-kart push
    draftMin: 8, draftRange: 110, draftCone: 0.88, draftHeading: 0.5,
    aiSkillMin: 0.86, aiSkillRange: 0.1,
    aiLookMin: 8, aiLookRange: 4,                      // samples ahead on the racing line
    aiWobble: 26, aiWobbleMs: 900,
    gateSlack: 110,         // halfway gates count within roadHalf + this of the centre line
    minLapSec: 3,           // shorter "laps" are glitches, never records
    nearestWindow: 24,      // samples searched either side of a kart's last track position
  });

  const DEFAULT_TRACK = Object.freeze({
    name: "Greenway",
    ctrl: [[400, 300], [1000, 180], [1650, 300], [1850, 720],
           [1620, 1120], [1000, 1280], [560, 1180], [280, 780]],
    perSeg: 40,
    roadHalf: 70,
    runoff: 220,                       // grass between the road and the world fence
    gates: [[0.3, 0.4], [0.6, 0.7]],   // halfway checkpoints, as fractions of the lap
    wrap: 0.15,                        // start-line crossing = jump between the last and first 15%
    pickups: 6,
    slicks: 4,
  });

  const KART_COLORS = ["#ff4757", "#3e7bff", "#a55eea", "#1dd1c1"]; // no rival close to the player's red
  const KART_NAMES = ["You", "Turbo Tim", "Drift Dia", "Speedy Sal"];

  /* ---------- helpers ---------- */
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function wrapAngle(a) {
    while (a > Math.PI) a -= Math.PI * 2;
    while (a < -Math.PI) a += Math.PI * 2;
    return a;
  }

  /* ---------- track ---------- */
  /* closed Catmull-Rom loop through the control points, plus per-sample unit tangents
     and left normals, bounding box and world fence */
  function buildTrack(def) {
    const ctrl = def.ctrl, n = ctrl.length, pts = [];
    for (let i = 0; i < n; i++) {
      const p0 = ctrl[(i - 1 + n) % n], p1 = ctrl[i], p2 = ctrl[(i + 1) % n], p3 = ctrl[(i + 2) % n];
      for (let t = 0; t < def.perSeg; t++) {
        const s = t / def.perSeg, s2 = s * s, s3 = s2 * s;
        const f = j => 0.5 * ((2 * p1[j]) + (-p0[j] + p2[j]) * s +
          (2 * p0[j] - 5 * p1[j] + 4 * p2[j] - p3[j]) * s2 +
          (-p0[j] + 3 * p1[j] - 3 * p2[j] + p3[j]) * s3);
        pts.push([f(0), f(1)]);
      }
    }
    const N = pts.length, tan = [], nrm = [];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < N; i++) {
      const a = pts[i], b = pts[(i + 1) % N];
      const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1;
      tan.push([dx / l, dy / l]);
      nrm.push([-dy / l, dx / l]);
      x0 = Math.min(x0, a[0]); x1 = Math.max(x1, a[0]);
      y0 = Math.min(y0, a[1]); y1 = Math.max(y1, a[1]);
    }
    const m = def.roadHalf + def.runoff;
    const trk = {
      def, pts, tan, nrm, N,
      roadHalf: def.roadHalf, gates: def.gates, wrap: def.wrap,
      bbox: { x0, y0, x1, y1 },
      world: { x0: x0 - m, y0: y0 - m, x1: x1 + m, y1: y1 + m },
    };
    trk.nearest = (x, y, guess) => nearestSample(trk, x, y, guess);
    return trk;
  }

  /* nearest track sample. With a guess (the kart's last sample) only a window around it is
     searched, so the position slides along the track continuously instead of jumping to
     another section that happens to pass close by. Without one: coarse full scan, refined. */
  function nearestSample(trk, x, y, guess) {
    const { pts, N } = trk;
    let best = 0, bd = Infinity;
    const test = i => {
      const dx = x - pts[i][0], dy = y - pts[i][1], d = dx * dx + dy * dy;
      if (d < bd) { bd = d; best = i; }
    };
    if (guess == null) {
      for (let i = 0; i < N; i += 4) test(i);
      const c = best;
      for (let k = -4; k <= 4; k++) test((c + k + N) % N);
    } else {
      const w = T.nearestWindow;
      for (let k = -w; k <= w; k++) test((guess + k + N) % N);
    }
    return { idx: best, dist: Math.sqrt(bd) };
  }

  /* ---------- lap counting (pure) ----------
     s: { lap, cp, prevIdx }; idx: this tick's sample; nearRoad: close enough for gates;
     trk: { N, gates, wrap }. A forward start-line crossing counts only once every gate
     has been passed since the last one (the first crossing from the grid is exempt).
     Crossing backwards takes a lap away, so reversing over the line gains nothing. */
  function nextLapState(s, idx, nearRoad, trk) {
    const { N, gates, wrap } = trk;
    let cp = s.cp;
    if (nearRoad) {
      for (let g = 0; g < gates.length; g++) {
        if (idx > N * gates[g][0] && idx < N * gates[g][1]) cp |= 1 << g;
      }
    }
    const all = (1 << gates.length) - 1;
    if (s.prevIdx > N * (1 - wrap) && idx < N * wrap) {
      if (cp === all || s.lap === -1) return { lap: s.lap + 1, cp: 0, event: "lap" };
      return { lap: s.lap, cp: 0, event: "nocredit" };
    }
    if (s.prevIdx < N * wrap && idx > N * (1 - wrap)) return { lap: s.lap - 1, cp: 0, event: "reverse" };
    return { lap: s.lap, cp, event: null };
  }

  /* ---------- karts ---------- */
  class Kart {
    constructor(race, i) {
      this.race = race;
      this.id = i;
      this.isPlayer = i === 0;
      this.color = KART_COLORS[i];
      this.name = KART_NAMES[i];
      this.size = T.kartSize;
      this.aiSkill = this.isPlayer ? 1 : T.aiSkillMin + race.rng() * T.aiSkillRange;
      this.aiLook = T.aiLookMin + Math.floor(race.rng() * T.aiLookRange);
      this.rowIdx = this.isPlayer ? 3 : i - 1; // player starts at the back
      this.reset();
    }

    reset() {
      const trk = this.race.track, base = trk.pts[0], nxt = trk.pts[6];
      const ang = Math.atan2(nxt[1] - base[1], nxt[0] - base[0]);
      const r = this.rowIdx, back = 30 + r * 26, side = (r % 2) ? 22 : -22;
      const bx = base[0] - Math.cos(ang) * back, by = base[1] - Math.sin(ang) * back;
      this.x = bx - Math.sin(ang) * side;
      this.y = by + Math.cos(ang) * side;
      this.heading = ang;
      this.vx = 0; this.vy = 0;
      const near = trk.nearest(this.x, this.y);
      this.idx = near.idx;       // tracked track position
      this.lapIdx = near.idx;    // position at the last lap check
      this.onRoad = near.dist < trk.roadHalf;
      this.lateral = 0;
      this.lap = -1;             // grid sits behind the line; the first crossing starts lap 1
      this.cp = 0;               // halfway-gate bitmask
      this.progress = this.lap * trk.N + this.idx; // grid order counts before the start
      this.finished = false; this.finishTime = 0;
      this.boostT = 0; this.boostCd = 0;
      this.spinT = 0; this.spinCd = 0;
      this.drafting = false;
      this.lapStart = 0; this.lastLap = 0; this.bestLap = 0; this.laps = [];
    }

    get speed() { return Math.hypot(this.vx, this.vy); }

    boost() {
      if (this.boostCd > 0 || this.finished) return false;
      this.boostT = T.boostTime;
      this.boostCd = T.boostCd;
      return true;
    }

    /* AI target: a few samples ahead on the centre line, with a personal weave */
    raceLine() {
      const trk = this.race.track;
      const ahead = trk.pts[(this.idx + this.aiLook) % trk.N];
      const n = trk.nrm[this.idx];
      const w = Math.sin(this.race.timeMs / T.aiWobbleMs + this.rowIdx * 2.1) * T.aiWobble;
      return { x: ahead[0] + n[0] * w, y: ahead[1] + n[1] * w };
    }

    /* target: world point the player steers at (ignored for AI and after finishing) */
    step(target) {
      const trk = this.race.track;
      if (this.spinT > 0) {
        // oil-slick spin-out: no steering, just tumble
        this.spinT -= TICK;
        this.heading = wrapAngle(this.heading + T.spinRate);
        this.vx *= T.spinDrag; this.vy *= T.spinDrag;
        this.lateral = 0;
      } else {
        const tgt = (this.isPlayer && !this.finished && target) ? target : this.raceLine();
        const da = wrapAngle(Math.atan2(tgt.y - this.y, tgt.x - this.x) - this.heading);
        this.heading = wrapAngle(this.heading + Math.max(-T.maxTurn, Math.min(T.maxTurn, da)));

        this.onRoad = trk.nearest(this.x, this.y, this.idx).dist < trk.roadHalf;
        const boosting = this.boostT > 0;
        let maxSp = (boosting ? T.boostSpeed : T.maxSpeed) * this.aiSkill;
        if (!this.onRoad) maxSp *= T.offRoadMul;
        if (this.drafting) maxSp *= T.draftMul;
        if (this.finished) maxSp *= T.finishMul;

        // engine along the heading
        const ax = Math.cos(this.heading), ay = Math.sin(this.heading);
        this.vx += ax * T.accel; this.vy += ay * T.accel;
        // grip: shed sideways speed (drifty when boosting or on grass)
        const fwd = this.vx * ax + this.vy * ay;
        const lx = this.vx - fwd * ax, ly = this.vy - fwd * ay;
        const grip = boosting ? T.gripBoost : (this.onRoad ? T.gripRoad : T.gripGrass);
        this.vx -= lx * (1 - grip); this.vy -= ly * (1 - grip);
        this.lateral = Math.hypot(lx, ly);
        // clamp + friction
        const sp = this.speed;
        if (sp > maxSp) { this.vx = this.vx / sp * maxSp; this.vy = this.vy / sp * maxSp; }
        this.vx *= T.friction; this.vy *= T.friction;
      }
      // timers run during a spin too
      if (this.spinCd > 0) this.spinCd = Math.max(0, this.spinCd - TICK);
      if (this.boostT > 0) this.boostT = Math.max(0, this.boostT - TICK);
      if (this.boostCd > 0) this.boostCd = Math.max(0, this.boostCd - TICK);

      this.x += this.vx * T.velScale;
      this.y += this.vy * T.velScale;
      this.walls();

      const near = trk.nearest(this.x, this.y, this.idx);
      this.idx = near.idx;
      if (!this.finished) this.updateLap(near);
    }

    /* soft world fence: bounce back inside and scrub speed */
    walls() {
      const w = this.race.track.world, m = T.wallMargin;
      let hit = false;
      if (this.x < w.x0 + m) { this.x = w.x0 + m; if (this.vx < 0) { this.vx *= -T.wallBounce; hit = true; } }
      if (this.x > w.x1 - m) { this.x = w.x1 - m; if (this.vx > 0) { this.vx *= -T.wallBounce; hit = true; } }
      if (this.y < w.y0 + m) { this.y = w.y0 + m; if (this.vy < 0) { this.vy *= -T.wallBounce; hit = true; } }
      if (this.y > w.y1 - m) { this.y = w.y1 - m; if (this.vy > 0) { this.vy *= -T.wallBounce; hit = true; } }
      if (hit) {
        this.vx *= T.wallScrub; this.vy *= T.wallScrub;
        this.race.emit("wall", this, { speed: this.speed });
      }
    }

    updateLap(near) {
      const race = this.race, trk = race.track;
      const res = nextLapState({ lap: this.lap, cp: this.cp, prevIdx: this.lapIdx },
        near.idx, near.dist < trk.roadHalf + T.gateSlack, trk);
      this.lap = res.lap; this.cp = res.cp; this.lapIdx = near.idx;
      if (res.event === "lap") {
        const now = race.timeMs, lt = (now - this.lapStart) / 1000;
        this.lapStart = now;
        // lap 0 is the run from the grid to the line, not a full lap: never timed
        if (this.lap >= 1 && lt > T.minLapSec) {
          this.lastLap = lt;
          this.laps.push(lt);
          if (!this.bestLap || lt < this.bestLap) this.bestLap = lt;
          race.emit("lap", this, { lap: this.lap, time: lt });
        }
        if (this.lap >= race.laps) {
          this.finished = true;
          this.finishTime = now - race.startMs;
          race.emit("finish", this, { time: this.finishTime / 1000 });
        }
      }
      this.progress = this.lap * trk.N + near.idx;
    }
  }

  /* ---------- race ---------- */
  class Race {
    /* opts: seed, track (built), trackDef, laps, countdown (s) */
    constructor(opts = {}) {
      this.seed = (opts.seed == null ? 1 : opts.seed) >>> 0;
      this.rng = mulberry32(this.seed);
      this.track = opts.track || buildTrack(opts.trackDef || DEFAULT_TRACK);
      this.laps = opts.laps || T.laps;
      this.tick = 0;
      this.phase = "countdown";          // countdown | racing
      this.countdownLeft = opts.countdown == null ? T.countdown : opts.countdown;
      this.startMs = 0;
      this.events = [];
      this.karts = KART_COLORS.map((_, i) => new Kart(this, i));
      this.placeItems();
    }

    get timeMs() { return this.tick * TICK_MS; }
    get player() { return this.karts[0]; }

    emit(type, kart, data) {
      this.events.push(Object.assign({ type, kart: kart ? kart.id : -1 }, data));
    }

    /* advance one tick. input: { target: {x,y} world point for the player, boost: bool }.
       An empty input lets the AI drive the player kart (demo mode, tests).
       Returns this tick's events: go, boost, pickup, spin, wall, lap, finish. */
    step(input = {}) {
      this.events = [];
      this.tick++;
      if (this.phase === "countdown") {
        this.countdownLeft -= TICK;
        if (this.countdownLeft <= 0) {
          this.countdownLeft = 0;
          this.phase = "racing";
          this.startMs = this.timeMs;    // timers start at the green light
          for (const k of this.karts) k.lapStart = this.timeMs;
          this.emit("go");
        }
        return this.events;
      }
      if (input.boost && this.player.boost()) this.emit("boost", this.player);
      this.updateDrafts();
      this.updateItems();
      for (const k of this.karts) k.step(k.isPlayer ? input.target : null);
      this.separate();
      return this.events;
    }

    /* finished karts rank by finish time; everyone else by distance covered */
    standings() {
      return [...this.karts].sort((a, b) => {
        if (a.finished && b.finished) return a.finishTime - b.finishTime;
        if (a.finished) return -1;
        if (b.finished) return 1;
        return b.progress - a.progress;
      });
    }

    placeItems() {
      const trk = this.track, N = trk.N, def = trk.def;
      const at = (idx, off) => ({ x: trk.pts[idx][0] + trk.nrm[idx][0] * off, y: trk.pts[idx][1] + trk.nrm[idx][1] * off });
      this.pickups = [];
      for (let i = 0; i < def.pickups; i++) {
        const idx = Math.round((i + 0.5) * N / def.pickups) % N;
        this.pickups.push(Object.assign(at(idx, i % 2 ? 44 : -44), { alive: true, respawnAt: 0 }));
      }
      this.slicks = [];
      for (let i = 0; i < def.slicks; i++) {
        const idx = Math.round((i + 0.35) * N / def.slicks + N * 0.08) % N;
        // hug one side of the road: avoidable, punishes lazy centre-liners
        let off = (i % 2 ? 1 : -1) * (40 + this.rng() * 14);
        const clash = o => { const p = at(idx, o); return this.pickups.some(pk => Math.hypot(pk.x - p.x, pk.y - p.y) < 70); };
        if (clash(off)) off = -off;   // never on top of a turbo box
        this.slicks.push(Object.assign(at(idx, off), { r: 20 }));
      }
    }

    updateItems() {
      const now = this.timeMs;
      for (const it of this.pickups) {
        if (!it.alive) {
          if (now < it.respawnAt) continue;
          it.alive = true;
        }
        for (const k of this.karts) {
          if (k.finished || k.spinT > 0) continue;
          if (Math.hypot(k.x - it.x, k.y - it.y) < T.pickupRadius) {
            it.alive = false;
            it.respawnAt = now + T.pickupRespawnMs;
            k.boostT = Math.max(k.boostT, T.pickupBoost);
            this.emit("pickup", k, { x: it.x, y: it.y });
            break; // one kart per box
          }
        }
      }
      for (const s of this.slicks) {
        for (const k of this.karts) {
          if (k.spinCd > 0 || k.spinT > 0 || k.finished) continue;
          if (Math.hypot(k.x - s.x, k.y - s.y) < s.r + T.slickPad) {
            k.spinT = T.spinTime;
            k.spinCd = T.spinImmunity;
            this.emit("spin", k);
          }
        }
      }
    }

    /* slipstream: b is tucked in behind a and facing roughly the same way */
    updateDrafts() {
      for (const k of this.karts) k.drafting = false;
      for (const a of this.karts) {
        if (a.finished) continue;
        const fx = Math.cos(a.heading), fy = Math.sin(a.heading);
        for (const b of this.karts) {
          if (a === b || b.spinT > 0) continue;
          const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
          if (d <= T.draftMin || d >= T.draftRange) continue;
          const behind = (-dx / d) * fx + (-dy / d) * fy > T.draftCone;
          const aligned = Math.cos(b.heading) * fx + Math.sin(b.heading) * fy > T.draftHeading;
          if (behind && aligned) b.drafting = true;
        }
      }
    }

    /* soft kart-vs-kart separation */
    separate() {
      const ks = this.karts;
      for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) {
        const a = ks[i], b = ks[j];
        const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
        if (d >= T.separation || d <= 0.01) continue;
        const push = (T.separation - d) / 2, nx = dx / d, ny = dy / d;
        a.x -= nx * push; a.y -= ny * push;
        b.x += nx * push; b.y += ny * push;
        a.vx -= nx * T.bump; a.vy -= ny * T.bump;
        b.vx += nx * T.bump; b.vy += ny * T.bump;
      }
    }
  }

  return {
    TICK, TICK_HZ, TICK_MS, T, DEFAULT_TRACK, KART_COLORS, KART_NAMES,
    buildTrack, nextLapState, mulberry32, wrapAngle, Race,
  };
});
