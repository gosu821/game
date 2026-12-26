import type { DataConnection, Peer as PeerType, PeerJSOption } from 'peerjs';
import { Hub, cleanCode, type HubSock } from '../../server/hub.ts';
import type { ClientToServer, ServerToClient } from '../../shared/protocol.ts';

/**
 * Multiplayer without a server, for static hosting such as GitHub Pages.
 *
 * Whoever opens a room first claims its name on a public signalling broker and runs the real game
 * server (server/hub.ts) inside their tab. Everyone else connects straight to that tab over WebRTC.
 * If the host leaves, the others race to claim the name and carry on in a fresh room.
 * A tab that cannot reach the broker plays alone against bots and keeps trying in the background.
 */
type Fn = (...args: never[]) => unknown;
type Frame = string | ArrayBuffer;
type Args<F> = F extends (...a: infer A) => unknown ? A : never;

const MAX_BUFFER = 64 * 1024; // about half a second of snapshots
const MAX_FRAME = 16 * 1024;

/** One end of a link. Speaks JSON [event, args, ackId], with bare binary frames for the 30 Hz traffic. */
class End<In, Out> {
  private handlers = new Map<string, Fn[]>();
  private acks = new Map<number, Fn>();
  private n = 0;
  /** watchdog ticks since the far side last spoke. Counting ticks, not time, forgives a tab that froze. */
  quiet = 0;
  readonly volatile = { emit: <E extends keyof Out>(event: E, ...args: Args<Out[E]>) => { if (this.buffered() < MAX_BUFFER) this.emit(event, ...args); } };

  constructor(readonly id: string, private send: (f: Frame) => void, private binaryIn: keyof In & string, private buffered: () => number = () => 0) {}

  on<E extends keyof In>(event: E, f: In[E]) { const k = String(event); this.handlers.set(k, [...(this.handlers.get(k) ?? []), f as Fn]); return this; }

  readonly emit = <E extends keyof Out>(event: E, ...args: Args<Out[E]>) => {
    const list = args as unknown[];
    if (list[0] instanceof ArrayBuffer) { this.send(list[0]); return; }
    const ack = list.at(-1);
    if (typeof ack === 'function') { this.acks.set(++this.n, ack as Fn); this.send(JSON.stringify([event, list.slice(0, -1), this.n])); }
    else this.send(JSON.stringify([event, list]));
  };

  fire(event: string, args: unknown[]) { for (const f of this.handlers.get(event) ?? []) (f as (...a: unknown[]) => unknown)(...args); }

  receive(f: unknown) {
    this.quiet = 0;
    if (f instanceof ArrayBuffer) { this.fire(this.binaryIn, [f]); return; }
    if (typeof f !== 'string') return;
    let m: unknown;
    try { m = JSON.parse(f); } catch { return; }
    if (!Array.isArray(m) || !Array.isArray(m[1])) return;
    const [event, args, ack] = m as [unknown, unknown[], unknown];
    if (event === '#') { const id = Number(ack), cb = this.acks.get(id); this.acks.delete(id); (cb as ((...a: unknown[]) => unknown) | undefined)?.(...args); return; }
    this.fire(String(event), typeof ack === 'number' ? [...args, (...r: unknown[]) => this.send(JSON.stringify(['#', r, ack]))] : args);
  }
}

/** solo: playing, name not claimed yet. offline: same, and the broker did not answer. moving: leaving a solo room for the real one.
 * blocked: the room answered, but no route to it was found. */
export type Role = 'host' | 'guest' | 'solo' | 'offline' | 'moving' | 'blocked';
interface Local { connect: () => void; disconnect: () => void; reconnect: () => void; hosting: (v: Role) => void }
type ClientEnd = End<ServerToClient & Local, ClientToServer>;

const ANSWER_MS = 15000; // a slow laptop compiling shaders can take ten seconds to open a socket

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/**
 * A deadline that only counts time in which the page was running. Building the scene can freeze a tab for many
 * seconds, and a plain setTimeout would then fire ahead of the answer that is already waiting in the queue.
 */
function patience(ms: number, f: () => void) {
  let left = Math.ceil(ms / 1000);
  const t = setInterval(() => { if (--left <= 0) { clearInterval(t); f(); } }, 1000);
  return () => clearInterval(t);
}
const newId = () => Math.random().toString(36).slice(2);

/** Timers in a worker keep their pace when the host switches to another tab. */
function steadyClock(f: () => void) {
  const url = URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 8)'], { type: 'text/javascript' }));
  const w = new Worker(url);
  w.onmessage = f;
  return () => { w.terminate(); URL.revokeObjectURL(url); };
}

/** Same surface as the Socket.io client, as far as this game uses it. */
export class PeerSocket {
  connected = false;
  private end: ClientEnd | null = null;
  private bus: ClientEnd = new End('bus', () => {}, 'snap');
  private everOnline = false;
  readonly io = { on: (_: 'reconnect', f: () => void) => { this.bus.on('reconnect', f); } };
  readonly volatile: ClientEnd['volatile'] = { emit: (e, ...a) => this.end?.volatile.emit(e, ...a) };

  constructor(private code: string, private invited: boolean) { this.code = cleanCode(code); void this.run(); }

  on<E extends keyof (ServerToClient & Local)>(event: E, f: (ServerToClient & Local)[E]) { this.bus.on(event, f); return this; }
  emit: ClientEnd['emit'] = (e, ...a) => { this.end?.emit(e, ...a); };

  /** latest news, for a page that was still loading when it came */
  role: Role | null = null;
  private say(role: Role) { this.role = role; this.bus.fire('hosting', [role]); }

  private get peerId() { return `midnight-apex-v1-${this.code}`; }

  private async run() {
    const { Peer, util } = await import('peerjs');
    // Several STUN servers, so tabs on different networks can find a route even if one is blocked. The defaults include a TURN relay.
    const { iceServers } = util.defaultConfig;
    const opts: PeerJSOption = { debug: 0, config: { ...util.defaultConfig, iceServers: [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun1.l.google.com:19302'] }, ...iceServers] } };
    if (import.meta.env.VITE_BROKER) { const u = new URL(import.meta.env.VITE_BROKER as string); Object.assign(opts, { host: u.hostname, port: Number(u.port), path: u.pathname, secure: u.protocol === 'https:', config: { iceServers: [] } }); }
    const open = (id: string) => new Promise<PeerType | 'taken' | 'unreachable'>((res) => {
      const p = new Peer(id, opts);
      const fail = (why: 'taken' | 'unreachable') => { p.destroy(); res(why); };
      const stop = patience(ANSWER_MS, () => fail('unreachable'));
      p.once('open', () => { stop(); res(p); });
      p.once('error', (e) => { stop(); fail(e.type === 'unavailable-id' ? 'taken' : 'unreachable'); });
    });

    let me: PeerType | null = null;
    // Nobody can be waiting in a room we just made up, so play at once and claim the name meanwhile.
    let own = this.invited ? null : this.openRoom('solo');
    for (let misses = 0; ; ) {
      const got = await open(this.peerId);
      if (got === 'unreachable') {
        misses++;
        if (own ? misses === 2 : misses >= (this.everOnline ? 4 : 2)) { if (own) this.say('offline'); else own = this.openRoom('offline'); }
        await wait(own && misses > 1 ? 5000 : 1500);
        continue;
      }
      if (got !== 'taken') { if (own) this.say('host'); else own = this.openRoom('host'); this.accept(got, own.hub); return; }
      misses = 0;
      if (own) {
        // Someone else opened this room while we were cut off. Finish the current race, then go to them.
        if (own.busy()) { await wait(2000); continue; }
        own.close(); own = null;
        this.down();
        this.say('moving');
      }
      if (!me || me.destroyed || me.disconnected) { me?.destroy(); const p = await open(`${this.peerId}-${newId()}`); me = typeof p === 'string' ? null : p; }
      if (me) await this.join(me);
      // Spread out, so that one of the survivors becomes the new host and the rest find it.
      await wait(200 + Math.random() * 900);
    }
  }

  private up(end: ClientEnd, role: Role) {
    this.end = end;
    // forward everything the far side says to whoever subscribed here
    end.fire = (event, args) => this.bus.fire(event, args);
    this.connected = true;
    this.say(role);
    this.bus.fire('connect', []);
    if (this.everOnline) this.bus.fire('reconnect', []);
    this.everOnline = true;
  }

  private down() { this.end = null; if (this.connected) { this.connected = false; this.bus.fire('disconnect', []); } }

  /** Join an existing host. Resolves when that link is gone. */
  private join(me: PeerType) {
    return new Promise<void>((res) => {
      const conn = me.connect(this.peerId, { serialization: 'raw', reliable: true });
      let done = false, opened = false, watch: ReturnType<typeof setInterval> | undefined;
      const finish = () => { if (done) return; done = true; stop(); clearInterval(watch); me.off('error', finish);
        if (!opened && conn.peerConnection?.remoteDescription) this.say('blocked');
        conn.close(); this.down(); res(); };
      const stop = patience(ANSWER_MS, finish);
      me.on('error', finish); // peer-unavailable: the name is still held, but nobody is there
      conn.on('close', finish); conn.on('error', finish);
      conn.on('open', () => {
        stop(); opened = true;
        const end: ClientEnd = new End(newId(), (f) => { if (conn.open) void conn.send(f); }, 'snap', () => conn.dataChannel?.bufferedAmount ?? 0);
        conn.on('data', (d) => end.receive(d));
        watch = setInterval(() => { if (++end.quiet > 6) finish(); }, 1000);
        this.up(end, 'guest');
      });
    });
  }

  /** Run the game server in this tab and take a place in it, using the same messages minus the network. */
  private openRoom(role: Role) {
    const hub = new Hub(), stop = steadyClock(() => hub.tick());
    let near: ClientEnd, far: End<ClientToServer, ServerToClient>, open = true;
    near = new End('self', (f) => queueMicrotask(() => far.receive(f)), 'snap');
    far = new End('self', (f) => queueMicrotask(() => { if (open) near.receive(f); }), 'input');
    const leave = hub.connect(far as HubSock);
    this.up(near, role);
    return { hub, busy: () => [...hub.rooms.values()].some((r) => r.phaseName !== 'Lobby' && r.phaseName !== 'Results'), close: () => { open = false; leave(); stop(); } };
  }

  /** Let others in, until the tab closes. */
  private accept(peer: PeerType, hub: Hub) {
    peer.on('connection', (conn: DataConnection) => conn.on('open', () => {
      const end = new End<ClientToServer, ServerToClient>(newId(), (f) => { if (conn.open) void conn.send(f); }, 'input', () => conn.dataChannel?.bufferedAmount ?? 0);
      const close = hub.connect(end as HubSock);
      conn.on('data', (d) => { if ((d instanceof ArrayBuffer ? d.byteLength : String(d).length) <= MAX_FRAME) end.receive(d); });
      const watch = setInterval(() => { if (++end.quiet > 9) conn.close(); }, 2000);
      const gone = () => { clearInterval(watch); close(); };
      conn.once('close', gone); conn.once('error', gone);
    }));
    // Players already here do not need the broker, but newcomers do.
    peer.on('disconnected', () => { setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, 2000); });
    peer.on('error', () => {});
    addEventListener('pagehide', () => peer.destroy());
    addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
  }
}
