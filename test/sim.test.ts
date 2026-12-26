import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pursue } from '../shared/autopilot.ts';
import { drive, makeBrain } from '../server/bots.ts';
import { rng } from '../shared/math.ts';
import { Burn, DT, SPIN_TICKS, ZONE, gridSlot, makeCar, placeCar, speedOf, stepWorld, type Car, type Input, type Sink, type World } from '../shared/physics.ts';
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
  let wrecks = 0, takedowns = 0, jumps = 0, rolls = 0, spins = 0;
  const grades = [0, 0, 0, 0, 0];
  let slideT = 0;
  for (let t = 0; t < 180; t += DT) {
    w.cars.forEach((c, i) => drive(c, w, brains[i], DT, c.input));
    stepWorld(w, DT, { wreck: (_c, by) => { wrecks++; if (by >= 0) takedowns++; }, nitro: (c) => grades[c.burn]++, launch: (c) => { jumps++; if (c.roll) rolls++; }, spun: () => spins++ }, true);
    for (const c of w.cars) {
      if (c.drift) slideT += DT;
      assert.ok(Number.isFinite(c.x + c.z + c.vx + c.vz + c.yaw));
      assert.ok(Math.abs(c.lat) < track.samples[c.i].hw + 1.5);
    }
  }
  const laps = w.cars.map((c) => +(c.dist / track.length).toFixed(2)).sort((a, b) => b - a);
  console.log(`  laps ${laps.join(' ')} wrecks ${wrecks} takedowns ${takedowns}; jumps ${jumps} (${rolls} rolled), 360s ${spins}, nitro steady/perfect/double/shock ${grades.slice(1).join('/')}, ${(slideT / 16).toFixed(0)} s sliding each`);
  assert.ok(laps[15] > 2.5);
});

/** One car on the straight, full throttle, driven by a script of inputs. */
function solo(s = 160, lat = 0, speed = 60, hold: number | null = lat) {
  const c = makeCar(0, 0), w: World = { cars: [c], overtime: false };
  placeCar(c, s, lat, speed);
  const run = (sec: number, inp: Partial<Input> = {}, sink?: Sink) => { for (let t = 0; t < sec - 1e-9; t += DT) { Object.assign(c.input, { steer: hold === null ? 0 : pursue(c, hold, { steer: 0, slideSteer: 0, demand: 0, off: 0 }, true).steer, throttle: 1, brake: 0, nitro: false, drift: false }, inp); stepWorld(w, DT, sink, true); } };
  const tap = () => { run(DT * 2, { nitro: true }); run(DT * 2); };
  return { c, w, run, tap };
}

test('holding nitro burns one tank and stops, until the button is let go', () => {
  const { w, brains } = field(1);
  const c = w.cars[0];
  const run = (sec: number, nitro: boolean) => { let burnt = 0, starts = 0, was = c.burn; for (let t = 0; t < sec; t += DT) { drive(c, w, brains[0], DT, c.input); c.input.drift = false; c.input.brake = 0; c.input.nitro = nitro; stepWorld(w, DT); if (c.burn) burnt += DT; if (c.burn && !was) starts++; was = c.burn; } return { burnt, starts }; };
  run(4, false); c.nitro = 100;
  const held = run(20, true);
  assert.equal(held.starts, 1, `lit ${held.starts} times while held`);
  assert.ok(held.burnt < 8, `burnt for ${held.burnt.toFixed(1)} s`);
  c.nitro = 5; run(0.1, false);
  assert.equal(run(0.3, true).burnt, 0, 'a nearly empty tank does not light');
  run(0.1, false); c.nitro = 60; c.pick = 255;
  assert.equal(run(0.5, true).starts, 1, 'let go, refill, press: lights again');
});

test('nitro grades: steady, perfect in the zone, double outside it, shockwave on a quick double press', () => {
  const grade = (charge: number, wait: (c: Car) => boolean) => {
    const { c, run, tap } = solo();
    c.nitro = charge; tap();
    assert.equal(c.burn, Burn.Steady);
    for (let k = 0; k < 600 && !wait(c); k++) run(DT);
    tap();
    const got = c.burn;
    let vmax = 0; for (let k = 0; k < 400; k++) { run(DT); vmax = Math.max(vmax, speedOf(c)); }
    return { got, vmax };
  };
  const mid = (ZONE[0] + ZONE[1]) / 2;
  const perfect = grade(100, (c) => c.nitro < c.burn0 * mid), early = grade(100, (c) => c.nitro < c.burn0 * 0.8), shock = grade(100, () => true), half = grade(60, () => true);
  assert.equal(perfect.got, Burn.Perfect); assert.equal(early.got, Burn.Double); assert.equal(shock.got, Burn.Shock);
  assert.equal(half.got, Burn.Double, 'a shockwave needs a full tank');
  assert.ok(perfect.vmax > early.vmax && shock.vmax > early.vmax, `${perfect.vmax} ${early.vmax} ${shock.vmax}`);
});

test('a drift points the nose into the corner, turns tighter than grip, keeps its speed and fills the tank', () => {
  const turn = (drift: boolean) => {
    const { c, run } = solo(150, -7, 75);
    c.nitro = 0;
    const h0 = Math.atan2(c.vx, c.vz);
    let slip = 0;
    for (let k = 0; k < 26; k++) { run(DT, { steer: 1, drift }); slip = Math.atan2(c.vx, c.vz) - c.yaw; }
    return { turned: h0 - Math.atan2(c.vx, c.vz), slip, v: speedOf(c), nitro: c.nitro, side: c.drift };
  };
  const a = turn(true), b = turn(false);
  assert.equal(a.side, 1);
  assert.ok(a.slip > 0.35, `slide angle ${a.slip}`); assert.ok(a.turned > b.turned * 1.4, `${a.turned} vs ${b.turned}`);
  assert.ok(a.v > 68, `speed ${a.v}`); assert.ok(a.nitro > 6 && b.nitro < 3, `${a.nitro} vs ${b.nitro}`);
});

test('double-tap drift: one full 360, travelling straight on, that charges nitro and knocks a rival down', () => {
  const { c, w, run } = solo(150, 0, 70, null);
  c.nitro = 0; c.pick = 255;
  let gain = 0, turned = 0, last = c.yaw;
  const sink: Sink = { spun: (_c, g) => { gain = g; } };
  run(DT * 3, { drift: true }, sink); run(DT * 3, {}, sink); run(DT, { drift: true }, sink);
  assert.ok(c.spin > 0);
  for (let k = 0; k < SPIN_TICKS + 20; k++) { run(DT, {}, sink); turned += Math.atan2(Math.sin(last - c.yaw), Math.cos(last - c.yaw)); last = c.yaw; }
  assert.equal(c.spin, 0); assert.ok(gain > 30); assert.ok(Math.abs(turned - Math.PI * 2) < 0.3, `turned ${turned}`); assert.ok(Math.abs(c.lat) < 1.5);
  const rival = makeCar(1, 0); placeCar(rival, c.s, c.lat + 3, speedOf(c)); w.cars.push(rival);
  run(DT * 3, { drift: true }); run(DT * 3); run(DT * 2, { drift: true });
  let by = -2;
  for (let k = 0; k < 30 && by === -2; k++) run(DT, { steer: 0.6 }, { wreck: (_c, b) => { by = b; } });
  assert.equal(by, 0, 'the spinning car gets the knockdown');
});

test('ramps launch cars, barrel ramps roll them over, and they land inside the walls', () => {
  for (const r of track.ramps) {
    const { c, run } = solo(r.s - 20, r.lat, 72);
    c.nitro = 0; c.pick = 255;
    let top = 0, rolls = 0, flew = 0, gain = 0;
    const sink: Sink = { launch: (x) => { rolls = x.roll; }, land: (_c, air, _r, g) => { flew = air; gain = g; } };
    for (let k = 0; k < 220 && !flew; k++) { run(DT, {}, sink); top = Math.max(top, c.h); assert.ok(Math.abs(c.lat) < track.samples[c.i].hw); }
    assert.ok(top > 3 && top < 7, `ramp ${r.s}: height ${top}`);
    assert.ok(flew > 0.8 && flew < 1.8, `ramp ${r.s}: ${flew} s in the air`);
    assert.equal(Math.sign(rolls), r.roll); assert.ok(gain > 0); assert.equal(c.h, 0);
  }
});

test('ramps cannot be climbed from the side, and bottles fill the tank once per pass', () => {
  const r = track.ramps[1];
  const { c, run } = solo(r.s + 8, r.lat + 4.6, 40);
  c.yaw -= -0.5; c.vx += Math.cos(c.yaw) * 0; let top = 0;
  for (let k = 0; k < 30; k++) { run(DT, { steer: -1 }); top = Math.max(top, c.h); }
  assert.ok(top < 0.7, `climbed to ${top}`);
  const b = track.bottles.find((x) => !x.full)!, p = solo(b.s - 20, b.lat, 60);
  p.c.nitro = 0; let got = 0;
  p.run(1, {}, { bottle: () => got++ });
  assert.equal(got, 1); assert.ok(p.c.nitro > 28 && p.c.nitro < 36, `${p.c.nitro}`);
});

test('shockwave contact knocks a rival down at once', () => {
  const { c, w, run, tap } = solo(150, 0, 70);
  const rival = makeCar(1, 1); placeCar(rival, 168, 0, 55); w.cars.push(rival);
  c.nitro = 100; tap(); tap();
  let by = -2;
  for (let k = 0; k < 60 && by === -2; k++) run(DT, {}, { wreck: (_c, x) => { by = x; } });
  assert.equal(by, 0);
});

test('client replay reproduces the server exactly from a snapshot', () => {
  const { w, brains } = field(6);
  let sampled = 0, flying = 0, burning = 0, sliding = 0;
  for (let k = 0; k < 4200; k++) {
    w.cars.forEach((c, i) => { drive(c, w, brains[i], DT, c.input); c.input.throttle = +(c.input.throttle > 0.5); c.input.brake = +(c.input.brake > 0.5); c.input.steer = Math.round(c.input.steer * 127) / 127; });
    stepWorld(w, DT, undefined, true);
    if (k % 45) continue;
    const twin = () => { const s = decodeSnapshot(encodeSnapshot({ tick: 1, phase: Phase.Race, overtime: false, clock: 1, timeScale: 1, cars: w.cars })); for (const c of s.cars) c.i = Math.round(c.s / track.step) % track.samples.length; return { cars: s.cars, overtime: false } as World; };
    sampled++; for (const c of w.cars) { if (c.air > 0) flying++; if (c.burn) burning++; if (c.drift) sliding++; }
    const cli = twin(), live = structuredClone(w);
    for (let n = 0; n < 12; n++) stepWorld(cli, DT);
    for (let n = 0; n < 12; n++) stepWorld(live, DT);
    live.cars.forEach((c, i) => {
      const o = cli.cars[i];
      assert.ok(Math.hypot(c.x - o.x, c.z - o.z) < 0.08 && Math.abs(c.h - o.h) < 0.05, `tick ${k} car ${i} diverged by ${Math.hypot(c.x - o.x, c.z - o.z).toFixed(3)} m`);
      assert.equal(c.burn, o.burn); assert.equal(c.drift, o.drift); assert.equal(c.spin, o.spin); assert.ok(Math.abs(c.nitro - o.nitro) < 0.05);
    });
  }
  assert.ok(flying > 5 && burning > 20 && sliding > 20, `states seen: ${flying} flying, ${burning} burning, ${sliding} sliding in ${sampled} samples`);
});

test('wire formats round-trip', () => {
  const inputs = [{ seq: 9, steer: -127, flags: 5 }, { seq: 10, steer: 64, flags: 8 }];
  assert.deepEqual(decodeInputs(encodeInputs(inputs)), inputs);
  assert.deepEqual(decodeInputs(new ArrayBuffer(3)), []);
  const c = makeCar(7, 2); c.dist = 1234.5; c.input.nitro = true; c.burn = Burn.Perfect; c.burn0 = 88; c.nTap = 200; c.drift = -1; c.spinDir = -1; c.spin = 12; c.nHeld = true;
  const fly = makeCar(3, 1); Object.assign(fly, { h: 2.5, vh: -4, air: 0.75, airT: 1.25, roll: -2, dist: 77 });
  const plain = makeCar(5, 0); plain.dist = 5;
  const s = decodeSnapshot(personalise(encodeSnapshot({ tick: 99, phase: Phase.Finish, overtime: true, clock: 3.5, timeScale: 0.25, cars: [c, fly, plain] }), 4242, 3));
  assert.equal(s.ack, 4242); assert.equal(s.queued, 3); assert.equal(s.phase, Phase.Finish); assert.equal(s.overtime, true);
  assert.equal(s.cars[0].id, 7); assert.equal(s.cars[0].dist, 1234.5); assert.ok(s.cars[0].input.nitro);
  const [a, b, p] = s.cars, pick = (o: Car, ks: (keyof Car)[]) => ks.map((x) => o[x]);
  const ks: (keyof Car)[] = ['burn', 'burn0', 'nTap', 'dTap', 'drift', 'spin', 'spinDir', 'nHeld', 'dHeld'], fs: (keyof Car)[] = ['h', 'vh', 'air', 'airT', 'roll', 'dist'];
  assert.deepEqual(pick(a, ks), pick(c, ks)); assert.deepEqual(pick(b, fs), pick(fly, fs)); assert.equal(p.id, 5); assert.equal(p.dist, 5);
});
