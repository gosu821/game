import type { DataConnection, Peer as PeerType, PeerJSOption } from 'peerjs';
import { Hub, cleanCode, type HubSock } from '../../server/hub.ts';
import type { ClientToServer, ServerToClient } from '../../shared/protocol.ts';

/**
 * Multiplayer without a server, for static hosting such as GitHub Pages.
 *
 * Whoever opens a room first claims its name on a public signalling broker and runs the real game
 * server (server/hub.ts) inside their tab. Everyone else connects straight to that tab over WebRTC.
 * If the host leaves, the others race to claim the name and carry on in a fresh room.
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
  heard = performance.now();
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
    this.heard = performance.now();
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

interface Local { connect: () => void; disconnect: () => void; reconnect: () => void; hosting: (v: 'host' | 'guest' | 'offline') => void }
type ClientEnd = End<ServerToClient & Local, ClientToServer>;

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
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

  constructor(private code: string) { this.code = cleanCode(code); void this.run(); }

  on<E extends keyof (ServerToClient & Local)>(event: E, f: (ServerToClient & Local)[E]) { this.bus.on(event, f); return this; }
  emit: ClientEnd['emit'] = (e, ...a) => { this.end?.emit(e, ...a); };

  private get peerId() { return `midnight-apex-v1-${this.code}`; }

  private async run() {
    const { Peer } = await import('peerjs');
    const opts: PeerJSOption = { debug: 0 };
    if (import.meta.env.VITE_BROKER) { const u = new URL(import.meta.env.VITE_BROKER as string); Object.assign(opts, { host: u.hostname, port: Number(u.port), path: u.pathname, secure: u.protocol === 'https:', config: { iceServers: [] } }); }
    const open = (id: string) => new Promise<PeerType | 'taken' | 'unreachable'>((res) => {
      const p = new Peer(id, opts);
      const fail = (why: 'taken' | 'unreachable') => { p.destroy(); res(why); };
      const t = setTimeout(() => fail('unreachable'), 7000);
      p.once('open', () => { clearTimeout(t); res(p); });
      p.once('error', (e) => { clearTimeout(t); fail(e.type === 'unavailable-id' ? 'taken' : 'unreachable'); });
    });

    let me: PeerType | null = null;
    for (let misses = 0; ; ) {
      const host = await open(this.peerId);
      if (host === 'unreachable') {
        // No broker: a solo race against bots still works. Someone who was already playing with others keeps trying.
        if (this.everOnline && ++misses < 4) { await wait(1500); continue; }
        await this.host(null);
        return;
      }
      if (host !== 'taken') { await this.host(host); return; }
      misses = 0;
      if (!me || me.destroyed || me.disconnected) { me?.destroy(); const p = await open(`${this.peerId}-${newId()}`); me = typeof p === 'string' ? null : p; }
      if (me) await this.join(me);
      // Spread out, so that one of the survivors becomes the new host and the rest find it.
      await wait(200 + Math.random() * 900);
    }
  }

  private up(end: ClientEnd, role: 'host' | 'guest' | 'offline') {
    this.end = end;
    // forward everything the far side says to whoever subscribed here
    end.fire = (event, args) => this.bus.fire(event, args);
    this.connected = true;
    this.bus.fire('hosting', [role]);
    this.bus.fire('connect', []);
    if (this.everOnline) this.bus.fire('reconnect', []);
    this.everOnline = true;
  }

  private down() { this.end = null; if (this.connected) { this.connected = false; this.bus.fire('disconnect', []); } }

  /** Join an existing host. Resolves when that link is gone. */
  private join(me: PeerType) {
    return new Promise<void>((res) => {
      const conn = me.connect(this.peerId, { serialization: 'raw', reliable: true });
      let done = false, watch: ReturnType<typeof setInterval> | undefined;
      const finish = () => { if (done) return; done = true; clearTimeout(t); clearInterval(watch); me.off('error', finish); conn.close(); this.down(); res(); };
      const t = setTimeout(finish, 9000);
      me.on('error', finish); // peer-unavailable: the name is still held, but nobody is there
      conn.on('close', finish); conn.on('error', finish);
      conn.on('open', () => {
        clearTimeout(t);
        const end: ClientEnd = new End(newId(), (f) => { if (conn.open) void conn.send(f); }, 'snap', () => conn.dataChannel?.bufferedAmount ?? 0);
        conn.on('data', (d) => end.receive(d));
        watch = setInterval(() => { if (performance.now() - end.heard > 6000) finish(); }, 1000);
        this.up(end, 'guest');
      });
    });
  }

  /** Run the game server in this tab. Stays up until the tab closes. */
  private async host(peer: PeerType | null) {
    const hub = new Hub();
    steadyClock(() => hub.tick());

    const attach = (conn: DataConnection) => conn.on('open', () => {
      const end = new End<ClientToServer, ServerToClient>(newId(), (f) => { if (conn.open) void conn.send(f); }, 'input', () => conn.dataChannel?.bufferedAmount ?? 0);
      const close = hub.connect(end as HubSock);
      conn.on('data', (d) => { if ((d instanceof ArrayBuffer ? d.byteLength : String(d).length) <= MAX_FRAME) end.receive(d); });
      const watch = setInterval(() => { if (performance.now() - end.heard > 12000) conn.close(); }, 2000);
      const gone = () => { clearInterval(watch); close(); };
      conn.once('close', gone); conn.once('error', gone);
    });
    if (peer) {
      peer.on('connection', attach);
      // Players already here do not need the broker, but newcomers do.
      peer.on('disconnected', () => { setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, 2000); });
      peer.on('error', () => {});
      addEventListener('pagehide', () => peer.destroy());
      addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
    }

    // our own seat uses the same messages, minus the network
    let near: ClientEnd, far: End<ClientToServer, ServerToClient>;
    near = new End('self', (f) => queueMicrotask(() => far.receive(f)), 'snap');
    far = new End('self', (f) => queueMicrotask(() => near.receive(f)), 'input');
    hub.connect(far as HubSock);
    this.up(near, peer ? 'host' : 'offline');
  }
}
