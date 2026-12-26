// Builds release/midnight-apex-office.zip: the whole game in one folder, no install needed on Windows.
// Unzip, double-click, share the address. Usage: npm run pack:office
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { rolldown } from 'rolldown';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'release'), DIR = path.join(OUT, 'midnight-apex');
const NODE = process.env.PACK_NODE || process.version;

rmSync(OUT, { recursive: true, force: true });
mkdirSync(path.join(DIR, 'app/server'), { recursive: true });

const bundle = await rolldown({ input: path.join(ROOT, 'server/index.ts'), platform: 'node', external: ['vite', 'bufferutil', 'utf-8-validate'], logLevel: 'silent' });
await bundle.write({ file: path.join(DIR, 'app/server/index.mjs'), format: 'esm', codeSplitting: false });
cpSync(path.join(ROOT, 'dist'), path.join(DIR, 'app/dist'), { recursive: true });
cpSync(path.join(ROOT, 'public'), path.join(DIR, 'app/public'), { recursive: true });

// Node's own signed node.exe, checked against the published hash
const base = `https://nodejs.org/dist/${NODE}/`;
const get = async (f) => { const r = await fetch(base + f); if (!r.ok) throw new Error(`${base + f}: ${r.status}`); return Buffer.from(await r.arrayBuffer()); };
const [exe, sums] = await Promise.all([get('win-x64/node.exe'), get('SHASUMS256.txt')]);
const want = sums.toString().split('\n').find((l) => l.endsWith('  win-x64/node.exe'))?.slice(0, 64);
if (!want || createHash('sha256').update(exe).digest('hex') !== want) throw new Error('node.exe does not match its published hash');
writeFileSync(path.join(DIR, 'app/node.exe'), exe);

writeFileSync(path.join(DIR, 'START-WINDOWS.bat'), ['@echo off', 'title Midnight Apex', 'cd /d "%~dp0"', 'app\\node.exe app\\server\\index.mjs --office', 'echo.', 'echo The game has stopped.', 'pause', ''].join('\r\n'));
const mac = path.join(DIR, 'start-mac.command');
writeFileSync(mac, '#!/bin/sh\ncd "$(dirname "$0")"\ncommand -v node >/dev/null || { echo "Install Node.js 20 or newer from https://nodejs.org first."; read -r _; exit 1; }\nexec node app/server/index.mjs --office\n');
chmodSync(mac, 0o755);
writeFileSync(path.join(DIR, 'HUONG-DAN.txt'), '\ufeff' + `MIDNIGHT APEX - CHẠY TRÊN MÁY BẠN

1. Giải nén toàn bộ file zip ra một thư mục (đừng chạy ngay trong file zip).
2. Windows: bấm đúp START-WINDOWS.bat. Mac: cài Node.js rồi mở start-mac.command.
3. Nếu Windows hỏi về tường lửa, bấm Allow access để đồng nghiệp vào được.
4. Trình duyệt tự mở game. Nhập tên, bấm Join the grid. Máy này luôn là chủ phòng.
5. Bấm Copy join link và gửi cho team. Link có dạng http://10.x.x.x:3000
6. Đủ người thì bấm Start the race.

Giữ cửa sổ đen mở trong lúc chơi. Đóng cửa sổ đó là tắt game.

ĐỒNG NGHIỆP KHÔNG VÀO ĐƯỢC?
- Tường lửa trên máy bạn đang chặn cổng 3000: nhờ IT cho phép.
- Trình duyệt đi qua proxy công ty: thêm 10.* vào danh sách không dùng proxy.
- Wi-Fi khách thường chặn các máy thấy nhau: dùng Wi-Fi nội bộ hoặc mạng dây.
`.replace(/\n/g, '\r\n'));

execFileSync('zip', ['-qr9', 'midnight-apex-office.zip', 'midnight-apex'], { cwd: OUT });
console.log('release/midnight-apex-office.zip is ready');
