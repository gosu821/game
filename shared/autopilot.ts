import { clamp, wrapPi } from './math.ts';
import { DRIFT_GRIP, STEER_GRIP, driftRate, maxYawRate, speedOf, type Car } from './physics.ts';
import { track, type TrackSample } from './track.ts';
import { VEHICLES } from './vehicles.ts';

const f = {} as TrackSample;

export interface Course {
  /** wheel position that takes the car there while gripping */
  steer: number;
  /** the same while sliding */
  slideSteer: number;
  /** share of full grip the bend ahead asks for; above 1 it needs a slide */
  demand: number;
  /** angle between where the car is going and where it should go */
  off: number;
}

/** Pure pursuit toward lateral position `lat`, a speed-dependent distance ahead (shorter when `precise`). Shared by bots and auto-steer. */
export function pursue(c: Car, lat: number, out: Course, precise = false): Course {
  const v = speedOf(c), look = precise ? 7 + v * 0.2 : 9 + v * (c.drift !== 0 ? 0.36 : 0.3);
  track.at(c.s + look, f);
  lat = clamp(lat, -f.hw + 2, f.hw - 2);
  const tx = f.x + f.rx * lat - c.x, tz = f.z + f.rz * lat - c.z;
  const head = v > 6 && Math.abs(wrapPi(Math.atan2(c.vx, c.vz) - c.yaw)) < 1.8 ? Math.atan2(c.vx, c.vz) : c.yaw;
  const alpha = wrapPi(Math.atan2(tx, tz) - (c.drift !== 0 ? head : c.yaw));
  const right = (-2 * Math.sin(alpha) * Math.max(v, 8)) / Math.hypot(tx, tz);
  const full = Math.max(maxYawRate(c, v), 0.05), dir = c.drift || Math.sign(right) || 1;
  out.steer = clamp((right * 1.15) / full, -1, 1);
  // driftRate is linear in `into`: solve it for the turn we need
  const lo = driftRate(c, v, dir, 0), hi = driftRate(c, v, dir, 1);
  out.slideSteer = clamp((right * dir - lo) / (hi - lo), -1, 1) * dir;
  out.demand = Math.abs(right) / full;
  out.off = alpha;
  return out;
}

/**
 * What the wheel does when a manual driver lets go: hold the car parallel to the road. It never picks a
 * lane, and any steering key overrides it.
 */
export function selfCentre(c: Car) {
  const v = speedOf(c);
  if (v < 12 || c.wreck > 0 || c.air > 0 || c.spin > 0 || c.drift !== 0) return 0;
  const g = track.at(c.s + v * 0.1, f), off = wrapPi(c.yaw - g.yaw);
  if (Math.abs(off) > 1) return 0;
  return clamp((g.k * v + off * 5) / maxYawRate(c, v), -1, 1);
}

/**
 * Slow the car for a hairpin that not even a slide would hold. Every other bend is left to the driver.
 * With `tidy` (auto-steer, and nobody sliding) it slows for any bend the tyres would not hold: when the
 * game has the wheel, running wide into the wall is the game's mistake.
 */
export function cornerBrake(c: Car, tidy = false) {
  const v = speedOf(c), slow = tidy && c.drift === 0, grip = VEHICLES[c.vehicle].grip * (slow ? STEER_GRIP * 0.9 : DRIFT_GRIP * 0.95);
  if (v < (slow ? 22 : 30) || c.air > 0 || c.spin > 0 || c.wreck > 0) return 0;
  for (let d = 4; d < (v * v) / 76 + 8; d += 6) {
    const k = Math.abs(track.at(c.s + d, f).k);
    if (k > (slow ? 0.004 : 0.02) && v * v > grip / k + 76 * d) return 1;
  }
  return 0;
}

/**
 * Manual steering with a safety net: the driver's key counts in full until the car is about to run out of
 * road on that side, then it fades to straightening up. Ramming a rival into a wall still works.
 */
export function assistSteer(c: Car, steer: number, held: number) {
  if (c.drift !== 0) return steer;
  const centre = selfCentre(c);
  if (held === 0) return clamp(steer + centre, -1, 1);
  const g = track.samples[c.i], across = -speedOf(c) * Math.sin(wrapPi(Math.atan2(c.vx, c.vz) - g.yaw)) * held;
  const room = g.hw - 2.4 - c.lat * held, ease = clamp((across - Math.max(0, room) * 1.9) / 7, 0, 1);
  return speedOf(c) < 12 ? steer : clamp(steer * (1 - ease) + centre * ease, -1, 1);
}
