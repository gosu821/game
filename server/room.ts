import { clamp } from '../shared/math.ts';
import {
  DT, NEUTRAL, byDistance, copyInput, gridSlot, makeCar, placeCar, resetCar, speedOf, stepWorld,
  type Car, type Input, type Sink, type World,
} from '../shared/physics.ts';
import {
  EMOTES, MAX_PLAYERS, Phase, SNAPSHOT_EVERY, decodeInputs, encodeSnapshot, personalise, unpackInput,
  type Feed, type ResultRow, type RoomInfo, type SeqInput, type ServerToClient,
} from '../shared/protocol.ts';
import { track } from '../shared/track.ts';
import { PAINTS, VEHICLES } from '../shared/vehicles.ts';
import { drive, makeBrain, type BotBrain } from './bots.ts';

type Emit = <E extends keyof ServerToClient>(event: E, ...args: Parameters<ServerToClient[E]>) => unknown;
/** What a room needs from a connection. Socket.io sockets fit, and so do the peer links in client/src/p2p.ts. */
export interface Sock {
  readonly id: string;
  readonly emit: Emit;
  /** may drop the message when the link is congested */
  readonly volatile: { readonly emit: Emit };
}

const num = (v: string | undefined, d: number) => (v && Number(v) > 0 ? Number(v) : d);
export const ROUND_SECONDS = num(process.env.ROUND_SECONDS, 180);
const INTRO_SECONDS = num(process.env.INTRO_SECONDS, 7);
const COUNTDOWN_SECONDS = 3.5;
/** real seconds; the world runs at FINISH_SCALE speed underneath */
const FINISH_SECONDS = 6.5;
const FINISH_SCALE = 0.18;
const RESULTS_SECONDS = 60;
/** sim ticks without input before an absent host stops holding everyone up */
const AWAY_TICKS = 60 * 60;

const BOT_NAMES = ['Sable', 'Kite', 'Dray', 'Moth', 'Calder', 'Juno', 'Brack', 'Wren', 'Ozzo', 'Tamsin', 'Vale', 'Pike', 'Lark', 'Nim', 'Corvo', 'Hexley'];

interface Driver {
  id: number;
  /** last human to hold this seat this round */
  key: string;
  name: string;
  vehicle: number;
  paint: number;
  sock: Sock | null;
  brain: BotBrain;
  queue: SeqInput[];
  ack: number;
  input: Input;
  starved: number;
  auto: boolean;
  takedowns: number;
  wins: number;
  ping: number;
  lap: number;
  lapClock: number;
  bestLap: number;
  topSpeed: number;
  skip: boolean;
  /** seconds spent stopped or facing the wrong way */
  lost: number;
}

/** rank: order of arrival; the lowest seated rank hosts */
interface Member { sock: Sock; rank: number; driver: Driver | null; chatAt: number; ping: number }

export class Room {
  readonly members = new Map<string, Member>();
  /** seconds with nobody connected */
  idle = 0;
  private drivers = new Map<number, Driver>();
  private arrivals = 0;
  /** seat key to rank, so the host is still the host after a reload */
  private ranks = new Map<string, number>();
  private world: World = { cars: [], overtime: false };
  private phase = Phase.Lobby;
  private clock = 0;
  private tick = 0;
  private gridSize = 8;
  private autoSteer = false;
  private leader = -1;
  private leaderHeld = 0;
  private fastest = Infinity;
  private rosterDirty = true;
  private rosterAt = 0;
  private results: ResultRow[] = [];
  private sink: Sink;

  constructor(readonly code: string) {
    this.sink = { wreck: (car, by) => this.onWreck(car, by) };
    this.fill();
  }

  get humans() { return [...this.drivers.values()].filter((d) => d.sock).length; }
  /** Whoever opened the room, or the next to arrive once they leave or wander off. */
  private get host(): Driver | null {
    const seated = [...this.members.values()].filter((m) => m.driver).sort((a, b) => a.rank - b.rank);
    return (seated.find((m) => m.driver!.starved < AWAY_TICKS) ?? seated[0])?.driver ?? null;
  }
  private isHost(sock: Sock) { const d = this.members.get(sock.id)?.driver; return !!d && d === this.host; }

  get phaseName() { return Phase[this.phase]; }

  // ------------------------------------------------------------ membership

  /** owner: sits at the machine that runs the game, so they host no matter who came first */
  add(sock: Sock, owner = false) {
    this.members.set(sock.id, { sock, rank: this.arrivals++ - (owner ? 1e9 : 0), driver: null, chatAt: 0, ping: 0 });
    sock.emit('room', this.info());
    if (this.phase === Phase.Results) sock.emit('results', this.results);
    this.rosterDirty = true;
  }

  remove(sock: Sock) {
    this.release(sock);
    this.members.delete(sock.id);
    this.rosterDirty = true;
  }

  join(sock: Sock, p: { name: string; vehicle: number; paint: number; key?: unknown }): number {
    const m = this.members.get(sock.id);
    if (!m) return -1;
    if (m.driver) { this.look(sock, p); return m.driver.id; }
    if (this.humans >= MAX_PLAYERS) return -1;

    const racing = this.phase !== Phase.Lobby && this.phase !== Phase.Results;
    const bots = [...this.drivers.values()].filter((d) => !d.sock).sort((a, b) => this.car(b.id)!.dist - this.car(a.id)!.dist);
    const key = typeof p.key === 'string' ? p.key.slice(0, 40) : '';
    if (key) {
      m.rank = Math.min(m.rank, this.ranks.get(key) ?? m.rank);
      if (this.ranks.size < 200) this.ranks.set(key, m.rank);
    }
    const own = racing && key ? bots.find((b) => b.key === key) : undefined;
    let d: Driver;
    if (own) {
      // Dropped and back: same car, same place, same score.
      d = own;
      d.sock = sock;
      this.dress(d, { ...p, vehicle: d.vehicle });
    } else if (racing && bots.length) {
      // Drop-in: take the wheel of a mid-pack bot so a late joiner is in the fight at once.
      d = bots[Math.floor(bots.length / 2)];
      d.sock = sock; d.wins = 0; d.takedowns = 0;
      this.dress(d, p);
      const c = this.car(d.id)!;
      c.ghost = 2; c.nitro = 100; c.hp = 100;
    } else {
      if (this.drivers.size >= MAX_PLAYERS && bots.length) this.drop(bots[bots.length - 1].id);
      d = this.addDriver(sock, p);
      if (racing) {
        const c = this.car(d.id)!;
        const last = [...this.world.cars].filter((o) => o !== c).sort(byDistance).at(-1);
        if (last) { placeCar(c, last.s - 14, 0, 38); c.dist = last.dist - 14; c.ghost = 2; }
      }
    }
    m.driver = d;
    d.key = key;
    d.ping = m.ping;
    d.queue.length = 0; d.ack = 0; d.starved = 0; d.auto = false; d.skip = false;
    this.fill();
    this.feed({ k: 'join', name: d.name });
    this.rosterDirty = true;
    return d.id;
  }

  look(sock: Sock, p: { name: string; vehicle: number; paint: number }) {
    const d = this.members.get(sock.id)?.driver;
    if (!d) return;
    if (this.phase !== Phase.Lobby && this.phase !== Phase.Results) p.vehicle = d.vehicle;
    this.dress(d, p);
    this.rosterDirty = true;
  }

  /** Give up the wheel. A bot takes over if the grid would otherwise be short. */
  release(sock: Sock) {
    const m = this.members.get(sock.id);
    const d = m?.driver;
    if (!m || !d) return;
    m.driver = null;
    this.feed({ k: 'leave', name: d.name });
    if (this.drivers.size > this.gridSize) this.drop(d.id);
    else {
      d.sock = null; d.auto = false; d.wins = 0;
      d.name = this.botName();
      d.brain = makeBrain();
    }
    this.fill();
    this.rosterDirty = true;
  }

  private dress(d: Driver, p: { name: string; vehicle: number; paint: number }) {
    d.name = String(p.name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 16) || `Driver ${d.id + 1}`;
    d.vehicle = clamp(Math.floor(Number(p.vehicle)) || 0, 0, VEHICLES.length - 1);
    d.paint = clamp(Math.floor(Number(p.paint)) || 0, 0, PAINTS.length - 1);
    const c = this.car(d.id);
    if (c) c.vehicle = d.vehicle;
  }

  private botName() {
    const used = new Set([...this.drivers.values()].map((d) => d.name));
    return BOT_NAMES.find((n) => !used.has(n)) ?? 'Bot';
  }

  private addDriver(sock: Sock | null, p: { name: string; vehicle: number; paint: number }): Driver {
    let id = 0;
    while (this.drivers.has(id)) id++;
    const d: Driver = {
      id, key: '', name: '', vehicle: 0, paint: 0, sock, brain: makeBrain(), queue: [], ack: 0, input: { ...NEUTRAL }, starved: 0, auto: false,
      takedowns: 0, wins: 0, ping: 0, lap: 0, lapClock: 0, bestLap: 0, topSpeed: 0, skip: false, lost: 0,
    };
    this.drivers.set(id, d);
    const c = makeCar(id, 0);
    this.world.cars.push(c);
    this.dress(d, p);
    if (this.phase === Phase.Lobby || this.phase === Phase.Results) this.gridUp();
    return d;
  }

  private drop(id: number) {
    this.drivers.delete(id);
    this.world.cars = this.world.cars.filter((c) => c.id !== id);
  }

  private car(id: number) { return this.world.cars.find((c) => c.id === id); }

  /** Keep the grid at gridSize by adding or removing bots. Never changes the field mid-race. */
  private fill() {
    if (this.phase !== Phase.Lobby && this.phase !== Phase.Results) return;
    const want = Math.max(this.gridSize, this.humans);
    while (this.drivers.size < want) {
      const used = new Set([...this.drivers.values()].map((d) => d.paint));
      const free = PAINTS.map((_, i) => i).filter((i) => !used.has(i));
      const paint = free.length ? free[Math.floor(Math.random() * free.length)] : Math.floor(Math.random() * PAINTS.length);
      this.addDriver(null, { name: this.botName(), vehicle: Math.floor(Math.random() * VEHICLES.length), paint });
    }
    while (this.drivers.size > want) {
      const bot = [...this.drivers.values()].reverse().find((d) => !d.sock);
      if (!bot) break;
      this.drop(bot.id);
    }
    if (this.phase === Phase.Lobby) this.gridUp();
  }

  private gridUp() {
    if (this.phase === Phase.Results) return;
    // Humans start behind the bots' front row so there is always someone to chase.
    const order = [...this.drivers.values()].sort((a, b) => Number(!!a.sock) - Number(!!b.sock) || a.id - b.id);
    order.forEach((d, slot) => {
      const c = this.car(d.id)!;
      const g = gridSlot(slot);
      placeCar(c, g.s, g.lat);
      resetCar(c);
      c.dist = g.dist;
      copyInput(c.input, NEUTRAL);
    });
  }

  // ------------------------------------------------------------ requests

  start(sock: Sock) {
    if (!this.isHost(sock)) return;
    if (this.phase !== Phase.Lobby && this.phase !== Phase.Results) return;
    this.setPhase(Phase.Intro);
  }

  skip(sock: Sock) {
    const d = this.members.get(sock.id)?.driver;
    if (!d || this.phase !== Phase.Intro) return;
    d.skip = true;
    if ([...this.drivers.values()].every((x) => !x.sock || x.skip)) this.setPhase(Phase.Countdown);
  }

  setGrid(sock: Sock, size: number) {
    if (!this.isHost(sock) || this.phase !== Phase.Lobby) return;
    this.gridSize = clamp(Math.floor(Number(size)) || 1, 1, MAX_PLAYERS);
    this.fill();
    this.rosterDirty = true;
  }

  /** One rule for the whole room, fixed while a race is on so nobody's car changes hands mid-corner. */
  setSteering(sock: Sock, auto: unknown) {
    if (!this.isHost(sock) || typeof auto !== 'boolean' || (this.phase !== Phase.Lobby && this.phase !== Phase.Results)) return;
    this.autoSteer = auto;
    this.rosterDirty = true;
  }

  input(sock: Sock, raw: unknown) {
    const d = this.members.get(sock.id)?.driver;
    if (!d || !(raw instanceof Uint8Array || raw instanceof ArrayBuffer)) return;
    const buf = raw instanceof ArrayBuffer ? raw : (raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer);
    for (const i of decodeInputs(buf)) {
      const last = d.queue.length ? d.queue[d.queue.length - 1].seq : d.ack;
      if (i.seq > last) d.queue.push(i);
    }
    // One input per sim tick is the speed limit, so flooding only delays the sender.
    if (d.queue.length > 14) d.queue.splice(0, d.queue.length - 4);
  }

  chat(sock: Sock, text: unknown) {
    const m = this.members.get(sock.id);
    const now = Date.now();
    if (!m?.driver || typeof text !== 'string' || now - m.chatAt < 400) return;
    const clean = text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120);
    if (!clean) return;
    m.chatAt = now;
    this.toAll('chat', { id: m.driver.id, name: m.driver.name, text: clean });
  }

  emote(sock: Sock, e: unknown) {
    const m = this.members.get(sock.id);
    const now = Date.now();
    if (!m?.driver || typeof e !== 'number' || !EMOTES[e] || now - m.chatAt < 400) return;
    m.chatAt = now;
    this.toAll('emote', { id: m.driver.id, e });
  }

  ping(sock: Sock, rtt: unknown) {
    const m = this.members.get(sock.id);
    if (!m || typeof rtt !== 'number' || !(rtt >= 0)) return;
    m.ping = Math.min(9999, Math.round(rtt));
    if (m.driver) m.driver.ping = m.ping;
  }

  // ------------------------------------------------------------ simulation

  private setPhase(p: Phase) {
    this.phase = p;
    this.rosterDirty = true;
    switch (p) {
      case Phase.Lobby: this.clock = 0; this.world.overtime = false; this.fill(); this.gridUp(); break;
      case Phase.Intro:
        this.clock = INTRO_SECONDS;
        this.world.overtime = false;
        this.fill();
        this.gridUp();
        this.leader = -1; this.fastest = Infinity;
        for (const d of this.drivers.values()) {
          Object.assign(d, { takedowns: 0, lap: 0, lapClock: 0, bestLap: 0, topSpeed: 0, skip: false });
          if (!d.sock) { d.brain = makeBrain(); d.key = ''; }
        }
        break;
      case Phase.Countdown: this.clock = COUNTDOWN_SECONDS; break;
      case Phase.Race: this.clock = ROUND_SECONDS; break;
      case Phase.Finish: this.clock = FINISH_SECONDS; this.finish(); break;
      case Phase.Results: this.clock = RESULTS_SECONDS; break;
    }
    this.sendSnapshot();
    this.sendRoster();
  }

  private finish() {
    const order = [...this.world.cars].sort(byDistance);
    this.results = order.map((c) => {
      const d = this.drivers.get(c.id)!;
      return { id: c.id, name: d.name, vehicle: d.vehicle, paint: d.paint, bot: !d.sock, dist: c.dist, takedowns: d.takedowns, bestLap: d.bestLap, topSpeed: d.topSpeed };
    });
    const win = this.drivers.get(order[0].id)!;
    win.wins++;
    // The winner must be upright for their close-up.
    if (order[0].wreck > 0) { order[0].wreck = 0; order[0].hp = 100; }
    this.toAll('results', this.results);
  }

  private get timeScale() { return this.phase === Phase.Finish ? FINISH_SCALE : 1; }

  step() {
    this.tick++;
    const p = this.phase;
    const moving = p === Phase.Race || p === Phase.Finish || p === Phase.Results;
    const dt = DT * this.timeScale;

    let humanBest = -Infinity;
    for (const d of this.drivers.values()) if (d.sock) humanBest = Math.max(humanBest, this.car(d.id)!.dist);

    for (const c of this.world.cars) {
      const d = this.drivers.get(c.id)!;
      if (d.sock) this.consume(d);
      if (!moving) { copyInput(c.input, NEUTRAL); continue; }
      const robot = !d.sock || d.auto || p !== Phase.Race;
      if (robot) drive(c, this.world, d.brain, dt, c.input, humanBest > -Infinity && p === Phase.Race ? humanBest : c.dist);
      else copyInput(c.input, d.input);
    }

    if (moving) {
      stepWorld(this.world, dt, this.sink, true);
      if (p === Phase.Race) { this.score(); for (const c of this.world.cars) this.rescue(c); }
    }

    if (p !== Phase.Lobby) {
      this.clock -= DT;
      if (p === Phase.Race && !this.world.overtime && this.clock <= 30 && ROUND_SECONDS > 45) {
        this.world.overtime = true;
        this.feed({ k: 'overtime' });
      }
      if (this.clock <= 0) this.setPhase(p === Phase.Results ? Phase.Lobby : p + 1);
    }

    if (this.tick % (this.phase === Phase.Lobby ? 12 : SNAPSHOT_EVERY) === 0) this.sendSnapshot();
    if ((this.rosterDirty && this.tick - this.rosterAt > 6) || this.tick - this.rosterAt > 120) this.sendRoster();
  }

  private consume(d: Driver) {
    const next = d.queue.shift();
    if (next) {
      d.ack = next.seq;
      copyInput(d.input, unpackInput(next));
      d.starved = 0;
      if (d.auto) { d.auto = false; this.rosterDirty = true; }
    } else if (++d.starved > 90 && !d.auto) {
      // Tab in the background or Wi-Fi gone: keep their car racing until they return.
      d.auto = true; this.rosterDirty = true;
    }
  }

  private score() {
    let lead = this.world.cars[0];
    for (const c of this.world.cars) {
      if (c.dist > lead.dist) lead = c;
      const d = this.drivers.get(c.id)!;
      d.topSpeed = Math.max(d.topSpeed, speedOf(c));
      if (c.dist > 0) d.lapClock += DT;
      const lap = Math.floor(c.dist / track.length);
      if (lap > d.lap) {
        d.lap = lap;
        if (!d.bestLap || d.lapClock < d.bestLap) d.bestLap = d.lapClock;
        if (d.lapClock < this.fastest) {
          if (this.fastest < Infinity) this.feed({ k: 'fastest', who: d.id, time: d.lapClock });
          this.fastest = d.lapClock;
        }
        d.lapClock = 0;
      }
    }
    if (lead.id === this.leader) this.leaderHeld = 0;
    else if ((this.leaderHeld += DT) > 0.6) {
      if (this.leader >= 0) this.feed({ k: 'lead', who: lead.id });
      this.leader = lead.id;
      this.leaderHeld = 0;
    }
  }

  /** There is no reverse gear: a car left stopped or turned round is put back on the road. */
  private rescue(c: Car) {
    const d = this.drivers.get(c.id)!, f = track.samples[c.i];
    const lost = c.wreck <= 0 && c.air === 0 && c.spin === 0 && this.clock < ROUND_SECONDS - 3 && (speedOf(c) < 4 || Math.cos(c.yaw - f.yaw) < -0.2);
    d.lost = lost ? d.lost + DT : 0;
    if (d.lost < 1.5) return;
    const { dist } = c;
    placeCar(c, c.s, clamp(c.lat, -4, 4), 40);
    c.dist = dist; c.ghost = 2; d.lost = 0;
  }

  private onWreck(car: Car, by: number) {
    const killer = by >= 0 && by !== car.id ? this.drivers.get(by) : undefined;
    if (killer) {
      const k = this.car(by)!;
      k.nitro = 100; k.hp = Math.min(100, k.hp + 40);
      if (this.phase === Phase.Race) { killer.takedowns++; this.rosterDirty = true; }
      this.feed({ k: 'takedown', by, who: car.id, x: car.x, z: car.z });
    } else this.feed({ k: 'wreck', who: car.id, x: car.x, z: car.z });
  }

  // ------------------------------------------------------------ output

  private toAll: Emit = (event, ...args) => { for (const m of this.members.values()) m.sock.emit(event, ...args); };

  private feed(f: Feed) { this.toAll('feed', f); }

  private info(): RoomInfo {
    return {
      code: this.code, phase: this.phase, gridSize: this.gridSize, autoSteer: this.autoSteer, host: this.host?.id ?? -1,
      watching: this.members.size - this.humans, joined: this.humans,
      roster: [...this.drivers.values()].map((d) => ({
        id: d.id, name: d.name, vehicle: d.vehicle, paint: d.paint, bot: !d.sock, auto: d.auto, takedowns: d.takedowns, wins: d.wins, ping: d.ping,
      })),
    };
  }

  private sendRoster() {
    this.rosterDirty = false;
    this.rosterAt = this.tick;
    this.toAll('room', this.info());
  }

  private sendSnapshot() {
    if (!this.members.size) return;
    const body = encodeSnapshot({
      tick: this.tick, phase: this.phase, overtime: this.world.overtime, clock: this.clock, timeScale: this.timeScale, cars: this.world.cars,
    });
    for (const m of this.members.values()) m.sock.volatile.emit('snap', personalise(body, m.driver?.ack ?? 0, m.driver?.queue.length ?? 0));
  }
}
