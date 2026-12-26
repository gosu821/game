import { clamp, lerp, smooth, wrapPi } from './math.ts';

/**
 * Blackwater Harbour street circuit. One closed Catmull-Rom centreline sampled
 * at even arc length. Server physics, bots, client prediction and every piece
 * of trackside geometry read from these same samples.
 *
 * Each control point: [x, z, elevation, halfWidth]
 */
const CONTROL: [number, number, number, number][] = [
  [0, -260, 0, 11],
  [0, -120, 0, 11],
  [0, 40, 0, 11],
  [6, 180, 0, 10.5],
  [44, 290, 1, 10],
  [130, 345, 3, 9.5],
  [240, 330, 7, 9.5],
  [325, 262, 11, 9.5],
  [345, 160, 14, 9.5],
  [318, 62, 14, 9.5],
  [334, -40, 12, 9.5],
  [392, -120, 9, 9.5],
  [404, -220, 6, 9.5],
  [340, -300, 3, 9.5],
  [240, -304, 1, 9.5],
  [176, -236, 0, 9.5],
  [170, -140, 0, 9.5],
  [140, -66, 0, 9.5],
  [84, -92, 0, 9.5],
  [84, -190, 0, 9.5],
  [96, -300, 0, 9.5],
  [84, -400, 0, 10],
  [40, -440, 0, 10.5],
  [4, -390, 0, 11],
];

export const SAMPLE_STEP = 2;

export interface TrackSample {
  x: number; y: number; z: number;
  /** unit tangent (horizontal) */
  tx: number; tz: number;
  /** right-hand normal (horizontal) */
  rx: number; rz: number;
  yaw: number;
  /** dy/ds */
  slope: number;
  /** radians, positive leans the right edge down */
  bank: number;
  hw: number;
  /** signed curvature 1/m, positive turns toward +right */
  k: number;
  /** racing line lateral offset */
  line: number;
  /** curvature of the racing line */
  lineK: number;
  s: number;
}

/** A launch ramp. `roll` throws the car into a barrel roll, to the left (-1) or right (1). */
export interface Ramp { s: number; lat: number; len: number; w: number; h: number; roll: -1 | 0 | 1 }
/** A nitro bottle floating over the road. The full one fills the whole tank. */
export interface Bottle { s: number; lat: number; full: boolean }

export interface Projection { i: number; s: number; lat: number; t: number }

function catmull(p0: number, p1: number, p2: number, p3: number, t: number) {
  const t2 = t * t, t3 = t2 * t;
  return 0.5 * (2 * p1 + (p2 - p0) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (3 * p1 - p0 - 3 * p2 + p3) * t3);
}

function smoothRing(a: number[], radius: number, passes: number) {
  const n = a.length;
  for (let p = 0; p < passes; p++) {
    const src = a.slice();
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) sum += src[(i + k + n) % n];
      a[i] = sum / (radius * 2 + 1);
    }
  }
}

export class Track {
  readonly samples: TrackSample[] = [];
  readonly length: number;
  readonly step: number;
  readonly ramps: Ramp[];
  readonly bottles: Bottle[];
  /** [startS, endS] of the covered section */
  readonly tunnel: [number, number];
  /** Start/finish line position */
  readonly startS: number;

  constructor() {
    const n = CONTROL.length;
    const raw: number[][] = [];
    const SUB = 60;
    for (let i = 0; i < n; i++) {
      const c = [CONTROL[(i - 1 + n) % n], CONTROL[i], CONTROL[(i + 1) % n], CONTROL[(i + 2) % n]];
      for (let j = 0; j < SUB; j++) raw.push([0, 1, 2, 3].map((d) => catmull(c[0][d], c[1][d], c[2][d], c[3][d], j / SUB)));
    }
    const cum = [0];
    for (let i = 1; i <= raw.length; i++) {
      const a = raw[i - 1], b = raw[i % raw.length];
      cum.push(cum[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1]));
    }
    this.length = cum[raw.length];
    const N = Math.round(this.length / SAMPLE_STEP);
    this.step = this.length / N;

    const xs: number[] = [], zs: number[] = [], ys: number[] = [], ws: number[] = [];
    let k = 0;
    for (let i = 0; i < N; i++) {
      const d = i * this.step;
      while (cum[k + 1] < d) k++;
      const t = (d - cum[k]) / (cum[k + 1] - cum[k]);
      const a = raw[k], b = raw[(k + 1) % raw.length];
      xs.push(lerp(a[0], b[0], t));
      zs.push(lerp(a[1], b[1], t));
      ys.push(Math.max(0, lerp(a[2], b[2], t)));
      ws.push(lerp(a[3], b[3], t));
    }
    smoothRing(ys, 10, 2);

    const yaws: number[] = [], ks: number[] = [];
    for (let i = 0; i < N; i++) {
      const a = (i - 1 + N) % N, b = (i + 1) % N;
      yaws.push(Math.atan2(xs[b] - xs[a], zs[b] - zs[a]));
    }
    // Right-handed, Y up: facing +z, right is -x, and yaw decreases in a right turn.
    for (let i = 0; i < N; i++) ks.push(-wrapPi(yaws[(i + 1) % N] - yaws[(i - 1 + N) % N]) / (2 * this.step));
    smoothRing(ks, 4, 2);
    const banks = ks.map((v) => clamp(v * 9, -0.12, 0.12));
    smoothRing(banks, 10, 2);

    const line = this.racingLine(xs, zs, yaws, ws);
    const lx = xs.map((x, i) => x - Math.cos(yaws[i]) * line[i]);
    const lz = zs.map((z, i) => z + Math.sin(yaws[i]) * line[i]);
    const lineK: number[] = [];
    for (let i = 0; i < N; i++) {
      const a = (i - 3 + N) % N, b = (i + 3) % N;
      const h1 = Math.atan2(lx[i] - lx[a], lz[i] - lz[a]);
      const h2 = Math.atan2(lx[b] - lx[i], lz[b] - lz[i]);
      const d = (Math.hypot(lx[i] - lx[a], lz[i] - lz[a]) + Math.hypot(lx[b] - lx[i], lz[b] - lz[i])) / 2;
      lineK.push(-wrapPi(h2 - h1) / d);
    }
    smoothRing(lineK, 3, 1);

    for (let i = 0; i < N; i++) {
      const yaw = yaws[i];
      this.samples.push({
        x: xs[i], y: ys[i], z: zs[i],
        tx: Math.sin(yaw), tz: Math.cos(yaw),
        rx: -Math.cos(yaw), rz: Math.sin(yaw),
        yaw,
        slope: (ys[(i + 1) % N] - ys[(i - 1 + N) % N]) / (2 * this.step),
        bank: banks[i], hw: ws[i], k: ks[i], line: line[i], lineK: lineK[i],
        s: i * this.step,
      });
    }

    this.startS = this.nearestS(0, 40);
    this.tunnel = [this.nearestS(84, -120), this.nearestS(94, -330)];
    // Ramps sit where the road stays gentle for the 120 m or so a car spends in the air.
    const ramp = (s: number, lat: number, roll: -1 | 0 | 1): Ramp => ({ s, lat, len: 13, w: 5.4, h: 2, roll });
    this.ramps = [ramp(108, 5, 1), ramp(396, -4.6, 0), ramp(786, 4.2, -1), ramp(936, -4.2, 0), ramp(2404, 4.4, 0)];
    const bottle = (s: number, lat: number, full = false): Bottle => ({ s, lat, full });
    this.bottles = [
      bottle(60, -5), bottle(205, 0, true), bottle(470, 4.5), bottle(585, 6), bottle(705, -3), bottle(860, -5), bottle(1015, 5),
      bottle(1130, 0), bottle(1235, -5), bottle(1345, 4), bottle(1470, 5.5), bottle(1590, -4), bottle(1690, 5, true), bottle(1800, -4.5),
      bottle(1945, 3), bottle(2085, -3.5), bottle(2215, 5), bottle(2350, 4), bottle(2480, -5),
    ];
  }

  /** Minimum-curvature line: coarse-to-fine descent on the squared second difference. */
  private racingLine(xs: number[], zs: number[], yaws: number[], ws: number[]) {
    const N = xs.length;
    const off = new Array<number>(N).fill(0);
    const px = xs.slice(), pz = zs.slice();
    const rx = yaws.map((y) => -Math.cos(y)), rz = yaws.map((y) => Math.sin(y));
    for (const h of [20, 12, 7, 4]) {
      for (let it = 0; it < 500; it++) {
        for (let i = 0; i < N; i++) {
          const a2 = (i - 2 * h + N) % N, a = (i - h + N) % N, b = (i + h) % N, b2 = (i + 2 * h) % N;
          const gx = px[a2] - 4 * px[a] + 6 * px[i] - 4 * px[b] + px[b2];
          const gz = pz[a2] - 4 * pz[a] + 6 * pz[i] - 4 * pz[b] + pz[b2];
          const lim = ws[i] - 2.4;
          off[i] = clamp(off[i] - ((gx * rx[i] + gz * rz[i]) / 6) * 0.8, -lim, lim);
          px[i] = xs[i] + rx[i] * off[i];
          pz[i] = zs[i] + rz[i] * off[i];
        }
      }
      smoothRing(off, 3, 1);
    }
    smoothRing(off, 5, 2);
    return off;
  }

  nearestS(x: number, z: number) {
    return this.project(x, z, -1).s;
  }

  wrapS(s: number) {
    const L = this.length;
    s %= L;
    return s < 0 ? s + L : s;
  }

  /** Project a world position onto the centreline, searching near `hint` (or everywhere if < 0). */
  project(x: number, z: number, hint: number, out: Projection = { i: 0, s: 0, lat: 0, t: 0 }): Projection {
    const S = this.samples, N = S.length;
    let best = 0, bd = Infinity;
    if (hint < 0) {
      for (let i = 0; i < N; i++) {
        const d = (S[i].x - x) ** 2 + (S[i].z - z) ** 2;
        if (d < bd) { bd = d; best = i; }
      }
    } else {
      for (let k = -6; k <= 6; k++) {
        const i = (hint + k + N) % N;
        const d = (S[i].x - x) ** 2 + (S[i].z - z) ** 2;
        if (d < bd) { bd = d; best = i; }
      }
    }
    const p = S[best];
    const dx = x - p.x, dz = z - p.z;
    const along = dx * p.tx + dz * p.tz;
    let s = p.s + along;
    if (s < 0) s += this.length;
    else if (s >= this.length) s -= this.length;
    out.i = best;
    out.s = s;
    out.t = along;
    out.lat = dx * p.rx + dz * p.rz;
    return out;
  }

  /** Interpolated frame at arc length s. */
  at(s: number, out: TrackSample = {} as TrackSample): TrackSample {
    const N = this.samples.length;
    s = this.wrapS(s);
    const f = s / this.step;
    const i = Math.floor(f) % N, t = f - Math.floor(f);
    const a = this.samples[i], b = this.samples[(i + 1) % N];
    const yaw = a.yaw + wrapPi(b.yaw - a.yaw) * t;
    out.x = lerp(a.x, b.x, t); out.y = lerp(a.y, b.y, t); out.z = lerp(a.z, b.z, t);
    out.yaw = yaw;
    out.tx = Math.sin(yaw); out.tz = Math.cos(yaw);
    out.rx = -Math.cos(yaw); out.rz = Math.sin(yaw);
    out.slope = lerp(a.slope, b.slope, t);
    out.bank = lerp(a.bank, b.bank, t);
    out.hw = lerp(a.hw, b.hw, t);
    out.k = lerp(a.k, b.k, t);
    out.line = lerp(a.line, b.line, t);
    out.lineK = lerp(a.lineK, b.lineK, t);
    out.s = s;
    return out;
  }

  /** Signed distance along the loop from a to b, -length/2 .. length/2. */
  gap(a: number, b: number) {
    const L = this.length;
    let d = (b - a) % L;
    if (d > L / 2) d -= L; else if (d < -L / 2) d += L;
    return d;
  }

  /** The ramp under (s, lat), if any. */
  rampAt(s: number, lat: number): Ramp | null {
    for (const r of this.ramps) {
      const d = s - r.s;
      if (d >= 0 && d < r.len && Math.abs(lat - r.lat) < r.w / 2 + 0.4) return r;
    }
    return null;
  }
  /** Ramp surface: shallow at the foot, steepest at the lip. */
  static rampHeight(r: Ramp, s: number) { const u = clamp((s - r.s) / r.len, 0, 1); return r.h * u * (0.45 + 0.55 * u); }
  static rampSlope(r: Ramp, s: number) { const u = clamp((s - r.s) / r.len, 0, 1); return (r.h / r.len) * (0.45 + 1.1 * u); }

  /** Surface height at (s, lateral), including banking. */
  height(f: TrackSample, lat: number) {
    return f.y - Math.tan(f.bank) * lat + Math.abs(Math.tan(f.bank)) * f.hw;
  }

  /** World position for (s, lateral, height above surface). */
  point(s: number, lat: number, h = 0): [number, number, number] {
    const f = this.at(s);
    return [f.x + f.rx * lat, this.height(f, lat) + h, f.z + f.rz * lat];
  }

  inTunnel(s: number) {
    const [a, b] = this.tunnel;
    return s >= a && s <= b;
  }
  /** 0 outside, 1 deep inside, for audio and light blending. */
  tunnelAmount(s: number) {
    const [a, b] = this.tunnel;
    return smooth(a - 6, a + 14, s) * (1 - smooth(b - 14, b + 6, s));
  }
}

export const track = new Track();
