import { pursue, type Course } from '../shared/autopilot.ts';
import { clamp, wrapPi } from '../shared/math.ts';
import { Burn, DRIFT_GRIP, ZONE, speedOf, type Car, type Input, type World } from '../shared/physics.ts';
import { track, type Ramp, type TrackSample } from '../shared/track.ts';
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
  /** timers for the taps in progress */
  nitroTap: number; driftTap: number;
  /** seconds before it may slide again, so two slides in a row are not read as a 360 */
  driftGap: number;
  /** what the second press will be, decided when the first one lands */
  plan: 'shock' | 'perfect' | 'late' | 'none';
  /** the ramp it is making up its mind about, and the answer */
  ramp: Ramp | null; jump: boolean;
}

export function makeBrain(rand = Math.random): BotBrain {
  return { skill: 0.81 + rand() * 0.16, bias: (rand() - 0.5) * 2.4, aggression: rand(), wander: rand() * 100, nitroHold: rand() * 2, shift: 0, nitroTap: 0, driftTap: 0, driftGap: 0, plan: 'none', ramp: null, jump: false };
}

const f = {} as TrackSample;
const course: Course = { steer: 0, slideSteer: 0, demand: 0, off: 0 };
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
  let lift = 0, beside: Car | null = null, prey = false;
  for (const o of w.cars) {
    if (o === c || o.wreck > 0) continue;
    const dx = o.x - c.x, dz = o.z - c.z;
    const ahead = dx * fx + dz * fz;
    if (ahead < -4 || ahead > 26) continue;
    const dl = o.lat - c.lat;
    const closing = v - speedOf(o);
    if (ahead > 4 && Math.abs(dl) < 2.6 && closing > -2) {
      if (c.burn === Burn.Shock) { prey = true; continue; } // straight through them
      const room = track.samples[c.i].hw;
      const goRight = o.lat < 0 ? 1 : -1;
      shift += goRight * Math.min(4.2, room * 0.45);
      if (ahead < 9 && closing > 6) lift = 1;
      if (ahead < 20) prey = true;
    } else if (Math.abs(ahead) <= 4.5 && Math.abs(dl) < 3.6) {
      // Side by side: polite bots leave space, aggressive ones lean in.
      const lean = brain.aggression > 0.72 && o.ghost <= 0 ? 2.4 : -1.6;
      shift += Math.sign(dl || 1) * lean;
      if (Math.abs(dl) < 3) beside = o;
    }
  }
  brain.shift += clamp(shift - brain.shift, -5 * dt, 5 * dt);
  const look = 9 + v * 0.3;
  let lat = track.at(c.s + look, f).line + brain.shift;

  // A bottle close to the line is worth a nudge.
  for (const b of track.bottles) {
    const d = track.gap(c.s, b.s);
    if (d > 4 && d < 70 && Math.abs(b.lat - lat) < 3.4 && c.nitro < 80) { lat = b.lat; break; }
  }
  // Ramps are all or nothing: line up early or give the edge some room.
  let near: Ramp | null = null;
  for (const r of track.ramps) { const d = track.gap(c.s, r.s); if (d > -r.len && d < 95) near = r; }
  if (near && near !== brain.ramp) {
    brain.jump = v > 38 && Math.abs(c.lat - near.lat) < 9 && Math.sin(brain.wander * 53) * 0.5 + 0.5 < 0.35 + brain.aggression * 0.4;
  }
  brain.ramp = near;
  if (near) {
    if (brain.jump) lat = near.lat;
    else if (Math.abs(lat - near.lat) < near.w / 2 + 1.8) lat = near.lat - Math.sign(near.lat) * (near.w / 2 + 2);
  }

  pursue(c, lat, course, near !== null && brain.jump);
  const spec = VEHICLES[c.vehicle];
  const target = safeSpeed(c, spec.grip * DRIFT_GRIP * 0.72 * skill * skill, v);

  // Slide when the bend asks for more than the tyres have.
  const sliding = c.drift !== 0;
  const slide = c.air === 0 && c.spin === 0 && v > 26 && (sliding ? course.demand > 0.55 : course.demand > 0.98);
  out.steer = sliding ? course.slideSteer : course.steer;
  out.brake = v > target + 2.5 && c.air === 0 && c.spin === 0 ? 1 : 0;
  out.throttle = !out.brake && v < target && !lift ? 1 : 0;
  const was = out.drift;
  brain.driftGap -= dt;
  out.drift = slide && !out.brake && c.burn === Burn.Off && (was || brain.driftGap <= 0);
  if (was && !out.drift) brain.driftGap = 0.36;

  // A 360 beside a rival, now and then.
  if (brain.driftTap > 0) { brain.driftTap -= dt; out.drift = brain.driftTap > 0.16 || (brain.driftTap > 0 && brain.driftTap < 0.08); }
  else if (beside && brain.aggression > 0.55 && !slide && v > 30 && c.burn === Burn.Off && beside.ghost <= 0 && Math.sin(brain.wander * 23) > 0.99) brain.driftTap = 0.24;

  // Nitro: light it on a clear run, then upgrade it as well as this driver can.
  brain.nitroHold -= dt;
  brain.nitroTap -= dt;
  let press = false;
  if (brain.nitroTap <= 0) {
    if (c.burn === Burn.Off) {
      const clear = target > v + 22 && Math.abs(course.off) < 0.14 && !slide;
      if (clear && brain.nitroHold <= 0 && (c.nitro > 45 || (c.nitro > 25 && w.overtime))) {
        press = true;
        const r = Math.sin(brain.wander * 37) * 0.5 + 0.5;
        brain.plan = c.nitro >= 99.5 && (prey || r < 0.35) ? 'shock' : r < brain.skill * 0.75 ? 'perfect' : r < 0.85 ? 'late' : 'none';
        brain.nitroHold = 2 + brain.aggression * 2.5;
      }
    } else if (c.burn === Burn.Steady) {
      const q = c.nitro / Math.max(1, c.burn0);
      if (brain.plan === 'shock') press = c.nTap >= 5;
      else if (brain.plan === 'perfect') press = q < (ZONE[0] + ZONE[1]) / 2 + 0.05;
      else if (brain.plan === 'late') press = q < 0.86;
    }
    if (press) brain.nitroTap = 0.07;
  }
  out.nitro = press;

  // Pointing the wrong way or pinned: back out.
  const rel = wrapPi(c.yaw - track.samples[c.i].yaw);
  if (c.spin === 0 && Math.abs(rel) > 1.9 && v < 12) { out.brake = 1; out.throttle = 0; out.steer = Math.sign(rel) * -1; }
}
