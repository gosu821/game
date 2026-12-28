import * as THREE from 'three';
import { track } from '../../../shared/track.ts';
import { FOG_GLSL, LAMP_COUNT, LAMP_GAP, shared } from './lighting.ts';

/**
 * Neon blade signs beside the road. Where they stand follows a rule in track space, so the wet road
 * can work out for itself which sign a reflected ray hits and look up the real lettering there:
 * a planar reflection for a few texture reads, with no second render of the scene.
 */

export const SIGN = { out: 1.9, half: 0.95, y0: 3.9, y1: 10.1 };
const present = (i: number, side: number) => (i * 7 + (side > 0 ? 3 : 0)) % 10 < 6.5;
const variant = (i: number, side: number) => (i * 3 + (side > 0 ? 4 : 0)) % 8;

// Katakana as strokes on a 10 x 10 grid. Drawn as tubes, and it needs no Japanese font on the player's machine.
const KANA: Record<string, number[][]> = {
  'ラ': [[2, 1.5, 8, 1.5], [1.2, 4.2, 8.6, 4.2, 7.5, 7, 4, 9.5]], 'ー': [[5, 1, 5, 9]], 'メ': [[7.5, 1, 5.5, 5.5, 2, 9], [2.5, 3.5, 8, 8]],
  'ン': [[1.8, 2, 4, 3.5], [2, 8.8, 6, 7, 8.6, 3]], 'ナ': [[1, 3.6, 9, 3.6], [5.4, 0.8, 5.2, 5.5, 3, 9.5]], 'イ': [[8, 0.8, 5, 4, 1.5, 6], [5.2, 4, 5.2, 9.6]],
  'ト': [[3.8, 0.8, 3.8, 9.5], [3.8, 4, 7.8, 6]], 'カ': [[1.4, 3.2, 8.4, 3.2, 7.8, 8.4, 6, 9.2], [4.8, 0.8, 4.2, 5.5, 1.6, 9.2]], 'フ': [[1.5, 1.8, 8.4, 1.8, 7.2, 6, 3, 9.4]],
  'エ': [[2, 2, 8, 2], [5, 2, 5, 8.4], [1.2, 8.4, 8.8, 8.4]], 'ホ': [[1.2, 3.2, 8.8, 3.2], [5, 0.8, 5, 9.4], [2.8, 5.2, 1.2, 8], [7.2, 5.2, 8.8, 8]],
  'テ': [[2.4, 1.4, 7.6, 1.4], [1, 4.2, 9, 4.2], [5.4, 4.2, 4.8, 7.4, 2.8, 9.4]], 'ル': [[3.2, 1.8, 3, 6, 1.2, 9], [6, 1.2, 6, 8.8, 9, 6]],
  'オ': [[1.2, 3.2, 8.8, 3.2], [6, 0.8, 6, 9.4, 4.6, 8.8], [6, 3.4, 1.4, 8.2]], 'ケ': [[3.2, 0.8, 1.2, 5], [2.6, 3.2, 8.8, 3.2], [6, 3.2, 5.4, 7, 3.2, 9.4]],
  'ス': [[2, 1.8, 7.6, 1.8, 5.4, 5.6, 1.4, 9], [5.4, 5.6, 8.8, 9]], 'シ': [[1.8, 1.6, 4, 2.8], [1.2, 4.4, 3.4, 5.6], [1.8, 9, 6, 7.6, 8.8, 3.4]],
  'ミ': [[2.4, 1.4, 7.4, 2.6], [2.6, 4.4, 7, 5.6], [2, 7.4, 8, 9.2]], 'ヨ': [[2, 1.6, 8, 1.6, 8, 9], [2.4, 5, 8, 5], [1.8, 8.8, 8, 8.8]],
};
/** ramen, night, cafe, hotel, karaoke, sushi, harbour, late: plain words, nobody's brand. */
const WORDS = ['ラーメン', 'ナイト', 'カフエ', 'ホテル', 'カラオケ', 'スシ', 'ミナト', 'ヨル'];
const CYAN = [0.06, 0.78, 1], PINK = [1, 0.08, 0.5], RED = [1, 0.09, 0.05], VIOLET = [0.5, 0.18, 1], AMBER = [1, 0.5, 0.1], MINT = [0.1, 1, 0.55];
const COLOURS = [RED, CYAN, AMBER, PINK, VIOLET, CYAN, PINK, MINT];

function atlas() {
  const c = document.createElement('canvas'); c.width = 1024; c.height = 512;
  const g = c.getContext('2d')!;
  g.fillStyle = '#000'; g.fillRect(0, 0, 1024, 512);
  g.lineCap = g.lineJoin = 'round';
  WORDS.forEach((word, k) => {
    const x0 = k * 128, col = COLOURS[k], css = (m: number, a = 1) => `rgba(${col.map((v) => Math.round(255 * Math.min(1, v * m + (m > 1 ? (m - 1) * 0.5 : 0)))).join(',')},${a})`;
    g.save(); g.beginPath(); g.rect(x0, 0, 128, 512); g.clip();
    g.fillStyle = css(0.1); g.fillRect(x0 + 6, 6, 116, 500);
    const size = Math.min(92, 440 / word.length), gap = (470 - size * word.length) / (word.length + 1);
    const tube = (draw: () => void, w: number) => {
      g.shadowColor = css(1); g.shadowBlur = 22; g.strokeStyle = css(1); g.lineWidth = w; draw(); draw();
      g.shadowBlur = 0; g.strokeStyle = css(1.9); g.lineWidth = w * 0.42; draw();
    };
    tube(() => g.strokeRect(x0 + 13, 13, 102, 486), 5);
    [...word].forEach((ch, i) => {
      const ox = x0 + 64 - size / 2, oy = 21 + gap + i * (size + gap), u = size / 10;
      tube(() => { for (const s of KANA[ch]) { g.beginPath(); for (let j = 0; j < s.length; j += 2) g.lineTo(ox + s[j] * u, oy + s[j + 1] * u); g.stroke(); } }, 8);
    });
    g.restore();
  });
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  return t;
}
export const neonTexture: { value: THREE.Texture | null } = { value: null };

const f = (n: number) => n.toFixed(4);
/** Adds the signs to a road fragment. p, n, r are in track space (along, lateral, up). */
export const NEON_GLSL = /* glsl */ `
uniform sampler2D tNeon;
const vec3 NEON[8] = vec3[8](${COLOURS.map((c) => `vec3(${c.map(f).join(',')})`).join(',')});
void neonSigns(vec3 p, vec3 n, vec3 r, float hw, float rough, inout vec3 diff, inout vec3 spec) {
  float open = 1.0 - tunnelAmt(p.x);
  if (open <= 0.0) return;
  float fwd = r.x > 0.0 ? 1.0 : -1.0;
  for (int j = 0; j < 2; j++) {
    float side = j == 0 ? -1.0 : 1.0, off = j == 0 ? 0.75 : 0.25, base = p.x / LG - off;
    // light the tubes throw on the ground
    float i0 = floor(base + 0.5), w0 = mod(i0, ${f(LAMP_COUNT)});
    if (mod(w0 * 7.0 + (j == 0 ? 0.0 : 3.0), 10.0) < 6.5) {
      vec3 L = vec3((i0 + off) * LG - p.x, side * (hw + ${f(SIGN.out)}) - p.y, 5.5 - p.z);
      float d2 = dot(L, L);
      diff += NEON[int(mod(w0 * 3.0 + (j == 0 ? 0.0 : 4.0), 8.0) + 0.5)] * max(dot(n, L) / sqrt(d2), 0.0) * 24.0 / (d2 + 6.0) * open;
    }
    if (r.z <= 0.0) continue;
    #ifdef LITE
    const int AHEAD = 1;
    #else
    const int AHEAD = 3;
    #endif
    for (int k = 0; k < AHEAD; k++) {
      float i = (fwd > 0.0 ? ceil(base) : floor(base)) + fwd * float(k), w = mod(i, ${f(LAMP_COUNT)});
      if (mod(w * 7.0 + (j == 0 ? 0.0 : 3.0), 10.0) >= 6.5) continue;
      float t = ((i + off) * LG - p.x) / (abs(r.x) > 0.01 ? r.x : 0.01 * fwd);
      float lat = p.y + r.y * t, z = p.z + r.z * t, b = 0.12 + rough * t * 0.35;
      vec2 q = vec2((lat - side * (hw + ${f(SIGN.out)})) / ${f(SIGN.half)}, (z - ${f((SIGN.y0 + SIGN.y1) / 2)}) / ${f((SIGN.y1 - SIGN.y0) / 2)});
      vec2 e = max(abs(q) - 1.0, 0.0) * vec2(${f(SIGN.half)}, ${f((SIGN.y1 - SIGN.y0) / 2)}) / vec2(b, b * 3.0);
      float box = exp(-dot(e, e)) / (1.0 + b * 0.8);
      if (box < 0.004) continue;
      vec2 uv = clamp(q * 0.5 + 0.5, 0.03, 0.97);
      float v = mod(w * 3.0 + (j == 0 ? 0.0 : 4.0), 8.0);
      spec += textureLod(tNeon, vec2((v + uv.x) / 8.0, uv.y), clamp(log2(b * 60.0), 0.0, 6.0)).rgb * box * 26.0 * exp(-t * 0.006) * open;
    }
  }
}
`;

/** The signs themselves, plus big ones hung on the towers nearest the road. */
export function buildNeon(walls: { x: number; y: number; z: number; ry: number; k: number }[]) {
  neonTexture.value ??= atlas();
  const w = SIGN.half * 2, h = SIGN.y1 - SIGN.y0;
  const list: { m: THREE.Matrix4; v: number }[] = [], posts: THREE.Matrix4[] = [];
  const o = new THREE.Object3D(), [t0, t1] = track.tunnel;
  for (let i = 0; i < LAMP_COUNT; i++) for (const side of [-1, 1]) {
    if (!present(i, side)) continue;
    const s = (i + (side < 0 ? 0.75 : 0.25)) * LAMP_GAP;
    if (s > t0 - 8 && s < t1 + 8) continue;
    const fr = track.at(s), [x, y, z] = track.point(s, side * (fr.hw + SIGN.out));
    o.position.set(x, y + (SIGN.y0 + SIGN.y1) / 2, z); o.rotation.set(0, fr.yaw, 0); o.scale.set(w, h, 0.3); o.updateMatrix();
    list.push({ m: o.matrix.clone(), v: variant(i, side) });
    o.position.y = y + SIGN.y0 / 2 - 0.5; o.scale.set(0.22, SIGN.y0 + 1, 0.22); o.updateMatrix();
    posts.push(o.matrix.clone());
  }
  walls.forEach((b, i) => { o.position.set(b.x, b.y, b.z); o.rotation.set(0, b.ry, 0); o.scale.set(w * b.k, h * b.k, 0.6); o.updateMatrix(); list.push({ m: o.matrix.clone(), v: (i * 5 + 1) % 8 }); });

  const g = new THREE.BoxGeometry(1, 1, 1);
  g.setAttribute('aV', new THREE.InstancedBufferAttribute(new Float32Array(list.map((l) => l.v)), 1));
  const signs = new THREE.InstancedMesh(g, new THREE.ShaderMaterial({
    uniforms: { tNeon: neonTexture, uTime: shared.uTime },
    vertexShader: 'attribute float aV; varying vec2 vU; varying vec3 vW, vN; varying float vV; void main() { vU = uv; vV = aV; vN = normal; vec4 w = modelMatrix * instanceMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }',
    fragmentShader: `varying vec2 vU; varying vec3 vW, vN; varying float vV; uniform sampler2D tNeon; uniform float uTime; ${FOG_GLSL}
      void main() {
        vec3 c = vec3(0.012);
        if (abs(vN.z) > 0.5) {
          c = texture2D(tNeon, vec2((vV + vU.x) / 8.0, vU.y)).rgb * 3.4 + 0.006;
          // one tube in eight has a tired transformer
          float bad = step(6.5, mod(vV + floor(vW.x * 0.11), 8.0));
          c *= 1.0 - bad * 0.75 * step(0.93, fract(sin(floor(uTime * 14.0) * 12.9 + vW.x) * 437.5));
        }
        vec4 fg = fogAt(vW);
        gl_FragColor = vec4(mix(c, fg.rgb, fg.a), 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  }), list.length);
  list.forEach((l, i) => signs.setMatrixAt(i, l.m));
  const poles = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x15171b, roughness: 0.5, metalness: 0.7 }), posts.length);
  posts.forEach((m, i) => poles.setMatrixAt(i, m));
  signs.computeBoundingSphere(); poles.computeBoundingSphere();
  const group = new THREE.Group(); group.add(signs, poles);
  return group;
}
