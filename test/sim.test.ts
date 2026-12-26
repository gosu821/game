import assert from 'node:assert/strict';
import { test } from 'node:test';
import { drive, makeBrain } from '../server/bots.ts';
import { rng } from '../shared/math.ts';
import { DT, gridSlot, makeCar, placeCar, speedOf, stepWorld, type World } from '../shared/physics.ts';
import { Phase, decodeInputs, decodeSnapshot, encodeInputs, encodeSnapshot, personalise } from '../shared/protocol.ts';
import { track } from '../shared/track.ts';

function field(n: number, seed = 1) {
  const r = rng(seed);
  const w: World = { cars: [], overtime: false };
  const brains = [];
  for (let i = 0; i < n; i++) {
    const c = makeCar(i, i % 4), g = gridSlot(i);
    placeCar(c, g.s, g.lat); c.dist = g.dist;
    w.cars.push(c); brains.push(makeBrain(r));
  }
  return { w, brains };
}

test('track is a closed loop with walls that never overlap', () => {
  const S = track.samples;
  for (let i = 0; i < S.length; i++) {
    const a = S[i], b = S[(i + 1) % S.length];
    assert.ok(Math.hypot(a.x - b.x, a.z - b.z) < 3);
    assert.ok(1 / Math.abs(a.k) > a.hw + 2, `corner too tight at ${a.s}`);
  }
});

test('project and point are inverse', () => {
  for (let s = 5; s < track.length; s += 37) {
    const [x, , z] = track.point(s, 3);
    const p = track.project(x, z, -1);
    let d = Math.abs(p.s - s); d = Math.min(d, track.length - d);
    assert.ok(d < 1.2 && Math.abs(p.lat - 3) < 0.25, `s=${s} got ${p.s}, ${p.lat}`);
  }
});

test('right steering turns the car toward the right-hand wall', () => {
  const c = makeCar(0, 0);
  placeCar(c, 100, 0, 30);
  c.input.steer = 1;
  for (let i = 0; i < 20; i++) stepWorld({ cars: [c], overtime: false }, DT);
  assert.ok(c.lat > 0.3, `lat ${c.lat}`);
});

test('a lone bot laps in race-like time without wrecking', () => {
  const { w, brains } = field(1);
  let t = 0, wrecks = 0, vmax = 0;
  while (w.cars[0].dist < track.length && t < 120) {
    drive(w.cars[0], w, brains[0], DT, w.cars[0].input);
    stepWorld(w, DT, { wreck: () => wrecks++ }, true);
    vmax = Math.max(vmax, speedOf(w.cars[0]));
    t += DT;
  }
  console.log(`  lap ${t.toFixed(1)}s, vmax ${(vmax * 3.6).toFixed(0)} km/h`);
  assert.ok(t > 28 && t < 60, `lap ${t}`);
  assert.equal(wrecks, 0);
});

test('sixteen bots race three minutes: finite state, everyone inside the walls, everyone progresses', () => {
  const { w, brains } = field(16);
  let wrecks = 0, takedowns = 0;
  for (let t = 0; t < 180; t += DT) {
    w.cars.forEach((c, i) => drive(c, w, brains[i], DT, c.input));
    stepWorld(w, DT, { wreck: (_c, by) => { wrecks++; if (by >= 0) takedowns++; } }, true);
    for (const c of w.cars) {
      assert.ok(Number.isFinite(c.x + c.z + c.vx + c.vz + c.yaw));
      assert.ok(Math.abs(c.lat) < track.samples[c.i].hw + 1.5);
    }
  }
  const laps = w.cars.map((c) => +(c.dist / track.length).toFixed(2)).sort((a, b) => b - a);
  console.log(`  laps ${laps.join(' ')} wrecks ${wrecks} takedowns ${takedowns}`);
  assert.ok(laps[15] > 2.5);
});

test('holding nitro burns one tank and stops, until the button is let go', () => {
  const { w, brains } = field(1);
  const c = w.cars[0];
  const run = (sec: number, nitro: boolean) => { let burnt = 0, starts = 0, was = c.burning; for (let t = 0; t < sec; t += DT) { drive(c, w, brains[0], DT, c.input); c.input.nitro = nitro; stepWorld(w, DT); if (c.burning) burnt += DT; if (c.burning && !was) starts++; was = c.burning; } return { burnt, starts }; };
  run(4, false); c.nitro = 100;
  const held = run(20, true);
  assert.equal(held.starts, 1, `lit ${held.starts} times while held`);
  assert.ok(held.burnt < 5, `burnt for ${held.burnt.toFixed(1)} s`);
  c.nitro = 10; run(0.1, false);
  assert.equal(run(0.5, true).burnt, 0, 'a nearly empty tank does not light');
  run(0.1, false); c.nitro = 60;
  assert.equal(run(0.5, true).starts, 1, 'let go, refill, press: lights again');
});

test('client replay reproduces the server exactly from a snapshot', () => {
  const { w, brains } = field(6);
  for (let k = 0; k < 600; k++) { w.cars.forEach((c, i) => drive(c, w, brains[i], DT, c.input)); stepWorld(w, DT, undefined, true); }
  const snap = decodeSnapshot(encodeSnapshot({ tick: 1, phase: Phase.Race, overtime: false, clock: 1, timeScale: 1, cars: w.cars }));
  for (const c of snap.cars) c.i = Math.round(c.s / track.step) % track.samples.length;
  for (const c of w.cars) { c.input.throttle = +(c.input.throttle > 0.5); c.input.brake = +(c.input.brake > 0.5); c.input.steer = Math.round(c.input.steer * 127) / 127; }
  const cw: World = { cars: snap.cars, overtime: false };
  for (let k = 0; k < 12; k++) { stepWorld(w, DT, undefined, true); stepWorld(cw, DT); }
  w.cars.forEach((c, i) => assert.ok(Math.hypot(c.x - cw.cars[i].x, c.z - cw.cars[i].z) < 0.05, `car ${i} diverged`));
});

test('wire formats round-trip', () => {
  const inputs = [{ seq: 9, steer: -127, flags: 5 }, { seq: 10, steer: 64, flags: 8 }];
  assert.deepEqual(decodeInputs(encodeInputs(inputs)), inputs);
  assert.deepEqual(decodeInputs(new ArrayBuffer(3)), []);
  const c = makeCar(7, 2); c.dist = 1234.5; c.input.nitro = true; c.burning = true; c.spent = true;
  const s = decodeSnapshot(personalise(encodeSnapshot({ tick: 99, phase: Phase.Finish, overtime: true, clock: 3.5, timeScale: 0.25, cars: [c] }), 4242, 3));
  assert.equal(s.ack, 4242); assert.equal(s.queued, 3); assert.equal(s.phase, Phase.Finish); assert.equal(s.overtime, true);
  assert.equal(s.cars[0].id, 7); assert.equal(s.cars[0].dist, 1234.5); assert.ok(s.cars[0].burning && s.cars[0].spent && s.cars[0].input.nitro);
});
