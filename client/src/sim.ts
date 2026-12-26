import * as THREE from 'three';
import { clamp, damp, lerp, lerpAngle, wrapPi } from '../../shared/math.ts';
import { DT, WRECK_T, copyInput, stepWorld, type Car, type Input, type Sink, type World } from '../../shared/physics.ts';
import { Phase, decodeSnapshot, packFlags, unpackInput, type SeqInput, type Snapshot } from '../../shared/protocol.ts';
import { Track, track, type TrackSample } from '../../shared/track.ts';

/** What the renderer sees: smoothed pose plus cosmetic body motion. */
export interface Pose {
  car: Car;
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  yaw: number;
  /** direction of travel, which is not where the nose points in a slide or a 360 */
  head: number;
  speed: number;
  /** eased height above the road, metres */
  h: number;
  /** signed lateral slip, radians */
  slip: number;
  roll: number; pitch: number; steer: number; wheel: number;
  frame: TrackSample;
  tumble: number;
  /** last fall speed, and how far the springs are still pushed in */
  drop: number; squat: number;
  prev: { x: number; z: number; yaw: number; h: number };
  err: THREE.Vector3;
  errYaw: number;
  lastV: number;
  seen: number;
}

/**
 * Netcode. The server owns the truth; this class keeps a local copy of the world running ahead of it.
 *
 *  - Our car: inputs apply immediately and are kept until the server acknowledges them.
 *  - Every snapshot: rewind the whole world to the server state, replay unacknowledged inputs.
 *  - Everyone else: carried forward with the same physics using their last known input, so
 *    side-by-side racing and contact line up with where we see ourselves.
 *  - Corrections never pop: the difference becomes a visual offset that is lerped/slerped away.
 */
export class Sim {
  world: World = { cars: [], overtime: false };
  poses = new Map<number, Pose>();
  me = -1;
  phase = Phase.Lobby;
  clock = 0;
  snap: Snapshot | null = null;
  sink: Sink = {};
  /** mean correction size in metres, for the net graph */
  correction = 0;
  private pending: SeqInput[] = [];
  private seq = 0;
  private acc = 0;
  private outbox: SeqInput[] = [];
  private queued = 2.5;
  private tick = 0;

  car(id: number) { return this.world.cars.find((c) => c.id === id); }
  pose(id: number) { return this.poses.get(id); }

  setMe(id: number) { this.me = id; this.pending.length = 0; this.outbox.length = 0; this.seq = 0; }

  receive(buf: ArrayBuffer) {
    const s = decodeSnapshot(buf);
    if (this.snap && s.tick <= this.snap.tick && this.snap.tick - s.tick < 1e6 && s.phase === this.snap.phase) return;
    const cut = this.snap !== null && s.phase !== this.snap.phase && (s.phase === Phase.Intro || s.phase === Phase.Lobby);
    this.snap = s;
    this.phase = s.phase;
    this.clock = s.clock;
    this.queued = lerp(this.queued, s.queued, 0.12);
    this.world.overtime = s.overtime;

    const old = new Map(this.world.cars.map((c) => [c.id, { x: c.x, z: c.z, yaw: c.yaw, h: c.h }]));
    const N = track.samples.length;
    for (const c of s.cars) c.i = Math.round(c.s / track.step) % N;
    this.world.cars = s.cars;

    while (this.pending.length && this.pending[0].seq <= s.ack) this.pending.shift();
    if (this.predicting) {
      const replay = this.pending.slice(-40);
      for (const i of replay) { this.applyMine(unpackInput(i)); stepWorld(this.world, DT); }
    }

    let corr = 0;
    for (const c of s.cars) {
      const p = this.poses.get(c.id), o = old.get(c.id);
      if (!p || !o) continue;
      p.car = c;
      const dx = o.x - c.x, dz = o.z - c.z, dy = wrapPi(o.yaw - c.yaw);
      if (cut || dx * dx + dz * dz > 400) { p.err.set(0, 0, 0); p.errYaw = 0; p.prev = { x: c.x, z: c.z, yaw: c.yaw, h: c.h }; p.lastV = 0; continue; }
      p.err.x += dx; p.err.z += dz; p.err.y += o.h - c.h; p.errYaw = wrapPi(p.errYaw + dy);
      p.prev.x -= dx; p.prev.z -= dz; p.prev.yaw -= dy; p.prev.h -= o.h - c.h;
      if (c.id === this.me) corr = Math.hypot(dx, dz);
    }
    this.correction = lerp(this.correction, corr, 0.1);
  }

  private get predicting() { return this.phase === Phase.Race; }
  private get moving() { return this.phase === Phase.Race || this.phase === Phase.Finish || this.phase === Phase.Results; }

  private applyMine(i: Input) { const c = this.car(this.me); if (c) copyInput(c.input, i); }

  /** Advance local time. Returns the input packets to send. */
  update(dt: number, input: Input): SeqInput[] {
    const ts = this.snap?.timeScale ?? 1;
    // Nudge our clock so the server always holds two or three of our inputs in hand.
    const rate = 1 + clamp((2.5 - this.queued) * 0.012, -0.03, 0.03);
    this.acc = Math.min(this.acc + dt * rate, 0.25);
    this.clock = Math.max(0, this.clock - (this.phase === Phase.Lobby ? 0 : dt));
    while (this.acc >= DT) {
      this.acc -= DT;
      this.tick++;
      for (const p of this.poses.values()) { p.prev.x = p.car.x; p.prev.z = p.car.z; p.prev.yaw = p.car.yaw; p.prev.h = p.car.h; }
      if (this.me >= 0) {
        const s: SeqInput = { seq: ++this.seq, steer: Math.round(clamp(input.steer, -1, 1) * 127), flags: packFlags(input.throttle > 0.5, input.brake > 0.5, input.nitro, input.drift) };
        this.outbox.push(s);
        if (this.pending.push(s) > 180) this.pending.shift();
        if (this.predicting) this.applyMine(unpackInput(s));
      }
      if (this.moving) stepWorld(this.world, DT * ts, ts === 1 ? this.sink : undefined);
    }
    this.updatePoses(dt * ts, dt);
    if (this.outbox.length >= 2) return this.outbox.splice(0);
    return [];
  }

  private updatePoses(sdt: number, dt: number) {
    const alpha = this.moving ? this.acc / DT : 1;
    const live = new Set<number>();
    for (const c of this.world.cars) {
      live.add(c.id);
      let p = this.poses.get(c.id);
      if (!p) {
        p = { car: c, pos: new THREE.Vector3(), quat: new THREE.Quaternion(), yaw: c.yaw, head: c.yaw, h: c.h, speed: 0, slip: 0, roll: 0, pitch: 0, steer: 0, wheel: 0, frame: {} as TrackSample, tumble: 0, drop: 0, squat: 0, prev: { x: c.x, z: c.z, yaw: c.yaw, h: c.h }, err: new THREE.Vector3(), errYaw: 0, lastV: 0, seen: 0 };
        this.poses.set(c.id, p);
      }
      p.car = c;
      const k = damp(c.id === this.me ? 9 : 7, dt);
      p.err.multiplyScalar(1 - k); p.errYaw *= 1 - k;
      const x = lerp(p.prev.x, c.x, alpha) + p.err.x, z = lerp(p.prev.z, c.z, alpha) + p.err.z;
      p.yaw = lerpAngle(p.prev.yaw, c.yaw, alpha) + p.errYaw;
      const pr = track.project(x, z, c.i);
      const f = track.at(pr.s, p.frame);
      const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw);
      const vf = c.vx * fx + c.vz * fz, vl = -c.vx * fz + c.vz * fx;
      const v = Math.hypot(c.vx, c.vz);
      p.head = v > 5 && vf > -1 || c.spin > 0 ? Math.atan2(c.vx, c.vz) : p.yaw;
      p.speed = c.spin > 0 || c.air > 0 || c.drift !== 0 ? v : vf;
      p.slip = Math.abs(vf) > 4 ? Math.atan2(vl, Math.abs(vf)) : 0;

      // body attitude from accelerations
      const acc = sdt > 0 ? clamp((p.speed - p.lastV) / sdt, -45, 45) : 0;
      p.lastV = p.speed;
      const latA = c.spin > 0 ? 0 : vf * c.yr;
      p.pitch = lerp(p.pitch, clamp(-acc * 0.0013, -0.045, 0.045), damp(7, dt));
      p.roll = lerp(p.roll, clamp(latA * 0.0012, -0.05, 0.05) + c.drift * 0.055, damp(7, dt));
      p.steer = lerp(p.steer, -c.input.steer * 0.42 * (1 - clamp(vf / 110, 0, 0.7)) - clamp(p.slip, -0.5, 0.5) * -0.6, damp(12, dt));
      p.wheel += (vf * sdt) / 0.35;

      const was = p.h;
      p.h = Math.max(0, lerp(p.prev.h, c.h, alpha) + p.err.y);
      // springs squash on touchdown and settle again
      if (was > 0.05 && c.air === 0 && c.h === 0 && p.drop < -3) p.squat = clamp(-p.drop * 0.012, 0, 0.14);
      if (c.air > 0) p.drop = c.vh; else if (p.squat > 0) { p.squat *= Math.exp(-7 * sdt); p.drop = 0; } else p.drop = 0;
      let h = track.height(f, pr.lat) + p.h - p.squat;
      const ramp = c.air === 0 ? track.rampAt(c.s, c.lat) : null;
      const climb = ramp ? Math.atan(Track.rampSlope(ramp, c.s)) : c.air > 0 ? clamp(c.vh * 0.017, -0.16, 0.24) : 0;
      if (c.wreck > 0) {
        p.tumble = WRECK_T - c.wreck;
        h += Math.max(0, Math.sin(Math.min(p.tumble / 1.1, 1) * Math.PI)) * 2.4 + Math.max(0, Math.sin(clamp((p.tumble - 1.1) / 0.5, 0, 1) * Math.PI)) * 0.5;
      } else p.tumble = 0;
      p.pos.set(x, h, z);

      // banking and slope: basis from the road surface
      const rel = wrapPi(p.yaw - f.yaw);
      const slopeP = -Math.atan(f.slope) * Math.cos(rel) - f.bank * Math.sin(rel);
      const bankR = f.bank * Math.cos(rel) - Math.atan(f.slope) * Math.sin(rel);
      const u = c.air > 0 ? clamp((c.air + alpha * DT) / c.airT, 0, 1) : 0;
      const spin = p.tumble > 0 ? Math.min(p.tumble / 1.4, 1) * Math.PI * 4 * (c.id % 2 ? 1 : -1) : c.roll * Math.PI * 2 * u * u * (3 - 2 * u);
      _e.set(slopeP + p.pitch - climb, p.yaw, bankR + p.roll + spin, 'YXZ');
      _q.setFromEuler(_e);
      if (p.seen++ === 0) p.quat.copy(_q); else p.quat.slerp(_q, damp(c.roll !== 0 || c.spin > 0 ? 60 : 30, dt));
      if (spin !== 0) { _v.set(0, 0.6, 0).applyQuaternion(p.quat); p.pos.y += 0.6 - _v.y; }
    }
    for (const id of this.poses.keys()) if (!live.has(id)) this.poses.delete(id);
  }

  ranking() { return [...this.world.cars].sort((a, b) => b.dist - a.dist); }
}

const _e = new THREE.Euler();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
