import { io, type Socket } from 'socket.io-client';
import { encodeInputs, type ClientToServer, type SeqInput, type ServerInfo, type ServerToClient } from '../../shared/protocol.ts';

/** Always talks to the origin that served the page, so LAN IPs, localhost and https://*.app.github.dev all just work. */
export class Net {
  readonly sock: Socket<ServerToClient, ClientToServer> = io(window.location.origin, { transports: ['websocket', 'polling'], reconnectionDelay: 500, reconnectionDelayMax: 3000 });
  ping = 0;
  room = (new URLSearchParams(location.search).get('room') ?? '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 12);

  constructor() {
    setInterval(() => {
      if (!this.sock.connected) return;
      const t = performance.now();
      this.sock.volatile.emit('hb', this.ping, () => { const r = performance.now() - t; this.ping = this.ping ? this.ping * 0.7 + r * 0.3 : r; });
    }, 1000);
  }

  sendInputs(list: SeqInput[]) { if (list.length && this.sock.connected) this.sock.emit('input', encodeInputs(list)); }

  /** The link to share. localhost is useless to anyone else, so swap in the LAN or Codespaces address. */
  async inviteUrl() {
    let base = location.origin;
    if (/^(localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(location.hostname)) {
      try { base = ((await (await fetch('/api/info')).json()) as ServerInfo).best; } catch { /* keep origin */ }
    }
    return base + '/' + (this.room && this.room !== 'MAIN' ? `?room=${this.room}` : '');
  }
}
