import * as THREE from 'three';
import { clamp, damp, lerp, lerpAngle, smooth } from '../../shared/math.ts';
import { track } from '../../shared/track.ts';
import type { Pose } from './sim.ts';

export type View = 'chase' | 'far' | 'hood';
/** lens and dolly push per nitro grade: off, steady, perfect, double, shockwave */
const BURN_PUSH = [0, 0.42, 0.72, 0.56, 1];
const _o = new THREE.Vector3();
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
  private swing = 0;
  private lift = 0;
  private push = 0;
  private kick = 0;
  private low = 0;
  private t = 0;
  private orbit = 0;
  private fresh = true;
  readonly velocity = this.vel;

  constructor(readonly cam: THREE.PerspectiveCamera) {}

  cut() { this.fresh = true; }
  shake(a: number) { this.trauma = Math.min(1, this.trauma + a); }
  fovKick(a: number) { this.kick = Math.max(this.kick, a); }
  cycle() { this.view = this.view === 'chase' ? 'far' : this.view === 'far' ? 'hood' : 'chase'; this.fresh = true; }

  /**
   * Arcade chase. The camera follows where the car is going, not where it points, so a slide shows its
   * flank and a 360 or barrel roll plays out in frame. Speed and nitro widen the lens while the camera
   * closes in, which stretches the road without shrinking the car.
   */
  chase(p: Pose, dt: number, back: boolean) {
    const c = p.car, v = clamp(Math.abs(p.speed) / 95, 0, 1.2), airborne = c.air > 0;
    const heading = p.head + (c.drift !== 0 ? clamp(p.slip, -0.7, 0.7) * 0.22 : 0);
    if (this.fresh) { this.yaw = heading; this.swing = 0; this.lift = 0; this.push = 0; }
    this.yaw = lerpAngle(this.yaw, heading, damp(c.wreck > 0 ? 0.8 : c.drift !== 0 ? 5.5 : 8, dt));
    // the camera slides to the outside of a drift and the horizon leans into it
    this.swing = lerp(this.swing, c.drift * clamp(Math.abs(p.slip) / 0.5, 0, 1), damp(4, dt));
    // and drops toward the road, so the sliding car fills the frame against the lights
    this.low = lerp(this.low, c.drift !== 0 && !airborne ? 1 : 0, damp(3.5, dt));
    this.lift = lerp(this.lift, airborne ? 1 : 0, damp(airborne ? 6 : 3.5, dt));
    this.push = lerp(this.push, BURN_PUSH[c.burn], damp(c.burn !== 0 ? 9 : 2.6, dt));
    const yaw = back ? this.yaw + Math.PI : this.yaw;
    const fx = Math.sin(yaw), fz = Math.cos(yaw), rx = -fz, rz = fx;
    const hood = this.view === 'hood' && c.wreck <= 0;
    const lens = c.wreck > 0 ? 54 : 62 + v * v * 17 + this.push * 24 + this.lift * 4 + (hood ? 8 : 0);
    if (hood) {
      const o = _o.set(0, 1.0, back ? -1.2 : 0.75).applyQuaternion(p.quat);
      this.pos.copy(p.pos).add(o);
      const y = p.yaw + (back ? Math.PI : 0);
      this.look.set(this.pos.x + Math.sin(y) * 20, this.pos.y - 0.6 + p.frame.slope * 20 * (back ? -1 : 1), this.pos.z + Math.cos(y) * 20);
    } else {
      const far = this.view === 'far' ? 1.5 : 1;
      // dolly in as the lens opens; what is left of the pull-back is the sense of being outrun
      const zoom = lerp(1, Math.tan((62 * Math.PI) / 360) / Math.tan((this.fov * Math.PI) / 360), 0.72);
      const dist = ((5.7 + v * 0.9 + this.push * 1.5) * zoom + this.lift * 1.5 + (c.wreck > 0 ? 2.2 : 0)) * far;
      const h = ((1.62 - v * 0.3) * (far > 1 ? 1.5 : 1) - this.low * 0.42 + this.lift * 0.25 + (c.wreck > 0 ? 0.9 : 0));
      const out = -this.swing * 1.25;
      this.pos.x = p.pos.x - fx * dist + rx * out; this.pos.z = p.pos.z - fz * dist + rz * out;
      const wantY = p.pos.y + h - p.frame.slope * dist * (back ? -1 : 1) * 0.6;
      // rigid along the road (no rubber-banding at 400 km/h), soft in height so jumps read
      this.pos.y = this.fresh ? wantY : lerp(this.pos.y, wantY, damp(airborne ? 7 : 11, dt));
      this.keepInside(c.i);
      const ahead = 8 - this.lift * 3;
      this.look.set(p.pos.x + fx * ahead + rx * this.swing * 1.3, p.pos.y + 0.98 - v * 0.08 - this.low * 0.06 + p.frame.slope * 6, p.pos.z + fz * ahead + rz * this.swing * 1.3);
    }
    const turn = hood || c.spin > 0 ? 0 : 0.02 * clamp(c.yr, -1.4, 1.4) * -v;
    this.finish(lens, dt, v * v * 0.022 + this.push * 0.05, turn + this.swing * 0.045);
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
    const d = slow ? lerp(7.6, 5.4, smooth(0, 1, t)) : 8.6;
    this.pos.set(p.pos.x + Math.sin(a) * d, p.pos.y + (slow ? lerp(1.9, 0.62, smooth(0, 1, t)) : 2.1), p.pos.z + Math.cos(a) * d);
    this.keepInside(p.car.i);
    this.look.set(p.pos.x, p.pos.y + 0.55, p.pos.z);
    this.finish(slow ? lerp(48, 37, t) : 44, dt, 0, slow ? 0.05 : 0);
  }
  heroStart() { this.orbit = 0; }

  private finish(fov: number, dt: number, rumble: number, roll: number) {
    this.t += dt;
    this.kick *= Math.exp(-3.2 * dt);
    this.fov = this.fresh ? fov : lerp(this.fov, fov + this.kick, damp(6, dt));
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
