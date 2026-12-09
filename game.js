/* KART RUSH — browser shell: rendering, audio, input, HUD and menus.
   The race itself runs in race.js (window.KartRace) on a fixed 60 Hz tick. This file feeds it
   input, turns its events into sound and effects, and draws it interpolated between ticks so
   motion stays smooth at any refresh rate. */
(() => {
  "use strict";
  const { Race, buildTrack, DEFAULT_TRACK, T, TICK } = window.KartRace;

  const MAX_STEPS = 5;               // catch-up ticks per frame; beyond that the game slows down
  const GO_TICKS = 42;               // GO! banner (0.7 s)
  const SKID_ALPHA = 0.25, SKID_FADE = 0.0008;     // per tick
  const SKID_LIFE = Math.ceil(SKID_ALPHA / SKID_FADE);
  const MAX_SKIDS = 600;
  const SHAKE_DECAY = 0.85;          // per tick
  const CAM_EASE = 0.06, CAM_LOOK = 22;
  const KMH = 22;                    // speed units → km/h for the HUD
  const BEST_KEY = "kartRushBest2";  // v2: game-time laps (v1 records were wall-clock)
  const MUTE_KEY = "kartRushMuted";
  const SUFFIX = ["st", "nd", "rd", "th"];
  const suffix = n => SUFFIX[Math.min(n, 4) - 1];
  const lerp = (a, b, t) => a + (b - a) * t;
  const lerpAngle = (a, b, t) => {
    let d = b - a;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    return a + d * t;
  };

  /* ================= canvas (sharp on high-DPI screens) ================= */
  const canvas = document.getElementById("game");
  const ctx = canvas.getContext("2d");
  let W = 0, H = 0, DPR = 1, dprQuery = null;
  function resize() {
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    W = window.innerWidth;
    H = window.innerHeight;
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    // a ratio change without a resize (window dragged to another screen) re-runs this too
    if (dprQuery && dprQuery.removeEventListener) dprQuery.removeEventListener("change", resize);
    dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    if (dprQuery.addEventListener) dprQuery.addEventListener("change", resize);
  }
  window.addEventListener("resize", resize);
  resize();

  /* older browsers lack roundRect: plain rect instead of throwing every frame */
  if (!CanvasRenderingContext2D.prototype.roundRect) {
    CanvasRenderingContext2D.prototype.roundRect = function (x, y, w, h) { this.rect(x, y, w, h); };
  }

  /* storage can be unavailable (blocked cookies, some private modes): never let it stop the game */
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* not persisted */ } },
  };

  /* ================= sound (procedural WebAudio) ================= */
  const SFX = (() => {
    let ac = null, engOsc = null, engOsc2 = null, engGain = null, engFilter = null, thudBuf = null;
    let muted = store.get(MUTE_KEY) === "1";

    function init() {
      if (ac) return;
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      ac = new Ctx();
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
      if (!ac) return;
      if (muted || !on) { engGain.gain.setTargetAtTime(0, ac.currentTime, 0.03); return; }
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
    function thud() {
      if (!ac || muted) return;
      if (!thudBuf) { // noise burst built once, reused on every impact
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
      store.set(MUTE_KEY, muted ? "1" : "0");
      return muted;
    }
    function setPaused(p) {
      if (!ac) return;
      (p ? ac.suspend() : ac.resume()).catch(() => { /* nothing to do */ });
    }
    return { init, engine, blip, thud, toggle, setPaused, get muted() { return muted; } };
  })();

  /* ================= track drawing, built once ================= */
  const track = buildTrack(DEFAULT_TRACK);

  const paths = (() => {
    const { pts, nrm, N, roadHalf: R } = track;
    const loop = off => {
      const p = new Path2D();
      for (let i = 0; i < N; i++) {
        const x = pts[i][0] + nrm[i][0] * off, y = pts[i][1] + nrm[i][1] * off;
        if (i) p.lineTo(x, y); else p.moveTo(x, y);
      }
      p.closePath();
      return p;
    };
    // checkered start line across the road at sample 0: two staggered rows of squares
    const c = pts[0], d = pts[2], tl = Math.hypot(d[0] - c[0], d[1] - c[1]) || 1;
    const ux = (d[0] - c[0]) / tl, uy = (d[1] - c[1]) / tl, px = -uy, py = ux;
    const sq = 10, row = 8, half = Math.floor(R / sq);
    const checker = [new Path2D(), new Path2D()]; // [light, dark]
    for (let r = 0; r < 2; r++) {
      for (let k = -half; k < half; k++) {
        const p = checker[(((r + k) % 2) + 2) % 2];
        const bx = c[0] + px * k * sq + ux * (r - 1) * row, by = c[1] + py * k * sq + uy * (r - 1) * row;
        p.moveTo(bx, by);
        p.lineTo(bx + px * sq, by + py * sq);
        p.lineTo(bx + px * sq + ux * row, by + py * sq + uy * row);
        p.lineTo(bx + ux * row, by + uy * row);
        p.closePath();
      }
    }
    return { centre: loop(0), red: loop(-(R - 3)), white: loop(R - 3), checker };
  })();

  /* minimap: track outline in local coordinates, positioned per frame */
  const MINI = (() => {
    const w = 170, h = 130, pad = 14, inner = 20;
    const { x0, y0, x1, y1 } = track.bbox;
    const sc = Math.min((w - inner) / (x1 - x0), (h - inner) / (y1 - y0));
    const offX = inner / 2 + ((w - inner) - (x1 - x0) * sc) / 2;
    const offY = inner / 2 + ((h - inner) - (y1 - y0) * sc) / 2;
    const fx = x => offX + (x - x0) * sc, fy = y => offY + (y - y0) * sc;
    const outline = new Path2D();
    for (let i = 0; i < track.N; i += 2) {
      const p = track.pts[i];
      if (i) outline.lineTo(fx(p[0]), fy(p[1])); else outline.moveTo(fx(p[0]), fy(p[1]));
    }
    outline.closePath();
    return { w, h, pad, fx, fy, outline };
  })();

  /* ================= state ================= */
  let mode = "menu";       // menu | race | done (player finished, rivals still driving)
  let demo = false;        // screensaver: the AI drives the player kart
  let paused = false;
  let race = null;
  let raceId = 0;          // invalidates pending timeouts from an earlier race
  let acc = 0;             // un-simulated time (s)
  let lastFrame = performance.now();
  let pendingBoost = false;
  let goTicks = 0, lastCount = 0;
  let shake = 0;
  let storedBest = +(store.get(BEST_KEY) || 0) || 0;
  const cam = { x: 0, y: 0, px: 0, py: 0 };
  const mouse = { x: window.innerWidth / 2, y: window.innerHeight / 2 - 150 };
  let particles = [];
  let skids = [];          // {x, y, t: tick laid}

  const $ = id => document.getElementById(id);
  const hud = $("hud"), overlay = $("overlay"), results = $("results"), pauseEl = $("pause");
  const posEl = $("pos"), lapEl = $("lap"), speedEl = $("speed"), boostEl = $("boost");
  const lapCurEl = $("lapCur"), lapBestEl = $("lapBest"), menuBestEl = $("menuBest");
  const muteBtn = $("muteBtn"), demoBadge = $("demoBadge");

  const newSeed = () => (Math.random() * 4294967296) >>> 0;

  function snapshot() { // remember last tick's pose for interpolation
    for (const k of race.karts) { k._px = k.x; k._py = k.y; k._ph = k.heading; }
    cam.px = cam.x; cam.py = cam.y;
  }
  function snapCamera() {
    const p = race.player;
    cam.x = p.x - W / 2; cam.y = p.y - H / 2;
    snapshot();
  }
  function newRace() {
    race = new Race({ seed: newSeed(), track });
    particles = []; skids = [];
    acc = 0; pendingBoost = false; goTicks = 0; lastCount = 0; shake = 0;
    snapCamera();
  }

  /* ================= effects ================= */
  function spawnFlame(k) {
    const back = k.heading + Math.PI;
    particles.push({
      x: k.x + Math.cos(back) * 14, y: k.y + Math.sin(back) * 14,
      vx: Math.cos(back) * 2 + (Math.random() - 0.5), vy: Math.sin(back) * 2 + (Math.random() - 0.5),
      life: 1, size: 3 + Math.random() * 3, hue: 30 + Math.random() * 25,
    });
  }
  function spawnDust(k) {
    particles.push({
      x: k.x + (Math.random() - 0.5) * 10, y: k.y + (Math.random() - 0.5) * 10,
      vx: (Math.random() - 0.5) * 0.6, vy: (Math.random() - 0.5) * 0.6,
      life: 0.7, size: 4 + Math.random() * 4, dust: true,
    });
  }

  /* effects run per tick, so their amount and timing don't depend on the frame rate */
  function tickEffects() {
    if (mode === "race" && race.phase === "racing") {
      for (const k of race.karts) {
        if (k.boostT > 0) spawnFlame(k);
        if (!k.onRoad && k.spinT <= 0 && k.speed > 1) spawnDust(k);
        if (k.lateral > 1.6 && k.speed > 2) {
          skids.push({ x: k.x, y: k.y, t: race.tick });
          if (skids.length > MAX_SKIDS) skids.shift();
        }
      }
    }
    for (let i = particles.length - 1; i >= 0; i--) {
      const pt = particles[i];
      pt.x += pt.vx; pt.y += pt.vy; pt.life -= 0.03;
      if (pt.life <= 0) particles.splice(i, 1);
    }
    while (skids.length && race.tick - skids[0].t >= SKID_LIFE) skids.shift(); // oldest first
  }

  function updateCamera() {
    const p = race.player;
    cam.x += (p.x + p.vx * CAM_LOOK - W / 2 - cam.x) * CAM_EASE;
    cam.y += (p.y + p.vy * CAM_LOOK - H / 2 - cam.y) * CAM_EASE;
    if (shake > 0.05) {
      cam.x += (Math.random() - 0.5) * shake;
      cam.y += (Math.random() - 0.5) * shake;
      shake *= SHAKE_DECAY;
    } else shake = 0;
  }

  /* ================= race events → sound, shake, UI ================= */
  function onEvent(e) {
    const k = e.kart >= 0 ? race.karts[e.kart] : null;
    const me = !!k && k.isPlayer;
    switch (e.type) {
      case "go": goTicks = GO_TICKS; SFX.blip(880, 0.3, "square", 0.14); break;
      case "boost": shake = 6; break;
      case "pickup":
        spawnFlame(k); spawnFlame(k);
        if (me) { SFX.blip(1200, 0.18, "square", 0.15); shake = 4; }
        break;
      case "spin": if (me) { SFX.thud(); shake = 8; } break;
      case "wall": if (me && e.speed > 2) { SFX.thud(); shake = 5; spawnDust(k); } break;
      case "lap":
        if (me && !demo && (!storedBest || e.time < storedBest)) {
          storedBest = e.time;
          store.set(BEST_KEY, e.time.toFixed(2));
          SFX.blip(880, 0.15, "triangle", 0.2);
        }
        break;
      case "finish": if (me) playerFinished(); break;
    }
  }

  function tick() {
    snapshot();
    const input = demo ? {} : { target: { x: mouse.x + cam.x, y: mouse.y + cam.y }, boost: pendingBoost };
    pendingBoost = false;
    for (const e of race.step(input)) onEvent(e);
    if (race.phase === "countdown") {
      const n = Math.ceil(race.countdownLeft);
      if (n !== lastCount && n >= 1) { lastCount = n; SFX.blip(440, 0.12, "square", 0.12); }
    }
    tickEffects();
    updateCamera();
    if (goTicks > 0) goTicks--;
  }

  /* ================= screens ================= */
  function show(el, on) { el.classList.toggle("hidden", !on); }

  function startRace(isDemo) {
    SFX.init();
    SFX.setPaused(false);
    demo = isDemo; paused = false; mode = "race"; raceId++;
    newRace();
    show(overlay, false); show(results, false); show(pauseEl, false);
    show(hud, true); show(demoBadge, isDemo);
    if (document.activeElement) document.activeElement.blur(); // Space must not re-press a menu button
    lastFrame = performance.now();
  }

  function showMenuBest() {
    menuBestEl.textContent = storedBest ? `Your best lap: ${storedBest.toFixed(2)}s` : "";
    show(menuBestEl, !!storedBest);
  }

  function toMenu() {
    showMenuBest();
    demo = false; paused = false; mode = "menu"; raceId++;
    SFX.setPaused(false);
    show(hud, false); show(demoBadge, false); show(results, false); show(pauseEl, false);
    show(overlay, true);
    $("startBtn").focus();
  }

  function setPaused(p) {
    if (mode !== "race" || demo || paused === p) return;
    paused = p;
    show(pauseEl, p);
    SFX.setPaused(p || document.hidden);
    if (p) $("resumeBtn").focus();
    else { lastFrame = performance.now(); if (document.activeElement) document.activeElement.blur(); }
  }

  function playerFinished() {
    mode = "done";
    const id = raceId;
    if (demo) { // screensaver loops forever
      setTimeout(() => { if (id === raceId && demo) startRace(true); }, 3000);
      return;
    }
    show(hud, false);
    setTimeout(() => { if (id === raceId) showResults(); }, 900);
  }

  function showResults() {
    const order = race.standings(), me = race.player, place = order.indexOf(me) + 1;
    const title = $("resultTitle");
    title.textContent = place === 1 ? "🏆 You win!" : place <= 3 ? "Podium!" : "Finished";
    title.className = place === 1 ? "win" : place <= 3 ? "podium" : "neutral";
    $("resultDetail").textContent = `You placed ${place}${suffix(place)} — ${(me.finishTime / 1000).toFixed(1)}s` +
      (me.bestLap ? ` · Best lap ${me.bestLap.toFixed(2)}s` : "");
    const rows = order.map((k, i) => {
      const tr = document.createElement("tr");
      if (k.isPlayer) tr.className = "me";
      const time = k.finished ? (k.finishTime / 1000).toFixed(1) + "s"
        : `Lap ${Math.max(1, Math.min(k.lap + 1, race.laps))}/${race.laps}`;
      for (const text of [`${i + 1}${suffix(i + 1)}`, k.name, time, k.bestLap ? k.bestLap.toFixed(2) + "s" : "—"]) {
        const td = document.createElement("td");
        td.textContent = text;
        tr.appendChild(td);
      }
      return tr;
    });
    $("resultRows").replaceChildren(...rows);
    show(results, true);
    $("retryBtn").focus();
  }

  /* ================= input ================= */
  window.addEventListener("pointermove", e => { mouse.x = e.clientX; mouse.y = e.clientY; });
  window.addEventListener("pointerdown", e => {
    if (e.target.closest("button")) return;
    mouse.x = e.clientX; mouse.y = e.clientY; // touch has no hover: a tap also sets the steering target
    if (demo && mode !== "menu") { toMenu(); return; } // any click exits the screensaver
    if (mode === "race" && !paused && race.phase === "racing") pendingBoost = true;
  });
  window.addEventListener("keydown", e => {
    if (e.code === "Escape" || e.code === "KeyP") {
      if (demo && mode !== "menu") toMenu();
      else if (mode === "race") setPaused(!paused);
      else if (mode === "done" && e.code === "Escape") toMenu();
    } else if (e.code === "Space" && mode === "race" && !paused) {
      e.preventDefault();
      if (!e.repeat && !demo && race.phase === "racing") pendingBoost = true;
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && mode === "race" && !demo) setPaused(true); // come back to a pause screen
    SFX.setPaused(document.hidden || paused);
    lastFrame = performance.now();
  });

  $("startBtn").addEventListener("click", () => startRace(false));
  $("demoBtn").addEventListener("click", () => startRace(true));
  $("retryBtn").addEventListener("click", () => startRace(false));
  $("menuBtn").addEventListener("click", toMenu);
  $("resumeBtn").addEventListener("click", () => setPaused(false));
  $("restartBtn").addEventListener("click", () => startRace(false));
  $("quitBtn").addEventListener("click", toMenu);
  $("pauseBtn").addEventListener("click", () => setPaused(true));
  function syncMute() {
    muteBtn.textContent = SFX.muted ? "🔇" : "🔊";
    muteBtn.setAttribute("aria-pressed", String(SFX.muted));
  }
  muteBtn.addEventListener("click", () => { SFX.init(); SFX.toggle(); syncMute(); });
  syncMute();

  /* ================= rendering ================= */
  function drawWorld(g, cx, cy) {
    g.fillStyle = "#173a20";
    g.fillRect(cx - 50, cy - 50, W + 100, H + 100);
    g.fillStyle = "rgba(255,255,255,.03)"; // grass texture
    const step = 90;
    const x0 = Math.floor(cx / step) * step, y0 = Math.floor(cy / step) * step;
    for (let x = x0; x < cx + W + step; x += step)
      for (let y = y0; y < cy + H + step; y += step)
        g.fillRect(x + ((y * 7) % 40), y + ((x * 13) % 40), 3, 3);

    const w = track.world; // fence: red and white barrier blocks
    g.lineWidth = 8;
    g.setLineDash([]);
    g.strokeStyle = "#e8e8ea";
    g.strokeRect(w.x0, w.y0, w.x1 - w.x0, w.y1 - w.y0);
    g.setLineDash([24, 24]);
    g.strokeStyle = "#d63a3a";
    g.strokeRect(w.x0, w.y0, w.x1 - w.x0, w.y1 - w.y0);

    g.lineJoin = g.lineCap = "round";
    g.setLineDash([]);
    g.strokeStyle = "#2b2f33";
    g.lineWidth = track.roadHalf * 2;
    g.stroke(paths.centre);
    g.lineWidth = 6;
    g.setLineDash([14, 14]);
    g.strokeStyle = "#e74c3c"; g.stroke(paths.red);
    g.strokeStyle = "#ecf0f1"; g.stroke(paths.white);
    g.strokeStyle = "rgba(255,255,255,.25)";
    g.lineWidth = 3;
    g.setLineDash([20, 26]);
    g.stroke(paths.centre);
    g.setLineDash([]);
    g.fillStyle = "#eee"; g.fill(paths.checker[0]);
    g.fillStyle = "#111"; g.fill(paths.checker[1]);
  }

  function drawItems(g) {
    for (const s of race.slicks) {
      g.fillStyle = "rgba(8,8,14,.85)";
      g.beginPath(); g.ellipse(s.x, s.y, s.r, s.r * 0.7, 0.5, 0, Math.PI * 2); g.fill();
      g.strokeStyle = "rgba(205,195,255,.6)"; // light rim: about 4:1 against the asphalt
      g.lineWidth = 2;
      g.stroke();
      g.fillStyle = "rgba(150,115,235,.45)"; // oily sheen
      g.beginPath(); g.ellipse(s.x - 4, s.y - 3, s.r * 0.5, s.r * 0.32, 0.5, 0, Math.PI * 2); g.fill();
    }
    for (const it of race.pickups) {
      if (!it.alive) continue;
      g.save();
      g.translate(it.x, it.y);
      g.shadowColor = "#ffd23e"; g.shadowBlur = 14;
      g.fillStyle = "rgba(255,210,62,.92)";
      g.fillRect(-11, -11, 22, 22);
      g.shadowBlur = 0;
      g.fillStyle = "#08130b"; // lightning bolt, drawn so it never depends on an emoji font
      g.beginPath();
      g.moveTo(2, -8); g.lineTo(-5, 1); g.lineTo(0, 1); g.lineTo(-2, 8); g.lineTo(5, -1); g.lineTo(0, -1);
      g.closePath(); g.fill();
      g.restore();
    }
  }

  /* skid marks batched into a few alpha bands: a handful of fills instead of one per mark */
  function drawSkids(g) {
    const BANDS = 8, bands = [];
    for (const s of skids) {
      const a = SKID_ALPHA - SKID_FADE * (race.tick - s.t);
      if (a <= 0) continue;
      const b = Math.min(BANDS - 1, Math.floor(a / SKID_ALPHA * BANDS));
      const p = bands[b] || (bands[b] = new Path2D());
      p.moveTo(s.x + 3, s.y);
      p.arc(s.x, s.y, 3, 0, Math.PI * 2);
    }
    for (let b = 0; b < BANDS; b++) {
      if (!bands[b]) continue;
      g.fillStyle = `rgba(20,20,20,${((b + 0.5) / BANDS * SKID_ALPHA).toFixed(3)})`;
      g.fill(bands[b]);
    }
  }

  function drawParticles(g) {
    for (const p of particles) {
      g.fillStyle = p.dust ? `rgba(120,160,90,${p.life * 0.4})` : `hsla(${p.hue},100%,60%,${p.life})`;
      g.beginPath(); g.arc(p.x, p.y, p.size * p.life, 0, Math.PI * 2); g.fill();
    }
  }

  function drawKart(g, k, x, y, heading) {
    const s = k.size;
    g.save();
    g.translate(x, y);
    g.rotate(heading);
    if (k.boostT > 0) { // flame
      g.fillStyle = "rgba(255,170,40,.9)";
      g.beginPath();
      g.moveTo(-s - 2, -5); g.lineTo(-s - 14 - Math.random() * 8, 0); g.lineTo(-s - 2, 5);
      g.fill();
    }
    g.fillStyle = "rgba(0,0,0,.35)"; // shadow
    g.beginPath(); g.ellipse(1, 3, s + 2, s - 3, 0, 0, Math.PI * 2); g.fill();
    g.fillStyle = "#151515"; // wheels
    for (const [wx, wy] of [[-8, -9], [8, -9], [-8, 9], [8, 9]]) g.fillRect(wx - 3, wy - 2.5, 7, 5);
    g.fillStyle = k.color; // body
    g.beginPath(); g.roundRect(-s, -s + 3, s * 2, s * 2 - 6, 5); g.fill();
    g.fillStyle = "rgba(255,255,255,.85)"; // nose stripe
    g.fillRect(s - 6, -3, 5, 6);
    g.fillStyle = "#101820"; // cockpit
    g.beginPath(); g.arc(-2, 0, 4.5, 0, Math.PI * 2); g.fill();
    g.restore();
    if (k.isPlayer) { // marker ring
      g.strokeStyle = "rgba(255,255,255,.35)";
      g.lineWidth = 1.5;
      g.beginPath(); g.arc(x, y, s + 8, 0, Math.PI * 2); g.stroke();
    }
  }

  function drawMinimap(g) {
    const ox = W - MINI.w - MINI.pad, oy = H - MINI.h - MINI.pad;
    g.save();
    g.translate(ox, oy);
    g.fillStyle = "rgba(6,12,8,.72)";
    g.beginPath(); g.roundRect(0, 0, MINI.w, MINI.h, 10); g.fill();
    g.strokeStyle = "rgba(255,255,255,.15)"; g.lineWidth = 1; g.stroke();
    g.strokeStyle = "#5a6a5e"; g.lineWidth = 4;
    g.stroke(MINI.outline);
    for (const k of race.karts) {
      g.fillStyle = k.color;
      g.beginPath(); g.arc(MINI.fx(k.x), MINI.fy(k.y), k.isPlayer ? 4.5 : 3.5, 0, Math.PI * 2); g.fill();
      if (k.isPlayer) { g.strokeStyle = "#fff"; g.lineWidth = 1.5; g.stroke(); }
    }
    g.restore();
  }

  function drawReticle(g) {
    g.save();
    g.translate(mouse.x, mouse.y);
    g.strokeStyle = g.fillStyle = "rgba(88,255,155,.9)";
    g.lineWidth = 2;
    g.beginPath(); g.arc(0, 0, 10, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.moveTo(-16, 0); g.lineTo(-6, 0); g.moveTo(6, 0); g.lineTo(16, 0); g.stroke();
    g.beginPath(); g.arc(0, 0, 2.5, 0, Math.PI * 2); g.fill();
    g.restore();
  }

  function drawBanner(g) {
    let text = null, color = "#ffd23e";
    if (mode === "race" && race.phase === "countdown") text = String(Math.max(1, Math.ceil(race.countdownLeft)));
    else if (mode === "race" && goTicks > 0) { text = "GO!"; color = "#58ff9b"; }
    if (!text) return;
    // above the karts (the camera keeps the player at the centre), outlined to read on grass or asphalt
    const y = Math.max(90, H * 0.28);
    g.font = "900 120px 'Segoe UI', system-ui, sans-serif";
    g.textAlign = "center"; g.textBaseline = "middle";
    g.lineJoin = "round";
    g.lineWidth = 10;
    g.strokeStyle = "rgba(0,0,0,.45)";
    g.strokeText(text, W / 2, y);
    g.fillStyle = color;
    g.fillText(text, W / 2, y);
  }

  function updateHud() {
    const p = race.player, place = race.standings().indexOf(p) + 1;
    posEl.firstChild.nodeValue = String(place);
    posEl.lastChild.textContent = suffix(place);
    lapEl.textContent = `Lap ${Math.max(1, Math.min(p.lap + 1, race.laps))}/${race.laps}`;
    speedEl.textContent = Math.round(p.speed * KMH) + " km/h";
    const cur = race.phase === "countdown" ? 0 : (race.timeMs - p.lapStart) / 1000;
    lapCurEl.textContent = `⏱ ${cur.toFixed(1)}s`;
    lapBestEl.textContent = storedBest ? ` · Best ${storedBest.toFixed(2)}s` : "";
    const ready = p.boostCd <= 0;
    boostEl.textContent = ready ? "Boost ready" : `Boost ${p.boostCd.toFixed(1)}s`;
    boostEl.classList.toggle("cooling", !ready);
  }

  function render(alpha) {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    const cx = lerp(cam.px, cam.x, alpha), cy = lerp(cam.py, cam.y, alpha);
    ctx.fillStyle = "#173a20";
    ctx.fillRect(0, 0, W, H);
    ctx.save();
    ctx.translate(-cx, -cy);
    drawWorld(ctx, cx, cy);
    drawItems(ctx);
    drawSkids(ctx);
    drawParticles(ctx);
    for (const k of race.karts) {
      drawKart(ctx, k, lerp(k._px, k.x, alpha), lerp(k._py, k.y, alpha), lerpAngle(k._ph, k.heading, alpha));
    }
    ctx.restore();
    if (mode !== "menu") drawMinimap(ctx);
    if (mode === "race") updateHud();
    drawBanner(ctx);
    if (mode === "race" && !demo && !paused) drawReticle(ctx);
  }

  /* ================= main loop: fixed-step simulation, interpolated drawing ================= */
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = (now - lastFrame) / 1000;
    lastFrame = now;
    const running = mode !== "menu" && !paused;
    if (running && dt > 0) {
      acc = Math.min(acc + dt, MAX_STEPS * TICK);
      while (acc >= TICK) { tick(); acc -= TICK; }
    }
    const p = race.player;
    SFX.engine(p.speed / T.boostSpeed, p.boostT > 0, running && mode === "race" && race.phase === "racing");
    render(running ? acc / TICK : 1);
  }

  newRace(); // a parked grid behind the menu
  showMenuBest();
  requestAnimationFrame(frame);

  /* read-only handle for automated play-tests: only with ?debug in the URL */
  if (new URLSearchParams(location.search).has("debug")) {
    window.KartRushDebug = { get race() { return race; }, get cam() { return { x: cam.x, y: cam.y }; }, get mode() { return mode; }, get paused() { return paused; } };
  }
})();
