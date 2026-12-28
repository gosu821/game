import { makeCar, type Burn, type Car } from './physics.ts';

export const MAX_PLAYERS = 16;
/** Snapshot every N sim ticks: 60 / 2 = 30 Hz */
export const SNAPSHOT_EVERY = 2;

export enum Phase { Lobby, Intro, Countdown, Race, Finish, Results }

export interface RosterEntry {
  id: number;
  name: string;
  vehicle: number;
  paint: number;
  bot: boolean;
  /** human whose tab went quiet; the server is driving for them */
  auto: boolean;
  takedowns: number;
  wins: number;
  ping: number;
}

export interface RoomInfo {
  code: string;
  phase: Phase;
  gridSize: number;
  /** the host picks how everyone steers: true follows the road for you */
  autoSteer: boolean;
  /** driver id of the host, who alone starts races and sets the grid size; -1 with nobody seated */
  host: number;
  roster: RosterEntry[];
  watching: number;
  joined: number;
}

export interface ResultRow { id: number; name: string; vehicle: number; paint: number; bot: boolean; dist: number; takedowns: number; bestLap: number; topSpeed: number }

export type Feed =
  | { k: 'takedown'; by: number; who: number; x: number; z: number }
  | { k: 'wreck'; who: number; x: number; z: number }
  | { k: 'lead'; who: number }
  | { k: 'fastest'; who: number; time: number }
  | { k: 'join'; name: string }
  | { k: 'leave'; name: string }
  | { k: 'overtime' };

export interface ServerInfo { urls: string[]; best: string; codespace: boolean }

export interface ServerToClient {
  room: (info: RoomInfo) => void;
  snap: (buf: ArrayBuffer) => void;
  feed: (f: Feed) => void;
  chat: (m: { id: number; name: string; text: string }) => void;
  emote: (m: { id: number; e: number }) => void;
  results: (rows: ResultRow[]) => void;
}

export interface ClientToServer {
  hello: (room: string, ack: (code: string) => void) => void;
  /** key: random per tab, so a dropped connection gets its own car back */
  join: (p: { name: string; vehicle: number; paint: number; key?: string }, ack: (id: number) => void) => void;
  look: (p: { name: string; vehicle: number; paint: number }) => void;
  leaveGrid: () => void;
  start: () => void;
  skip: () => void;
  grid: (size: number) => void;
  steering: (auto: boolean) => void;
  input: (buf: ArrayBuffer) => void;
  chat: (text: string) => void;
  emote: (e: number) => void;
  hb: (rtt: number, ack: () => void) => void;
}

export const EMOTES = ['👋', '😂', '🔥', '😱', '🐢', '🏁'];
export const QUICK_CHAT = ['Behind you.', 'Nice move!', 'That was on purpose.', 'My boss is watching.', 'Rematch!', 'Tôi tới đây!'];

// ---------------------------------------------------------------- snapshots
//
// header: u32 tick, u8 phase, u8 cars, u8 queued, u8 overtime + wire version, u32 ackSeq, f32 clock, f32 timeScale
// then per car: u8 id, u8 vehicle, u8 flags, i8 steer, 6 bytes of driving state, f32 x F,
// and four more f32 while it is off the ground

/** Bump when the layout below or the driving model changes. Two builds that disagree must not read each other's bytes. */
export const WIRE = 4;
const HEADER = 20;
const F = 13;
const CAR_BYTES = 10 + F * 4;
const AIR_BYTES = 17;
const AIR = 64;

export interface Snapshot {
  tick: number;
  phase: Phase;
  queued: number;
  overtime: boolean;
  ack: number;
  /** seconds left in the phase (or elapsed, for Lobby/Results) */
  clock: number;
  timeScale: number;
  cars: Car[];
}

const aloft = (c: Car) => c.h > 0 || c.air > 0;

export function encodeSnapshot(s: Omit<Snapshot, 'ack' | 'queued'>): ArrayBuffer {
  const buf = new ArrayBuffer(HEADER + s.cars.length * CAR_BYTES + s.cars.filter(aloft).length * AIR_BYTES);
  const d = new DataView(buf);
  d.setUint32(0, s.tick, true);
  d.setUint8(4, s.phase);
  d.setUint8(5, s.cars.length);
  d.setUint8(7, (s.overtime ? 1 : 0) | (WIRE << 1));
  d.setFloat32(12, s.clock, true);
  d.setFloat32(16, s.timeScale, true);
  let o = HEADER;
  for (const c of s.cars) {
    d.setUint8(o, c.id);
    d.setUint8(o + 1, c.vehicle);
    const i = c.input;
    d.setUint8(o + 2, (i.throttle > 0.5 ? 1 : 0) | (i.brake > 0.5 ? 2 : 0) | (i.nitro ? 4 : 0) | (i.drift ? 8 : 0) | (c.nHeld ? 16 : 0) | (c.dHeld ? 32 : 0) | (aloft(c) ? AIR : 0));
    d.setInt8(o + 3, Math.round(i.steer * 127));
    d.setUint8(o + 4, c.burn | ((c.drift + 1) << 3) | (c.spinDir > 0 ? 32 : 0));
    d.setUint8(o + 5, c.burn0); d.setUint8(o + 6, c.nTap); d.setUint8(o + 7, c.dTap); d.setUint8(o + 8, c.spin); d.setUint8(o + 9, c.pick);
    const v = [c.x, c.z, c.yaw, c.vx, c.vz, c.yr, c.s, c.lat, c.dist, c.nitro, c.hp, c.wreck, c.ghost];
    for (let k = 0; k < F; k++) d.setFloat32(o + 10 + k * 4, v[k], true);
    o += CAR_BYTES;
    if (aloft(c)) { [c.h, c.vh, c.air, c.airT].forEach((x, k) => d.setFloat32(o + k * 4, x, true)); d.setInt8(o + 16, c.roll); o += AIR_BYTES; }
  }
  return buf;
}

/** Per-player header fields, patched into a copy of the shared body. */
export function personalise(buf: ArrayBuffer, ack: number, queued: number) {
  const out = buf.slice(0);
  const d = new DataView(out);
  d.setUint8(6, Math.min(255, queued));
  d.setUint32(8, ack, true);
  return out;
}

export const sameWire = (buf: ArrayBuffer) => buf.byteLength >= HEADER && new DataView(buf).getUint8(7) >> 1 === WIRE;

export function decodeSnapshot(buf: ArrayBuffer): Snapshot {
  const d = new DataView(buf);
  const n = d.getUint8(5);
  const cars: Car[] = [];
  let o = HEADER;
  for (let k = 0; k < n; k++) {
    const f = (j: number) => d.getFloat32(o + 10 + j * 4, true);
    const fl = d.getUint8(o + 2), m = d.getUint8(o + 4);
    const c = makeCar(d.getUint8(o), d.getUint8(o + 1));
    Object.assign(c, {
      x: f(0), z: f(1), yaw: f(2), vx: f(3), vz: f(4), yr: f(5), s: f(6), lat: f(7), dist: f(8), nitro: f(9), hp: f(10), wreck: f(11), ghost: f(12), i: -1,
      burn: (m & 7) as Burn, drift: ((m >> 3) & 3) - 1, spinDir: m & 32 ? 1 : -1,
      burn0: d.getUint8(o + 5), nTap: d.getUint8(o + 6), dTap: d.getUint8(o + 7), spin: d.getUint8(o + 8), pick: d.getUint8(o + 9),
      nHeld: !!(fl & 16), dHeld: !!(fl & 32),
      input: { steer: d.getInt8(o + 3) / 127, throttle: fl & 1 ? 1 : 0, brake: fl & 2 ? 1 : 0, nitro: !!(fl & 4), drift: !!(fl & 8) },
    });
    o += CAR_BYTES;
    if (fl & AIR) {
      c.h = d.getFloat32(o, true); c.vh = d.getFloat32(o + 4, true); c.air = d.getFloat32(o + 8, true); c.airT = d.getFloat32(o + 12, true); c.roll = d.getInt8(o + 16);
      o += AIR_BYTES;
    }
    cars.push(c);
  }
  return {
    tick: d.getUint32(0, true), phase: d.getUint8(4), queued: d.getUint8(6), overtime: !!(d.getUint8(7) & 1),
    ack: d.getUint32(8, true), clock: d.getFloat32(12, true), timeScale: d.getFloat32(16, true), cars,
  };
}

// ---------------------------------------------------------------- inputs
// u32 firstSeq, then per tick: i8 steer, u8 flags. The transport is ordered, so each input is sent once.

export interface SeqInput { seq: number; steer: number; flags: number }

export const packFlags = (throttle: boolean, brake: boolean, nitro: boolean, drift: boolean) =>
  (throttle ? 1 : 0) | (brake ? 2 : 0) | (nitro ? 4 : 0) | (drift ? 8 : 0);

export function encodeInputs(list: SeqInput[]): ArrayBuffer {
  const buf = new ArrayBuffer(4 + list.length * 2);
  const d = new DataView(buf);
  d.setUint32(0, list[0].seq, true);
  list.forEach((i, k) => { d.setInt8(4 + k * 2, i.steer); d.setUint8(5 + k * 2, i.flags); });
  return buf;
}

export function decodeInputs(buf: ArrayBuffer): SeqInput[] {
  if (buf.byteLength < 6 || buf.byteLength > 4 + 2 * 240) return [];
  const d = new DataView(buf);
  const first = d.getUint32(0, true);
  const out: SeqInput[] = [];
  for (let k = 0; 5 + k * 2 < buf.byteLength; k++) out.push({ seq: first + k, steer: d.getInt8(4 + k * 2), flags: d.getUint8(5 + k * 2) });
  return out;
}

export function unpackInput(i: SeqInput) {
  return { steer: Math.max(-1, i.steer / 127), throttle: i.flags & 1 ? 1 : 0, brake: i.flags & 2 ? 1 : 0, nitro: !!(i.flags & 4), drift: !!(i.flags & 8) };
}
