import * as THREE from 'three';
import { rng } from '../../../shared/math.ts';

/** All surface detail is synthesised here: tileable noise -> height -> normal/roughness/albedo. */

type Field = Float32Array;

/** Tileable value noise with smooth interpolation. */
function noise(size: number, freqX: number, freqY: number, seed: number): Field {
  const r = rng(seed);
  const g = new Float32Array(freqX * freqY).map(() => r());
  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const v = (y / size) * freqY, y0 = Math.floor(v), fy = v - y0, sy = fy * fy * (3 - 2 * fy);
    const a = (y0 % freqY) * freqX, b = ((y0 + 1) % freqY) * freqX;
    for (let x = 0; x < size; x++) {
      const u = (x / size) * freqX, x0 = Math.floor(u), fx = u - x0, sx = fx * fx * (3 - 2 * fx);
      const c0 = x0 % freqX, c1 = (x0 + 1) % freqX;
      out[y * size + x] = (g[a + c0] * (1 - sx) + g[a + c1] * sx) * (1 - sy) + (g[b + c0] * (1 - sx) + g[b + c1] * sx) * sy;
    }
  }
  return out;
}

function fbm(size: number, freq: number, octaves: number, seed: number, gain = 0.5): Field {
  const out = new Float32Array(size * size);
  let amp = 1, sum = 0;
  for (let o = 0; o < octaves; o++) {
    const n = noise(size, Math.min(size, freq << o), Math.min(size, freq << o), seed + o * 17);
    for (let i = 0; i < out.length; i++) out[i] += n[i] * amp;
    sum += amp; amp *= gain;
  }
  for (let i = 0; i < out.length; i++) out[i] /= sum;
  return out;
}

const cl = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const ss = (a: number, b: number, v: number) => { const t = cl((v - a) / (b - a)); return t * t * (3 - 2 * t); };

function finish(data: Uint8Array, size: number, srgb: boolean, aniso: number) {
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = aniso;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

function normalMap(h: Field, size: number, strength: number, aniso: number) {
  const d = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const l = h[y * size + ((x - 1 + size) % size)], r = h[y * size + ((x + 1) % size)];
    const u = h[((y - 1 + size) % size) * size + x], b = h[((y + 1) % size) * size + x];
    let nx = (l - r) * strength, ny = (u - b) * strength;
    const k = 1 / Math.hypot(nx, ny, 1);
    nx *= k; ny *= k;
    const i = (y * size + x) * 4;
    d[i] = nx * 127 + 128; d[i + 1] = ny * 127 + 128; d[i + 2] = k * 127 + 128; d[i + 3] = 255;
  }
  return finish(d, size, false, aniso);
}

function pack(size: number, aniso: number, srgb: boolean, f: (i: number, x: number, y: number) => [number, number, number]) {
  const d = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = y * size + x, c = f(i, x, y);
    d[i * 4] = cl(c[0]) * 255; d[i * 4 + 1] = cl(c[1]) * 255; d[i * 4 + 2] = cl(c[2]) * 255; d[i * 4 + 3] = 255;
  }
  return finish(d, size, srgb, aniso);
}

export interface Surface { map: THREE.Texture; normalMap: THREE.Texture; roughnessMap: THREE.Texture }

export function makeTextures(aniso: number) {
  const N = 512;

  // Asphalt: bitumen with exposed aggregate, hairline cracks, tar repair seams.
  const grain = noise(N, 256, 256, 1), pebble = fbm(N, 96, 2, 2), wear = fbm(N, 4, 5, 3), ridge = fbm(N, 6, 5, 9);
  const ah = new Float32Array(N * N), crack = new Float32Array(N * N);
  for (let i = 0; i < ah.length; i++) {
    crack[i] = 1 - ss(0, 0.012, Math.abs(ridge[i] - 0.5)) * 1;
    ah[i] = pebble[i] * 0.45 + grain[i] * 0.4 - crack[i] * 0.4;
  }
  const asphalt: Surface = {
    normalMap: normalMap(ah, N, 1.9, aniso),
    map: pack(N, aniso, true, (i) => {
      const v = 0.2 + pebble[i] * 0.14 + (grain[i] - 0.5) * 0.12 + (wear[i] - 0.5) * 0.16 - crack[i] * 0.12;
      return [v * 1.0, v * 0.99, v * 0.97];
    }),
    // r: puddle height field, g: roughness, b: wear mask
    roughnessMap: pack(N, aniso, false, (i) => [ss(0.3, 0.7, wear[i]), 0.66 + grain[i] * 0.3, ridge[i]]),
  };

  // Concrete: board-formed panels, pores, rust and water streaks.
  const cf = fbm(N, 8, 6, 21), pores = noise(N, 180, 180, 22), streak = noise(N, 90, 3, 23), blotch = fbm(N, 3, 4, 24);
  const ch = new Float32Array(N * N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const i = y * N + x, seam = y % 128 < 3 || x % 256 < 3 ? 1 : 0;
    ch[i] = cf[i] * 0.8 - (pores[i] > 0.93 ? 0.16 : 0) - seam * 0.8;
  }
  const concrete: Surface = {
    normalMap: normalMap(ch, N, 2.0, aniso),
    map: pack(N, aniso, true, (i, _x, y) => {
      const run = streak[i] * ss(0.2, 1, y / N) * 0.2;
      const v = 0.5 + (cf[i] - 0.5) * 0.35 + (blotch[i] - 0.5) * 0.3 - (pores[i] > 0.93 ? 0.04 : 0) - run;
      return [v * 1.0, v * 0.975, v * 0.93];
    }),
    roughnessMap: pack(N, aniso, false, (i) => [1, 0.62 + blotch[i] * 0.4, 0]),
  };

  // Brushed gunmetal: long directional scratches with oily smudges.
  const br = noise(N, 6, 512, 31), br2 = noise(N, 24, 256, 32), smudge = fbm(N, 5, 4, 33);
  const mh = new Float32Array(N * N);
  for (let i = 0; i < mh.length; i++) mh[i] = br[i] * 0.6 + br2[i] * 0.4;
  const metal: Surface = {
    normalMap: normalMap(mh, N, 0.7, aniso),
    map: pack(N, aniso, true, (i) => { const v = 0.44 + (mh[i] - 0.5) * 0.18 - smudge[i] * 0.12; return [v, v * 1.01, v * 1.04]; }),
    roughnessMap: pack(N, aniso, false, (i) => [1, 0.3 + smudge[i] * 0.4 + (mh[i] - 0.5) * 0.2, 1]),
  };

  // Water: two crossing swells, reused for the harbour and for rain-rippled puddles.
  const wh = fbm(N, 6, 5, 41, 0.55);
  const waterNormal = normalMap(wh, N, 5, aniso);

  // Metallic flake for car paint.
  const fl = noise(N, 256, 256, 51);
  const flakeNormal = normalMap(fl, N, 0.5, aniso);

  return { asphalt, concrete, metal, waterNormal, flakeNormal };
}

export type Textures = ReturnType<typeof makeTextures>;

/** Soft round sprite with a hot core. */
export function glowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const r = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  r.addColorStop(0, 'rgba(255,255,255,1)');
  r.addColorStop(0.08, 'rgba(255,255,255,0.75)');
  r.addColorStop(0.25, 'rgba(255,255,255,0.18)');
  r.addColorStop(0.55, 'rgba(255,255,255,0.04)');
  r.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = r;
  g.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}
