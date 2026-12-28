import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { io, type Socket } from 'socket.io-client';
import { Sim } from '../client/src/sim.ts';
import { MAX_PLAYERS, Phase, decodeSnapshot, encodeInputs, type ClientToServer, type Feed, type ResultRow, type RoomInfo, type SeqInput, type ServerToClient, type Snapshot } from '../shared/protocol.ts';

/** Drives the real server process over real sockets: one port for the page and the game. */
const ROOT = path.resolve(import.meta.dirname, '..');
let server: ChildProcess, base = '', log = '';
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until<T>(what: string, f: () => T | undefined | null | false, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = f(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(15); }
}

class Client {
  sock: Socket<ServerToClient, ClientToServer>;
  code = ''; id = -1; room: RoomInfo | null = null; snap: Snapshot | null = null;
  snaps = 0; feed: Feed[] = []; results: ResultRow[] = []; chat: string[] = [];
  /** remote: looks like it came from another machine */
  constructor(remote = false) {
    this.sock = io(base, { extraHeaders: remote ? { 'x-forwarded-for': '10.0.0.9' } : undefined, transports: ['websocket'], forceNew: true, reconnection: false });
    this.sock.on('room', (r) => { this.room = r; });
    this.sock.on('snap', (b) => { this.snap = decodeSnapshot(toArrayBuffer(b)); this.snaps++; });
    this.sock.on('feed', (f) => this.feed.push(f));
    this.sock.on('results', (r) => { this.results = r; });
    this.sock.on('chat', (m) => this.chat.push(`${m.name}: ${m.text}`));
  }
  async enter(room: string) { this.code = await new Promise((r) => this.sock.emit('hello', room, r)); return this; }
  async join(name: string, vehicle = 0, key?: string) { this.id = await new Promise((r) => this.sock.emit('join', { name, vehicle, paint: 1, key }, r)); return this.id; }
  car(id = this.id) { return this.snap?.cars.find((c) => c.id === id); }
  phase(p: Phase, ms?: number) { return until(`phase ${Phase[p]}`, () => this.snap?.phase === p, ms); }
}
// Node hands binary frames over as Buffers; browsers get ArrayBuffers.
const toArrayBuffer = (b: ArrayBuffer | Uint8Array) => (b instanceof ArrayBuffer ? b : (b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer));

const open: Client[] = [];
const connect = async (room: string, remote = false) => { const c = new Client(remote); open.push(c); return c.enter(room); };

before(async () => {
  const port = await new Promise<number>((res) => { const s = createServer().listen(0, () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { cwd: ROOT, env: { ...process.env, PORT: String(port), ROUND_SECONDS: '5', INTRO_SECONDS: '0.5', CODESPACE_NAME: 'demo-space', GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: 'app.github.dev' } });
  server.stdout!.on('data', (d) => (log += d)); server.stderr!.on('data', (d) => (log += d));
  await until('server start', () => log.includes('is live') || (server.exitCode !== null && (() => { throw new Error(log); })()), 15000);
});
after(() => { for (const c of open) c.sock.disconnect(); server.kill(); });

describe('one port', () => {
  it('serves the page, the API and a clean 404 for missing clips', async () => {
    const page = await fetch(base + '/?room=X');
    assert.equal(page.status, 200);
    const html = await page.text();
    const js = html.match(/src="(\/build\/[^"]+\.js)"/)![1];
    const bundle = await fetch(base + js);
    assert.equal(bundle.status, 200);
    assert.doesNotMatch(await bundle.text(), /localhost:\d/, 'client must not hardcode a host');
    assert.equal((await (await fetch(base + '/healthz')).json()).ok, true);
    assert.equal((await fetch(base + '/assets/higgsfield/nope.mp4')).status, 404);
    const slots = await (await fetch(base + '/api/cinematics')).json();
    assert.deepEqual(Object.keys(slots).sort(), ['billboard', 'intro', 'monolith', 'skyline', 'victory']);
  });
  it('announces the Codespaces URL and how to make it public', async () => {
    const info = await (await fetch(base + '/api/info')).json();
    assert.match(info.best, /^https:\/\/demo-space-\d+\.app\.github\.dev$/);
    assert.match(log, /gh codespace ports visibility \d+:public -c demo-space/);
  });
});

describe('rooms', { concurrency: true }, () => {
  it('runs a whole round for two players, then a rematch', async () => {
    const a = await connect('duel'), b = await connect('duel'); // in this order: the first one in is the host
    assert.equal(a.code, 'DUEL');
    await a.join('Ada', 1); await b.join('  Bo\u0007 ', 99);
    assert.notEqual(a.id, b.id);
    const row = await until('roster', () => b.room?.roster.find((r) => r.id === b.id && !r.bot));
    assert.equal(row.name, 'Bo');
    assert.equal(row.vehicle, 3, 'vehicle index is clamped');
    a.sock.emit('start');
    await a.phase(Phase.Countdown);
    const x0 = a.car()!.x, z0 = a.car()!.z;
    let seq = 0;
    const throttle = setInterval(() => { a.sock.emit('input', encodeInputs([{ seq: ++seq, steer: 0, flags: 1 }, { seq: ++seq, steer: 0, flags: 1 }])); b.sock.emit('input', encodeInputs([{ seq, steer: 0, flags: 0 }])); }, 33);
    await a.phase(Phase.Race);
    const n0 = a.snaps, t0 = Date.now();
    await sleep(2500);
    const hz = (a.snaps - n0) / ((Date.now() - t0) / 1000);
    assert.ok(hz > 26 && hz < 34, `snapshot rate ${hz.toFixed(1)} Hz`);
    const moved = Math.hypot(a.car()!.x - x0, a.car()!.z - z0);
    assert.ok(moved > 25, `throttle moved the car ${moved.toFixed(1)} m`);
    assert.ok(a.snap!.ack > 50, 'server acknowledges inputs');
    await a.phase(Phase.Finish); assert.ok(a.snap!.timeScale < 0.5, 'slow motion');
    await a.phase(Phase.Results);
    clearInterval(throttle);
    assert.equal(a.results.length, 8);
    assert.ok(a.results[0].dist >= a.results[7].dist);
    b.sock.emit('start'); await sleep(200);
    assert.equal(a.snap!.phase, Phase.Results, 'only the host can call a rematch');
    a.sock.emit('start');
    await a.phase(Phase.Countdown);
    assert.ok(Math.abs(a.car()!.dist) < 120, 'rematch puts everyone back on the grid');
  });

  it('seats 16 people, then spills the 17th into a second room', async () => {
    const all = await Promise.all(Array.from({ length: MAX_PLAYERS }, () => connect('full')));
    const ids = await Promise.all(all.map((c, i) => c.join(`P${i}`)));
    assert.equal(new Set(ids).size, MAX_PLAYERS);
    assert.ok(ids.every((i) => i >= 0));
    const extra = await connect('full');
    assert.equal(extra.code, 'FULL-2');
    await until('full roster', () => all[0].room?.joined === MAX_PLAYERS && all[0].room.roster.every((r) => !r.bot));
  });

  it('lets people drop in mid-race and hands the car to a bot when they leave', async () => {
    const a = await connect('drop'); await a.join('Host');
    a.sock.emit('start'); await a.phase(Phase.Race); await sleep(1500);
    const late = await connect('drop'); await late.join('Late');
    const taken = await until('late car', () => late.car());
    assert.ok(taken.dist > 0, 'late joiner is already up to speed');
    await until('roster', () => a.room?.roster.some((r) => r.name === 'Late' && !r.bot));
    assert.equal(a.room!.roster.length, 8, 'grid size does not change');
    late.sock.disconnect();
    await until('bot takeover', () => a.room?.roster.find((r) => r.id === late.id)?.bot);
    assert.ok(a.car(late.id), 'their car stays in the race');
    await until('autopilot for a silent tab', () => a.room?.roster.find((r) => r.id === a.id)?.auto);
  });

  it('lets only the host run the room, and passes the job on', async () => {
    const a = await connect('boss'), b = await connect('boss'), c = await connect('boss');
    await b.join('Bo', 0, 'k-b');
    await until('first seated hosts', () => b.room?.host === b.id);
    await a.join('Ada', 0, 'k-a'); await c.join('Chi', 0, 'k-c');
    await until('the opener takes over once seated', () => c.room?.host === a.id);
    b.sock.emit('start'); b.sock.emit('grid', 3); await sleep(300);
    assert.equal(b.snap!.phase, Phase.Lobby); assert.equal(b.room!.gridSize, 8);
    b.sock.emit('steering', true); await sleep(200); assert.equal(b.room!.autoSteer, false, 'a guest cannot change the steering');
    a.sock.emit('grid', 5); await until('grid size', () => b.room?.gridSize === 5);
    a.sock.emit('steering', true); await until('everyone gets auto-steer', () => b.room?.autoSteer && c.room?.autoSteer);
    a.sock.disconnect(); await until('next in line', () => c.room?.host === b.id);
    const back = await connect('boss'); await back.join('Ada', 0, 'k-a');
    await until('the opener is host again after a reload', () => c.room?.host === back.id);
    assert.equal(c.room!.autoSteer, true, 'the choice outlives a change of host');
    back.sock.emit('start'); await c.phase(Phase.Race);
    back.sock.emit('steering', false); await sleep(300); assert.equal(c.room!.autoSteer, true, 'fixed while racing');
  });

  it('makes the machine that runs the game the host, even when it joins last', async () => {
    const guest = await connect('owner', true); await guest.join('Guest');
    await until('guest hosts an empty room', () => guest.room?.host === guest.id);
    const owner = await connect('owner'); await owner.join('Owner');
    await until('owner takes over', () => guest.room?.host === owner.id);
    guest.sock.emit('start'); await sleep(200);
    assert.equal(guest.snap!.phase, Phase.Lobby);
    owner.sock.emit('start'); await guest.phase(Phase.Countdown);
  });

  it('gives a dropped player their own car back', async () => {
    const a = await connect('back'); await a.join('Ada', 2, 'tab-1');
    a.sock.emit('start'); await a.phase(Phase.Race); await sleep(400);
    a.sock.disconnect();
    await sleep(300); // the room is empty now, and must still be there
    const b = await connect('back');
    assert.equal(await b.join('Ada', 0, 'tab-1'), a.id);
    const row = await until('roster', () => b.room?.roster.find((r) => r.id === a.id && !r.bot));
    assert.equal(row.vehicle, 2);
    assert.equal((await until('snapshot', () => b.snap)).phase, Phase.Race, 'the race carried on');
  });

  it('shrugs off malformed and abusive messages', async () => {
    const a = await connect('fuzz'); await a.join('');
    const raw = a.sock as unknown as { emit(e: string, ...x: unknown[]): void };
    for (const v of [null, 7, 'x', {}, [], new Uint8Array(3), new Uint8Array(4000)]) { raw.emit('input', v); raw.emit('look', v); raw.emit('grid', v); raw.emit('steering', v); raw.emit('chat', v); raw.emit('emote', v); raw.emit('join', v); raw.emit('hello', v); raw.emit('hb', v); }
    raw.emit('start'); await a.phase(Phase.Race);
    raw.emit('input', encodeInputs([{ seq: 4294967295, steer: -128, flags: 255 }]));
    for (let i = 0; i < 40; i++) raw.emit('chat', 'spam ' + i);
    await sleep(500);
    assert.ok(a.chat.length <= 2, 'chat is rate limited');
    assert.ok(a.snap!.cars.every((c) => Number.isFinite(c.x) && Number.isFinite(c.z)));
    assert.equal((await fetch(base + '/healthz')).status, 200);
  });

  it('predicts smoothly over a 90 ms link with jitter', async () => {
    const c = await connect('lag'); await c.join('Lag');
    const sim = new Sim(); sim.setMe(c.id);
    // in-order delivery with 45 ms each way plus up to 15 ms of jitter, like TCP over busy Wi-Fi
    const link = () => { let free = 0; return (f: () => void) => { const at = Math.max(free, performance.now() + 45 + Math.random() * 15); free = at; setTimeout(f, at - performance.now()); }; };
    const down = link(), up = link();
    c.sock.on('snap', (b) => { const copy = toArrayBuffer(b).slice(0); down(() => sim.receive(copy)); });
    const send = (l: SeqInput[]) => { if (l.length) { const p = encodeInputs(l); up(() => c.sock.emit('input', p)); } };
    let last = performance.now(), maxStep = 0, frames = 0, worst = 0, prev: { x: number; z: number; v: number } | null = null;
    const loop = setInterval(() => {
      const now = performance.now(), dt = Math.min((now - last) / 1000, 0.25); last = now;
      const t = now / 1000;
      send(sim.update(dt, { steer: Math.sin(t * 2.2) * 0.35, throttle: 1, brake: 0, nitro: Math.sin(t) > 0.4, drift: false }));
      const p = sim.pose(c.id);
      if (!p || sim.phase !== Phase.Race || sim.clock > 4.2) { prev = null; return; }
      if (prev) { const jump = Math.abs(Math.hypot(p.pos.x - prev.x, p.pos.z - prev.z) - ((prev.v + p.speed) / 2) * dt); maxStep = Math.max(maxStep, jump); }
      prev = { x: p.pos.x, z: p.pos.z, v: p.speed };
      worst = Math.max(worst, sim.correction); frames++;
    }, 16);
    c.sock.emit('start');
    await c.phase(Phase.Finish, 14000);
    clearInterval(loop);
    assert.ok(frames > 120, `${frames} frames`);
    assert.ok(worst < 0.6, `mean correction peaked at ${worst.toFixed(3)} m`);
    assert.ok(maxStep < 0.9, `largest visible jump ${maxStep.toFixed(3)} m`);
    console.log(`      latency run: ${frames} frames, correction peak ${(worst * 100).toFixed(1)} cm, largest visual hitch ${(maxStep * 100).toFixed(1)} cm`);
  });
});
