#!/usr/bin/env node
// Generates (or registers) the Higgsfield clips the game knows how to use.
//
//   node scripts/generate-higgsfield.mjs                    generate every missing slot (spends credits)
//   node scripts/generate-higgsfield.mjs --dry-run          show what would be sent, spend nothing
//   node scripts/generate-higgsfield.mjs --only intro,victory --force
//   node scripts/generate-higgsfield.mjs --register intro=~/Downloads/clip.mp4
//   node scripts/generate-higgsfield.mjs --register skyline=https://.../plate.png
//   node scripts/generate-higgsfield.mjs --list
//   node scripts/generate-higgsfield.mjs --prompts          rewrite HIGGSFIELD_PROMPTS.md from the shot list
//
// Credentials come from the environment or .env: HF_CREDENTIALS="key-id:key-secret",
// or HF_API_KEY and HF_API_SECRET. Shots live in scripts/higgsfield-shots.json.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'public/assets/higgsfield');
const MANIFEST = path.join(DIR, 'manifest.json');
if (existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));

const API = (process.env.HF_API_BASE || 'https://api.higgsfield.ai').replace(/\/$/, '');
const VIDEO = process.env.HF_VIDEO_ENDPOINT || 'bytedance/seedance-2.5/text-to-video';
const IMAGE = process.env.HF_IMAGE_ENDPOINT || 'higgsfield-ai/soul/cinema';
const KEY = process.env.HF_CREDENTIALS || (process.env.HF_API_KEY && process.env.HF_API_SECRET ? `${process.env.HF_API_KEY}:${process.env.HF_API_SECRET}` : '');
const TYPES = { 'video/mp4': '.mp4', 'video/webm': '.webm', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };

const { values: opt } = parseArgs({
  options: {
    'dry-run': { type: 'boolean' }, force: { type: 'boolean' }, list: { type: 'boolean' }, prompts: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    only: { type: 'string' }, register: { type: 'string', multiple: true },
  },
});

const { look, avoid, shots } = JSON.parse(await readFile(path.join(ROOT, 'scripts/higgsfield-shots.json'), 'utf8'));
const manifest = JSON.parse(await readFile(MANIFEST, 'utf8'));
const fail = (m) => { console.error(m); process.exit(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fileOf = (slot) => path.join(DIR, path.basename(manifest.slots[slot].file));
const present = async (slot) => stat(fileOf(slot)).then((s) => s.size > 0, () => false);
const fullPrompt = (s) => `${s.prompt} Camera: ${s.camera.join(', then ')}. Lens: ${s.lens}. ${s.look ?? look} ${avoid}`;
const input = (s) => ({ prompt: fullPrompt(s), aspect_ratio: s.aspect, resolution: s.resolution, ...(s.kind === 'video' ? { duration: s.seconds, generate_audio: false } : {}) });

/** Write the file, point the manifest at it, drop the file it replaces. */
async function install(shot, bytes, ext) {
  if (!Object.values(TYPES).includes(ext)) throw new Error(`${shot.slot}: cannot use a "${ext || 'typeless'}" file. Use mp4, webm, jpg, png or webp.`);
  const still = !['.mp4', '.webm'].includes(ext);
  if (still && (shot.slot === 'intro' || shot.slot === 'victory')) throw new Error(`${shot.slot} is a cutscene and needs a video, not ${ext}.`);
  if (!bytes.length) throw new Error(`${shot.slot}: the file is empty.`);
  await mkdir(DIR, { recursive: true });
  const old = fileOf(shot.slot), name = shot.slot + ext, to = path.join(DIR, name);
  await writeFile(to + '.part', bytes);
  await rename(to + '.part', to);
  if (old !== to) await rm(old, { force: true });
  manifest.slots[shot.slot].file = name;
  await writeFile(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`  ${shot.slot}: saved public/assets/higgsfield/${name} (${(bytes.length / 1e6).toFixed(1)} MB)`);
}

async function download(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Download failed with ${r.status}: ${url}`);
  const type = (r.headers.get('content-type') || '').split(';')[0];
  return [Buffer.from(await r.arrayBuffer()), TYPES[type] ?? path.extname(new URL(url).pathname).toLowerCase().replace('.jpeg', '.jpg')];
}

async function call(url, init = {}) {
  const r = await fetch(url, { ...init, headers: { Authorization: `Key ${KEY}`, 'Content-Type': 'application/json' } });
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(`Higgsfield answered ${r.status}: ${text.slice(0, 400)}`), { status: r.status });
  return JSON.parse(text);
}

async function generate(shot) {
  const endpoint = shot.endpoint || (shot.kind === 'video' ? VIDEO : IMAGE);
  const job = await call(`${API}/${endpoint}`, { method: 'POST', body: JSON.stringify(input(shot)) });
  const id = job.request_id;
  if (!id) throw new Error(`No request id in the reply: ${JSON.stringify(job).slice(0, 300)}`);
  console.log(`  ${shot.slot}: queued as ${id}`);
  // Always poll our own host, so the key is never sent anywhere else.
  const url = `${API}/requests/${encodeURIComponent(id)}/status`;
  const end = Date.now() + 20 * 60_000;
  let misses = 0;
  for (let wait = 3000; Date.now() < end; wait = Math.min(wait * 1.3, 15000)) {
    await sleep(wait);
    let s;
    try { s = await call(url); misses = 0; } catch (e) { if ((e.status && e.status < 500 && e.status !== 429) || ++misses > 5) throw e; continue; }
    if (s.status === 'completed') {
      const out = s.video?.url ?? s.images?.[0]?.url;
      if (!out) throw new Error(`${shot.slot}: finished without a file.`);
      return install(shot, ...(await download(out)));
    }
    if (s.status === 'failed' || s.status === 'nsfw' || s.status === 'canceled') throw new Error(`${shot.slot}: Higgsfield reported "${s.status}". ${s.error ?? ''}`);
  }
  throw new Error(`${shot.slot}: still not finished after 20 minutes (request ${id}).`);
}

function promptsDoc() {
  const out = [
    '# Higgsfield prompts', '',
    'Copy-paste prompts for every cinematic slot in Midnight Apex, matched to the in-game palette. The game runs without any of these: an empty slot shows a live shader or an in-engine camera move instead.', '',
    'This file is generated from `scripts/higgsfield-shots.json`. Edit that file, then run `npm run assets -- --prompts`.', '',
    '## Getting a clip into the game', '',
    '1. In Higgsfield, choose a text-to-video model, set the aspect ratio, length and resolution shown for the shot, and pick the camera move by name.',
    '2. Paste the prompt. Turn generated audio off: the game makes its own sound.',
    '3. Download the result and register it, using the slot name:', '',
    '```bash', 'npm run assets -- --register intro=~/Downloads/clip.mp4', '```', '',
    '4. Reload the page. The running server picks the file up without a rebuild.', '',
    'With an API key in `.env` (see `.env.example`), `npm run assets` does all of this for every empty slot. It spends Higgsfield credits; add `-- --dry-run` to see the requests first.', '',
    '## Palette', '',
    '| Role | Colour |', '| --- | --- |',
    '| Street lamps | sodium amber `#FFC27D` |', '| Horizon afterglow | ember `#FF9B62` |', '| Sky and shadow | slate `#434E5B` down to `#0A0C0F` |', '| Headlights, nitro | ice `#E4F3FF` |', '| Tail lights, start lamps | signal red `#FF4530` |', '',
  ];
  for (const s of shots) {
    out.push(`## ${s.title}`, '', `Slot \`${s.slot}\`, ${s.kind}, ${s.aspect}, ${s.resolution}${s.seconds ? `, ${s.seconds} seconds` : ''}`, '', `- **Camera move:** *${s.camera.join('*, then *')}*`, `- **Lens:** ${s.lens}`, `- **Why it is framed this way:** ${s.why}`, '', '```text', fullPrompt(s), '```', '');
  }
  return out.join('\n');
}

if (opt.help) { console.log((await readFile(fileURLToPath(import.meta.url), 'utf8')).split('\n').slice(1, 15).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(0); }

if (opt.prompts) { await writeFile(path.join(ROOT, 'HIGGSFIELD_PROMPTS.md'), promptsDoc()); console.log('Wrote HIGGSFIELD_PROMPTS.md'); process.exit(0); }

if (opt.list) {
  for (const s of shots) console.log(`${(await present(s.slot)) ? 'ready  ' : 'missing'}  ${s.slot.padEnd(10)} ${manifest.slots[s.slot].file.padEnd(14)} ${s.title}`);
  process.exit(0);
}

const bySlot = (n) => shots.find((s) => s.slot === n) ?? fail(`Unknown slot "${n}". Slots: ${shots.map((s) => s.slot).join(', ')}`);

if (opt.register) {
  for (const r of opt.register) {
    const at = r.indexOf('=');
    if (at < 1) fail('Use --register slot=file-or-url');
    const shot = bySlot(r.slice(0, at)), src = r.slice(at + 1).replace(/^~(?=\/)/, os.homedir());
    try {
      if (/^https?:/.test(src)) await install(shot, ...(await download(src)));
      else await install(shot, await readFile(src), path.extname(src).toLowerCase().replace('.jpeg', '.jpg'));
    } catch (e) { fail(e.code === 'ENOENT' ? `No such file: ${src}` : e.message); }
  }
  process.exit(0);
}

const wanted = [];
for (const s of opt.only ? opt.only.split(',').map((n) => bySlot(n.trim())) : shots) {
  if (!opt.force && (await present(s.slot))) console.log(`  ${s.slot}: already there, skipping (use --force to replace it)`);
  else wanted.push(s);
}
if (opt['dry-run']) {
  for (const s of wanted) console.log(`\nPOST ${API}/${s.endpoint || (s.kind === 'video' ? VIDEO : IMAGE)}\n${JSON.stringify(input(s), null, 2)}`);
  console.log(`\n${wanted.length} request(s). Nothing was sent.`);
  process.exit(0);
}
if (!wanted.length) process.exit(0);
if (!KEY) fail('No Higgsfield credentials found. Set HF_CREDENTIALS="key-id:key-secret" in .env (see .env.example),\nor make the clips by hand with HIGGSFIELD_PROMPTS.md and add them with --register.\nThe game runs fine without them.');

console.log(`Generating ${wanted.length} asset(s). This spends Higgsfield credits.`);
const done = [];
// one at a time: the manifest is rewritten after each, and a credit problem stops the run early
for (const s of wanted) {
  try { await generate(s); done.push(s.slot); } catch (e) {
    console.error(`  ${e.message}`);
    if (e.status === 401 || e.status === 402 || e.status === 403) fail('Stopping: check the key and the credit balance.');
  }
}
console.log(`${done.length} of ${wanted.length} finished.`);
process.exit(done.length === wanted.length ? 0 : 1);
