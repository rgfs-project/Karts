# ADR-0001: Separate a deterministic simulation core from rendering

**Status:** Accepted (implemented: `race.js`, `game.js`, `test/race.test.js`)
**Date:** 2026-12-09
**Deciders:** Repository owner (rgfs-project)

## Context

Kart Rush is one 850-line classic script (`script.js`) with no dependencies or build step, served from GitHub Pages and also openable straight from disk (`index.html` via `file://`).

Three problems from the tech-debt audit share one root cause: simulation, timing, rendering and DOM updates are mixed together in shared globals.

1. **Race logic can't be tested.** Lap counting and standings live inside `Kart.step()`. That code reads `demoMode` and `cam`, and calls `endRace()`, `SFX` and `spawnDust()` directly. Four of the five bugs fixed before the first publish were in this logic, and no automated check would have caught any of them.
2. **Lap times aren't fair or consistent.** The simulation advances by a variable `dt` capped at 3 frames, while lap and finish times use `performance.now()` (the real clock). On a slow machine, play slows down but the clock doesn't. Time spent in a background tab counts toward the lap. AI wobble also reads the real clock.
3. **Results aren't repeatable.** `Math.random()` drives AI skill and oil-slick placement inside the simulation, and integration varies slightly with frame rate (for example, the grip term is linear in `dt`). The same inputs don't give the same race, so a bug report can't be replayed.

Constraints:
- Keep zero dependencies and no build step. This is the project's identity, and it keeps Pages deployment trivial.
- Keep `index.html` working when opened from disk, as the README promises.
- 4 karts, a single track today. Performance isn't a constraint for the simulation.
- One maintainer. Keep the change reviewable, a few days at most.

## Decision

Split the code into a **pure simulation core** and a **shell**. The shell handles rendering, audio, DOM and input. The core runs on a **fixed timestep (60 Hz)** with its own **game clock** and a **seeded random number generator**.

- `race.js` (core) holds track building, nearest-track lookup, kart physics, items, drafting, lap counting and standings. It has no `window`, `document`, canvas, audio or `performance.now()`. Input goes in as data (`{ steerX, steerY, boost }` per kart), and output is state plus an event list (`lap`, `finish`, `pickup`, `spin`, `wallHit`) that the shell turns into sound, screen shake and particles.
- **Fixed step with interpolation.** The shell adds up real time and runs `race.step()` in 1/60 s ticks (at most 5 per frame, so a stall can't freeze the page). It draws karts and the camera blended between the previous and current state, so motion stays smooth on 120/144 Hz displays.
- **Game clock.** Every timer (lap, finish, boost, spin, item respawn, AI wobble) counts ticks. A lap time is `ticks / 60` seconds.
- **Seeded RNG.** `createRace({ seed })` creates the RNG that drives every random choice inside the simulation. Cosmetic randomness (particles, flame flicker) stays in the shell and keeps using `Math.random()`.
- **Pausing.** On `visibilitychange` to hidden, the shell stops stepping, suspends the `AudioContext` and resets the time accumulator. Esc pause reuses the same path.
- **Loading.** Keep classic scripts, not ES modules. `race.js` exposes `window.KartRace` in the browser and `module.exports` in Node:

  ```js
  (function (root, factory) {
    const api = factory();
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.KartRace = api;
  })(this, function () { /* ... */ return { createRace, buildTrack, standings }; });
  ```
- **Tests.** `test/race.test.js` uses Node's built-in runner (`node --test`), so no dependencies. It covers lap counting, the reverse-driving guard, the halfway checkpoint gates, the lap-0 exclusion, standings with finished karts, and a short seeded headless race that must give the same finish order and times on every run.

## Options Considered

### Option A: Patch in place
Keep the single file. Add a global tick counter for timing, extract one `countLap()` helper, and add a `visibilitychange` handler.

| Dimension | Assessment |
|-----------|------------|
| Complexity | Low |
| Cost | About half a day |
| Scalability | Poor. Each new feature adds more shared globals |
| Team familiarity | Highest. No new structure |

**Pros:** smallest diff. Fixes the background-tab and real-clock timing problems quickly.
**Cons:** the logic still depends on globals, so tests need a fake DOM or a browser. Frame-rate-dependent integration and unseeded randomness stay, so races can't be replayed. It doesn't help with multiple tracks or a ghost car later.

### Option B: Simulation core plus shell, fixed timestep, classic scripts (chosen)

| Dimension | Assessment |
|-----------|------------|
| Complexity | Medium. One new file, one wrapper pattern, interpolation in the renderer |
| Cost | About 1.5–2 days |
| Scalability | Good. New tracks, ghost replays, or networked or headless AI become possible |
| Team familiarity | High. Same language and loading model, no tooling |

**Pros:** race logic is testable in plain Node. The same seed and inputs give the same race. Lap times mean the same thing on every machine. Keeps zero dependencies, no build step, and `file://` loading.
**Cons:** two files to keep in step instead of one. Interpolation adds about 30 lines and a frame of display lag (16 ms, not noticeable at this game's pace). The wrapper boilerplate is slightly old-fashioned.

### Option C: ES modules, bundler and TypeScript (for example, Vite)

| Dimension | Assessment |
|-----------|------------|
| Complexity | High. Toolchain, config and a CI build step for Pages |
| Cost | 3–5 days including setup and CI |
| Scalability | Best long-term, with types across the simulation boundary |
| Team familiarity | Depends on the maintainer. Adds a toolchain to maintain |

**Pros:** real modules, types, and a familiar structure for future contributors.
**Cons:** gives up the zero-dependency, no-build property. Pages then needs a build workflow. Plain ES modules without a bundler would avoid the toolchain, but Chrome and Edge refuse module scripts loaded from `file://`, which breaks "just open index.html".

## Trade-off Analysis

The real choice is between **A and B**. C solves a scaling problem this project doesn't have, and it gives up its main constraints.

A fixes the symptoms users notice (inflated lap times, the hidden-tab drone) at the lowest cost. It doesn't fix what caused today's bugs: logic that can only be checked by playing the game. B costs about 1.5 more days and turns "is lap counting right?" into a Node test that runs in under a second, in CI, on every push.

The fixed timestep is the part of B most worth questioning. A cheaper middle path is variable `dt` with a game clock that adds up the capped `dt`. That alone fixes fair timing. It doesn't give repeatable races, and repeatability is what makes the seeded headless race test possible, the strongest guard against regressions. Interpolation is the cost of the fixed step. The alternative is a 120 Hz step without interpolation, which is simpler but still judders slightly on 144 Hz screens.

Choosing classic scripts over ES modules deliberately trades modern syntax for keeping `file://` working without a local server. If the README later says "run a local server", the wrapper can become a plain `export` in a few minutes.

## Consequences

**Easier:**
- Unit and headless-race tests in CI with no browser and no dependencies.
- Consistent lap times. Reliable best-lap records. Correct pausing in background tabs.
- Replaying a race from its seed and inputs, for bug reports and later a ghost car.
- Adding tracks: track data becomes an argument to `createRace`, not module-level constants (this also prepares audit item 7).

**Harder:**
- Every simulation change has to respect the boundary: no DOM or audio calls in `race.js`. Effects go through events.
- Renderer code works with interpolated copies of the state, not the live kart objects.
- Tuning values in `T` change meaning slightly (per tick instead of per normalized frame). Same numbers at 60 Hz, but they must be re-checked if the tick rate ever changes.

**Revisit:**
- Tick rate, if handling feels different at 60 Hz than the current variable step (compare with the Playwright smoke race).
- ES modules or TypeScript, if the project grows contributors or files (Option C stays available).
- `localStorage` best-lap values saved under the old timing. Consider resetting `kartRushBest` once, under a new key, so old wall-clock records don't stand.

## Action Items

1. [ ] Add `test/race.test.js` with the current lap-counting and standings behaviour pinned down before moving any code (it starts by testing the extracted pure helpers).
2. [ ] Create `race.js` with the wrapper. Move track, `nearestTrack`, `Kart` physics, items, drafting, lap counting and standings, and replace globals with arguments, return values and events.
3. [ ] Replace `performance.now()` and the frame-normalized `dt` in the simulation with ticks. Add the seeded RNG (for example, mulberry32) for AI skill and slick placement.
4. [ ] In the shell: fixed-step accumulator (max 5 steps per frame), interpolation of kart pose and camera, and event handling for SFX, shake and particles.
5. [ ] Add `visibilitychange` and Esc pause, suspending and resuming the `AudioContext`.
6. [ ] Add the seeded headless race test (same seed gives the same finish order and lap times).
7. [ ] Add a GitHub Action running `node --check` and `node --test`, and gate the Pages deploy from `main` on it (audit item 1).
8. [ ] Move best-lap storage to a new key (`kartRushBest2`) so wall-clock records are dropped.
9. [ ] Re-run the Playwright smoke race and compare lap times and handling with the current build before merging.
