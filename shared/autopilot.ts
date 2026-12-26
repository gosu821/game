import { clamp, wrapPi } from './math.ts';
import { driftRate, maxYawRate, speedOf, type Car } from './physics.ts';
import { track, type TrackSample } from './track.ts';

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
  const lo = driftRate(c, v, 0), hi = driftRate(c, v, 1);
  out.slideSteer = clamp((right * dir - lo) / (hi - lo), -1, 1) * dir;
  out.demand = Math.abs(right) / full;
  out.off = alpha;
  return out;
}
