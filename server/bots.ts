import { clamp, wrapPi } from '../shared/math.ts';
import { maxYawRate, speedOf, type Car, type Input, type World } from '../shared/physics.ts';
import { track, type TrackSample } from '../shared/track.ts';
import { VEHICLES } from '../shared/vehicles.ts';

export interface BotBrain {
  /** 0..1: how much of the grip and power it uses */
  skill: number;
  /** personal lateral bias so the pack spreads out */
  bias: number;
  aggression: number;
  wander: number;
  nitroHold: number;
  shift: number;
}

export function makeBrain(rand = Math.random): BotBrain {
  return { skill: 0.81 + rand() * 0.16, bias: (rand() - 0.5) * 2.4, aggression: rand(), wander: rand() * 100, nitroHold: rand() * 2, shift: 0 };
}

const f = {} as TrackSample;
const BRAKE = 33;

/** Fastest speed now that still makes every corner within braking distance. */
function safeSpeed(c: Car, grip: number, v: number) {
  let best = 200;
  const reach = (v * v) / (2 * BRAKE) + 14;
  for (let d = 0; d < reach; d += 6) {
    track.at(c.s + d, f);
    const vc = Math.sqrt(grip / Math.max(Math.abs(f.lineK), 0.0012));
    best = Math.min(best, Math.sqrt(vc * vc + 2 * BRAKE * d));
  }
  return best;
}

export function drive(c: Car, w: World, brain: BotBrain, dt: number, out: Input, humanBestDist = c.dist) {
  const v = speedOf(c);
  // Gentle elastic: bots far ahead of the best human ease off, bots far behind try harder.
  const gap = c.dist - humanBestDist;
  const skill = clamp(brain.skill - clamp((gap - 60) / 500, 0, 0.12) + clamp((-gap - 120) / 900, 0, 0.06), 0.72, 1.02);

  // Pick a lateral offset: racing line + personality + traffic.
  let shift = brain.bias;
  brain.wander += dt * 0.4;
  shift += Math.sin(brain.wander) * 0.8;
  const fx = Math.sin(c.yaw), fz = Math.cos(c.yaw);
  let lift = 0;
  for (const o of w.cars) {
    if (o === c || o.wreck > 0) continue;
    const dx = o.x - c.x, dz = o.z - c.z;
    const ahead = dx * fx + dz * fz;
    if (ahead < -4 || ahead > 26) continue;
    const dl = o.lat - c.lat;
    const closing = v - speedOf(o);
    if (ahead > 4 && Math.abs(dl) < 2.6 && closing > -2) {
      const room = track.samples[c.i].hw;
      const goRight = o.lat < 0 ? 1 : -1;
      shift += goRight * Math.min(4.2, room * 0.45);
      if (ahead < 9 && closing > 6) lift = 1;
    } else if (Math.abs(ahead) <= 4.5 && Math.abs(dl) < 3.6) {
      // Side by side: polite bots leave space, aggressive ones lean in.
      const lean = brain.aggression > 0.72 && o.ghost <= 0 ? 2.4 : -1.6;
      shift += Math.sign(dl || 1) * lean;
    }
  }
  brain.shift += clamp(shift - brain.shift, -5 * dt, 5 * dt);

  const look = 9 + v * 0.3;
  track.at(c.s + look, f);
  const lat = clamp(f.line + brain.shift, -f.hw + 2, f.hw - 2);
  const tx = f.x + f.rx * lat - c.x, tz = f.z + f.rz * lat - c.z;
  const alpha = wrapPi(Math.atan2(tx, tz) - c.yaw);
  const yr = (2 * Math.sin(alpha) * Math.max(v, 8)) / Math.hypot(tx, tz);
  out.steer = clamp((-yr * 1.15) / Math.max(maxYawRate(c, v, false), 0.05), -1, 1);

  const spec = VEHICLES[c.vehicle];
  const target = safeSpeed(c, spec.grip * 0.98 * skill * skill, v);
  const cap = spec.top * (0.9 + skill * 0.12) * 1.2;
  out.brake = v > target + 2.5 ? 1 : 0;
  out.throttle = !out.brake && v < Math.min(target, cap) && !lift ? 1 : 0;
  out.drift = false;

  brain.nitroHold -= dt;
  if (c.burning) out.nitro = c.nitro > 4 && target > v + 4;
  else if (brain.nitroHold <= 0 && c.nitro > 55 && target > v + 25 && Math.abs(alpha) < 0.12) out.nitro = true;
  else out.nitro = false;
  if (out.nitro) brain.nitroHold = 2 + brain.aggression * 2;

  // Pointing the wrong way or pinned: back out.
  const rel = wrapPi(c.yaw - track.samples[c.i].yaw);
  if (Math.abs(rel) > 1.9 && v < 12) { out.brake = 1; out.throttle = 0; out.steer = Math.sign(rel) * -1; }
}
