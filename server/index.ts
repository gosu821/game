import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import { DT } from '../shared/physics.ts';
import { MAX_PLAYERS, type ServerInfo } from '../shared/protocol.ts';
import { Room, type IO, type Sock } from './room.ts';
import { codespaceUrl, lanAddresses } from './urls.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 3000;
const DEV = process.argv.includes('--dev');
const DEFAULT_ROOM = 'MAIN';

const app = express();
app.disable('x-powered-by');
const http = createServer(app);
const io: IO = new Server(http, {
  serveClient: false,
  perMessageDeflate: false,
  maxHttpBufferSize: 16 * 1024,
  // Vite's HMR socket shares this server in dev, so leave other upgrades alone.
  destroyUpgrade: !DEV,
});

const rooms = new Map<string, Room>();

app.get('/healthz', (_req, res) => {
  res.json({ ok: true, uptime: Math.round(process.uptime()), rooms: [...rooms.values()].map((r) => ({ code: r.code, humans: r.humans, connected: r.members.size, phase: r.phaseName })) });
});
app.get('/api/info', (_req, res) => {
  const cs = codespaceUrl(PORT);
  const lan = lanAddresses().map((ip) => `http://${ip}:${PORT}`);
  const urls = cs ? [cs, ...lan] : lan;
  const info: ServerInfo = { urls, best: urls[0] ?? `http://localhost:${PORT}`, codespace: !!cs };
  res.json(info);
});
/** Which Higgsfield slots have a real file on disk right now. */
app.get('/api/cinematics', async (_req, res) => {
  const dir = path.join(ROOT, 'public/assets/higgsfield');
  const out: Record<string, { file: string; present: boolean }> = {};
  try {
    const m = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as { slots?: Record<string, { file?: unknown }> };
    for (const [k, v] of Object.entries(m.slots ?? {})) {
      if (typeof v?.file !== 'string') continue;
      const file = path.basename(v.file);
      const present = await stat(path.join(dir, file)).then((s) => s.isFile() && s.size > 0, () => false);
      out[k] = { file, present };
    }
  } catch { /* no or broken manifest: every slot falls back to its shader */ }
  res.set('Cache-Control', 'no-store').json(out);
});
// Cinematics are read live from public/, so new clips appear without a rebuild.
app.use('/assets/higgsfield', express.static(path.join(ROOT, 'public/assets/higgsfield'), { maxAge: 0 }), (_req, res) => { res.sendStatus(404); });

if (DEV) {
  const { createServer: createVite } = await import('vite');
  const vite = await createVite({ root: path.join(ROOT, 'client'), configFile: path.join(ROOT, 'vite.config.ts'), server: { middlewareMode: true, hmr: { server: http }, allowedHosts: true }, appType: 'spa' });
  app.use(vite.middlewares);
} else {
  const dist = path.join(ROOT, 'dist');
  if (!existsSync(path.join(dist, 'index.html'))) {
    console.error('No client build found. Run "npm run build" first, or just "npm start".');
    process.exit(1);
  }
  app.use('/build', express.static(path.join(dist, 'build'), { immutable: true, maxAge: '1y' }));
  app.use(express.static(dist, { maxAge: 0 }));
  app.get('/{*any}', (_req, res) => { res.sendFile(path.join(dist, 'index.html')); });
}

const cleanCode = (v: unknown) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 12) || DEFAULT_ROOM;

/** Full rooms spill over into MAIN-2, MAIN-3, ... */
function roomFor(code: string): Room {
  for (let n = 1; ; n++) {
    const c = n === 1 ? code : `${code}-${n}`;
    const r = rooms.get(c);
    if (!r) { const made = new Room(io, c); rooms.set(c, made); return made; }
    if (r.members.size < MAX_PLAYERS) return r;
  }
}

io.on('connection', (sock: Sock) => {
  let room: Room | null = null;
  sock.on('hello', (code, ack) => {
    if (typeof ack !== 'function') return;
    room?.remove(sock);
    room = roomFor(cleanCode(code));
    ack(room.code);
    room.add(sock);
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
  sock.on('input', (b) => room?.input(sock, b));
  sock.on('chat', (t) => room?.chat(sock, t));
  sock.on('emote', (e) => room?.emote(sock, e));
  sock.on('hb', (rtt, ack) => { room?.ping(sock, rtt); if (typeof ack === 'function') ack(); });
  sock.on('disconnect', () => { room?.remove(sock); room = null; });
});

let last = performance.now(), acc = 0;
setInterval(() => {
  const now = performance.now();
  acc = Math.min(acc + (now - last) / 1000, 0.25);
  last = now;
  while (acc >= DT) {
    acc -= DT;
    for (const [code, r] of rooms) {
      // An empty room lingers long enough to survive a reload or a Wi-Fi blip.
      r.idle = r.members.size ? 0 : r.idle + DT;
      if (r.idle > 20) { rooms.delete(code); continue; }
      r.step();
    }
  }
}, 5);

http.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. Stop the other server or run PORT=3001 npm start.`);
  else console.error(e);
  process.exit(1);
});

http.listen(PORT, '0.0.0.0', () => {
  const cs = codespaceUrl(PORT);
  const lan = lanAddresses();
  const lines = ['', '  MIDNIGHT APEX is live. Everything runs on one port.', '', `  This machine   http://localhost:${PORT}`];
  lan.forEach((ip, i) => lines.push(`  ${i ? '              ' : 'Office Wi-Fi  '} http://${ip}:${PORT}`));
  if (!lan.length) lines.push('  Office Wi-Fi   no LAN address found');
  if (cs) {
    lines.push('', `  Codespaces     ${cs}`, '', '  Colleagues cannot open that link until port 3000 is public:', `    gh codespace ports visibility ${PORT}:public -c ${process.env.CODESPACE_NAME}`, `  or: PORTS tab > right-click ${PORT} > Port Visibility > Public`);
  } else {
    lines.push('', `  In GitHub Codespaces: PORTS tab > right-click ${PORT} > Port Visibility > Public,`, '  then share the forwarded https://...app.github.dev address.');
  }
  console.log(lines.join('\n') + '\n');
});
