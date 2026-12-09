/* Tests for the simulation core. Run with: npm test  (or: node --test test/*.test.js) */
const test = require("node:test");
const assert = require("node:assert/strict");
const { Race, T, TICK, nextLapState, buildTrack, DEFAULT_TRACK } = require("../race.js");

const LAP_TRK = { N: 100, gates: [[0.3, 0.4], [0.6, 0.7]], wrap: 0.15 };

/* run an all-AI race (empty input = AI drives the player too) until everyone finishes */
function runRace(seed, maxTicks = 60 * 180) {
  const race = new Race({ seed });
  const events = [];
  for (let i = 0; i < maxTicks && !race.karts.every(k => k.finished); i++) events.push(...race.step({}));
  return { race, events };
}
const signature = race => race.standings().map(k => [k.id, k.finishTime.toFixed(3), k.laps.map(t => t.toFixed(3))]);

/* a race already past the countdown */
function liveRace(seed = 1) {
  const race = new Race({ seed, countdown: 0 });
  race.step({});
  assert.equal(race.phase, "racing");
  return race;
}

test("lap: first crossing from the grid starts lap 0 without needing gates", () => {
  assert.deepEqual(nextLapState({ lap: -1, cp: 0, prevIdx: 97 }, 2, true, LAP_TRK), { lap: 0, cp: 0, event: "lap" });
});

test("lap: a forward crossing only counts after both halfway gates", () => {
  assert.deepEqual(nextLapState({ lap: 0, cp: 1, prevIdx: 98 }, 1, true, LAP_TRK), { lap: 0, cp: 0, event: "nocredit" });
  assert.deepEqual(nextLapState({ lap: 0, cp: 3, prevIdx: 98 }, 1, true, LAP_TRK), { lap: 1, cp: 0, event: "lap" });
});

test("lap: gates are only marked near the road", () => {
  assert.equal(nextLapState({ lap: 0, cp: 0, prevIdx: 34 }, 35, true, LAP_TRK).cp, 1);
  assert.equal(nextLapState({ lap: 0, cp: 0, prevIdx: 34 }, 35, false, LAP_TRK).cp, 0);
  assert.equal(nextLapState({ lap: 0, cp: 1, prevIdx: 64 }, 65, true, LAP_TRK).cp, 3);
});

test("lap: reversing over the line takes a lap back and clears the gates", () => {
  assert.deepEqual(nextLapState({ lap: 1, cp: 3, prevIdx: 2 }, 98, true, LAP_TRK), { lap: 0, cp: 0, event: "reverse" });
});

test("race: every kart finishes 3 timed laps, and the grid run is never timed", () => {
  const { race, events } = runRace(7);
  for (const k of race.karts) {
    assert.ok(k.finished, `${k.name} finished`);
    assert.equal(k.lap, T.laps);
    assert.equal(k.laps.length, T.laps, `${k.name} has ${T.laps} lap times`);
    for (const t of k.laps) assert.ok(t > 5 && t < 30, `${k.name} lap ${t}s is a real lap`);
  }
  assert.equal(events.filter(e => e.type === "lap").length, race.karts.length * T.laps);
  assert.equal(events.filter(e => e.type === "finish").length, race.karts.length);
});

test("race: the same seed gives the same race, a different seed a different one", () => {
  assert.deepEqual(signature(runRace(42).race), signature(runRace(42).race));
  assert.notDeepEqual(signature(runRace(1).race), signature(runRace(2).race));
});

test("race: lap times are counted in game time, not frames rendered", () => {
  const race = liveRace(3);
  for (let i = 0; i < 600; i++) race.step({});
  assert.ok(Math.abs(race.timeMs - 601 * 1000 / 60) < 1e-6);
});

test("standings: finished karts rank by finish time, then the rest by progress", () => {
  const race = liveRace();
  const [a, b, c, d] = race.karts;
  a.finished = true; a.finishTime = 9000;
  b.finished = true; b.finishTime = 8000;
  c.progress = 500; d.progress = 900;
  assert.deepEqual(race.standings().map(k => k.id), [1, 0, 3, 2]);
});

test("standings: grid order shows before the start (player starts last)", () => {
  const race = new Race({ seed: 1 });
  assert.equal(race.standings().indexOf(race.player), 3);
});

test("spin-out: boost and cooldown timers keep counting down", () => {
  const race = liveRace();
  const k = race.karts[1];
  k.boostT = 1; k.boostCd = 2; k.spinT = T.spinTime; k.spinCd = T.spinImmunity;
  for (let i = 0; i < 30; i++) race.step({});
  assert.ok(Math.abs(k.boostT - (1 - 30 * TICK)) < 1e-6, `boostT ${k.boostT}`);
  assert.ok(Math.abs(k.boostCd - (2 - 30 * TICK)) < 1e-6, `boostCd ${k.boostCd}`);
});

test("drafting: only behind a rival and facing the same way", () => {
  const race = liveRace();
  const [a, b, c, d] = race.karts;
  for (const k of [c, d]) { k.x = 1e5; k.y = 1e5; }
  a.x = 0; a.y = 0; a.heading = 0;
  b.x = -50; b.y = 0; b.heading = 0;
  race.updateDrafts();
  assert.equal(b.drafting, true);
  b.heading = Math.PI;
  race.updateDrafts();
  assert.equal(b.drafting, false);
  b.heading = 0; b.y = 60; // beside, not behind
  race.updateDrafts();
  assert.equal(b.drafting, false);
});

test("items: oil slicks never sit on turbo boxes", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const race = new Race({ seed });
    for (const s of race.slicks) for (const p of race.pickups) {
      assert.ok(Math.hypot(s.x - p.x, s.y - p.y) >= 70, `seed ${seed}`);
    }
  }
});

test("items: one kart per turbo box", () => {
  const race = liveRace();
  const box = race.pickups[0];
  for (const k of race.karts.slice(0, 2)) { k.x = box.x; k.y = box.y; k.boostT = 0; }
  race.updateItems();
  assert.equal(race.karts.filter(k => k.boostT > 0).length, 1);
});

test("track: local position tracking agrees with a full scan along the road", () => {
  const trk = buildTrack(DEFAULT_TRACK);
  for (let i = 0; i < trk.N; i += 3) {
    const x = trk.pts[i][0] + trk.nrm[i][0] * 40, y = trk.pts[i][1] + trk.nrm[i][1] * 40;
    const guess = (i + 5) % trk.N;
    assert.equal(trk.nearest(x, y, guess).idx, trk.nearest(x, y).idx, `sample ${i}`);
  }
});

test("demo input: an empty input never boosts the player", () => {
  const { events } = runRace(5);
  assert.equal(events.filter(e => e.type === "boost").length, 0);
});
