import * as THREE from 'three';
import { clamp, damp, lerp, lerpAngle, smooth } from '../../shared/math.ts';
import { track } from '../../shared/track.ts';
import type { Pose } from './sim.ts';

export type View = 'chase' | 'far' | 'hood';
const noise = (t: number, s: number) => Math.sin(t * 13.7 + s) * 0.5 + Math.sin(t * 27.1 + s * 2.3) * 0.3 + Math.sin(t * 41.9 + s * 4.1) * 0.2;

export class CameraRig {
  view: View = 'chase';
  /** 0..1, decays; shake is trauma squared so small knocks stay subtle */
  trauma = 0;
  private yaw = 0;
  private pos = new THREE.Vector3();
  private look = new THREE.Vector3();
  private vel = new THREE.Vector3();
  private last = new THREE.Vector3();
  private fov = 62;
  private kick = 0;
  private t = 0;
  private orbit = 0;
  private fresh = true;
  readonly velocity = this.vel;

  constructor(readonly cam: THREE.PerspectiveCamera) {}

  cut() { this.fresh = true; }
  shake(a: number) { this.trauma = Math.min(1, this.trauma + a); }
  fovKick(a: number) { this.kick = Math.max(this.kick, a); }
  cycle() { this.view = this.view === 'chase' ? 'far' : this.view === 'far' ? 'hood' : 'chase'; this.fresh = true; }

  chase(p: Pose, dt: number, back: boolean) {
    const v = clamp(p.speed / 95, 0, 1.1);
    const heading = p.yaw - clamp(p.slip, -0.6, 0.6) * 0.45;
    if (this.fresh) this.yaw = heading;
    this.yaw = lerpAngle(this.yaw, heading, damp(p.car.wreck > 0 ? 1.2 : 7.5, dt));
    const yaw = back ? this.yaw + Math.PI : this.yaw;
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    if (this.view === 'hood' && p.car.wreck <= 0) {
      const o = new THREE.Vector3(0, 1.0, back ? -1.2 : 0.75).applyQuaternion(p.quat);
      this.pos.copy(p.pos).add(o);
      this.look.set(this.pos.x + Math.sin(p.yaw + (back ? Math.PI : 0)) * 20, this.pos.y - 0.6 + p.frame.slope * 20 * (back ? -1 : 1), this.pos.z + Math.cos(p.yaw + (back ? Math.PI : 0)) * 20);
    } else {
      const far = this.view === 'far' ? 1.55 : 1;
      const dist = (5.3 + v * 1.0 + (p.car.burning ? 0.55 : 0)) * far, h = (1.72 - v * 0.2) * (far > 1 ? 1.5 : 1);
      const want = new THREE.Vector3(p.pos.x - fx * dist, p.pos.y + h - p.frame.slope * dist * (back ? -1 : 1) * 0.6, p.pos.z - fz * dist);
      // the horizontal follow is rigid along the track (no rubber-banding at 300 km/h); height is soft
      this.pos.x = want.x; this.pos.z = want.z;
      this.pos.y = this.fresh ? want.y : lerp(this.pos.y, want.y, damp(9, dt));
      this.keepInside(p.car.i);
      this.look.set(p.pos.x + fx * 7, p.pos.y + 0.95 + p.frame.slope * 6, p.pos.z + fz * 7);
    }
    const target = 60 + v * v * 17 + (p.car.burning ? 9 : 0) + (p.car.boost > 0 ? 6 : 0) + (this.view === 'hood' ? 10 : 0);
    this.finish(target, dt, v * 0.02 + (p.car.burning ? 0.035 : 0), 0.018 * clamp(p.car.yr, -1.4, 1.4) * -v);
  }

  /** Keep the lens out of the barriers and the tunnel lining. */
  private keepInside(hint: number) {
    const pr = track.project(this.pos.x, this.pos.z, hint), f = track.at(pr.s);
    const lim = f.hw - 0.35;
    if (Math.abs(pr.lat) > lim) { const d = (Math.abs(pr.lat) - lim) * Math.sign(pr.lat); this.pos.x -= f.rx * d; this.pos.z -= f.rz * d; }
    this.pos.y = Math.max(this.pos.y, track.height(f, clamp(pr.lat, -lim, lim)) + 0.55);
  }

  /** Slow turntable around the garage car. */
  showcase(at: THREE.Vector3, yaw: number, dt: number, portrait: boolean) {
    this.orbit += dt * 0.11;
    const a = yaw + 0.62 + Math.sin(this.orbit) * 0.75, d = portrait ? 8.4 : 7.6;
    this.pos.set(at.x + Math.sin(a) * d, at.y + 1.05 + Math.sin(this.orbit * 0.7) * 0.28, at.z + Math.cos(a) * d);
    this.look.set(at.x, at.y + (portrait ? -0.4 : 0.42), at.z);
    this.finish(portrait ? 46 : 38, dt, 0, 0);
  }

  /** In-engine intro: crane over the harbour, low dolly along the grid, settle behind our car. t runs 0..1. */
  intro(t: number, mine: Pose | undefined, dt: number) {
    const P = (s: number, lat: number, h: number) => new THREE.Vector3(...track.point(s, lat, h));
    const S = track.startS;
    if (t < 0.4) {
      const k = smooth(0, 0.4, t);
      this.pos.copy(P(S + 118 - k * 62, 7 - k * 5, 34 - k * 27));
      this.look.copy(P(S - 6 - k * 14, 0, 2.5));
      this.finish(40, dt, 0, 0);
    } else if (t < 0.74) {
      const k = (t - 0.4) / 0.34;
      this.pos.copy(P(S - 2 - k * 52, 0.35, 0.55 + k * 0.35));
      this.look.copy(P(S - 26 - k * 60, -1.8 + k * 3, 0.85));
      this.finish(30, dt, 0.012, 0.03);
    } else if (mine) {
      const k = smooth(0.74, 1, t);
      const fx = Math.sin(mine.yaw), fz = Math.cos(mine.yaw), a = mine.yaw + Math.PI + (1 - k) * 2.2, d = 5.3;
      this.pos.set(mine.pos.x + Math.sin(a) * d, mine.pos.y + 0.7 + k * 1.02, mine.pos.z + Math.cos(a) * d);
      this.look.set(mine.pos.x + fx * 7 * k, mine.pos.y + 0.6 + k * 0.35, mine.pos.z + fz * 7 * k);
      this.yaw = mine.yaw;
      this.finish(lerp(40, 60, k), dt, 0, 0);
    }
  }

  /** Bullet-time sweep round the winner; also used, slower, behind the results. */
  hero(p: Pose, dt: number, t: number, slow: boolean) {
    this.orbit += dt * (slow ? 0.34 : 0.16);
    const a = p.yaw + 0.5 + this.orbit * 1.0;
    const d = slow ? lerp(7.4, 4.3, smooth(0, 1, t)) : 8.6;
    this.pos.set(p.pos.x + Math.sin(a) * d, p.pos.y + (slow ? lerp(1.9, 0.62, smooth(0, 1, t)) : 2.1), p.pos.z + Math.cos(a) * d);
    this.keepInside(p.car.i);
    this.look.set(p.pos.x, p.pos.y + 0.55, p.pos.z);
    this.finish(slow ? lerp(48, 34, t) : 44, dt, 0, slow ? 0.05 : 0);
  }
  heroStart() { this.orbit = 0; }

  private finish(fov: number, dt: number, rumble: number, roll: number) {
    this.t += dt;
    this.kick *= Math.exp(-3.2 * dt);
    this.fov = this.fresh ? fov : lerp(this.fov, fov + this.kick, damp(5, dt));
    this.trauma = Math.max(0, this.trauma - dt * 1.35);
    const q = this.trauma * this.trauma + rumble, c = this.cam;
    c.position.copy(this.pos);
    c.position.x += noise(this.t, 1) * q * 0.42; c.position.y += noise(this.t, 2) * q * 0.32;
    c.up.set(0, 1, 0);
    c.lookAt(this.look);
    c.rotateZ(noise(this.t, 3) * q * 0.1 + roll);
    c.rotateX(noise(this.t, 5) * q * 0.03);
    if (Math.abs(c.fov - this.fov) > 0.01) { c.fov = this.fov; c.updateProjectionMatrix(); }
    c.updateMatrixWorld();
    if (dt > 0 && !this.fresh) this.vel.copy(this.pos).sub(this.last).divideScalar(dt); else this.vel.set(0, 0, 0);
    if (this.vel.lengthSq() > 200 * 200) this.vel.set(0, 0, 0);
    this.last.copy(this.pos);
    this.fresh = false;
  }
}
