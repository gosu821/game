import type { Car } from './physics.ts';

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
  input: (buf: ArrayBuffer) => void;
  chat: (text: string) => void;
  emote: (e: number) => void;
  hb: (rtt: number, ack: () => void) => void;
}

export const EMOTES = ['👋', '😂', '🔥', '😱', '🐢', '🏁'];
export const QUICK_CHAT = ['Behind you.', 'Nice move!', 'That was on purpose.', 'My boss is watching.', 'Rematch!', 'Tôi tới đây!'];

// ---------------------------------------------------------------- snapshots
//
// header: u32 tick, u8 phase, u8 cars, u8 queued, u8 overtime, u32 ackSeq, f32 clock, f32 timeScale
// then per car: u8 id, u8 vehicle, u8 flags, i8 steer, f32 x F

const HEADER = 20;
const F = 14;
const CAR_BYTES = 4 + F * 4;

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

export function encodeSnapshot(s: Omit<Snapshot, 'ack' | 'queued'>): ArrayBuffer {
  const buf = new ArrayBuffer(HEADER + s.cars.length * CAR_BYTES);
  const d = new DataView(buf);
  d.setUint32(0, s.tick, true);
  d.setUint8(4, s.phase);
  d.setUint8(5, s.cars.length);
  d.setUint8(7, s.overtime ? 1 : 0);
  d.setFloat32(12, s.clock, true);
  d.setFloat32(16, s.timeScale, true);
  let o = HEADER;
  for (const c of s.cars) {
    d.setUint8(o, c.id);
    d.setUint8(o + 1, c.vehicle);
    const i = c.input;
    d.setUint8(o + 2, (i.throttle > 0.5 ? 1 : 0) | (i.brake > 0.5 ? 2 : 0) | (i.nitro ? 4 : 0) | (i.drift ? 8 : 0) | (c.burning ? 16 : 0) | (c.spent ? 32 : 0));
    d.setInt8(o + 3, Math.round(i.steer * 127));
    const v = [c.x, c.z, c.yaw, c.vx, c.vz, c.yr, c.s, c.lat, c.dist, c.nitro, c.hp, c.wreck, c.ghost, c.boost];
    for (let k = 0; k < F; k++) d.setFloat32(o + 4 + k * 4, v[k], true);
    o += CAR_BYTES;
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

export function decodeSnapshot(buf: ArrayBuffer): Snapshot {
  const d = new DataView(buf);
  const n = d.getUint8(5);
  const cars: Car[] = [];
  let o = HEADER;
  for (let k = 0; k < n; k++) {
    const f = (j: number) => d.getFloat32(o + 4 + j * 4, true);
    const fl = d.getUint8(o + 2);
    cars.push({
      id: d.getUint8(o), vehicle: d.getUint8(o + 1),
      x: f(0), z: f(1), yaw: f(2), vx: f(3), vz: f(4), yr: f(5), s: f(6), lat: f(7), dist: f(8),
      nitro: f(9), hp: f(10), wreck: f(11), ghost: f(12), boost: f(13),
      i: -1, draft: 0, burning: !!(fl & 16), spent: !!(fl & 32), hitBy: -1, hitT: 0,
      input: { steer: d.getInt8(o + 3) / 127, throttle: fl & 1 ? 1 : 0, brake: fl & 2 ? 1 : 0, nitro: !!(fl & 4), drift: !!(fl & 8) },
    });
    o += CAR_BYTES;
  }
  return {
    tick: d.getUint32(0, true), phase: d.getUint8(4), queued: d.getUint8(6), overtime: !!d.getUint8(7),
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
