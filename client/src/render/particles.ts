import * as THREE from 'three';
import { FOG_GLSL, shared } from './lighting.ts';

export interface Spawn { x: number; y: number; z: number; vx: number; vy: number; vz: number; life: number; size: number; grow?: number; drag?: number; gravity?: number; r: number; g: number; b: number; a: number }

/** Ring-buffer GPU particles. The CPU writes a particle once; its whole path is solved in the vertex shader. */
export class Particles {
  readonly mesh: THREE.Mesh;
  private data: THREE.InstancedInterleavedBuffer;
  private head = 0;
  private lo = Infinity;
  private hi = -1;
  private wrapped = false;
  static readonly STRIDE = 16;

  constructor(readonly count: number, kind: 'spark' | 'smoke') {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    this.data = new THREE.InstancedInterleavedBuffer(new Float32Array(count * Particles.STRIDE).fill(-1e3), Particles.STRIDE);
    this.data.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aP', new THREE.InterleavedBufferAttribute(this.data, 4, 0)); // pos, t0
    g.setAttribute('aV', new THREE.InterleavedBufferAttribute(this.data, 4, 4)); // vel, life
    g.setAttribute('aC', new THREE.InterleavedBufferAttribute(this.data, 4, 8)); // colour, alpha
    g.setAttribute('aM', new THREE.InterleavedBufferAttribute(this.data, 4, 12)); // size, grow, drag, gravity
    g.instanceCount = count;
    const spark = kind === 'spark';
    const mat = new THREE.ShaderMaterial({
      // the spark quad is laid along its velocity, which mirrors it: single-sided, every spark was culled
      transparent: true, depthWrite: false, side: spark ? THREE.DoubleSide : THREE.FrontSide, blending: spark ? THREE.AdditiveBlending : THREE.NormalBlending,
      uniforms: { uTime: shared.uTime },
      defines: spark ? { SPARK: 1 } : {},
      vertexShader: /* glsl */ `
        attribute vec4 aP, aV, aC, aM; uniform float uTime; varying vec2 vU; varying vec4 vC; varying vec3 vW; varying float vK, vH;
        void main() {
          vH = 1.0;
          float t = uTime - aP.w, k = t / aV.w;
          vU = position.xy; vK = k;
          if (k < 0.0 || k > 1.0) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }
          float dr = max(aM.z, 1e-3), e = exp(-dr * t);
          vec3 p = aP.xyz + aV.xyz * (1.0 - e) / dr + vec3(0.0, -0.5 * aM.w * t * t, 0.0);
          vec3 v = aV.xyz * e + vec3(0.0, -aM.w * t, 0.0);
          p.y = max(p.y, 0.02 + min(aP.y - 0.3, 0.0));
          vW = p;
          vec4 c = viewMatrix * vec4(p, 1.0);
          float sz = aM.x + aM.y * t;
          #ifdef SPARK
            vec3 vv = (viewMatrix * vec4(v, 0.0)).xyz;
            vec2 dir = normalize(vv.xy + 1e-4); float len = sz + length(vv.xy) * 0.012;
            c.xy += dir * position.y * len + vec2(-dir.y, dir.x) * position.x * sz;
            vC = vec4(aC.rgb * (1.0 - k * k), aC.a);
          #else
            float an = aP.x * 13.0 + t * 0.5, s = sin(an), co = cos(an);
            vec2 off = mat2(co, s, -s, co) * position.xy * sz;
            c.xy += off;
            vH = p.y + off.x * viewMatrix[1][0] + off.y * viewMatrix[1][1] - aP.y + 0.12; // height over the road, to fade out before cutting into it
            vC = vec4(aC.rgb, aC.a * smoothstep(0.0, 0.08, k) * (1.0 - k) * (1.0 - k) * smoothstep(0.6, 3.0, -c.z));
          #endif
          gl_Position = projectionMatrix * c;
        }`,
      fragmentShader: /* glsl */ `
        varying vec2 vU; varying vec4 vC; varying vec3 vW; varying float vK, vH; ${FOG_GLSL}
        void main() {
          float d = dot(vU, vU); if (d > 1.0) discard;
          #ifdef SPARK
            gl_FragColor = vec4(vC.rgb * vC.a * pow(1.0 - d, 1.5) * (1.0 - fogAt(vW).a), 1.0);
          #else
            float a = pow(1.0 - d, 1.6);
            float n = 0.75 + 0.25 * sin(vU.x * 5.0 + vK * 9.0 + sin(vU.y * 6.0));
            gl_FragColor = vec4(vC.rgb, vC.a * a * n * smoothstep(0.0, 0.4, vH));
          #endif
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    });
    this.mesh = new THREE.Mesh(g, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = spark ? 12 : 10;
  }

  emit(s: Spawn) {
    const a = this.data.array as Float32Array, i = this.head, o = i * Particles.STRIDE;
    a[o] = s.x; a[o + 1] = s.y; a[o + 2] = s.z; a[o + 3] = shared.uTime.value;
    a[o + 4] = s.vx; a[o + 5] = s.vy; a[o + 6] = s.vz; a[o + 7] = s.life;
    a[o + 8] = s.r; a[o + 9] = s.g; a[o + 10] = s.b; a[o + 11] = s.a;
    a[o + 12] = s.size; a[o + 13] = s.grow ?? 0; a[o + 14] = s.drag ?? 0; a[o + 15] = s.gravity ?? 0;
    this.lo = Math.min(this.lo, i); this.hi = Math.max(this.hi, i);
    this.head = (i + 1) % this.count;
    if (this.head === 0) this.wrapped = true;
  }

  flush() {
    if (this.hi < 0) return;
    this.data.clearUpdateRanges();
    if (!this.wrapped) this.data.addUpdateRange(this.lo * Particles.STRIDE, (this.hi - this.lo + 1) * Particles.STRIDE);
    this.data.needsUpdate = true;
    this.lo = Infinity; this.hi = -1; this.wrapped = false;
  }
}

const rnd = (a: number, b: number) => a + Math.random() * (b - a);

export class Effects {
  readonly sparks = new Particles(2600, 'spark');
  readonly smoke = new Particles(1500, 'smoke');
  readonly group = new THREE.Group();
  readonly rain: THREE.Mesh;
  readonly motes: THREE.Points;
  /** rain mist hanging over the road, lit by the neon */
  readonly mist: THREE.Mesh;
  /** particle budget multiplier per quality tier */
  density = 1;
  private uVel = { value: new THREE.Vector3() };
  private uAmt = { value: 1 };

  constructor() {
    this.group.add(this.sparks.mesh, this.smoke.mesh);

    // Rain: streaks in a box that wraps around the camera, tilted by camera velocity.
    const N = 1500;
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, 0, 0, 1, 0, 0, 1, 1, 0, -1, 1, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    const seeds = new Float32Array(N * 4).map(() => Math.random());
    g.setAttribute('aS', new THREE.InstancedBufferAttribute(seeds, 4));
    g.instanceCount = N;
    this.rain = new THREE.Mesh(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      uniforms: { uTime: shared.uTime, uVel: this.uVel, uAmt: this.uAmt },
      vertexShader: /* glsl */ `
        attribute vec4 aS; uniform float uTime, uAmt; uniform vec3 uVel; varying float vA; varying float vY;
        void main() {
          vec3 box = vec3(46.0, 22.0, 46.0);
          vec3 fall = vec3(1.6, -19.0 - aS.w * 6.0, -0.8);
          vec3 p = aS.xyz * box + fall * uTime;
          p = mod(p - cameraPosition, box) - box * 0.5;
          vec3 rel = fall - uVel;
          vec3 dir = normalize(rel);
          float len = 0.02 * length(rel) + 0.12;
          vec3 wp = p + cameraPosition;
          vec3 side = normalize(cross(dir, normalize(p + 1e-3)));
          float d = length(p);
          wp += dir * position.y * len + side * position.x * (0.0035 + d * 0.00055);
          vY = position.y;
          vA = uAmt * smoothstep(0.6, 3.0, d) * smoothstep(23.0, 9.0, d) * step(0.0, wp.y);
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }`,
      fragmentShader: `varying float vA; varying float vY; void main() { gl_FragColor = vec4(vec3(0.48, 0.56, 0.70) * vA * 0.19 * vY, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    }));
    this.rain.frustumCulled = false;
    this.rain.renderOrder = 11;

    // Fine drizzle hanging in the air.
    const M = 420;
    const mg = new THREE.BufferGeometry();
    mg.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(M * 3).map(() => Math.random()), 3));
    this.motes = new THREE.Points(mg, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, uniforms: { uTime: shared.uTime },
      vertexShader: `uniform float uTime; varying float vA; void main() {
        vec3 box = vec3(34.0, 12.0, 34.0);
        vec3 p = position * box + vec3(sin(uTime * 0.3 + position.y * 40.0) * 0.9 + uTime * 0.7, sin(uTime * 0.5 + position.x * 30.0) * 0.5, cos(uTime * 0.27 + position.z * 50.0) * 0.9);
        p = mod(p - cameraPosition, box) - box * 0.5; float d = length(p);
        vA = smoothstep(1.0, 4.0, d) * smoothstep(17.0, 8.0, d) * (0.35 + 0.65 * fract(position.x * 91.0));
        vec4 m = viewMatrix * vec4(p + cameraPosition, 1.0); gl_Position = projectionMatrix * m; gl_PointSize = clamp(26.0 / -m.z, 1.0, 7.0); }`,
      fragmentShader: `varying float vA; void main() { float d = length(gl_PointCoord - 0.5) * 2.0; gl_FragColor = vec4(vec3(0.55, 0.7, 1.0) * max(0.0, 1.0 - d) * vA * 0.35, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    }));
    this.motes.frustumCulled = false;
    const K = 30, q = new THREE.InstancedBufferGeometry();
    q.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3)); q.setIndex([0, 1, 2, 0, 2, 3]);
    q.setAttribute('aS', new THREE.InstancedBufferAttribute(new Float32Array(K * 4).map(() => Math.random()), 4)); q.instanceCount = K;
    this.mist = new THREE.Mesh(q, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, uniforms: { uTime: shared.uTime, uAmt: this.uAmt },
      vertexShader: `attribute vec4 aS; uniform float uTime, uAmt; varying vec2 vU; varying float vA; varying vec3 vC; void main() {
        vec3 box = vec3(150.0, 1.0, 150.0), p = aS.xyz * box + vec3(uTime * 1.3, 0.0, uTime * -0.8);
        p.xz = mod(p.xz - cameraPosition.xz, box.xz) - box.xz * 0.5; float d = length(p.xz);
        vec3 w = vec3(cameraPosition.x + p.x, cameraPosition.y + 0.2 + aS.y * 2.2, cameraPosition.z + p.z);
        vec3 r = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]); float s = 9.0 + aS.w * 9.0;
        w += r * position.x * s + vec3(0.0, position.y * s * 0.28, 0.0);
        vU = position.xy; vC = mix(vec3(0.09, 0.20, 0.28), vec3(0.27, 0.09, 0.20), smoothstep(0.35, 0.65, aS.w));
        vA = uAmt * smoothstep(10.0, 28.0, d) * smoothstep(75.0, 50.0, d) * 0.20; gl_Position = projectionMatrix * viewMatrix * vec4(w, 1.0); }`,
      fragmentShader: `varying vec2 vU; varying float vA; varying vec3 vC; void main() { float a = max(1.0 - dot(vU, vU), 0.0); gl_FragColor = vec4(vC, a * a * vA);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    }));
    this.mist.frustumCulled = false; this.mist.renderOrder = 7;
    this.group.add(this.rain, this.motes, this.mist);
  }

  /** Floor pan on tarmac: a low sheet of sparks thrown back from under the car. */
  floorSpark(x: number, y: number, z: number, vx: number, vz: number) {
    const h = rnd(6, 16), k = rnd(0.45, 0.85);
    this.sparks.emit({ x, y: y + 0.07, z, vx: vx * k + rnd(-2.5, 2.5), vy: rnd(0.4, 2.8), vz: vz * k + rnd(-2.5, 2.5), life: rnd(0.25, 0.7), size: rnd(0.012, 0.028), drag: 1, gravity: 10, r: h, g: h * 0.47, b: h * 0.13, a: 1 });
  }

  setRain(vel: THREE.Vector3, amount: number) {
    (this.rain.geometry as THREE.InstancedBufferGeometry).instanceCount = Math.round(1500 * this.density); this.uVel.value.copy(vel); this.uAmt.value = amount; this.rain.visible = amount > 0.01; }

  /** Metal on concrete. n is the outward wall normal (unit, horizontal). */
  scrape(x: number, y: number, z: number, vx: number, vz: number, nx: number, nz: number, n: number, heat = 1) {
    n = Math.ceil(n * this.density);
    for (let i = 0; i < n; i++) {
      const k = rnd(0.25, 0.9), h = heat * rnd(5, 16);
      this.sparks.emit({ x: x + rnd(-0.6, 0.6), y: y + rnd(-0.2, 0.3), z: z + rnd(-0.6, 0.6), vx: vx * k + nx * rnd(0, 7) + rnd(-2, 2), vy: rnd(0.5, 6), vz: vz * k + nz * rnd(0, 7) + rnd(-2, 2), life: rnd(0.25, 0.9), size: rnd(0.012, 0.03), drag: 1.2, gravity: 11, r: 1 * h, g: 0.45 * h, b: 0.12 * h, a: 1 });
    }
  }

  spray(x: number, y: number, z: number, vx: number, vz: number, v: number, wet: number) {
    if (Math.random() > this.density) return;
    const a = 0.05 + wet * 0.09;
    this.smoke.emit({ x, y: y + 0.12, z, vx: vx * 0.32 + rnd(-1.4, 1.4), vy: rnd(1, 2.6) * (0.5 + v / 80), vz: vz * 0.32 + rnd(-1.4, 1.4), life: rnd(0.5, 1.0), size: rnd(0.15, 0.3), grow: rnd(1.6, 2.8), drag: 1.8, gravity: 1.2, r: 0.13, g: 0.135, b: 0.15, a });
  }

  tyreSmoke(x: number, y: number, z: number, vx: number, vz: number, k: number) {
    if (Math.random() > this.density) return;
    this.smoke.emit({ x, y: y + 0.3, z, vx: vx * 0.15 + rnd(-0.8, 0.8), vy: rnd(0.4, 1.3), vz: vz * 0.15 + rnd(-0.8, 0.8), life: rnd(0.8, 1.7), size: rnd(0.3, 0.5), grow: rnd(1.8, 3.2), drag: 1.5, gravity: -0.3, r: 0.27, g: 0.25, b: 0.32, a: 0.36 * k });
  }

  /** Hot rubber and road grit off a sliding wheel. */
  driftSpark(x: number, y: number, z: number, vx: number, vz: number) {
    const h = rnd(4, 11);
    this.sparks.emit({ x, y: y + 0.06, z, vx: vx * rnd(0.3, 0.7) + rnd(-3, 3), vy: rnd(0.8, 4), vz: vz * rnd(0.3, 0.7) + rnd(-3, 3), life: rnd(0.2, 0.55), size: rnd(0.012, 0.026), drag: 1.4, gravity: 11, r: h, g: h * 0.5, b: h * 0.14, a: 1 });
  }

  flame(x: number, y: number, z: number, vx: number, vz: number, bx: number, bz: number, tint: THREE.Color) {
    for (let i = 0; i < 1; i++) {
      const h = rnd(5, 11), hot = Math.random() * 0.5;
      this.sparks.emit({ x: x + rnd(-0.03, 0.03), y: y + rnd(-0.03, 0.03), z: z + rnd(-0.03, 0.03), vx: vx + bx * rnd(4, 12), vy: rnd(-0.4, 0.6), vz: vz + bz * rnd(4, 12), life: rnd(0.06, 0.2), size: rnd(0.03, 0.08), drag: 2, r: h * (tint.r + hot), g: h * (tint.g + hot), b: h * (tint.b + hot), a: 1 });
    }
  }

  explode(x: number, y: number, z: number, vx: number, vz: number) {
    const n = Math.ceil(120 * this.density);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * 6.283, s = rnd(3, 26), h = rnd(6, 22);
      this.sparks.emit({ x, y: y + 0.6, z, vx: vx * 0.6 + Math.cos(a) * s, vy: rnd(2, 17), vz: vz * 0.6 + Math.sin(a) * s, life: rnd(0.4, 1.7), size: rnd(0.015, 0.05), drag: 0.9, gravity: 12, r: h, g: h * 0.42, b: h * 0.1, a: 1 });
    }
    for (let i = 0; i < 26 * this.density; i++) {
      const a = Math.random() * 6.283, s = rnd(0, 6), h = rnd(0.7, 1.9);
      this.sparks.emit({ x: x + rnd(-1, 1), y: y + rnd(0.2, 1.4), z: z + rnd(-1, 1), vx: vx * 0.7 + Math.cos(a) * s, vy: rnd(1, 7), vz: vz * 0.7 + Math.sin(a) * s, life: rnd(0.18, 0.5), size: rnd(0.6, 1.5), grow: 3, drag: 2.5, r: h, g: h * 0.4, b: h * 0.09, a: 0.8 });
    }
    for (let i = 0; i < 34 * this.density; i++) {
      const a = Math.random() * 6.283, s = rnd(1, 7);
      this.smoke.emit({ x, y: y + rnd(0.3, 1.5), z, vx: vx * 0.5 + Math.cos(a) * s, vy: rnd(1.5, 6), vz: vz * 0.5 + Math.sin(a) * s, life: rnd(1.4, 3.4), size: rnd(0.7, 1.4), grow: rnd(1.6, 3), drag: 1.3, gravity: -0.8, r: 0.03, g: 0.027, b: 0.025, a: 0.62 });
    }
  }

  flush() { this.sparks.flush(); this.smoke.flush(); }
}
