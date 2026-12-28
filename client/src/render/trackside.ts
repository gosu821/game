import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { track, type TrackSample } from '../../../shared/track.ts';
import { LAMP_COUNT, LAMP_GAP, LAMP_H, LAMP_INSET, STRIP_H, TUNNEL_H, TRACK_LIGHT_GLSL, FOG_GLSL, shared } from './lighting.ts';
import { concreteTrackMaterial, emissive, roadMaterial } from './materials.ts';
import type { Textures } from './textures.ts';

type P2 = [lat: (f: TrackSample) => number, h: number];

/**
 * Sweep a cross-section along the track. `flat` duplicates vertices so edges stay crisp.
 * Heights are measured from the local road surface.
 */
export function sweep(profile: P2[], s0: number, s1: number, o: { uvScale?: number; flip?: boolean; step?: number } = {}) {
  const step = o.step ?? track.step * 2;
  const n = Math.max(1, Math.round((s1 - s0) / step));
  const pos: number[] = [], nor: number[] = [], uv: number[] = [], aT: number[] = [], aTan: number[] = [], aX: number[] = [], idx: number[] = [];
  const fr = {} as TrackSample;
  const us = o.uvScale ?? 4;
  let v = 0;
  for (let e = 0; e < profile.length - 1; e++) {
    const base = pos.length / 3;
    let len = 0;
    for (let i = 0; i <= n; i++) {
      const s = s0 + ((s1 - s0) * i) / n;
      track.at(s, fr);
      const [a, b] = [profile[e], profile[e + 1]];
      const la = a[0](fr), lb = b[0](fr);
      const dl = lb - la, dh = b[1] - a[1];
      len = Math.hypot(dl, dh);
      const sg = o.flip ? -1 : 1;
      const nl = (dh / len) * sg, nh = (-dl / len) * sg;
      for (const [lat, h, q] of [[la, a[1], 0], [lb, b[1], 1]] as const) {
        pos.push(fr.x + fr.rx * lat, track.height(fr, Math.max(-fr.hw, Math.min(fr.hw, lat))) + h, fr.z + fr.rz * lat);
        nor.push(fr.rx * nl, nh, fr.rz * nl);
        uv.push(s / us, (v + q * len) / us);
        aT.push(s, lat, h, fr.hw); aTan.push(fr.tx, fr.tz); aX.push(fr.line, fr.k);
      }
      if (i < n) { const k = base + i * 2; idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); }
    }
    v += len;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('aT', new THREE.Float32BufferAttribute(aT, 4));
  g.setAttribute('aTan', new THREE.Float32BufferAttribute(aTan, 2));
  g.setAttribute('aX', new THREE.Float32BufferAttribute(aX, 2));
  g.setIndex(idx);
  return g;
}

function roadGeometry() {
  const S = track.samples, N = S.length, COLS = 10;
  const pos: number[] = [], nor: number[] = [], uv: number[] = [], aT: number[] = [], aTan: number[] = [], aX: number[] = [], idx: number[] = [];
  for (let i = 0; i <= N; i++) {
    const f = S[i % N], s = i * track.step;
    const nx = f.rx * Math.sin(f.bank) - f.tx * f.slope, nz = f.rz * Math.sin(f.bank) - f.tz * f.slope;
    const nl = 1 / Math.hypot(nx, 1, nz);
    for (let c = 0; c <= COLS; c++) {
      const lat = -f.hw + (2 * f.hw * c) / COLS;
      pos.push(f.x + f.rx * lat, track.height(f, lat), f.z + f.rz * lat);
      nor.push(nx * nl, nl, nz * nl);
      uv.push(lat / 7, s / 7);
      aT.push(s, lat, 0, f.hw); aTan.push(f.tx, f.tz); aX.push(f.line, f.k);
      if (i < N && c < COLS) { const a = i * (COLS + 1) + c, b = a + COLS + 1; idx.push(a, a + 1, b, a + 1, b + 1, b); }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('aT', new THREE.Float32BufferAttribute(aT, 4));
  g.setAttribute('aTan', new THREE.Float32BufferAttribute(aTan, 2));
  g.setAttribute('aX', new THREE.Float32BufferAttribute(aX, 2));
  g.setIndex(idx);
  return g;
}

const at = (side: number, off: number) => (f: TrackSample) => side * (f.hw + off);

/** Place an object so +Z runs down the track and +X points to the driver's left. */
export function poseOnTrack(o: THREE.Object3D, s: number, lat: number, h = 0) {
  const [x, y, z] = track.point(s, lat, h);
  o.position.set(x, y, z);
  o.rotation.set(0, track.at(s).yaw, 0);
  o.updateMatrix();
}

const SPONSORS: [string, string, string][] = [
  ['HALCYON TYRES', '#e9e4d8', '#1b1d20'], ['NORDLYS BATTERIES', '#0f1c33', '#ffb35c'], ['PORT AUTHORITY 7', '#c5220f', '#f6efe2'],
  ['VANTA OIL', '#101113', '#e9e4d8'], ['CÀ PHÊ ĐÊM', '#3a1d0d', '#ffcf8a'], ['BLACKWATER GP', '#e08a1e', '#141414'],
];

function boardTexture() {
  const c = document.createElement('canvas');
  c.width = 4096; c.height = 128;
  const g = c.getContext('2d')!;
  const w = c.width / SPONSORS.length;
  SPONSORS.forEach(([t, bg, fg], i) => {
    g.fillStyle = bg; g.fillRect(i * w, 0, w, 128);
    g.fillStyle = fg; g.font = 'italic 800 78px "Saira Variable", sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(t, i * w + w / 2, 68, w - 50);
  });
  const t = new THREE.CanvasTexture(c);
  t.wrapS = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
  return t;
}

export interface Trackside { group: THREE.Group; ultraOnly: THREE.Object3D[]; lampHeads: THREE.Vector3[]; startLights: THREE.MeshBasicMaterial[] }

export function buildTrackside(tex: Textures): Trackside {
  const group = new THREE.Group();
  const ultraOnly: THREE.Object3D[] = [];
  const L = track.length;
  const [t0, t1] = track.tunnel;
  const add = (g: THREE.BufferGeometry, m: THREE.Material, cast = false, receive = true) => {
    const mesh = new THREE.Mesh(g, m);
    mesh.castShadow = cast; mesh.receiveShadow = receive;
    group.add(mesh);
    return mesh;
  };

  const road = add(roadGeometry(), roadMaterial(tex));
  road.name = 'road';

  // ---- concrete: barriers, deck edge, tunnel shell
  const con = concreteTrackMaterial(tex);
  const parts: THREE.BufferGeometry[] = [];
  for (const side of [-1, 1]) {
    parts.push(sweep([[at(side, 0), 0], [at(side, 0.02), 0.08], [at(side, 0.16), 0.34], [at(side, 0.28), 0.92], [at(side, 0.55), 0.92], [at(side, 0.72), -0.2], [at(side, 0.9), -0.3], [at(side, 0.9), -1.6], [at(side, -1.5), -2.1]], 0, L, { flip: side > 0 }));
  }
  parts.push(sweep([[at(-1, -1.5), -2.1], [at(1, -1.5), -2.1]], 0, L, { flip: true }));
  for (const side of [-1, 1]) {
    parts.push(sweep([[at(side, 0.5), 0.9], [at(side, 0.5), 4.6], [at(side, -1.9), TUNNEL_H + 0.35], [(f) => side * f.hw * 0.0, TUNNEL_H + 0.35]], t0, t1, { flip: side > 0 }));
  }
  parts.push(sweep([[at(-1, 3), -0.5], [at(-1, 3), 10.5], [at(1, 3), 10.5], [at(1, 3), -0.5]], t0 - 1.5, t1 + 1.5, { flip: false }));
  add(mergeGeometries(parts), con, true);

  // ---- tunnel portals
  const portal = new THREE.MeshStandardMaterial({ map: tex.concrete.map, normalMap: tex.concrete.normalMap, roughness: 0.85, color: 0x8d8a84 });
  for (const s of [t0 - 1.5, t1 + 1.5]) {
    const f = track.at(s);
    const g = new THREE.Group();
    const w = f.hw + 0.5;
    const shape = new THREE.Shape([[-w - 4, -1], [-w - 4, 11.5], [w + 4, 11.5], [w + 4, -1], [w, -1], [w, 4.6], [w - 2.4, TUNNEL_H + 0.35], [-w + 2.4, TUNNEL_H + 0.35], [-w, 4.6], [-w, -1]].map(([x, y]) => new THREE.Vector2(x, y)));
    const body = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, { depth: 1.6, bevelEnabled: true, bevelSize: 0.12, bevelThickness: 0.12, bevelSegments: 1 }).translate(0, 0, -0.8), portal);
    body.castShadow = body.receiveShadow = true;
    const front = s < (t0 + t1) / 2 ? -1 : 1;
    const strip = new THREE.Mesh(new THREE.BoxGeometry(w * 2 - 4.6, 0.12, 0.12), emissive(0xdfeeff, 6));
    strip.position.set(0, TUNNEL_H + 0.7, front * 1.0);
    g.add(body, strip);
    poseOnTrack(g, s, 0);
    group.add(g);
  }

  // ---- emissive LED strip along both walls (same colour function as the reflections)
  const stripMat = new THREE.ShaderMaterial({
    uniforms: { uTime: shared.uTime, uTunnel: shared.uTunnel },
    vertexShader: 'attribute vec4 aT; varying vec4 vT; varying vec3 vW; void main() { vT = aT; vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }',
    fragmentShader: `varying vec4 vT; varying vec3 vW; ${TRACK_LIGHT_GLSL}${FOG_GLSL}
      void main() { vec3 c = stripColor(vT.x, vT.y) * 3.0 + 0.01; vec4 fg = fogAt(vW); gl_FragColor = vec4(mix(c, fg.rgb, fg.a), 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      }`,
    side: THREE.DoubleSide,
  });
  add(mergeGeometries([-1, 1].map((side) => sweep([[at(side, 0.27), STRIP_H - 0.045], [at(side, 0.27), STRIP_H + 0.045], [at(side, 0.36), STRIP_H + 0.045]], 0, L))), stripMat, false, false);

  // ---- tunnel ceiling strips
  {
    const g: THREE.BufferGeometry[] = [];
    for (let s = Math.ceil(t0 / 9) * 9; s < t1; s += 9)
      for (const side of [-1, 1]) g.push(sweep([[() => side * 3.4 - 0.17, TUNNEL_H], [() => side * 3.4 + 0.17, TUNNEL_H]], Math.max(t0, s + 0.72), Math.min(t1, s + 8.28), { flip: true, step: 4 }));
    const m = emissive(0xd2e8ff, 7);
    m.side = THREE.DoubleSide;
    add(mergeGeometries(g), m, false, false);
  }

  // ---- street lamps
  const steel = new THREE.MeshStandardMaterial({ map: tex.metal.map, roughnessMap: tex.metal.roughnessMap, metalness: 0.9, roughness: 1, color: 0x6a6f76 });
  const pole = new THREE.CylinderGeometry(0.07, 0.13, LAMP_H + 0.5, 7).translate(0, (LAMP_H + 0.5) / 2, 0);
  const arm = new THREE.BoxGeometry(1.7, 0.09, 0.12).translate(-0.8, LAMP_H + 0.42, 0);
  const box = new THREE.BoxGeometry(0.75, 0.14, 0.34).translate(-1.55, LAMP_H + 0.34, 0);
  const lampGeo = mergeGeometries([pole.toNonIndexed(), arm.toNonIndexed(), box.toNonIndexed()]);
  const headGeo = new THREE.BoxGeometry(0.62, 0.05, 0.26).translate(-1.55, LAMP_H + 0.25, 0);
  const heads: THREE.Vector3[] = [];
  const mats: THREE.Matrix4[] = [];
  const o = new THREE.Object3D();
  for (let i = 0; i < LAMP_COUNT; i++) for (const side of [-1, 1]) {
    const s = (i + (side < 0 ? 0.25 : 0.75)) * LAMP_GAP;
    if (s > t0 - 5 && s < t1 + 5) continue;
    const f = track.at(s);
    poseOnTrack(o, s, side * (f.hw + 0.95), 0);
    o.position.y = track.height(f, side * f.hw);
    // +X is the driver's left, so left-hand lamps already reach inward; turn the right-hand ones round.
    if (side > 0) o.rotation.y += Math.PI;
    o.updateMatrix();
    mats.push(o.matrix.clone());
    heads.push(new THREE.Vector3(...track.point(s, side * (f.hw - LAMP_INSET), LAMP_H)));
  }
  const inst = (g: THREE.BufferGeometry, m: THREE.Material, list: THREE.Matrix4[], cast = false) => {
    const im = new THREE.InstancedMesh(g, m, list.length);
    list.forEach((x, i) => im.setMatrixAt(i, x));
    im.castShadow = cast; im.computeBoundingSphere();
    group.add(im);
    return im;
  };
  inst(lampGeo, steel, mats, true);
  inst(headGeo, emissive(new THREE.Color(1, 0.62, 0.27), 16), mats);

  // ---- light shafts under the lamps
  const shaft = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    vertexShader: `varying vec2 vUv; varying float vF; varying float vD;
      void main() { vUv = uv; vec4 w = modelMatrix * instanceMatrix * vec4(position, 1.0); vec3 n = normalize(mat3(modelMatrix * instanceMatrix) * normal); vec3 v = cameraPosition - w.xyz; vD = length(v); vF = abs(dot(n, v / vD)); gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: `varying vec2 vUv; varying float vF; varying float vD;
      void main() { float a = pow(vUv.y, 1.8) * pow(vF, 2.0) * 0.085 * smoothstep(3.0, 16.0, vD) * exp(-vD * 0.006); gl_FragColor = vec4(vec3(1.0, 0.55, 0.2) * a, 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      }`,
  });
  const cone = new THREE.CylinderGeometry(0.3, 4.4, LAMP_H, 20, 1, true).translate(0, -LAMP_H / 2, 0);
  const shafts = inst(cone, shaft, heads.map((h) => new THREE.Matrix4().makeTranslation(h.x, h.y, h.z)));
  shafts.renderOrder = 5;
  ultraOnly.push(shafts);

  // ---- advertising boards
  const bt = boardTexture();
  const boardMat = new THREE.MeshStandardMaterial({ map: bt, emissiveMap: bt, emissive: 0xffffff, emissiveIntensity: 0.55, roughness: 0.4, side: THREE.DoubleSide });
  const runs: [number, number, number][] = [[-90, 60, 1], [-130, 40, -1], [430, 610, 1], [1240, 1420, -1], [1840, 1935, -1], [2290, 2400, -1]];
  const boards = runs.map(([a, b, side]) => {
    const s0 = a < 200 && a > -200 && b < 100 ? track.startS + a : a, s1 = b < 100 && a < 0 ? track.startS + b : b;
    const g = sweep([[at(side, 0.5), 1.35], [at(side, 0.5), 2.45]], s0, s1);
    const uv = g.getAttribute('uv'), T = g.getAttribute('aT');
    // read left-to-right from the road on either side
    for (let i = 0; i < uv.count; i++) uv.setXY(i, ((side > 0 ? -1 : 1) * (T.getX(i) - s0)) / 58, (T.getZ(i) - 1.35) / 1.1);
    return g;
  });
  add(mergeGeometries(boards), boardMat, false, false);

  // ---- catch fence
  const fenceMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    vertexShader: 'attribute vec4 aT; varying vec4 vT; varying vec3 vW; void main() { vT = aT; vW = position; gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0); }',
    fragmentShader: `varying vec4 vT; varying vec3 vW; ${FOG_GLSL}
      float ln(float x, float w) { float a = fwidth(x); return clamp(w / a, 0.0, 1.0) * smoothstep(max(w, a), max(w, a) * 0.4, abs(fract(x) - 0.5)); }
      void main() {
        float a = max(max(ln(vT.x / 0.32, 0.05), ln(vT.z / 0.32, 0.05)) * 0.55, ln(vT.x / 4.0, 0.018));
        a = max(a, smoothstep(0.05, 0.02, abs(vT.z - 3.6)));
        vec4 fg = fogAt(vW);
        gl_FragColor = vec4(mix(vec3(0.075, 0.07, 0.066), fg.rgb, fg.a), a * 0.75);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const fence = add(mergeGeometries([sweep([[at(-1, 0.62), 0.9], [at(-1, 0.62), 3.64]], t1 + 4, L + 560), sweep([[at(1, 0.62), 0.9], [at(1, 0.62), 3.64]], t1 + 4, L + 420)]), fenceMat, false, false);
  fence.renderOrder = 4;

  // ---- piers under the elevated section
  const piers: THREE.Matrix4[] = [];
  for (let s = 0; s < L; s += 34) {
    const f = track.at(s);
    if (f.y < 2.4) continue;
    const h = f.y + 4;
    for (const side of [-1, 1]) {
      poseOnTrack(o, s, side * f.hw * 0.55);
      o.position.y = f.y - 2 - h / 2;
      o.scale.set(2.2, h, 1.6); o.updateMatrix();
      piers.push(o.matrix.clone());
    }
    o.scale.set(1, 1, 1);
  }
  inst(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ map: tex.concrete.map, normalMap: tex.concrete.normalMap, roughness: 0.9 }), piers, true);

  // ---- gantries: start line plus three timing gates
  const startLights: THREE.MeshBasicMaterial[] = [];
  const gantry = (s: number, kind: 'start' | 'gate', label: string) => {
    const f = track.at(s), w = f.hw + 1.1, g = new THREE.Group(), h = 7.4;
    const geos: THREE.BufferGeometry[] = [];
    for (const sx of [-1, 1]) for (const dz of [-0.45, 0.45]) geos.push(new THREE.BoxGeometry(0.22, h, 0.22).translate(sx * w, h / 2, dz));
    for (const y of [h - 0.1, h - 1.5]) for (const dz of [-0.45, 0.45]) geos.push(new THREE.BoxGeometry(w * 2, 0.16, 0.16).translate(0, y, dz));
    for (let i = 0; i <= 14; i++) for (const dz of [-0.45, 0.45]) geos.push(new THREE.BoxGeometry(0.07, 1.6, 0.07).rotateZ(i % 2 ? 0.6 : -0.6).translate(-w + (i / 14) * 2 * w, h - 0.8, dz));
    const frame = new THREE.Mesh(mergeGeometries(geos), steel);
    frame.castShadow = true;
    g.add(frame);
    const c = document.createElement('canvas');
    c.width = 1024; c.height = 96;
    const x = c.getContext('2d')!;
    x.fillStyle = '#08090a'; x.fillRect(0, 0, 1024, 96);
    x.fillStyle = kind === 'start' ? '#ffb35c' : '#cfe4ff';
    x.font = 'italic 800 72px "Saira Variable", sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle';
    x.fillText(label, 512, 52, 980);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
    const sm = new THREE.MeshBasicMaterial({ map: t }); sm.color.setScalar(2.4);
    // drivers see the -Z face
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(w * 1.5, w * 0.14), sm);
    sign.rotation.y = Math.PI; sign.position.set(0, h - 0.8, -0.56);
    g.add(sign);
    if (kind === 'start') for (let i = 0; i < 5; i++) {
      const m = emissive(0x200503, 1);
      startLights.push(m);
      const lamp = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.12, 20).rotateX(Math.PI / 2), m);
      lamp.position.set((2 - i) * 1.0, h - 2.15, -0.5);
      const hood = new THREE.Mesh(new THREE.BoxGeometry(0.86, 0.86, 0.3), new THREE.MeshStandardMaterial({ color: 0x0a0a0b, roughness: 0.5 }));
      hood.position.set((2 - i) * 1.0, h - 2.15, -0.3);
      g.add(hood, lamp);
    }
    poseOnTrack(g, s, 0);
    group.add(g);
  };
  gantry(track.startS + 1, 'start', 'BLACKWATER HARBOUR CIRCUIT');
  gantry(760, 'gate', 'SECTOR 1');
  gantry(1330, 'gate', 'SECTOR 2');
  gantry(1770, 'gate', 'SECTOR 3');

  return { group, ultraOnly, lampHeads: heads, startLights };
}

