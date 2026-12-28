import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { clamp, lerp, smooth } from '../../../shared/math.ts';
import { PAINTS, VEHICLES } from '../../../shared/vehicles.ts';
import { TRACK_LIGHT_GLSL } from './lighting.ts';
import { emissive, lightUniforms, tier } from './materials.ts';
import type { Textures } from './textures.ts';

/**
 * Cars are lofted from parametric sections: a lower body with real wheel-arch cut-outs and
 * flared haunches, and a separate greenhouse split into glass and painted roof/pillars.
 */
interface Shape {
  len: number; wid: number; wheelbase: number; wheelR: number;
  /** z of the cowl (windscreen base), roof peak, and where the glass meets the tail */
  cowl: number; peak: number; tail: number;
  nose: number; hood: number; roof: number; deck: number; cabin: number; roofW: number;
  flare: number; wing: number; splitter: number; tuck: number;
  tailLamp: 'bar' | 'twin' | 'quad' | 'ring';
}

const SHAPES: Shape[] = [
  // Kestrel: mid-engine coupe
  { len: 4.5, wid: 1.98, wheelbase: 2.68, wheelR: 0.35, cowl: 0.92, peak: -0.12, tail: -1.62, nose: 0.5, hood: 0.77, roof: 1.17, deck: 0.93, cabin: 0.74, roofW: 0.53, flare: 0.07, wing: 0, splitter: 0.05, tuck: 0.05, tailLamp: 'bar' },
  // Anvil: long-bonnet muscle
  { len: 4.85, wid: 2.02, wheelbase: 2.86, wheelR: 0.37, cowl: 0.42, peak: -0.5, tail: -1.72, nose: 0.66, hood: 0.92, roof: 1.33, deck: 1.02, cabin: 0.78, roofW: 0.6, flare: 0.05, wing: 0.12, splitter: 0.06, tuck: 0.03, tailLamp: 'quad' },
  // Vesper: long-tail prototype
  { len: 4.95, wid: 2.04, wheelbase: 2.8, wheelR: 0.345, cowl: 1.0, peak: 0.12, tail: -1.5, nose: 0.52, hood: 0.69, roof: 1.05, deck: 0.8, cabin: 0.62, roofW: 0.42, flare: 0.11, wing: 0.42, splitter: 0.1, tuck: 0.07, tailLamp: 'twin' },
  // Ronin: short tuner coupe
  { len: 4.28, wid: 1.94, wheelbase: 2.52, wheelR: 0.345, cowl: 0.72, peak: -0.22, tail: -1.62, nose: 0.55, hood: 0.83, roof: 1.25, deck: 0.98, cabin: 0.77, roofW: 0.58, flare: 0.08, wing: 0.34, splitter: 0.08, tuck: 0.04, tailLamp: 'ring' },
];

const gauss = (x: number, w: number) => Math.exp(-(x * x) / (w * w));

class Loft {
  pos: number[] = []; idx: number[][] = [[], [], [], []];
  build() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setIndex(this.idx.flat());
    g.computeVertexNormals();
    return this.idx.map((ix) => {
      const p = new THREE.BufferGeometry();
      p.setAttribute('position', g.getAttribute('position'));
      p.setAttribute('normal', g.getAttribute('normal'));
      p.setIndex(ix);
      return ix.length ? p.toNonIndexed() : null;
    });
  }
}

const strip = (g: THREE.BufferGeometry) => { const n = g.index ? g.toNonIndexed() : g; for (const k of Object.keys(n.attributes)) if (k !== 'position' && k !== 'normal') n.deleteAttribute(k); return n; };
const box = (w: number, h: number, d: number, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0) =>
  strip(new THREE.BoxGeometry(w, h, d).rotateX(rx).rotateY(ry).rotateZ(rz).translate(x, y, z));

interface CarGeo { paint: THREE.BufferGeometry; glass: THREE.BufferGeometry; trim: THREE.BufferGeometry; head: THREE.BufferGeometry; tail: THREE.BufferGeometry; shape: Shape; wheels: [number, number, number][]; exhausts: [number, number, number][] }

function buildCar(sh: Shape): CarGeo {
  const L2 = sh.len / 2, W2 = sh.wid / 2;
  const zf = sh.wheelbase / 2 + 0.06, zr = -sh.wheelbase / 2 + 0.06;
  const Ra = sh.wheelR + 0.075, wy = sh.wheelR;

  const halfW = (z: number) => {
    const t = z / L2;
    const plan = 1 - (t > 0 ? 0.24 * Math.pow(t, 5) + 0.05 * t * t : 0.13 * Math.pow(-t, 6) + 0.01 * t * t);
    const waist = 0.035 * gauss(z - 0.15, 0.6);
    return W2 * plan - waist + sh.flare * (gauss(z - zf, 0.46) * 0.5 + gauss(z - zr, 0.52) * 0.85);
  };
  const sill = (z: number) => {
    let y = 0.17 + 0.1 * smooth(L2 - 0.5, L2, z) + 0.17 * smooth(-L2 + 0.55, -L2, z);
    for (const w of [zf, zr]) { const d = Math.abs(z - w); if (d < Ra) y = Math.max(y, wy + Math.sqrt(Ra * Ra - d * d) * 1.0); }
    return y;
  };
  // centreline height of the bonnet/deck
  const top = (z: number) => {
    if (z > sh.cowl) { const t = (z - sh.cowl) / (L2 - sh.cowl); return lerp(sh.hood, sh.nose, Math.pow(t, 1.7)) - 0.05 * Math.pow(t, 9); }
    const t = clamp((sh.cowl - z) / (sh.cowl + L2), 0, 1);
    return lerp(sh.hood, sh.deck, smooth(0, 0.7, t)) - 0.05 * Math.pow(t, 10);
  };
  const shoulder = (z: number) => top(z) - 0.055 - 0.05 * smooth(sh.cowl, L2, z);
  // the fender crowns must clear the wheel arches, whatever the bonnet height
  const crown = wy + Ra + 0.075;
  const bumpF = Math.max(0.06, crown - shoulder(zf)), bumpR = Math.max(0.05 + sh.flare * 0.6, crown - shoulder(zr));
  const belt = (z: number) => shoulder(z) + bumpF * gauss(z - zf, 0.56) + bumpR * gauss(z - zr, 0.6);

  // ---- lower body
  // stations follow the wheel arches so their edges stay round
  const stations: number[] = [];
  for (let i = 0; i <= 70; i++) stations.push(lerp(-L2, L2, 0.5 - 0.5 * Math.cos((Math.PI * i) / 70)));
  for (const w of [zf, zr]) {
    for (let i = stations.length - 1; i >= 0; i--) if (Math.abs(stations[i] - w) < Ra + 0.012) stations.splice(i, 1);
    for (let k = 0; k <= 22; k++) stations.push(w + (Ra - 0.0005) * Math.cos((Math.PI * k) / 22));
    stations.push(w - Ra - 0.002, w + Ra + 0.002);
  }
  stations.sort((a, b) => a - b);
  const NZ = stations.length - 1, NJ = 20;
  const body = new Loft();
  const zAt = (i: number) => stations[i];
  const section = (z: number, j: number): [number, number] => {
    const hw = halfW(z), ys = sill(z), yb = Math.max(belt(z), ys + 0.02), yt = top(z);
    const J1 = 9; // side
    if (j <= J1) {
      const t = j / J1, y = lerp(ys, yb - 0.05, t);
      const h01 = clamp((y - 0.17) / (yb - 0.17), 0, 1);
      const tuck = sh.tuck * (1 - h01) * (1 - h01) * 1.6;
      const crease = 0.022 * gauss(h01 - 0.62, 0.1);
      const lean = 0.06 * Math.pow(h01, 3);
      return [hw - tuck + crease - lean, y];
    }
    const t = (j - J1) / (NJ - J1);
    const [x0, y0] = [hw - 0.06, yb - 0.05];
    // shoulder roll then bonnet crown
    const x = x0 * Math.cos(Math.pow(t, 0.72) * Math.PI * 0.5);
    const roll = smooth(0, 0.3, t);
    const y = lerp(y0, yb, roll) + (yt - yb) * smooth(0.3, 0.92, t);
    return [Math.max(0, x), y];
  };
  const lampZ0 = L2 - 0.62, lampZ1 = L2 - 0.2;
  for (let i = 0; i <= NZ; i++) for (let j = 0; j <= NJ * 2; j++) {
    const z = zAt(i), sideJ = j <= NJ ? j : NJ * 2 - j;
    const [x, y] = section(z, sideJ);
    // round the nose and tail in plan and profile
    body.pos.push(j <= NJ ? x : -x, y, z);
  }
  const row = NJ * 2 + 1;
  for (let i = 0; i < NZ; i++) for (let j = 0; j < NJ * 2; j++) {
    const a = i * row + j, b = a + row, zc = (zAt(i) + zAt(i + 1)) / 2, sj = Math.min(j, NJ * 2 - 1 - j);
    let m = 0;
    if (zc > lampZ0 && zc < lampZ1 && (sj === 10 || sj === 11)) m = 3; // headlamp blade
    else if (sj <= 0) m = 2; // sill
    body.idx[m].push(a, a + 1, b, a + 1, b + 1, b);
  }
  const [bPaint, , bTrim, bLamp] = body.build();

  // ---- end caps
  const cap = (i: number, dir: number) => {
    const c = new Loft(), z = zAt(i), o = i * row * 3;
    const C = 7, FLOOR = 8, ring = row + FLOOR;
    for (let k = 0; k <= C; k++) for (let j = 0; j < ring; j++) {
      // past the last body vertex the ring runs back along the floor edge, closing the panel
      const jj = j < row ? j : 0, e = j < row ? 1 : -1 + (2 * (j - row + 1)) / FLOOR;
      const t = k / C, x = body.pos[o + jj * 3] * e, y = body.pos[o + jj * 3 + 1];
      const yc = lerp(sill(z), top(z), 0.55);
      c.pos.push(x * (1 - t), lerp(y, yc, t), z + dir * 0.1 * Math.sin(Math.min(1, t * 1.6) * Math.PI * 0.5));
    }
    for (let k = 0; k < C; k++) for (let j = 0; j < ring - 1; j++) {
      const a = k * ring + j, b = a + ring;
      if (dir > 0) c.idx[0].push(a, a + 1, b, a + 1, b + 1, b); else c.idx[0].push(a, b, a + 1, a + 1, b, b + 1);
    }
    return c.build()[0]!;
  };
  const front = cap(NZ, 1), rear = cap(0, -1);

  // ---- greenhouse
  const cab = new Loft();
  const CZ = 44, CJ = 14;
  const z0 = sh.cowl + 0.12, z1 = sh.tail;
  const roofY = (z: number) => {
    const f = (sh.roof - top(z0));
    if (z > sh.peak) { const t = (z - sh.peak) / (z0 - sh.peak); return top(z0) + f * (1 - Math.pow(t, 2.1)); }
    const t = (sh.peak - z) / (sh.peak - z1);
    return lerp(sh.roof, top(z1) + 0.005, Math.pow(t, 1.9));
  };
  const cabW = (z: number) => { const t = (z - z1) / (z0 - z1); return sh.cabin * (1 - 0.3 * Math.pow(1 - t, 3.2)) * (1 - 0.13 * Math.pow(t, 6)); };
  const czAt = (i: number) => lerp(z1, z0, i / CZ);
  for (let i = 0; i <= CZ; i++) for (let j = 0; j <= CJ * 2; j++) {
    const z = czAt(i), sj = j <= CJ ? j : CJ * 2 - j, t = sj / CJ;
    const y1 = roofY(z), yb = Math.min(belt(z) - 0.03, y1);
    const h = y1 - yb, wB = cabW(z) + 0.05, wT = lerp(wB, sh.roofW, clamp(h / 0.42, 0, 1));
    const side = clamp(t / 0.5, 0, 1), over = clamp((t - 0.5) / 0.5, 0, 1);
    let x: number, y: number;
    if (t <= 0.5) { x = lerp(wB, wT, Math.pow(side, 1.15)); y = yb + h * (0.86 * Math.sin((side * Math.PI) / 2 * 0.92) / Math.sin(Math.PI / 2 * 0.92)); }
    else { x = wT * Math.cos((Math.pow(over, 0.85) * Math.PI) / 2); y = yb + h * lerp(0.86, 1, Math.sin((over * Math.PI) / 2)); }
    cab.pos.push(j <= CJ ? x : -x, y, z);
  }
  const crow = CJ * 2 + 1;
  for (let i = 0; i < CZ; i++) for (let j = 0; j < CJ * 2; j++) {
    const a = i * crow + j, b = a + crow, zc = czAt(i + 0.5), sj = Math.min(j, CJ * 2 - 1 - j);
    const u = (zc - z1) / (z0 - z1);
    const roofPanel = sj >= 7 && zc < sh.peak + 0.22 && zc > sh.peak - 0.62;
    const rail = sj === 6 || sj === 7;
    const cPillar = sj < 7 && u < 0.36 && u > 0.06;
    const bPillar = sj < 7 && Math.abs(zc - (sh.peak - 0.32)) < 0.035;
    cab.idx[roofPanel || rail || cPillar ? 0 : bPillar ? 2 : 1].push(a, a + 1, b, a + 1, b + 1, b);
  }
  const [cPaint, cGlass, cTrim] = cab.build();

  const paint: THREE.BufferGeometry[] = [bPaint!, front, rear, cPaint!];
  const trim: THREE.BufferGeometry[] = [bTrim!];
  if (cTrim) trim.push(cTrim);
  const head: THREE.BufferGeometry[] = [bLamp!];
  const tail: THREE.BufferGeometry[] = [];

  // ---- underbody, arches, aero
  const nw = halfW(L2 - 0.02), rw = halfW(-L2 + 0.02);
  trim.push(box(sh.wid * 0.8, 0.06, sh.wheelbase - Ra * 2 - 0.05, 0, 0.19, 0.06));
  trim.push(box(sh.wid * 0.6, 0.26, sh.len * 0.74, 0, 0.31, 0));
  for (const z of [zf, zr]) for (const s of [-1, 1]) {
    const a0 = -0.42, arc = Math.PI + 0.84;
    trim.push(strip(new THREE.CylinderGeometry(Ra + 0.004, Ra + 0.004, 0.29, 28, 1, true, a0, arc).rotateZ(Math.PI / 2).translate(s * (W2 - 0.18), wy, z)));
    trim.push(strip(new THREE.CircleGeometry(Ra + 0.004, 28, a0, arc).rotateY(Math.PI / 2).translate(s * (W2 - 0.325), wy, z)));
  }
  trim.push(box(nw * 1.96, 0.022, 0.26, 0, 0.195, L2 - 0.1 + sh.splitter * 0.4), box(nw * 1.84, 0.09, 0.2, 0, 0.24, L2 - 0.09));
  for (const s of [-1, 1]) {
    trim.push(box(0.016, 0.06, 0.24, s * nw * 0.98, 0.22, L2 - 0.11 + sh.splitter * 0.4));
    trim.push(box(0.05, 0.07, sh.wheelbase - Ra * 2 + 0.04, s * (halfW(0) - sh.tuck * 0.6), 0.15, 0.06));
    // side intake behind the door
    for (const k of [0, 1, 2]) trim.push(box(0.03, 0.026, 0.4 - k * 0.05, s * (halfW(zr + 0.72) + 0.006), 0.44 + k * 0.055, zr + 0.74 + k * 0.03));
    // mirrors
    paint.push(strip(new THREE.SphereGeometry(1, 14, 10).scale(0.09, 0.05, 0.095).translate(s * (sh.cabin + 0.21), belt(sh.cowl - 0.3) + 0.11, sh.cowl - 0.3)));
    trim.push(box(0.15, 0.018, 0.04, s * (sh.cabin + 0.11), belt(sh.cowl - 0.3) + 0.06, sh.cowl - 0.29, 0, 0, s * 0.35));
  }
  // front intakes
  const iy = lerp(sill(L2), top(L2), 0.36), ih = (top(L2) - sill(L2)) * 0.4;
  trim.push(box(nw * 0.92, ih, 0.1, 0, iy, L2 + 0.06));
  for (const s of [-1, 1]) trim.push(box(nw * 0.26, ih * 0.9, 0.08, s * nw * 0.72, iy, L2 + 0.02, 0, s * 0.2));
  // rear: dark valance, diffuser fins
  const ry = sill(-L2);
  trim.push(box(rw * 1.7, 0.2, 0.12, 0, ry + 0.05, -L2 - 0.02));
  trim.push(box(rw * 1.5, 0.03, 0.55, 0, ry - 0.08, -L2 + 0.22, 0.24));
  for (let k = -2; k <= 2; k++) trim.push(box(0.018, 0.15, 0.5, k * rw * 0.3, ry - 0.08, -L2 + 0.2, 0.2));
  trim.push(box(rw * 1.72, 0.17, 0.05, 0, lerp(ry, top(-L2), 0.72), -L2 - 0.06));

  const ty = lerp(ry, top(-L2), 0.74), tz = -L2 - 0.085;
  if (sh.tailLamp === 'bar') tail.push(box(rw * 1.6, 0.035, 0.05, 0, ty, tz), box(0.24, 0.075, 0.05, rw * 0.7, ty, tz), box(0.24, 0.075, 0.05, -rw * 0.7, ty, tz));
  if (sh.tailLamp === 'quad') for (const x of [0.42, 0.56, 0.7]) for (const s of [-1, 1]) tail.push(box(0.1, 0.13, 0.05, s * rw * x * 1.08, ty, tz));
  if (sh.tailLamp === 'twin') for (const s of [-1, 1]) tail.push(box(0.05, 0.3, 0.06, s * rw * 0.86, ty - 0.02, tz + 0.02), box(0.42, 0.028, 0.05, s * rw * 0.6, ty + 0.07, tz));
  if (sh.tailLamp === 'ring') for (const x of [0.5, 0.78]) for (const s of [-1, 1]) tail.push(strip(new THREE.TorusGeometry(0.068, 0.017, 8, 20).translate(s * rw * x, ty, tz - 0.01)));
  // third brake light
  tail.push(box(0.3, 0.018, 0.02, 0, roofY(sh.peak - 0.75) - 0.015, sh.peak - 0.78));

  if (sh.wing > 0) {
    const wy2 = sh.deck + sh.wing, wz = -L2 + 0.26;
    trim.push(box(sh.wid * 0.9, 0.035, 0.36, 0, wy2, wz, 0.12), box(sh.wid * 0.9, 0.02, 0.1, 0, wy2 + 0.045, wz - 0.2, 0.5));
    for (const s of [-1, 1]) {
      paint.push(box(0.022, 0.2, 0.44, s * sh.wid * 0.45, wy2 - 0.01, wz));
      if (sh.wing > 0.2) trim.push(box(0.03, sh.wing, 0.13, s * 0.42, sh.deck + sh.wing / 2 - 0.03, wz + 0.04, 0.15));
    }
  }
  const ex: [number, number, number][] = [];
  for (const s of [-1, 1]) {
    const p: [number, number, number] = [s * rw * (sh.tailLamp === 'twin' ? 0.12 : 0.58), ry + 0.06, -L2 - 0.12];
    ex.push(p);
    trim.push(strip(new THREE.CylinderGeometry(0.055, 0.055, 0.16, 14, 1, true).rotateX(Math.PI / 2).translate(...p)));
  }
  // bonnet vents
  for (const s of [-1, 1]) trim.push(box(0.26, 0.012, 0.16, s * 0.36, top(sh.cowl + 0.55) + 0.004, sh.cowl + 0.55, 0.12));

  const m = (l: THREE.BufferGeometry[]) => mergeGeometries(l.map(strip))!;
  const track_ = W2 - 0.15;
  return {
    paint: m(paint), glass: strip(cGlass!), trim: m(trim), head: m(head), tail: m(tail), shape: sh, exhausts: ex,
    wheels: [[track_, wy, zf], [-track_, wy, zf], [track_ + 0.01, wy, zr], [-track_ - 0.01, wy, zr]],
  };
}

function wheelGeometry() {
  // unit radius, 0.27 m wide, axle on X, outer face toward +X
  const w = 0.13;
  const pts = [[0.7, -w], [0.9, -w - 0.005], [0.97, -w * 0.82], [1, -w * 0.5], [1, w * 0.5], [0.97, w * 0.82], [0.9, w + 0.005], [0.7, w], [0.68, w * 0.7]].map(([r, y]) => new THREE.Vector2(r, y));
  const tyre = strip(new THREE.LatheGeometry(pts, 36).rotateZ(-Math.PI / 2));
  const rim: THREE.BufferGeometry[] = [strip(new THREE.LatheGeometry([[0.69, -w], [0.64, -w * 0.8], [0.6, 0], [0.65, w * 0.7], [0.71, w * 0.95], [0.7, w * 0.6]].map(([r, y]) => new THREE.Vector2(r, y)), 36).rotateZ(-Math.PI / 2))];
  for (let k = 0; k < 5; k++) for (const d of [-0.13, 0.13]) {
    const g = new THREE.BoxGeometry(0.035, 0.56, 0.075).rotateZ(0.05).translate(w * 0.62, 0.38, 0).rotateX(d + (k / 5) * Math.PI * 2);
    rim.push(strip(g));
  }
  rim.push(strip(new THREE.CylinderGeometry(0.13, 0.15, 0.07, 16).rotateZ(Math.PI / 2).translate(w * 0.62, 0, 0)));
  const disc = strip(new THREE.CylinderGeometry(0.52, 0.52, 0.025, 28).rotateZ(Math.PI / 2).translate(w * 0.05, 0, 0));
  return { tyre, rim: mergeGeometries(rim)!, disc };
}

type Shader = { vertexShader: string; fragmentShader: string; uniforms: Record<string, THREE.IUniform> };

export interface CarView {
  group: THREE.Group;
  /** s, lateral, road height, half width: puts the shader in track space */
  uTrack: THREE.Vector4;
  uTan: THREE.Vector2;
  tail: THREE.MeshBasicMaterial;
  head: THREE.MeshBasicMaterial;
  setPaint(hex: number): void;
  setVehicle(v: number): void;
  setGhost(on: boolean): void;
  setDamage(d: number): void;
  geo: CarGeo;
  dispose(): void;
}

export class CarFactory {
  readonly geos = SHAPES.map(buildCar);
  readonly tyres: THREE.InstancedMesh;
  readonly rims: THREE.InstancedMesh;
  readonly discs: THREE.InstancedMesh;
  private heat: THREE.InstancedBufferAttribute;
  private wheelCount = 0;
  private trim: THREE.MeshStandardMaterial;
  private glass: THREE.MeshStandardMaterial;

  constructor(private tex: Textures, private env: THREE.Texture, max = 20) {
    const w = wheelGeometry();
    this.tyres = new THREE.InstancedMesh(w.tyre, new THREE.MeshStandardMaterial({ color: 0x0b0b0c, roughness: 0.82 }), max * 4);
    this.rims = new THREE.InstancedMesh(w.rim, new THREE.MeshStandardMaterial({ color: 0x8d9096, roughness: 0.28, metalness: 1, side: THREE.DoubleSide }), max * 4);
    this.discs = new THREE.InstancedMesh(w.disc, new THREE.MeshStandardMaterial({ color: 0x55524e, roughness: 0.45, metalness: 0.9 }), max * 4);
    this.heat = new THREE.InstancedBufferAttribute(new Float32Array(max * 4), 1);
    this.heat.setUsage(THREE.DynamicDrawUsage);
    w.disc.setAttribute('aHeat', this.heat);
    (this.discs.material as THREE.MeshStandardMaterial).onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute float aHeat; varying vec2 vHeat;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvHeat = vec2(aHeat, length(position.yz));');
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec2 vHeat;')
        // iron glows from the pad track outward: dull red first, then orange
        .replace('#include <emissivemap_fragment>', 'float hot = vHeat.x * smoothstep(0.16, 0.36, vHeat.y); totalEmissiveRadiance += vec3(1.0, 0.045 + hot * 0.05, 0.012) * hot * hot * 9.0;');
    };
    for (const m of [this.tyres, this.rims, this.discs]) { m.frustumCulled = false; m.count = 0; m.instanceMatrix.setUsage(THREE.DynamicDrawUsage); }
    this.tyres.castShadow = true;
    this.trim = new THREE.MeshStandardMaterial({ color: 0x0c0d0f, roughness: 0.5, metalness: 0.25, side: THREE.DoubleSide });
    this.glass = new THREE.MeshStandardMaterial({ color: 0x050608, roughness: 0.05, metalness: 0.35, envMap: env, envMapIntensity: 1.3 });
  }

  beginWheels() { this.wheelCount = 0; }
  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private e = new THREE.Euler(0, 0, 0, 'YXZ');
  private v = new THREE.Vector3();
  private s = new THREE.Vector3();
  addWheel(parent: THREE.Matrix4, x: number, y: number, z: number, r: number, steer: number, roll: number, heat = 0) {
    this.e.set(0, steer + (x < 0 ? Math.PI : 0), 0);
    this.q.setFromEuler(this.e);
    this.m.compose(this.v.set(x, y, z), this.q, this.s.set(1, r, r)).premultiply(parent);
    const spin = new THREE.Matrix4().makeRotationX(x < 0 ? -roll : roll);
    this.m.multiply(spin);
    const i = this.wheelCount++;
    if (i >= this.tyres.instanceMatrix.count) return;
    this.heat.setX(i, heat);
    this.tyres.setMatrixAt(i, this.m); this.rims.setMatrixAt(i, this.m); this.discs.setMatrixAt(i, this.m);
  }
  endWheels() {
    this.heat.needsUpdate = true;
    for (const m of [this.tyres, this.rims, this.discs]) { m.count = Math.min(this.wheelCount, m.instanceMatrix.count); m.instanceMatrix.needsUpdate = true; }
  }

  /** Paint, glass and trim all pick up passing lamps through the analytic light rig. */
  private light<T extends THREE.MeshStandardMaterial>(mat: T, uTrack: THREE.Vector4, uTan: THREE.Vector2, uDamage: { value: number }, coat: number, key: string): T {
    mat.onBeforeCompile = (sh: Shader) => {
      Object.assign(sh.uniforms, lightUniforms(), { uTrack: { value: uTrack }, uTan: { value: uTan }, uDamage, tG: { value: this.tex.asphalt.roughnessMap }, uWeave: (mat.userData.weave ??= { value: 0 }) });
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vW; varying vec3 vL; varying vec3 vLn;')
        .replace('#include <fog_vertex>', '#include <fog_vertex>\nvW = (modelMatrix * vec4(transformed, 1.0)).xyz; vL = position; vLn = normal;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
          varying vec3 vW; varying vec3 vL; varying vec3 vLn; uniform vec4 uTrack; uniform vec2 uTan; uniform float uDamage, uWeave; uniform sampler2D tG; uniform vec4 uFlash;
          ${TRACK_LIGHT_GLSL}`)
        .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
          vec3 gA = texture2D(tG, vL.zy * 0.45).rgb, gB = texture2D(tG, vL.zx * 0.6).rgb;
          float road = smoothstep(0.62, 0.2, vL.y) * (0.35 + gA.r * 0.65);
          vec2 skin = abs(vLn.y) > 0.6 ? vL.xz : vL.zy;
          if (uWeave > 0.0) { // 2x2 twill, two shades of the same fibre
            vec2 tw = skin * 55.0; float px = max(fwidth(tw.x), fwidth(tw.y));
            float over = step(1.5, mod(floor(tw.x) + floor(tw.y), 4.0));
            diffuseColor.rgb *= mix(1.0, mix(0.35, 1.7, over), 1.0 - smoothstep(0.4, 1.1, px));
            roughnessFactor += (0.5 - over) * 0.16;
          }
          roughnessFactor = clamp(roughnessFactor + road * 0.35 + uDamage * gB.r * 0.35, 0.03, 1.0);
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.035, 0.031, 0.027), road * 0.55);
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.02), uDamage * smoothstep(0.45, 0.75, gB.b + gA.r * 0.3) * 0.85);`)
        .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
          float k = 1.0 - tunnelAmt(uTrack.x) * 0.9;
          {
            reflectedLight.directDiffuse *= k; reflectedLight.directSpecular *= k; reflectedLight.indirectDiffuse *= k; reflectedLight.indirectSpecular *= k;
            vec3 tT = vec3(uTan.x, 0.0, uTan.y), tR = vec3(-uTan.y, 0.0, uTan.x);
            vec3 Nw = normalize((vec4(normal, 0.0) * viewMatrix).xyz), Vw = normalize(vW - cameraPosition), Rw = reflect(Vw, Nw);
            vec3 rel = vW - vec3(uGroupPos.x, uTrack.z, uGroupPos.z);
            vec3 p = vec3(uTrack.x + dot(rel, tT), uTrack.y + dot(rel, tR), max(rel.y, 0.02));
            vec3 d1, s1;
            trackLights(p, vec3(dot(Nw, tT), dot(Nw, tR), Nw.y), vec3(dot(Rw, tT), dot(Rw, tR), Rw.y), uTrack.w, max(roughnessFactor * ${coat > 0 ? '0.35' : '0.8'}, 0.02), d1, s1);
            vec3 fl = uFlash.xyz - vW; float fd = dot(fl, fl);
            d1 += vec3(1.0, 0.5, 0.18) * uFlash.w * max(dot(Nw, fl) / sqrt(fd), 0.0) * 60.0 / (4.0 + fd);
            float fr = ${(0.04 + coat * 0.03).toFixed(3)} + 0.95 * pow(1.0 - clamp(dot(-Vw, Nw), 0.0, 1.0), 5.0);
            reflectedLight.directDiffuse += d1 * diffuseColor.rgb * 0.318;
            reflectedLight.directSpecular += (s1 * 1.25) * fr;
            // neon from both sides of the street catches the edges
            float edge = pow(1.0 - clamp(dot(-Vw, Nw), 0.0, 1.0), 3.0) * smoothstep(-0.5, 0.3, Nw.y);
            reflectedLight.directSpecular += mix(vec3(0.03, 0.55, 0.9), vec3(0.95, 0.06, 0.48), smoothstep(-0.5, 0.5, dot(Nw, tR))) * edge * (1.0 - road) * k * 0.32;
          }`)
        .replace('uniform vec4 uTrack;', 'uniform vec4 uTrack; uniform vec3 uGroupPos;');
      if (coat > 0 && !tier.lite) sh.fragmentShader = sh.fragmentShader
        // rain stands on the lacquer in beads: each is a small dome that bends the reflection
        .replace('#include <clearcoat_normal_fragment_maps>', `#include <clearcoat_normal_fragment_maps>
          float bead = 0.0;
          {
            vec2 bq = skin * 30.0; float px = max(fwidth(bq.x), fwidth(bq.y));
            vec2 id = floor(bq); float h1 = fract(sin(dot(id, vec2(12.9898, 78.233))) * 43758.545), h2 = fract(h1 * 57.31), rad = 0.14 + 0.26 * h1;
            float q = length(fract(bq) - 0.5 - (vec2(h2, fract(h1 * 91.7)) - 0.5) * 0.3) / rad;
            float dome = sqrt(max(1.0 - q * q, 0.0)) * step(0.35, h2) * smoothstep(0.3, 0.5, vL.y) * (1.0 - smoothstep(0.12, 0.45, px));
            bead = step(0.001, dome);
            vec3 sx = dFdx(-vViewPosition), sy = dFdy(-vViewPosition), r1 = cross(sy, clearcoatNormal), r2 = cross(clearcoatNormal, sx);
            float det = dot(sx, r1);
            clearcoatNormal = normalize(abs(det) * clearcoatNormal - sign(det) * (dFdx(dome) * r1 + dFdy(dome) * r2) * 0.007);
          }`)
        .replace('#include <lights_physical_fragment>', `#include <lights_physical_fragment>
          // hairline wash marks, and beads that stay glossy even on matte paint
          material.clearcoatRoughness += smoothstep(0.55, 0.8, texture2D(tG, vec2(skin.x * 0.35, skin.y * 6.0)).b) * 0.10;
          material.clearcoatRoughness = mix(min(material.clearcoatRoughness, 1.0), 0.04, bead);
          material.clearcoat = max(material.clearcoat, bead);`);
      if (coat > 0) sh.fragmentShader = sh.fragmentShader.replace('#include <aomap_fragment>', '#include <aomap_fragment>\nclearcoatSpecularIndirect *= k; clearcoatSpecularDirect *= k;');
      sh.uniforms.uGroupPos = (mat.userData.pos ??= { value: new THREE.Vector3() });
    };
    mat.customProgramCacheKey = () => `car-${key}-${tier.lite}`;
    return mat;
  }

  create(vehicle: number, paint: number): CarView {
    const group = new THREE.Group();
    const uTrack = new THREE.Vector4(0, 0, 0, 10), uTan = new THREE.Vector2(0, 1), dmg = { value: 0 };
    const pos = { value: group.position };
    const body = new THREE.MeshPhysicalMaterial({ metalness: 0.45, roughness: 0.3, clearcoat: 1, clearcoatRoughness: 0.02, envMap: this.env, envMapIntensity: 1.25 });
    const glass = this.glass.clone(), trim = this.trim.clone();
    for (const m of [body, glass, trim]) m.userData.pos = pos;
    body.userData.weave = { value: 0 };
    this.light(body, uTrack, uTan, dmg, 1, 'paint');
    this.light(glass, uTrack, uTan, dmg, 0, 'glass');
    this.light(trim, uTrack, uTan, dmg, 0, 'trim');
    const tail = emissive(0xff1408, 2.4), head = emissive(0xe8f2ff, 9);
    const g0 = this.geos[0];
    const meshes = {
      paint: new THREE.Mesh(g0.paint, body), glass: new THREE.Mesh(g0.glass, glass), trim: new THREE.Mesh(g0.trim, trim),
      head: new THREE.Mesh(g0.head, head), tail: new THREE.Mesh(g0.tail, tail),
    };
    meshes.paint.castShadow = meshes.glass.castShadow = true;
    meshes.paint.receiveShadow = true;
    group.add(...Object.values(meshes));
    const view: CarView = {
      group, uTrack, uTan, tail, head, geo: g0,
      setPaint: (h) => {
        const hex = PAINTS[clamp(h, 0, PAINTS.length - 1)].hex;
        body.color.setHex(hex);
        const { id } = PAINTS[clamp(h, 0, PAINTS.length - 1)], dark = id === 'graphite', matte = id === 'matte', carbon = id === 'carbon';
        body.metalness = dark ? 0.8 : matte ? 0.35 : 0.5; body.roughness = dark ? 0.26 : matte ? 0.52 : 0.3;
        body.clearcoat = matte ? 0.5 : 1; body.clearcoatRoughness = matte ? 0.38 : 0.02;
        body.envMapIntensity = matte ? 0.75 : 1.1;
        body.userData.weave.value = carbon ? 1 : 0;
      },
      setVehicle: (v) => {
        const g = this.geos[clamp(v, 0, VEHICLES.length - 1)];
        if (view.geo === g && v !== 0) return;
        view.geo = g;
        for (const k of ['paint', 'glass', 'trim', 'head', 'tail'] as const) meshes[k].geometry = g[k];
      },
      setGhost: (on) => {
        const o = on ? 0.45 : 1;
        if (body.opacity === o) return;
        for (const m of [body, glass, trim]) { m.opacity = o; m.transparent = on; m.needsUpdate = true; }
      },
      setDamage: (d) => { dmg.value = d; },
      dispose: () => { for (const m of [body, glass, trim, tail, head]) m.dispose(); },
    };
    view.setVehicle(vehicle); view.setPaint(paint);
    return view;
  }
}
