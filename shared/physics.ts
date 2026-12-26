import { clamp, damp, wrapPi } from './math.ts';
import { Track, track, type Bottle, type Projection, type TrackSample } from './track.ts';
import { VEHICLES } from './vehicles.ts';

export const TICK_RATE = 60;
export const DT = 1 / TICK_RATE;
export const CAR_LEN = 4.6;
export const CAR_WID = 2.0;
const CIRCLE_R = 1.06;
const CIRCLE_OFF = 1.25;

export interface Input {
  /** -1 left .. 1 right */
  steer: number;
  /** 0..1 */
  throttle: number;
  brake: number;
  nitro: boolean;
  drift: boolean;
}
export const NEUTRAL: Input = { steer: 0, throttle: 0, brake: 0, nitro: false, drift: false };

export interface Car {
  id: number;
  vehicle: number;
  x: number; z: number;
  yaw: number;
  vx: number; vz: number;
  /** yaw rate */
  yr: number;
  /** nearest centreline sample */
  i: number;
  s: number;
  lat: number;
  /** metres travelled past the start line */
  dist: number;
  nitro: number;
  hp: number;
  /** seconds left upside down */
  wreck: number;
  /** seconds of no-collide after respawn */
  ghost: number;
  draft: number;
  /** current input, replicated so clients can predict everyone */
  input: Input;
  /** which nitro is burning, if any */
  burn: Burn;
  /** charge when it was lit, whole number; the perfect zone is a slice of this */
  burn0: number;
  /** ticks since the nitro and drift buttons last went down, capped at 255 */
  nTap: number;
  dTap: number;
  /** button state last tick, so holding a button is one press */
  nHeld: boolean;
  dHeld: boolean;
  /** -1 sliding through a left-hander, 1 a right-hander, 0 gripping */
  drift: -1 | 0 | 1;
  /** ticks left of a 360, and which way it turns */
  spin: number;
  spinDir: -1 | 1;
  /** height above the road, climb rate, seconds in the air and the flight's total length */
  h: number; vh: number; air: number; airT: number;
  /** barrel rolls in this flight, signed */
  roll: number;
  /** ticks until another bottle can be collected */
  pick: number;
  /** server only: who touched us last, for takedown credit */
  hitBy: number;
  hitT: number;
}

export interface World {
  cars: Car[];
  /** last 30 seconds: nitro recharges faster */
  overtime: boolean;
}

export interface Sink {
  wall?(car: Car, impact: number, side: number): void;
  hit?(a: Car, b: Car, impact: number, x: number, z: number): void;
  /** nitro lit or upgraded; car.burn says to what */
  nitro?(car: Car): void;
  bottle?(car: Car, b: Bottle): void;
  launch?(car: Car): void;
  land?(car: Car, air: number, roll: number, gain: number): void;
  spun?(car: Car, gain: number): void;
  wreck?(car: Car, by: number): void;
  respawn?(car: Car): void;
}

/**
 * Nitro has four grades. One press lights Steady. A second press upgrades what is left: inside the
 * marked zone it is Perfect, outside it is only Double. Two quick presses on a full tank fire the
 * Shockwave. A press is an edge, so holding the button burns one tank and stops.
 */
export enum Burn { Off, Steady, Perfect, Double, Shock }
/** charge needed to light the nitro */
export const NITRO_MIN = 12;
/** perfect zone as a fraction of the charge it was lit with: from ZONE[0] down to ZONE[1] */
export const ZONE = [0.64, 0.42] as const;
const SHOCK_TICKS = 20;
const SPIN_WINDOW = 18;
export const SPIN_TICKS = 46;
export const WRECK_T = 1.9;
const GRAVITY = 19;
/** [top speed x, acceleration x, drain per second] */
const GRADE: Record<Burn, readonly [number, number, number]> = {
  [Burn.Off]: [1, 1, 0], [Burn.Steady]: [1.16, 1.7, 19], [Burn.Perfect]: [1.27, 2.7, 21], [Burn.Double]: [1.2, 2.3, 30], [Burn.Shock]: [1.36, 4.6, 40],
};
/** how hard full lock turns the car, and how hard a slide can, in units of the car's grip */
export const STEER_GRIP = 1.75;
export const DRIFT_GRIP = 2.9;
/** a held drift button only brakes after this many ticks without a slide, so pressing it just before steering costs nothing */
const BRAKE_DELAY = 12;

export function makeCar(id: number, vehicle: number): Car {
  return {
    id, vehicle, x: 0, z: 0, yaw: 0, vx: 0, vz: 0, yr: 0, i: 0, s: 0, lat: 0, dist: 0,
    nitro: 50, hp: 100, wreck: 0, ghost: 0, draft: 0, input: { ...NEUTRAL }, hitBy: -1, hitT: 0,
    burn: Burn.Off, burn0: 0, nTap: 255, dTap: 255, nHeld: false, dHeld: false, drift: 0, spin: 0, spinDir: 1, h: 0, vh: 0, air: 0, airT: 0, roll: 0, pick: 0,
  };
}

/** Wheels on the ground, nothing burning, sliding or spinning. */
function settle(c: Car) {
  c.burn = Burn.Off; c.drift = 0; c.spin = 0; c.h = c.vh = c.air = c.airT = 0; c.roll = 0;
}

/** Fresh for the grid. */
export function resetCar(c: Car) {
  settle(c);
  Object.assign(c, { nitro: 50, hp: 100, wreck: 0, ghost: 0, draft: 0, hitBy: -1, hitT: 0, pick: 0, nTap: 255, dTap: 255, nHeld: false, dHeld: false });
}

const frame = {} as TrackSample;
const proj: Projection = { i: 0, s: 0, lat: 0, t: 0 };

/** Put a car on the track at (s, lat). `dist` is set by the caller. */
export function placeCar(c: Car, s: number, lat: number, speed = 0) {
  const f = track.at(s, frame);
  c.x = f.x + f.rx * lat;
  c.z = f.z + f.rz * lat;
  c.yaw = f.yaw;
  c.vx = f.tx * speed;
  c.vz = f.tz * speed;
  c.yr = 0;
  settle(c);
  track.project(c.x, c.z, -1, proj);
  c.i = proj.i; c.s = proj.s; c.lat = proj.lat;
}

export function gridSlot(slot: number) {
  const back = 10 + Math.floor(slot / 2) * 9 + (slot % 2) * 4.5;
  return { s: track.startS - back, lat: slot % 2 ? 4 : -4, dist: -back };
}

export const speedOf = (c: Car) => Math.hypot(c.vx, c.vz);

/** Yaw rate at full lock for the current speed. Bots invert this to steer. */
export function maxYawRate(c: Car, v: number) {
  return Math.min((VEHICLES[c.vehicle].grip * STEER_GRIP) / Math.max(v, 6), 2.1 * clamp(v / 7, 0, 1));
}
/**
 * How fast a slide in direction `dir` turns. Left alone it follows the bend of the road; `into` is
 * steering toward (1) or against (-1) the corner and moves the car across the road from there.
 */
export function driftRate(c: Car, v: number, dir: number, into: number) {
  const cap = Math.min((VEHICLES[c.vehicle].grip * DRIFT_GRIP) / Math.max(v, 10), 2.6);
  return clamp(track.samples[c.i].k * dir * v, 0, cap * 0.75) + cap * (0.05 + 0.56 * into);
}

/** A slide eases off as it nears a wall, so holding the corner key hugs the inside instead of hitting it. */
function rail(c: Car, fr: TrackSample, head: number, v: number) {
  const across = -v * Math.sin(wrapPi(head - fr.yaw)), lim = fr.hw - 3; // m/s toward the right-hand wall
  const over = across > 0 ? Math.max(0, across - Math.max(0, lim - c.lat) * 2.4) : Math.min(0, across + Math.max(0, lim + c.lat) * 2.4);
  return clamp((-over * 15) / Math.max(v, 10), -2, 2);
}

/** The way the road bends just ahead: 1 right, -1 left, 0 for as good as straight. */
function bend(c: Car, v: number) {
  const k = track.at(c.s + v * 0.35, frame).k;
  return Math.abs(k) < 0.0022 ? 0 : k > 0 ? 1 : -1;
}

/** Anything touched right now is knocked down. */
export const ramming = (c: Car) => c.burn === Burn.Shock || c.spin > 0 || (c.air > 0.35 && c.vh < -2);

export function stepWorld(w: World, dt: number, sink?: Sink, authoritative = false) {
  let lead = -Infinity;
  for (const c of w.cars) if (c.dist > lead) lead = c.dist;
  for (const c of w.cars) computeDraft(c, w.cars);
  for (const c of w.cars) stepCar(c, w, lead, dt, sink);
  for (let a = 0; a < w.cars.length; a++)
    for (let b = a + 1; b < w.cars.length; b++) collide(w.cars[a], w.cars[b], sink);
  for (const c of w.cars) {
    walls(c, dt, sink);
    if (authoritative && c.hp <= 0 && c.wreck <= 0) {
      c.hp = 0;
      c.wreck = WRECK_T;
      settle(c);
      sink?.wreck?.(c, c.hitT > 0 ? c.hitBy : -1);
    } else if (!authoritative && c.hp < 1 && c.wreck <= 0) c.hp = 1; // never predict our own death
  }
}

function computeDraft(c: Car, cars: Car[]) {
  let best = 0;
  if (c.wreck <= 0) {
    const fx = Math.sin(c.yaw), fz = Math.cos(c.yaw);
    for (const o of cars) {
      if (o === c || o.wreck > 0) continue;
      const dx = o.x - c.x, dz = o.z - c.z;
      const ahead = dx * fx + dz * fz;
      if (ahead < 5 || ahead > 32) continue;
      const side = Math.abs(dx * fz - dz * fx);
      if (side > 2.6) continue;
      best = Math.max(best, 1 - (ahead - 5) / 40);
    }
  }
  c.draft = best;
}

function addNitro(c: Car, n: number) {
  const before = c.nitro;
  c.nitro = Math.min(100, c.nitro + n);
  return c.nitro - before;
}

/** Button edges: lighting and upgrading nitro, starting and ending slides, 360s. */
function triggers(c: Car, w: World, v: number, sink?: Sink) {
  const inp = c.input;
  const nDown = inp.nitro && !c.nHeld, dDown = inp.drift && !c.dHeld;
  c.nHeld = inp.nitro; c.dHeld = inp.drift;
  if (c.nTap < 255) c.nTap++;
  if (c.dTap < 255) c.dTap++;
  if (c.pick > 0) c.pick--;

  if (nDown) {
    const was = c.burn;
    if (was === Burn.Off) {
      if (c.nitro >= NITRO_MIN && v > 3) { c.burn = Burn.Steady; c.burn0 = Math.round(c.nitro); c.drift = 0; }
    } else if (was === Burn.Steady) {
      if (c.burn0 >= 99 && c.nTap <= SHOCK_TICKS) { c.burn = Burn.Shock; pulse(c, w); }
      else { const q = c.nitro / c.burn0; c.burn = q <= ZONE[0] && q >= ZONE[1] ? Burn.Perfect : Burn.Double; }
    }
    c.nTap = 0;
    if (c.burn !== was) sink?.nitro?.(c);
  }
  if (inp.brake > 0) c.burn = Burn.Off;

  if (dDown) {
    if (c.dTap <= SPIN_WINDOW && c.spin === 0 && v > 16) {
      c.spin = SPIN_TICKS;
      c.spinDir = c.drift !== 0 ? c.drift : inp.steer < 0 ? -1 : 1;
      c.drift = 0;
      c.dTap = 255;
    } else { c.dTap = 0; if (c.air === 0) c.burn = Burn.Off; }
  }
  if (c.air > 0 || c.spin > 0 || !inp.drift || v < 13) c.drift = 0;
  else if (c.drift === 0) {
    // The button alone is enough in a bend; on a straight, steering picks the side.
    if (c.burn === Burn.Off && v > 14) c.drift = Math.abs(inp.steer) > 0.05 ? (inp.steer > 0 ? 1 : -1) : bend(c, v);
  } else if (inp.steer * c.drift < -0.6 && Math.abs(wrapPi(Math.atan2(c.vx, c.vz) - c.yaw)) < 0.3) c.drift = c.drift > 0 ? -1 : 1;
}

/** The shockwave's opening blast shoves everyone close by. */
function pulse(c: Car, w: World) {
  for (const o of w.cars) {
    if (o === c || o.wreck > 0 || o.ghost > 0 || Math.abs(o.h - c.h) > 2) continue;
    const dx = o.x - c.x, dz = o.z - c.z, d = Math.hypot(dx, dz);
    if (d > 11 || d < 0.1) continue;
    const k = 9 * (1 - d / 14);
    o.vx += (dx / d) * k; o.vz += (dz / d) * k;
    o.hp -= 12; o.hitBy = c.id; o.hitT = 2.5;
  }
}

function stepCar(c: Car, w: World, lead: number, dt: number, sink?: Sink) {
  const spec = VEHICLES[c.vehicle];
  if (c.hitT > 0) c.hitT -= dt;
  if (c.ghost > 0) c.ghost -= dt;

  if (c.wreck > 0) {
    c.wreck -= dt;
    c.nHeld = c.input.nitro; c.dHeld = c.input.drift;
    const k = Math.exp(-1.3 * dt);
    c.vx *= k; c.vz *= k;
    c.yr *= Math.exp(-0.8 * dt);
    c.yaw = wrapPi(c.yaw + c.yr * dt);
    c.x += c.vx * dt; c.z += c.vz * dt;
    if (c.wreck <= 0) {
      const d = c.dist;
      placeCar(c, c.s, clamp(c.lat, -4, 4), 48);
      c.dist = d;
      c.wreck = 0; c.hp = 100; c.ghost = 2; c.nitro = Math.max(c.nitro, 40);
      sink?.respawn?.(c);
    }
    return;
  }

  const inp = c.input;
  let v = Math.hypot(c.vx, c.vz);
  triggers(c, w, v, sink);

  const fx = Math.sin(c.yaw), fz = Math.cos(c.yaw);
  const rx = -fz, rz = fx;
  const fr = track.samples[c.i];
  const airborne = c.air > 0;

  // --- engine and nitro
  const [topK, accK, drain] = GRADE[c.burn];
  const catchUp = clamp((lead - c.dist) / 900, 0, 1);
  const top = spec.top * topK * (1 + catchUp * 0.05 + c.draft * 0.05) * (c.drift !== 0 ? 0.97 : 1);
  const push = Math.max(inp.throttle, c.burn !== Burn.Off ? 1 : 0);
  const thrust = (u: number) => u < top ? u + push * spec.accel * accK * (1 - Math.pow(clamp(u / top, 0, 1), 1.7)) * dt : u - (u - top) * damp(0.9, dt);
  if (c.burn !== Burn.Off) {
    c.nitro -= drain * spec.burn * dt;
    if (c.nitro <= 0) { c.nitro = 0; c.burn = Burn.Off; }
  }

  const loose = airborne || c.spin > 0 || c.drift !== 0;
  let slide = 0;
  if (loose) {
    // The path and the nose are separate here: the car travels one way and points another.
    let head = v > 1 ? Math.atan2(c.vx, c.vz) : c.yaw;
    v = thrust(v);
    let nose = head;
    if (airborne) head -= (fr.k * v + inp.steer * 0.22) * dt;
    else if (c.spin > 0) { head -= inp.steer * maxYawRate(c, v) * 0.9 * dt; v -= v * 0.1 * dt; }
    else {
      const into = inp.steer * c.drift;
      head -= (c.drift * driftRate(c, v, c.drift, into) + rail(c, fr, head, v)) * dt;
      slide = 0.52 + 0.2 * into;
      nose = head - c.drift * slide;
      v -= (3 * slide + inp.brake * 34) * dt;
    }
    if (c.spin > 0) {
      c.spin--;
      const u = 1 - c.spin / SPIN_TICKS;
      nose = head - c.spinDir * Math.PI * 2 * (u * u * (3 - 2 * u));
      if (c.spin === 0) sink?.spun?.(c, addNitro(c, 35)); // same call on both sides, so the charge always matches
    }
    const was = c.yaw;
    c.yaw = wrapPi(c.yaw + wrapPi(nose - c.yaw) * damp(c.spin > 0 ? 24 : airborne ? 4 : 11, dt));
    c.yr = clamp(wrapPi(c.yaw - was) / dt, -3, 3);
    v -= airborne ? 0 : 9.8 * fr.slope * (Math.sin(head) * fr.tx + Math.cos(head) * fr.tz) * dt;
    c.vx = Math.sin(head) * v; c.vz = Math.cos(head) * v;
  } else {
    let vf = c.vx * fx + c.vz * fz;
    let vl = c.vx * rx + c.vz * rz;
    vf = thrust(vf);
    // The drift button doubles as the brake when there is no corner to slide through.
    const brake = Math.max(inp.brake, inp.drift && c.burn === Burn.Off && c.dTap >= BRAKE_DELAY ? 0.75 : 0);
    if (brake > 0) {
      if (vf > 0.5) vf = Math.max(0, vf - brake * 44 * dt);
      else vf = Math.max(-13, vf - brake * (12 + spec.accel) * dt);
    }
    if (push === 0) vf -= vf * 0.28 * dt;
    vf -= 9.8 * fr.slope * (fx * fr.tx + fz * fr.tz) * dt;

    const slip = Math.atan2(vl, Math.max(Math.abs(vf), 4));
    const want = -inp.steer * maxYawRate(c, v) * (vf < -0.5 ? -1 : 1);
    c.yr += (want - c.yr) * damp(16, dt);
    // Self-aligning torque: leaving a slide, the nose swings back to where the car is going.
    c.yr -= clamp(slip, -0.9, 0.9) * 13 * dt * clamp(v / 15, 0, 1);
    c.yaw = wrapPi(c.yaw + c.yr * dt);

    const g = spec.grip * (STEER_GRIP + 0.1) * (1 + Math.abs(fr.bank) * 0.8);
    vl += clamp(-vl * 11, -g, g) * dt;
    c.vx = fx * vf + rx * vl;
    c.vz = fz * vf + rz * vl;
  }

  // --- charge
  let gain = 2 + c.draft * 7;
  if (c.drift !== 0) gain += 13 + slide * 26;
  if (w.overtime) gain *= 1.8;
  if (c.burn === Burn.Off) addNitro(c, gain * dt);
  c.hp = Math.min(100, c.hp + 3.5 * dt);

  c.x += c.vx * dt;
  c.z += c.vz * dt;
  const s0 = c.s, lat0 = c.lat;
  advance(c);
  flight(c, s0, lat0, dt, sink);

  if (c.pick === 0) for (const b of track.bottles) {
    if (Math.abs(track.gap(b.s, c.s)) < 2.6 && Math.abs(c.lat - b.lat) < 2.2 && c.h < 2.4) {
      c.pick = 40;
      addNitro(c, b.full ? 100 : 30);
      sink?.bottle?.(c, b);
      break;
    }
  }
}

/** Ramps, jumps, barrel rolls and landings. Height is measured from the road, so hills do not matter. */
function flight(c: Car, s0: number, lat0: number, dt: number, sink?: Sink) {
  const r = track.rampAt(c.s, c.lat), deck = r ? Track.rampHeight(r, c.s) : 0;
  if (c.air > 0) {
    c.vh -= GRAVITY * dt; c.h += c.vh * dt; c.air += dt;
    if (c.h > deck || c.vh > 0) return;
    const { air, roll } = c;
    c.h = deck; c.vh = 0; c.air = 0; c.airT = 0; c.roll = 0;
    if (air > 0.4) sink?.land?.(c, air, roll, addNitro(c, roll !== 0 ? 35 : 15));
    return;
  }
  if (r) {
    if (deck <= c.h + 0.6) { c.h = deck; return; }
    // Hit the side or the back of it: slide along instead of climbing.
    const f = track.at(c.s, frame), side = lat0 < r.lat ? -1 : 1;
    const out = r.lat + side * (r.w / 2 + 0.42) - c.lat;
    c.x += f.rx * out; c.z += f.rz * out; c.lat += out;
    const vl = c.vx * f.rx + c.vz * f.rz;
    if (vl * side < 0) { c.vx -= f.rx * vl * 1.2; c.vz -= f.rz * vl * 1.2; }
    sink?.wall?.(c, Math.abs(vl), -side as -1 | 1);
    return;
  }
  if (c.h <= 0) return;
  // The road fell away: over the lip at speed, or off the side.
  const v = Math.hypot(c.vx, c.vz), from = track.rampAt(s0, lat0), lip = !!from && track.gap(from.s + from.len, c.s) >= 0;
  c.vh = lip ? clamp(v * 0.15, 2, 11.5) : 0;
  c.air = dt;
  c.airT = (c.vh + Math.sqrt(c.vh * c.vh + 2 * GRAVITY * c.h)) / GRAVITY;
  c.roll = lip && from!.roll !== 0 && v > 34 ? from!.roll * (c.airT > 1.15 ? 2 : 1) : 0;
  if (lip) sink?.launch?.(c);
}

function advance(c: Car) {
  track.project(c.x, c.z, c.i, proj);
  let ds = proj.s - c.s;
  const L = track.length;
  if (ds > L / 2) ds -= L; else if (ds < -L / 2) ds += L;
  c.dist += ds;
  c.i = proj.i; c.s = proj.s; c.lat = proj.lat;
}

function walls(c: Car, dt: number, sink?: Sink) {
  const f = track.at(c.s, frame);
  const rel = wrapPi(c.yaw - f.yaw);
  const lim = f.hw - 1.0 - Math.abs(Math.sin(rel)) * 1.15;
  if (Math.abs(c.lat) <= lim) return;
  const side = Math.sign(c.lat);
  const push = (Math.abs(c.lat) - lim) * side;
  c.x -= f.rx * push; c.z -= f.rz * push;
  c.lat -= push;
  const vn = (c.vx * f.rx + c.vz * f.rz) * side;
  if (vn <= 0) return;
  let vt = c.vx * f.tx + c.vz * f.tz;
  const fric = Math.min(Math.abs(vt), vn * 0.45 + 5 * dt);
  vt -= Math.sign(vt) * fric;
  const out = -vn * 0.22;
  c.vx = f.tx * vt + f.rx * out * side;
  c.vz = f.tz * vt + f.rz * out * side;
  // Turn the nose back down the road so nobody gets stuck on concrete.
  if (Math.abs(rel) < 1.9) {
    c.yaw = wrapPi(f.yaw + rel * (1 - clamp(0.06 + vn * 0.02, 0, 0.5)));
    c.yr *= 0.6;
  }
  if (c.wreck > 0) return;
  // A shunted car hits the wall much harder than one that wandered into it.
  const shunted = c.hitT > 0 ? 2.6 : 1;
  c.hp -= Math.max(0, vn - 7) * 1.5 * shunted;
  sink?.wall?.(c, vn, side);
}

function collide(a: Car, b: Car, sink?: Sink) {
  if (a.wreck > 0 || b.wreck > 0 || a.ghost > 0 || b.ghost > 0) return;
  const dx = b.x - a.x, dz = b.z - a.z;
  if (dx * dx + dz * dz > 25 || Math.abs(a.h - b.h) > 1.3) return;
  const afx = Math.sin(a.yaw), afz = Math.cos(a.yaw), bfx = Math.sin(b.yaw), bfz = Math.cos(b.yaw);
  let pen = 0, nx = 0, nz = 0, ao = 0, bo = 0;
  for (let i = -1; i <= 1; i += 2)
    for (let j = -1; j <= 1; j += 2) {
      const ex = dx + bfx * j * CIRCLE_OFF - afx * i * CIRCLE_OFF;
      const ez = dz + bfz * j * CIRCLE_OFF - afz * i * CIRCLE_OFF;
      const d = Math.hypot(ex, ez);
      const p = 2 * CIRCLE_R - d;
      if (p > pen) { pen = p; nx = d > 1e-4 ? ex / d : 1; nz = d > 1e-4 ? ez / d : 0; ao = i; bo = j; }
    }
  if (pen <= 0) return;
  const ma = VEHICLES[a.vehicle].mass, mb = VEHICLES[b.vehicle].mass, mt = ma + mb;
  a.x -= nx * pen * (mb / mt); a.z -= nz * pen * (mb / mt);
  b.x += nx * pen * (ma / mt); b.z += nz * pen * (ma / mt);
  const ra = ramming(a), rb = ramming(b);
  if (ra !== rb) {
    const [atk, vic] = ra ? [a, b] : [b, a], out = ra ? 1 : -1;
    vic.hp = 0; vic.hitBy = atk.id; vic.hitT = 2.5;
    vic.vx += nx * out * 9; vic.vz += nz * out * 9; vic.yr = clamp(vic.yr + out * 2, -3, 3);
    sink?.hit?.(a, b, 14, (a.x + b.x) / 2, (a.z + b.z) / 2);
    return;
  }
  const van = a.vx * nx + a.vz * nz, vbn = b.vx * nx + b.vz * nz;
  const rel = van - vbn;
  if (rel <= 0) return;
  const j = (1.45 * rel) / (1 / ma + 1 / mb);
  a.vx -= (j / ma) * nx; a.vz -= (j / ma) * nz;
  b.vx += (j / mb) * nx; b.vz += (j / mb) * nz;
  // torque about each car from the contact offset (yaw positive = CCW from above)
  const ta = afz * ao * -nx - afx * ao * -nz, tb = bfz * bo * nx - bfx * bo * nz;
  a.yr = clamp(a.yr + (ta * j * 0.12) / ma, -3, 3);
  b.yr = clamp(b.yr + (tb * j * 0.12) / mb, -3, 3);
  if (rel < 1.2) return;
  // Whoever carried more speed into the contact is the attacker.
  const aAttacks = van > -vbn;
  const [atk, vic] = aAttacks ? [a, b] : [b, a];
  const ratio = clamp((aAttacks ? ma / mb : mb / ma), 0.6, 1.8);
  vic.hp -= Math.max(0, rel - 2) * (atk.burn !== Burn.Off ? 4.6 : 3) * ratio;
  atk.hp -= Math.max(0, rel - 5) * 0.8 / ratio;
  vic.hitBy = atk.id; vic.hitT = 2.5;
  sink?.hit?.(a, b, rel, (a.x + b.x) / 2, (a.z + b.z) / 2);
}

export function copyInput(dst: Input, src: Input) {
  dst.steer = src.steer; dst.throttle = src.throttle; dst.brake = src.brake; dst.nitro = src.nitro; dst.drift = src.drift;
}

/** Race position order: leader first. */
export const byDistance = (a: Car, b: Car) => b.dist - a.dist;
export const lapOf = (dist: number) => Math.max(1, Math.floor(dist / track.length) + 1);
