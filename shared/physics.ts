import { clamp, damp, wrapPi } from './math.ts';
import { track, type Projection, type TrackSample } from './track.ts';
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
  /** pad boost seconds left */
  boost: number;
  draft: number;
  /** current input, replicated so clients can predict everyone */
  input: Input;
  /** true while nitro is actually burning */
  burning: boolean;
  /** ran dry, or was pressed too low, with the button still down; clears when it is let go */
  spent: boolean;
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
  pad?(car: Car): void;
  wreck?(car: Car, by: number): void;
  respawn?(car: Car): void;
}

/** charge needed to light the nitro; once lit it burns to empty */
export const NITRO_MIN = 20;

export function makeCar(id: number, vehicle: number): Car {
  return {
    id, vehicle, x: 0, z: 0, yaw: 0, vx: 0, vz: 0, yr: 0, i: 0, s: 0, lat: 0, dist: 0,
    nitro: 50, hp: 100, wreck: 0, ghost: 0, boost: 0, draft: 0, input: { ...NEUTRAL }, burning: false, spent: false, hitBy: -1, hitT: 0,
  };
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
  track.project(c.x, c.z, -1, proj);
  c.i = proj.i; c.s = proj.s; c.lat = proj.lat;
}

export function gridSlot(slot: number) {
  const back = 10 + Math.floor(slot / 2) * 9 + (slot % 2) * 4.5;
  return { s: track.startS - back, lat: slot % 2 ? 4 : -4, dist: -back };
}

export const speedOf = (c: Car) => Math.hypot(c.vx, c.vz);

/** Yaw rate at full lock for the current speed. Bots invert this to steer. */
export function maxYawRate(c: Car, v: number, drift: boolean) {
  const g = VEHICLES[c.vehicle].grip;
  const byGrip = (g * (drift ? 1.75 : 1.06)) / Math.max(v, 6);
  return Math.min(byGrip, (drift ? 2.9 : 2.1) * clamp(v / 7, 0, 1));
}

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
      c.wreck = 2.4;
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

function stepCar(c: Car, w: World, lead: number, dt: number, sink?: Sink) {
  const spec = VEHICLES[c.vehicle];
  if (c.hitT > 0) c.hitT -= dt;
  if (c.ghost > 0) c.ghost -= dt;

  if (c.wreck > 0) {
    c.wreck -= dt;
    c.burning = false;
    const k = Math.exp(-1.3 * dt);
    c.vx *= k; c.vz *= k;
    c.yr *= Math.exp(-0.8 * dt);
    c.yaw = wrapPi(c.yaw + c.yr * dt);
    c.x += c.vx * dt; c.z += c.vz * dt;
    if (c.wreck <= 0) {
      const d = c.dist;
      placeCar(c, c.s, clamp(c.lat, -4, 4), 38);
      c.dist = d;
      c.wreck = 0; c.hp = 100; c.ghost = 2; c.nitro = Math.max(c.nitro, 35);
      sink?.respawn?.(c);
    }
    return;
  }

  const inp = c.input;
  const fx = Math.sin(c.yaw), fz = Math.cos(c.yaw);
  const rx = -fz, rz = fx;
  let vf = c.vx * fx + c.vz * fz;
  let vl = c.vx * rx + c.vz * rz;
  const v = Math.hypot(vf, vl);
  const fr = track.samples[c.i];

  // --- longitudinal
  if (!inp.nitro) c.spent = false;
  else if (c.nitro <= 0 || (!c.burning && c.nitro < NITRO_MIN)) c.spent = true;
  c.burning = inp.nitro && !c.spent && vf > 5;
  if (c.boost > 0) c.boost -= dt;
  const catchUp = clamp((lead - c.dist) / 900, 0, 1);
  let top = spec.top * (1 + catchUp * 0.05 + c.draft * 0.05);
  let acc = spec.accel;
  if (c.burning) { top *= 1.2; acc *= 1.75; c.nitro = Math.max(0, c.nitro - 24 * spec.burn * dt); }
  if (c.boost > 0) { top *= 1.18; acc *= 2.2; }
  const drive = Math.max(inp.throttle, c.burning ? 1 : 0, c.boost > 0 ? 0.8 : 0);
  if (vf < top) vf += drive * acc * (1 - Math.pow(clamp(vf / top, 0, 1), 1.7)) * dt;
  else vf -= (vf - top) * damp(1.4, dt);
  if (inp.brake > 0) {
    if (vf > 0.5) vf = Math.max(0, vf - inp.brake * 40 * dt);
    else vf = Math.max(-13, vf - inp.brake * 12 * dt);
  }
  if (drive === 0) vf -= vf * 0.28 * dt;
  vf -= 9.8 * fr.slope * (fx * fr.tx + fz * fr.tz) * dt;

  // --- yaw
  const slip = Math.atan2(vl, Math.max(Math.abs(vf), 4));
  const drifting = inp.drift && v > 14;
  const want = -inp.steer * maxYawRate(c, v, drifting) * (vf < -0.5 ? -1 : 1);
  c.yr += (want - c.yr) * damp(drifting ? 6 : 10, dt);
  // Self-aligning torque keeps slides catchable.
  c.yr -= clamp(slip, -0.9, 0.9) * (drifting ? 1.0 : 3.4) * dt * clamp(v / 15, 0, 1) * 3;
  c.yaw = wrapPi(c.yaw + c.yr * dt);

  // --- lateral grip, limited so hard cornering slides instead of railing
  const g = spec.grip * (drifting ? 0.8 : 1.12) * (1 + Math.abs(fr.bank) * 0.8);
  const bite = clamp(-vl * (drifting ? 3.2 : 11), -g, g) * dt;
  vl += bite;
  if (drifting) vf -= Math.abs(vl) * 0.3 * dt;

  // Re-express body velocity on the old axes; heading change turns into slip next tick.
  c.vx = fx * vf + rx * vl;
  c.vz = fz * vf + rz * vl;

  // --- nitro economy
  let gain = 2.6 + c.draft * 9;
  if (drifting && Math.abs(slip) > 0.1) gain += 10 + Math.min(Math.abs(slip), 0.6) * 22;
  if (w.overtime) gain *= 2.5;
  if (!c.burning) c.nitro = Math.min(100, c.nitro + gain * dt);
  c.hp = Math.min(100, c.hp + 3.5 * dt);

  c.x += c.vx * dt;
  c.z += c.vz * dt;
  advance(c);

  for (const p of track.pads) {
    let ds = c.s - p.s;
    if (ds < -track.length / 2) ds += track.length;
    if (ds >= 0 && ds < p.len && Math.abs(c.lat - p.lat) < p.w / 2 + 0.7) {
      if (c.boost <= 0.5) {
        if (c.boost <= 0) { c.nitro = Math.min(100, c.nitro + 18); sink?.pad?.(c); }
        c.boost = 0.9;
      }
    }
  }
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
  if (dx * dx + dz * dz > 25) return;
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
  vic.hp -= Math.max(0, rel - 2) * 3.0 * ratio;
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
