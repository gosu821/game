import { DT } from '../shared/physics.ts';
import { MAX_PLAYERS, type ClientToServer } from '../shared/protocol.ts';
import { Room, type Sock } from './room.ts';

export interface HubSock extends Sock {
  on<E extends keyof ClientToServer>(event: E, f: ClientToServer[E]): unknown;
}

export const cleanCode = (v: unknown) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 12) || 'MAIN';

/** All rooms and their clock. Runs in Node behind Socket.io, or inside the host's browser on the static site. */
export class Hub {
  readonly rooms = new Map<string, Room>();
  private last = performance.now();
  private acc = 0;

  /** Full rooms spill over into MAIN-2, MAIN-3, ... */
  private roomFor(code: string): Room {
    for (let n = 1; ; n++) {
      const c = n === 1 ? code : `${code}-${n}`;
      const r = this.rooms.get(c);
      if (!r) { const made = new Room(c); this.rooms.set(c, made); return made; }
      if (r.members.size < MAX_PLAYERS) return r;
    }
  }

  /** Wire up a connection. Call the returned function when it closes. */
  connect(sock: HubSock, owner = false): () => void {
    let room: Room | null = null;
    sock.on('hello', (code, ack) => {
      if (typeof ack !== 'function') return;
      room?.remove(sock);
      room = this.roomFor(cleanCode(code));
      ack(room.code);
      room.add(sock, owner);
    });
    sock.on('join', (p, ack) => {
      if (typeof ack !== 'function') return;
      ack(room && p && typeof p === 'object' ? room.join(sock, { ...p }) : -1);
    });
    sock.on('look', (p) => { if (p && typeof p === 'object') room?.look(sock, { ...p }); });
    sock.on('leaveGrid', () => room?.release(sock));
    sock.on('start', () => room?.start(sock));
    sock.on('skip', () => room?.skip(sock));
    sock.on('grid', (n) => room?.setGrid(sock, n));
    sock.on('steering', (auto) => room?.setSteering(sock, auto));
    sock.on('input', (b) => room?.input(sock, b));
    sock.on('chat', (t) => room?.chat(sock, t));
    sock.on('emote', (e) => room?.emote(sock, e));
    sock.on('hb', (rtt, ack) => { room?.ping(sock, rtt); if (typeof ack === 'function') ack(); });
    return () => { room?.remove(sock); room = null; };
  }

  tick() {
    const now = performance.now();
    this.acc = Math.min(this.acc + (now - this.last) / 1000, 0.25);
    this.last = now;
    while (this.acc >= DT) {
      this.acc -= DT;
      for (const [code, r] of this.rooms) {
        // An empty room lingers long enough to survive a reload or a Wi-Fi blip.
        r.idle = r.members.size ? 0 : r.idle + DT;
        if (r.idle > 20) { this.rooms.delete(code); continue; }
        r.step();
      }
    }
  }
}
