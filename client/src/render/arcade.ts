import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { Burn } from '../../../shared/physics.ts';
import { Track, track, type Bottle } from '../../../shared/track.ts';
import { FOG_GLSL, shared } from './lighting.ts';

const OUT = '#include <tonemapping_fragment>\n#include <colorspace_fragment>';

/** One colour per nitro grade, used by flames, light on the road, the HUD and the shockwave. Linear HDR. */
export const BURN_TINT: Record<Burn, THREE.Color> = {
  [Burn.Off]: new THREE.Color(0, 0, 0), [Burn.Steady]: new THREE.Color(1.0, 0.62, 0.12), [Burn.Perfect]: new THREE.Color(0.12, 0.55, 1.0),
  [Burn.Double]: new THREE.Color(1.0, 0.26, 0.05), [Burn.Shock]: new THREE.Color(0.72, 0.16, 1.0),
};
const JUMP = new THREE.Color(1.0, 0.5, 0.08), ROLL = new THREE.Color(0.95, 0.12, 0.62), BOTTLE = new THREE.Color(0.1, 0.55, 1.0), FULL = new THREE.Color(0.75, 0.2, 1.0);

const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _e = new THREE.Euler(), _p = new THREE.Vector3(), _s = new THREE.Vector3(), _z = new THREE.Vector3(), _x = new THREE.Vector3(), _y = new THREE.Vector3();

/** Launch ramps: the drawn surface is the one the physics uses. */
export function buildRamps() {
  const group = new THREE.Group();
  const N = 12;
  for (const r of track.ramps) {
    const pos: number[] = [], uv: number[] = [], idx: number[] = [];
    const P = (u: number, lat: number, top: boolean) => track.point(r.s + u * r.len, lat, top ? Track.rampHeight(r, r.s + u * r.len) + 0.03 : -0.05);
    const quad = (a: number[], b: number[], c: number[], d: number[], ua: number[]) => { const k = pos.length / 3; pos.push(...a, ...b, ...c, ...d); uv.push(...ua); idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); };
    const L = r.lat - r.w / 2, R = r.lat + r.w / 2;
    for (let i = 0; i < N; i++) {
      const a = i / N, b = (i + 1) / N;
      quad(P(a, L, true), P(a, R, true), P(b, L, true), P(b, R, true), [-1, a, 1, a, -1, b, 1, b]);
      quad(P(a, L, false), P(a, L, true), P(b, L, false), P(b, L, true), [3, a, 2, a, 3, b, 2, b]);
      quad(P(a, R, true), P(a, R, false), P(b, R, true), P(b, R, false), [2, a, 3, a, 2, b, 3, b]);
    }
    quad(P(1, L, true), P(1, R, true), P(1, L, false), P(1, R, false), [2, 1, 2, 1, 3, 1, 3, 1]);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex(idx);
    const m = new THREE.Mesh(g, new THREE.ShaderMaterial({
      side: THREE.DoubleSide, uniforms: { uTime: shared.uTime, uC: { value: r.roll ? ROLL : JUMP }, uRoll: { value: r.roll } },
      vertexShader: 'varying vec2 vU; varying vec3 vW; void main() { vU = uv; vW = position; gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0); }',
      fragmentShader: `varying vec2 vU; varying vec3 vW; uniform float uTime, uRoll; uniform vec3 uC; ${FOG_GLSL}
        void main() {
          vec3 c;
          if (abs(vU.x) > 1.5) { // flanks: dark steel with a lit upper edge
            float e = 3.0 - abs(vU.x);
            c = vec3(0.03, 0.032, 0.04) * (0.5 + step(0.5, fract(vU.y * 9.0)) * 0.7) + uC * 5.0 * smoothstep(0.86, 0.97, e);
          } else {
            float x = vU.x, w = fwidth(x) + 0.004;
            // chevrons run up the ramp; on a barrel ramp they lean the way the car will roll
            float ch = fract(vU.y * 4.0 - (1.0 - abs(x)) * 0.55 + uRoll * x * 0.5 - uTime * 1.6);
            float a = smoothstep(0.0, 0.1, ch) * smoothstep(0.52, 0.42, ch) * smoothstep(0.86, 0.8, abs(x));
            float rim = smoothstep(0.9 - w, 0.9 + w, abs(x));
            c = vec3(0.022, 0.024, 0.03) + uC * (a * mix(1.2, 3.2, vU.y) + rim * 6.0 + smoothstep(0.93, 0.97, vU.y) * 7.0);
          }
          vec4 fg = fogAt(vW);
          gl_FragColor = vec4(mix(c, fg.rgb, fg.a), 1.0);
          ${OUT}
        }`,
    }));
    group.add(m);
  }
  return group;
}

/** Nitro bottles over the road. One we just took vanishes until we have left it behind. */
export class Bottles {
  readonly group = new THREE.Group();
  private sets: { list: Bottle[]; body: THREE.InstancedMesh; ring: THREE.InstancedMesh; tint: THREE.Color }[] = [];
  private taken = new Map<Bottle, number>();
  constructor() {
    const body = mergeGeometries([
      new THREE.CylinderGeometry(0.3, 0.3, 0.86, 20), new THREE.SphereGeometry(0.3, 20, 8, 0, Math.PI * 2, 0, Math.PI / 2).translate(0, 0.43, 0),
      new THREE.CylinderGeometry(0.1, 0.12, 0.2, 12).translate(0, 0.8, 0), new THREE.BoxGeometry(0.34, 0.07, 0.1).translate(0, 0.92, 0),
    ])!;
    const ring = new THREE.TorusGeometry(0.74, 0.035, 6, 36);
    for (const full of [false, true]) {
      const list = track.bottles.filter((b) => b.full === full), tint = full ? FULL : BOTTLE;
      const mat = new THREE.ShaderMaterial({
        uniforms: { uC: { value: tint }, uTime: shared.uTime },
        vertexShader: 'varying vec3 vL, vN, vW; void main() { vL = position; vec4 w = instanceMatrix * vec4(position, 1.0); vW = w.xyz; vN = normalize(mat3(instanceMatrix) * normal); gl_Position = projectionMatrix * viewMatrix * w; }',
        fragmentShader: `varying vec3 vL, vN, vW; uniform vec3 uC; uniform float uTime; ${FOG_GLSL}
          void main() {
            vec3 V = normalize(cameraPosition - vW), N = normalize(vN);
            float f = pow(1.0 - max(dot(N, V), 0.0), 2.0), l = max(dot(N, normalize(vec3(0.3, 0.8, 0.2))), 0.0);
            float cap = step(0.66, vL.y), band = smoothstep(0.05, 0.03, abs(abs(vL.y) - 0.25));
            vec3 c = mix(uC * (0.55 + l * 1.1), vec3(0.5) * (0.25 + l), cap) + uC * f * 5.0 + mix(uC, vec3(1.0), 0.6) * band * 3.5 * (1.0 - cap);
            vec4 fg = fogAt(vW); gl_FragColor = vec4(mix(c, fg.rgb, fg.a), 1.0);
            ${OUT}
          }`,
      });
      const b = new THREE.InstancedMesh(body, mat, list.length), r = new THREE.InstancedMesh(ring, new THREE.MeshBasicMaterial({ color: tint.clone().multiplyScalar(5) }), list.length);
      for (const x of [b, r]) { x.frustumCulled = false; this.group.add(x); }
      this.sets.push({ list, body: b, ring: r, tint });
    }
  }
  take(b: Bottle) { this.taken.set(b, 1.2); }
  /** Spin and bob the nearby ones; `glow` receives a halo for each. */
  update(dt: number, cam: THREE.Vector3, glow: (x: number, y: number, z: number, size: number, r: number, g: number, b: number) => void) {
    const t = shared.uTime.value;
    for (const [b, left] of this.taken) { if (left > 0) this.taken.set(b, left - dt); else if (_p.set(...track.point(b.s, b.lat)).distanceTo(cam) > 90) this.taken.delete(b); }
    for (const set of this.sets) {
      let n = 0;
      set.list.forEach((b, i) => {
        if (this.taken.has(b)) return;
        _p.set(...track.point(b.s, b.lat, 1.25 + Math.sin(t * 2.2 + i) * 0.12));
        const d = _p.distanceTo(cam);
        if (d > 320) return;
        const big = b.full ? 1.3 : 1.05;
        _m.compose(_p, _q.setFromEuler(_e.set(0.28, t * 2.4 + i, 0.18)), _s.setScalar(big));
        set.body.setMatrixAt(n, _m);
        _m.compose(_p, _q.setFromEuler(_e.set(0, t * -1.3 + i, 0)), _s.setScalar(big * (1 + Math.sin(t * 4 + i) * 0.05)));
        set.ring.setMatrixAt(n++, _m);
        const k = 0.5 * Math.exp(-d * 0.004);
        glow(_p.x, _p.y, _p.z, 3.4 * big + d * 0.01, set.tint.r * k, set.tint.g * k, set.tint.b * k);
      });
      for (const x of [set.body, set.ring]) { x.count = n; x.instanceMatrix.needsUpdate = true; }
    }
  }
}

/** Nitro flames and tail-light streaks: tapered additive cones pointing backwards. */
export class Jets {
  readonly mesh: THREE.InstancedMesh;
  private tint: THREE.InstancedBufferAttribute;
  private n = 0;
  constructor(max: number) {
    const g = new THREE.ConeGeometry(1, 1, 10, 6, true).translate(0, 0.5, 0).rotateX(-Math.PI / 2); // base at 0, tip at -z
    this.tint = new THREE.InstancedBufferAttribute(new Float32Array(max * 4), 4);
    this.tint.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aTint', this.tint);
    this.mesh = new THREE.InstancedMesh(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, uniforms: { uTime: shared.uTime },
      vertexShader: `attribute vec4 aTint; varying vec4 vC; varying float vK, vF; uniform float uTime;
        void main() { vC = aTint; vK = -position.z; vec3 p = position;
          p.xy *= 1.0 + aTint.w * 0.35 * sin(uTime * 61.0 + vK * 9.0 + aTint.w * 40.0) * vK;
          vec4 w = instanceMatrix * vec4(p, 1.0); vec3 n = normalize(mat3(instanceMatrix) * vec3(normal.xy, 0.0)); vF = abs(dot(n, normalize(cameraPosition - w.xyz)));
          gl_Position = projectionMatrix * viewMatrix * w; }`,
      fragmentShader: `varying vec4 vC; varying float vK, vF; uniform float uTime;
        void main() { float a = pow(1.0 - vK, 1.6) * smoothstep(0.0, 0.03, vK + 0.02) * (0.35 + 0.65 * vF * vF);
          // shock diamonds in a flame, none in a streak
          float d = 1.0 + vC.w * 0.7 * sin(vK * 26.0 - uTime * 40.0) * (1.0 - vK);
          vec3 core = mix(vC.rgb, vec3(max(vC.r, max(vC.g, vC.b))), vC.w * pow(vF, 4.0) * (1.0 - vK) * 0.85);
          gl_FragColor = vec4(core * a * d, 1.0);
          ${OUT}
        }`,
    }), max);
    this.mesh.frustumCulled = false; this.mesh.renderOrder = 9; this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  }
  begin() { this.n = 0; }
  /** `rot` is the car's attitude; `flame` 1 flickers and has a white core, 0 is a plain streak. */
  add(p: THREE.Vector3, rot: THREE.Quaternion, radius: number, length: number, c: THREE.Color, power: number, flame: number) {
    if (this.n >= this.mesh.instanceMatrix.count) return;
    this.mesh.setMatrixAt(this.n, _m.compose(p, rot, _s.set(radius, radius, length)));
    this.tint.setXYZW(this.n++, c.r * power, c.g * power, c.b * power, flame);
  }
  end() { this.mesh.count = this.n; this.mesh.instanceMatrix.needsUpdate = true; this.tint.needsUpdate = true; }
}

/** Shockwave: a shell around the car while it burns, and a ring that races out when it fires. */
export class Shocks {
  readonly group = new THREE.Group();
  private shells: THREE.InstancedMesh;
  private rings: THREE.Mesh;
  private born: THREE.InstancedBufferAttribute;
  private where: THREE.InstancedBufferAttribute;
  private tint: THREE.InstancedBufferAttribute;
  private head = 0;
  private n = 0;
  constructor() {
    this.shells = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 28, 16), new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, uniforms: { uTime: shared.uTime, uC: { value: BURN_TINT[Burn.Shock] } },
      vertexShader: 'varying vec3 vN, vW; varying float vZ; void main() { vec4 w = instanceMatrix * vec4(position, 1.0); vW = w.xyz; vZ = position.z; vN = normalize(mat3(instanceMatrix) * normal); gl_Position = projectionMatrix * viewMatrix * w; }',
      fragmentShader: `varying vec3 vN, vW; varying float vZ; uniform float uTime; uniform vec3 uC;
        void main() { float f = pow(1.0 - abs(dot(normalize(vN), normalize(cameraPosition - vW))), 3.0);
          float s = 0.55 + 0.45 * sin(vZ * 17.0 + uTime * 38.0);
          gl_FragColor = vec4(uC * f * s * 1.5 * smoothstep(-1.0, 0.7, vZ), 1.0);
          ${OUT}
        }`,
    }), 16);
    this.shells.frustumCulled = false; this.shells.renderOrder = 9; this.shells.count = 0;
    const g = new THREE.InstancedBufferGeometry(), base = new THREE.RingGeometry(0.55, 1, 56, 1).rotateX(-Math.PI / 2);
    g.index = base.index; g.setAttribute('position', base.getAttribute('position'));
    this.born = new THREE.InstancedBufferAttribute(new Float32Array(8).fill(-99), 1);
    this.where = new THREE.InstancedBufferAttribute(new Float32Array(24), 3);
    this.tint = new THREE.InstancedBufferAttribute(new Float32Array(24), 3);
    g.setAttribute('aT', this.born); g.setAttribute('aW', this.where); g.setAttribute('aC', this.tint); g.instanceCount = 8;
    this.rings = new THREE.Mesh(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, uniforms: { uTime: shared.uTime },
      vertexShader: 'attribute float aT; attribute vec3 aW, aC; uniform float uTime; varying float vK, vR; varying vec3 vC; void main() { vK = (uTime - aT) / 0.55; vR = length(position.xz); vC = aC; if (vK > 1.0 || vK < 0.0) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; } float r = 1.0 + 17.0 * (1.0 - pow(1.0 - vK, 2.5)); gl_Position = projectionMatrix * viewMatrix * vec4(aW + vec3(position.x * r, 0.35, position.z * r), 1.0); }',
      fragmentShader: `varying float vK, vR; varying vec3 vC; void main() { float a = smoothstep(0.55, 0.97, vR) * smoothstep(1.0, 0.98, vR) * (1.0 - vK) * (1.0 - vK); gl_FragColor = vec4(vC * a * 5.0, 1.0);
        ${OUT}
      }`,
    }));
    this.rings.frustumCulled = false; this.rings.renderOrder = 9;
    this.group.add(this.shells, this.rings);
  }
  ring(x: number, y: number, z: number, c: THREE.Color) {
    const i = this.head; this.head = (i + 1) % 8;
    this.born.setX(i, shared.uTime.value); this.where.setXYZ(i, x, y, z); this.tint.setXYZ(i, c.r, c.g, c.b);
    this.born.needsUpdate = this.where.needsUpdate = this.tint.needsUpdate = true;
  }
  begin() { this.n = 0; }
  shell(p: THREE.Vector3, q: THREE.Quaternion) { if (this.n < 16) this.shells.setMatrixAt(this.n++, _m.compose(_p.set(p.x, p.y + 0.6, p.z), q, _s.set(1.75, 1.15, 3.5))); }
  end() { this.shells.count = this.n; this.shells.instanceMatrix.needsUpdate = true; }
}

/** Rubber laid down in slides and landings. A fixed pool: the oldest mark is replaced first. */
export class Skids {
  readonly mesh: THREE.InstancedMesh;
  private head = 0;
  private last = new Map<number, THREE.Vector3>();
  constructor(private max = 1000) {
    this.mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.27, 1).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0x050505, transparent: true, opacity: 0.5, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 }), max);
    this.mesh.count = 0; this.mesh.frustumCulled = false; this.mesh.renderOrder = 1;
  }
  /** Extend the mark of one wheel to `p`; pass null when it is not marking. */
  mark(key: number, p: THREE.Vector3 | null) {
    const a = this.last.get(key);
    if (!p) { if (a) this.last.delete(key); return; }
    if (!a) { this.last.set(key, p.clone()); return; }
    const len = a.distanceTo(p);
    if (len < 0.9) return;
    if (len < 14) {
      _z.subVectors(p, a).normalize(); _x.set(_z.z, 0, -_z.x).normalize(); _y.crossVectors(_z, _x);
      _m.makeBasis(_x, _y, _z).scale(_s.set(1, 1, len)).setPosition((a.x + p.x) / 2, (a.y + p.y) / 2 + 0.02, (a.z + p.z) / 2);
      const i = this.head; this.head = (i + 1) % this.max;
      this.mesh.setMatrixAt(i, _m);
      this.mesh.count = Math.max(this.mesh.count, i + 1);
      this.mesh.instanceMatrix.addUpdateRange(i * 16, 16); this.mesh.instanceMatrix.needsUpdate = true;
    }
    a.copy(p);
  }
}

/** Radial speed lines, drawn straight onto the screen so both quality tiers get them. */
export class SpeedLines {
  readonly mesh: THREE.Mesh;
  private uAmt = { value: 0 };
  private uC = { value: new THREE.Color(1, 1, 1) };
  constructor() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.mesh = new THREE.Mesh(g, new THREE.ShaderMaterial({
      transparent: true, depthTest: false, depthWrite: false, blending: THREE.AdditiveBlending, uniforms: { uTime: shared.uTime, uAmt: this.uAmt, uC: this.uC },
      vertexShader: 'varying vec2 vP; void main() { vP = position.xy; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `varying vec2 vP; uniform float uTime, uAmt; uniform vec3 uC;
        float h(float x) { return fract(sin(x * 127.1) * 43758.5453); }
        void main() {
          vec2 p = vP - vec2(0.0, 0.05); p.x *= 1.25; float r = length(p);
          if (r < 0.42) discard;
          float a = atan(p.y, p.x) * 23.0, id = floor(a), f = abs(fract(a) - 0.5);
          float q = h(id), t = fract(r * 0.55 - uTime * (2.2 + q * 2.0) + q * 7.0);
          float line = smoothstep(0.10 * q + 0.03, 0.0, f) * smoothstep(0.0, 0.25, t) * smoothstep(0.5, 0.25, t) * step(0.45, h(id + 91.0));
          gl_FragColor = vec4(uC * line * smoothstep(0.42, 1.25, r) * uAmt, 1.0);
          ${OUT}
        }`,
    }));
    this.mesh.frustumCulled = false; this.mesh.renderOrder = 20;
  }
  set(amount: number, c: THREE.Color) { this.uAmt.value = amount; this.uC.value.setRGB(0.5, 0.5, 0.55).lerp(c, 0.6); this.mesh.visible = amount > 0.01; }
}
