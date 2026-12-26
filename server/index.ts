import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import type { ClientToServer, ServerInfo, ServerToClient } from '../shared/protocol.ts';
import { Hub } from './hub.ts';
import { codespaceUrl, isOwnMachine, lanAddresses, mainAddress } from './urls.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 3000;
const DEV = process.argv.includes('--dev');
/** the double-click package from scripts/pack-office.mjs */
const OFFICE = process.argv.includes('--office');

const app = express();
app.disable('x-powered-by');
const http = createServer(app);
const io = new Server<ClientToServer, ServerToClient>(http, {
  serveClient: false,
  perMessageDeflate: false,
  maxHttpBufferSize: 16 * 1024,
  // Vite's HMR socket shares this server in dev, so leave other upgrades alone.
  destroyUpgrade: !DEV,
});

const hub = new Hub();

app.get('/healthz', (_req, res) => {
  res.json({ ok: true, uptime: Math.round(process.uptime()), rooms: [...hub.rooms.values()].map((r) => ({ code: r.code, humans: r.humans, connected: r.members.size, phase: r.phaseName })) });
});
app.get('/api/info', async (_req, res) => {
  const cs = codespaceUrl(PORT);
  const lan = lanAddresses(await mainAddress()).map((ip) => `http://${ip}:${PORT}`);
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

io.on('connection', (sock) => { const close = hub.connect(sock, isOwnMachine(sock.handshake.address, 'x-forwarded-for' in sock.handshake.headers)); sock.on('disconnect', close); });
setInterval(() => hub.tick(), 5);

http.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. Stop the other server or run PORT=3001 npm start.`);
  else console.error(e);
  process.exit(1);
});

http.listen(PORT, '0.0.0.0', async () => {
  const cs = codespaceUrl(PORT);
  const lan = lanAddresses(await mainAddress());
  const lines = ['', '  MIDNIGHT APEX is live. Everything runs on one port.', '', `  This machine   http://localhost:${PORT}`];
  lan.forEach((ip, i) => lines.push(`  ${i ? '              ' : 'Office Wi-Fi  '} http://${ip}:${PORT}`));
  if (!lan.length) lines.push('  Office Wi-Fi   no LAN address found');
  if (OFFICE) {
    lines.push('', '  Send the Office Wi-Fi address to your team. You are the host.', '  Keep this window open while you play. Close it to stop the game.');
    const url = `http://localhost:${PORT}`;
    const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } else if (cs) {
    lines.push('', `  Codespaces     ${cs}`, '', '  Colleagues cannot open that link until port 3000 is public:', `    gh codespace ports visibility ${PORT}:public -c ${process.env.CODESPACE_NAME}`, `  or: PORTS tab > right-click ${PORT} > Port Visibility > Public`);
  } else {
    lines.push('', `  In GitHub Codespaces: PORTS tab > right-click ${PORT} > Port Visibility > Public,`, '  then share the forwarded https://...app.github.dev address.');
  }
  console.log(lines.join('\n') + '\n');
});
