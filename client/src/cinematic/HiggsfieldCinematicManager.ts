import * as THREE from 'three';
import { FOG_GLSL, shared } from '../render/lighting.ts';
import { track } from '../../../shared/track.ts';

export type ScreenSlot = 'billboard' | 'monolith' | 'skyline';
export type CutsceneSlot = 'intro' | 'victory';
export type Slot = ScreenSlot | CutsceneSlot;

interface SlotInfo { file: string; present: boolean }

/** One in-world surface: shows its Higgsfield plate when there is one, a live shader when there is not. */
interface Screen { mat: THREE.ShaderMaterial; video?: HTMLVideoElement }

const COMMON = /* glsl */ `
varying vec2 vUv; varying vec3 vW; uniform float uTime, uMix, uGain; uniform sampler2D tPlate, tData;
${FOG_GLSL}
float hh(vec2 p) { p = fract(p * vec2(123.34, 345.45)); p += dot(p, p + 34.345); return fract(p.x * p.y); }
float nn(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hh(i), hh(i + vec2(1, 0)), f.x), mix(hh(i + vec2(0, 1)), hh(i + vec2(1, 1)), f.x), f.y); }
// Clips are display-referred. Undo most of the ACES shoulder so they sit in the scene's exposure.
vec3 plate(vec2 uv) { vec3 c = texture2D(tPlate, uv).rgb; return c * (0.55 + 1.15 * dot(c, vec3(0.333))) * vec3(0.96, 0.98, 1.04); }
`;
const VERT = 'varying vec2 vUv; varying vec3 vW; void main() { vUv = uv; vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }';
const TAIL = `
#include <tonemapping_fragment>
#include <colorspace_fragment>
`;

const FRAG: Record<ScreenSlot, string> = {
  // LED wall: live timing graphic over speed streaks, visible diodes up close
  billboard: `${COMMON} void main() {
    vec2 uv = vUv; float px = fwidth(uv.x) * 384.0;
    float row = floor(uv.y * 40.0);
    float sp = 0.35 + hh(vec2(row, 1.0)) * 1.3;
    float x = fract(uv.x * 0.6 - uTime * sp + hh(vec2(row, 7.0)));
    float st = smoothstep(0.72, 1.0, x) * step(0.45, hh(vec2(row, floor(uTime * sp))));
    vec3 c = mix(vec3(0.012, 0.014, 0.02), vec3(0.09, 0.03, 0.01), uv.x * (1.0 - uv.y));
    c += mix(vec3(1.0, 0.38, 0.08), vec3(0.45, 0.7, 1.0), hh(vec2(row, 3.0)) * 0.9) * st * 0.55;
    vec4 g = texture2D(tData, uv); c = mix(c, g.rgb * 1.5, g.a);
    c = mix(c, plate(uv), uMix);
    vec2 dg = fract(uv * vec2(384.0, 162.0)) - 0.5;
    float dot_ = mix(smoothstep(0.52, 0.2, length(dg)) * 1.7, 1.0, clamp(px * 1.4, 0.0, 1.0));
    vec4 fg = fogAt(vW);
    gl_FragColor = vec4(mix(c * dot_ * uGain, fg.rgb, fg.a * 0.7), 1.0); ${TAIL} }`,
  // Hologram: the circuit itself, with the field's pace running round it
  monolith: `${COMMON} void main() {
    vec2 uv = vUv; float y = uv.y;
    float glitch = step(0.985, hh(vec2(floor(y * 60.0), floor(uTime * 9.0)))) * (hh(vec2(floor(uTime * 30.0), y)) - 0.5) * 0.05;
    vec2 q = vec2(fract(uv.x * 2.0 + uTime * 0.02 + glitch), y);
    vec4 m = texture2D(tData, q);
    float pulse = pow(1.0 - fract(m.r - uTime * 0.09), 9.0) + 0.6 * pow(1.0 - fract(m.r - uTime * 0.09 + 0.31), 14.0);
    vec3 amber = vec3(1.0, 0.47, 0.13), ice = vec3(0.45, 0.76, 1.0);
    vec3 c = amber * m.g * (0.5 + pulse * 5.0) + amber * m.b * (0.08 + pulse * 0.7);
    float ring = smoothstep(0.012, 0.0, abs(fract(y * 3.0 - uTime * 0.06) - 0.5) - 0.002);
    c += ice * ring * 0.35;
    float ticks = step(0.965, fract(y * 96.0)) * step(0.4, hh(vec2(floor(uv.x * 40.0), floor(y * 96.0))));
    c += ice * ticks * 0.10;
    c = mix(c, plate(vec2(fract(uv.x * 2.0), y)) * vec3(1.0, 0.92, 0.85), uMix);
    float scan = 0.72 + 0.28 * sin(vW.y * 9.0 - uTime * 5.0) * smoothstep(0.6, 0.1, fwidth(vW.y) * 9.0);
    float edge = smoothstep(0.0, 0.06, y) * smoothstep(1.0, 0.86, y);
    c *= scan * edge * (0.92 + 0.08 * sin(uTime * 41.0));
    gl_FragColor = vec4(c * uGain * (1.0 - fogAt(vW).a), 1.0); ${TAIL} }`,
  // Horizon vista: rain curtains and silent sheet lightning far out over the water
  skyline: `${COMMON} void main() {
    vec2 uv = vUv;
    float rain = nn(vec2(uv.x * 22.0 + uv.y * 2.0, uv.y * 1.5 + uTime * 0.05)) * nn(vec2(uv.x * 90.0 + uv.y * 7.0, uTime * 0.12));
    float cell = floor(uTime * 0.45), on = step(0.62, hh(vec2(cell, 5.0)));
    float tt = fract(uTime * 0.45), fl = on * (exp(-tt * 14.0) + 0.7 * exp(-abs(tt - 0.16) * 46.0));
    float at_ = hh(vec2(cell, 9.0));
    float cloud = nn(uv * vec2(16.0, 5.0) + 3.0) * 0.6 + nn(uv * vec2(44.0, 13.0)) * 0.4;
    vec3 c = vec3(0.45, 0.62, 1.0) * fl * exp(-pow((uv.x - at_) * 7.0, 2.0)) * cloud * smoothstep(0.1, 0.6, uv.y) * 1.8;
    c += vec3(0.12, 0.05, 0.02) * rain * smoothstep(0.75, 0.0, uv.y) * 0.5;
    float a = uMix * smoothstep(0.0, 0.08, uv.x) * smoothstep(1.0, 0.92, uv.x) * smoothstep(1.0, 0.55, uv.y);
    c = mix(c * smoothstep(1.0, 0.7, uv.y), plate(vec2(1.0 - uv.x, uv.y)) * 0.7, a);
    gl_FragColor = vec4(c * uGain, max(a, 0.0)); ${TAIL} }`,
};

const GAIN: Record<ScreenSlot, number> = { billboard: 1.5, monolith: 1.7, skyline: 1 };

function circuitTexture() {
  const S = 512, c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d')!;
  g.fillStyle = '#000'; g.fillRect(0, 0, S, S);
  g.globalCompositeOperation = 'lighter';
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const s of track.samples) { x0 = Math.min(x0, s.x); x1 = Math.max(x1, s.x); z0 = Math.min(z0, s.z); z1 = Math.max(z1, s.z); }
  const k = (S * 0.82) / Math.max(x1 - x0, z1 - z0);
  const P = (i: number): [number, number] => { const s = track.samples[i % track.samples.length]; return [S / 2 - (s.x - (x0 + x1) / 2) * k, S / 2 - (s.z - (z0 + z1) / 2) * k]; };
  const N = track.samples.length;
  g.lineCap = 'round';
  // r = progress round the lap, g = crisp line, b = halo
  for (const [w, ch] of [[26, 'b'], [5, 'g'], [30, 'r']] as const) {
    g.lineWidth = w;
    if (ch === 'r') g.globalCompositeOperation = 'lighten';
    for (let i = 0; i < N; i += 3) {
      g.strokeStyle = ch === 'r' ? `rgb(${Math.round((i / N) * 255)},0,0)` : ch === 'g' ? '#0f0' : 'rgba(0,0,255,0.05)';
      g.beginPath(); g.moveTo(...P(i)); g.lineTo(...P(i + 3)); g.stroke();
    }
  }
  return new THREE.CanvasTexture(c);
}

export class HiggsfieldCinematicManager {
  private slots: Partial<Record<Slot, SlotInfo>> = {};
  private screens = new Map<ScreenSlot, Screen>();
  private el = {
    root: document.getElementById('cine')!,
    video: document.getElementById('cine-video') as HTMLVideoElement,
    skip: document.getElementById('cine-skip') as HTMLButtonElement,
    kicker: document.getElementById('cine-kicker')!,
    title: document.getElementById('cine-title')!,
  };
  private cutTimer = 0;
  private token = 0;
  private onSkip: (() => void) | null = null;
  private board: { canvas: HTMLCanvasElement; tex: THREE.CanvasTexture; key: string };
  volume = 1;

  constructor(meshes: Record<ScreenSlot, THREE.Mesh>) {
    const canvas = document.createElement('canvas');
    canvas.width = 1024; canvas.height = 432;
    const tex = new THREE.CanvasTexture(canvas); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8;
    this.board = { canvas, tex, key: 'undrawn' };
    const blank = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1); blank.needsUpdate = true;
    for (const slot of Object.keys(meshes) as ScreenSlot[]) {
      const mat = new THREE.ShaderMaterial({
        uniforms: { uTime: shared.uTime, uMix: { value: 0 }, uGain: { value: GAIN[slot] }, tPlate: { value: blank }, tData: { value: slot === 'billboard' ? tex : slot === 'monolith' ? circuitTexture() : blank } },
        vertexShader: VERT, fragmentShader: FRAG[slot],
        side: slot === 'billboard' ? THREE.FrontSide : slot === 'skyline' ? THREE.BackSide : THREE.DoubleSide,
        transparent: slot !== 'billboard', depthWrite: slot === 'billboard',
        blending: slot === 'monolith' ? THREE.AdditiveBlending : slot === 'skyline' ? THREE.CustomBlending : THREE.NormalBlending,
      });
      if (slot === 'skyline') { mat.blendSrc = THREE.OneFactor; mat.blendDst = THREE.OneMinusSrcAlphaFactor; }
      (meshes[slot].material as THREE.Material).dispose();
      meshes[slot].material = mat;
      this.screens.set(slot, { mat });
    }
    this.el.skip.addEventListener('click', () => this.onSkip?.());
    this.setBoard([]);
  }

  /** Ask the server which clips exist. Anything missing simply stays procedural. */
  async load() {
    try {
      const r = await fetch(import.meta.env.MODE === 'pages' ? 'cinematics.json' : '/api/cinematics', { cache: 'no-store' });
      if (r.ok) this.slots = await r.json();
    } catch { /* offline or old server: stay procedural */ }
    for (const slot of this.screens.keys()) {
      const url = this.url(slot);
      if (url) this.project(slot, url);
    }
    for (const s of ['intro', 'victory'] as const) {
      const url = this.url(s);
      if (url) { const l = document.createElement('link'); l.rel = 'prefetch'; l.href = url; document.head.append(l); }
    }
  }

  private url(slot: Slot) { const s = this.slots[slot]; return s?.present ? `${import.meta.env.BASE_URL}assets/higgsfield/${encodeURIComponent(s.file)}` : null; }
  has(slot: Slot) { return !!this.url(slot); }

  private project(slot: ScreenSlot, url: string) {
    const s = this.screens.get(slot)!;
    const show = (t: THREE.Texture) => { t.colorSpace = THREE.SRGBColorSpace; t.wrapS = THREE.RepeatWrapping; s.mat.uniforms.tPlate.value = t; s.mat.uniforms.uMix.value = 1; };
    if (/\.(jpe?g|png|webp|avif)$/i.test(url)) { new THREE.TextureLoader().load(url, show, undefined, () => {}); return; }
    const v = document.createElement('video');
    Object.assign(v, { src: url, loop: true, muted: true, playsInline: true, preload: 'auto', crossOrigin: 'anonymous' });
    v.addEventListener('canplay', () => { void v.play().then(() => show(new THREE.VideoTexture(v))).catch(() => {}); }, { once: true });
    v.addEventListener('error', () => { s.mat.uniforms.uMix.value = 0; });
    s.video = v;
  }

  /** Live timing drawn on the trackside LED wall when there is no clip for it. */
  setBoard(rows: { name: string; color: string }[]) {
    const key = rows.map((r) => r.name + r.color).join('|');
    if (key === this.board.key) return;
    this.board.key = key;
    const c = this.board.canvas, g = c.getContext('2d')!;
    g.clearRect(0, 0, c.width, c.height);
    g.textBaseline = 'middle';
    if (!rows.length) {
      g.fillStyle = '#fff'; g.font = 'italic 900 150px "Saira Variable", sans-serif'; g.textAlign = 'center';
      g.fillText('MIDNIGHT', 512, 142, 940); g.fillStyle = '#ffa23a'; g.fillText('APEX', 512, 292, 940);
    } else rows.slice(0, 3).forEach((r, i) => {
      const y = 78 + i * 138;
      g.textAlign = 'left';
      g.fillStyle = 'rgba(8,9,11,0.92)'; g.fillRect(40, y - 58, 944, 116);
      g.fillStyle = r.color; g.fillRect(40, y - 58, 18, 116);
      g.fillStyle = '#ffa23a'; g.font = 'italic 900 96px "Saira Variable", sans-serif'; g.fillText(String(i + 1), 88, y + 6);
      g.fillStyle = '#fff'; g.font = 'italic 800 84px "Saira Variable", sans-serif'; g.fillText(r.name.toUpperCase(), 190, y + 6, 770);
    });
    this.board.tex.needsUpdate = true;
  }

  /**
   * Letterboxed moment. With a clip: plays it full-bleed at 2.39:1, then cross-fades into the live
   * camera, which is already holding the matching pose. Without one: bars over the in-engine camera move.
   */
  cutscene(slot: CutsceneSlot, o: { kicker: string; title: string; seconds: number; onSkip?: () => void }) {
    const my = ++this.token;
    const { root, video, skip, kicker, title } = this.el;
    clearTimeout(this.cutTimer);
    kicker.textContent = o.kicker; title.textContent = o.title;
    root.classList.add('on');
    root.classList.remove('has-video');
    const url = this.url(slot);
    // With no server-side skip (the finish), skipping a clip just reveals the live camera underneath.
    skip.hidden = !o.onSkip && !url;
    this.onSkip = skip.hidden ? null : () => { this.fadeVideo(); skip.hidden = true; o.onSkip?.(); };
    if (url) {
      video.src = url; video.muted = this.volume === 0; video.volume = this.volume; video.currentTime = 0;
      const fallbackMuted = () => { video.muted = true; return video.play(); };
      video.play().catch(fallbackMuted).then(() => { if (my === this.token) root.classList.add('has-video'); }).catch(() => {});
      video.onended = video.onerror = () => { if (my === this.token) this.fadeVideo(); };
    }
    // leave a beat for the cross-fade before the phase ends
    this.cutTimer = window.setTimeout(() => { if (my === this.token) { this.fadeVideo(); if (!o.onSkip) skip.hidden = true; } }, Math.max(0, o.seconds - 1.1) * 1000);
  }

  private fadeVideo() {
    const { root, video } = this.el;
    root.classList.remove('has-video');
    video.onended = video.onerror = null;
    const my = this.token;
    setTimeout(() => { if (my === this.token) { video.pause(); video.removeAttribute('src'); video.load(); } }, 900);
  }

  end() {
    clearTimeout(this.cutTimer);
    this.onSkip = null;
    this.el.root.classList.remove('on');
    this.fadeVideo();
  }
}
