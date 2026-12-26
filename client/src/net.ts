import { io, type Socket } from 'socket.io-client';
import { encodeInputs, type ClientToServer, type SeqInput, type ServerInfo, type ServerToClient } from '../../shared/protocol.ts';
import { PeerSocket } from './p2p.ts';

/** True in the static build (`npm run build:pages`), where there is no server to talk to. */
export const STATIC = import.meta.env.MODE === 'pages';

const roomFromUrl = () => (new URLSearchParams(location.search).get('room') ?? '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 12);

/** The static site is public, so a visitor without an invite gets a private room of their own. */
const freshRoom = () => {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => letters[b % letters.length]).join('');
};

/** With a server: WebSocket first, then plain HTTP for company proxies that refuse WebSockets. Always talks to the origin that served the page, so LAN IPs, localhost and https://*.app.github.dev all just work. */
export class Net {
  /** came through a link that names a room */
  readonly invited = roomFromUrl() !== '';
  room = roomFromUrl() || (STATIC ? freshRoom() : '');
  readonly peer = STATIC ? new PeerSocket(this.room, this.invited) : null;
  readonly sock = (this.peer ?? io(window.location.origin, { transports: ['websocket', 'polling'], tryAllTransports: true, reconnectionDelay: 500, reconnectionDelayMax: 3000 })) as Socket<ServerToClient, ClientToServer>;
  ping = 0;

  constructor() {
    setInterval(() => {
      if (!this.sock.connected) return;
      const t = performance.now();
      this.sock.volatile.emit('hb', this.ping, () => { const r = performance.now() - t; this.ping = this.ping ? this.ping * 0.7 + r * 0.3 : r; });
    }, 1000);
  }

  /** Put the room in the address bar, so a reload comes back to it. */
  pin() { const url = new URL(location.href); url.searchParams.set('room', this.room); history.replaceState(null, '', url); }

  sendInputs(list: SeqInput[]) { if (list.length && this.sock.connected) this.sock.emit('input', encodeInputs(list)); }

  /** The link to share. localhost is useless to anyone else, so swap in the LAN or Codespaces address. */
  async inviteUrl() {
    if (STATIC) return `${location.origin}${location.pathname}?room=${this.room}`;
    let base = location.origin;
    if (/^(localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(location.hostname)) {
      try { base = ((await (await fetch('/api/info')).json()) as ServerInfo).best; } catch { /* keep origin */ }
    }
    return base + '/' + (this.room && this.room !== 'MAIN' ? `?room=${this.room}` : '');
  }
}
