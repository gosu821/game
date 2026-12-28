import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { rng } from '../../../shared/math.ts';
import { track } from '../../../shared/track.ts';
import { FOG_GLSL, shared } from './lighting.ts';
import { emissive, facadeMaterial } from './materials.ts';
import { makeWater } from './sky.ts';
import { buildNeon } from './neon.ts';
import { poseOnTrack } from './trackside.ts';
import type { Textures } from './textures.ts';

/** Quay edge. Land is on the -x side; everything beyond is harbour. */
const SHORE: [number, number][] = [[196, 900], [196, 380], [206, 250], [216, 60], [222, -150], [262, -214], [276, -330], [262, -430], [300, -560], [300, -1000]];

function shoreX(z: number) {
  for (let i = 0; i < SHORE.length - 1; i++) {
    const [ax, az] = SHORE[i], [bx, bz] = SHORE[i + 1];
    if (z <= az && z >= bz) return ax + ((bx - ax) * (az - z)) / (az - bz);
  }
  return 200;
}

function clearance(x: number, z: number) {
  let d = Infinity;
  for (let i = 0; i < track.samples.length; i += 4) {
    const s = track.samples[i];
    d = Math.min(d, Math.hypot(s.x - x, s.z - z) - s.hw);
  }
  return d;
}

export interface Screens { billboard: THREE.Mesh; monolith: THREE.Mesh; skyline: THREE.Mesh }
/** Detail that is only worth drawing up close. */
export interface Near { object: THREE.Object3D; at: THREE.Vector3; range: number }
export interface City { group: THREE.Group; screens: Screens; near: Near[]; beacons: THREE.Vector3[] }

export function buildCity(tex: Textures): City {
  const group = new THREE.Group();
  const r = rng(90210);
  const o = new THREE.Object3D();
  const beacons: THREE.Vector3[] = [];
  const near: Near[] = [];

  // ---- ground and quay wall
  const shape = new THREE.Shape([new THREE.Vector2(-1500, 1000), ...SHORE.map(([x, z]) => new THREE.Vector2(x, z)), new THREE.Vector2(-1500, -1000)]);
  const gg = new THREE.ExtrudeGeometry(shape, { depth: 5, bevelEnabled: false }).rotateX(Math.PI / 2);
  // rotateX maps shape-y to z and depth downward
  const p = gg.getAttribute('position'), uv = gg.getAttribute('uv');
  for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / 14, (p.getZ(i) + p.getY(i)) / 14);
  const ground = new THREE.Mesh(gg, new THREE.MeshStandardMaterial({ map: tex.asphalt.map, normalMap: tex.asphalt.normalMap, roughnessMap: tex.asphalt.roughnessMap, roughness: 0.72, color: 0x9b958c, side: THREE.DoubleSide }));
  ground.position.y = -0.25;
  ground.receiveShadow = true;
  group.add(ground, makeWater(tex.waterNormal));

  // ---- buildings
  type B = { x: number; y: number; z: number; w: number; h: number; d: number; ry: number; lit: number };
  const list: B[] = [];
  const tower = (x: number, z: number, w: number, d: number, h: number, ry: number, lit: number) => {
    list.push({ x, y: -0.3, z, w, h, d, ry, lit });
    if (h > 55 && r() > 0.35) { // setback crown
      const k = 0.55 + r() * 0.25;
      list.push({ x, y: h - 0.3, z, w: w * k, h: h * (0.12 + r() * 0.3), d: d * k, ry, lit });
    } else if (r() > 0.4) list.push({ x: x + (r() - 0.5) * w * 0.4, y: h - 0.3, z: z + (r() - 0.5) * d * 0.4, w: w * 0.22, h: 2.5 + r() * 3, d: d * 0.25, ry, lit: 0 });
    if (h > 95) beacons.push(new THREE.Vector3(x, h * 1.32 + 4, z));
  };
  for (let x = -640; x < 250; x += 27) for (let z = -860; z < 880; z += 27) {
    const px = x + (r() - 0.5) * 9, pz = z + (r() - 0.5) * 9;
    if (px > shoreX(pz) - 20) continue;
    const c = clearance(px, pz);
    const w = 13 + r() * 10, d = 13 + r() * 10;
    if (c < Math.max(w, d) * 0.72 + 7) continue;
    if (px > 40 && px < 205 && pz > 150 && pz < 300) continue; // container yard
    if (px < -12 && px > -62 && pz > -120 && pz < 90) continue; // grandstand
    if (r() < 0.13 || (Math.abs(px - 14) < 50 && pz > 215 && pz < 410)) continue; // sightline to the LED wall
    const far = Math.min(1, Math.max(0, (c - 12) / 180));
    const h = 11 + r() * 17 + far * (30 + r() * r() * 210) + (r() > 0.93 ? 60 : 0) * (c > 24 ? 1 : 0);
    tower(px, pz, w, d, h, (r() - 0.5) * 0.12, 0.25 + r() * 0.75);
  }
  // far shore across the harbour
  for (let i = 0; i < 210; i++) {
    const a = -1.15 + (i / 210) * 2.5, rad = 1500 + r() * 330;
    const h = 30 + r() * r() * 300 * (0.35 + 0.65 * Math.exp(-Math.pow((a + 0.05) / 0.5, 2)));
    list.push({ x: Math.cos(a) * rad + 60, y: -4, z: Math.sin(a) * rad, w: 26 + r() * 34, h, d: 26 + r() * 34, ry: r() * 3, lit: 0.5 + r() * 0.5 });
    if (h > 190) beacons.push(new THREE.Vector3(Math.cos(a) * rad + 60, h + 6, Math.sin(a) * rad));
  }
  // big signs on the corner of the towers that stand closest to the road
  const walls: Parameters<typeof buildNeon>[0] = [];
  for (const b of list) {
    if (b.h < 20 || b.y > 0 || walls.length >= 46) continue;
    const c = clearance(b.x, b.z);
    if (c > 34) continue;
    const f = track.at(track.nearestS(b.x, b.z)), dx = f.x - b.x, dz = f.z - b.z, d = Math.hypot(dx, dz) || 1, out = Math.max(b.w, b.d) / 2 + 1.9, k = 1.7;
    if (clearance(b.x + (dx / d) * out, b.z + (dz / d) * out) < 4) continue;
    walls.push({ x: b.x + (dx / d) * out, y: Math.min(b.h * 0.62, 19), z: b.z + (dz / d) * out, ry: f.yaw, k });
  }
  group.add(buildNeon(walls));
  const cube = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
  const seed = new Float32Array(list.length * 4);
  list.forEach((b, i) => seed.set([r(), r(), r(), b.lit], i * 4));
  cube.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seed, 4));
  const towers = new THREE.InstancedMesh(cube, facadeMaterial(tex), list.length);
  list.forEach((b, i) => { o.position.set(b.x, b.y, b.z); o.rotation.set(0, b.ry, 0); o.scale.set(b.w, b.h, b.d); o.updateMatrix(); towers.setMatrixAt(i, o.matrix); });
  towers.castShadow = true; towers.receiveShadow = true;
  towers.computeBoundingSphere();
  // Lay the skyline's depth down first; the window shader then runs once per pixel, not once per tower behind it.
  const depth = new THREE.InstancedMesh(cube, new THREE.MeshBasicMaterial({ colorWrite: false, fog: false, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 2 }), 1);
  depth.instanceMatrix = towers.instanceMatrix; depth.count = list.length; depth.boundingSphere = towers.boundingSphere;
  depth.renderOrder = 10; towers.renderOrder = 11;
  group.add(depth, towers);
  o.scale.set(1, 1, 1); o.rotation.set(0, 0, 0);

  // ---- container yard
  const corr = new THREE.MeshStandardMaterial({ roughness: 0.62, metalness: 0.25 });
  corr.onBeforeCompile = (sh) => {
    sh.uniforms.tG = { value: tex.asphalt.roughnessMap };
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vL; varying vec3 vLn;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvL = position; vLn = normal;');
    sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vL; varying vec3 vLn; uniform sampler2D tG;')
      .replace('#include <map_fragment>', `
        float u = (abs(vLn.x) > 0.5 ? vL.z : vL.x) * 3.6;
        float near = smoothstep(1.0, 0.2, fwidth(u));
        float rib = abs(fract(u) - 0.5) * 2.0;
        vec4 gr = texture2D(tG, vec2(vL.z * 0.13 + vL.x, vL.y * 0.3));
        diffuseColor.rgb *= mix(0.85, 0.55 + 0.45 * smoothstep(0.1, 0.6, rib), near) * (0.5 + gr.r * 0.7);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.09, 0.035, 0.015), smoothstep(0.62, 0.78, gr.b) * 0.8);`);
  };
  const cont: { m: THREE.Matrix4; c: THREE.Color }[] = [];
  const colors = [0x7a1f14, 0x1c4668, 0x8a5a16, 0x2f5a3c, 0x6d6a62, 0x83320f, 0x24303c];
  for (let x = 60; x < 190; x += 15.5) for (let z = 170; z < 292; z += 3.1) {
    if (Math.floor(z / 3.1) % 7 > 4 || clearance(x, z) < 12) continue;
    const n = Math.floor(r() * 5);
    for (let k = 0; k < n; k++) {
      o.position.set(x + (r() - 0.5) * 0.3, k * 2.62 - 0.25, z); o.rotation.y = Math.PI / 2; o.updateMatrix();
      cont.push({ m: o.matrix.clone(), c: new THREE.Color(colors[Math.floor(r() * colors.length)]) });
    }
  }
  o.rotation.y = 0;
  const cm = new THREE.InstancedMesh(new THREE.BoxGeometry(2.44, 2.6, 12.2).translate(0, 1.3, 0), corr, cont.length);
  cont.forEach((c, i) => { cm.setMatrixAt(i, c.m); cm.setColorAt(i, c.c); });
  cm.castShadow = cm.receiveShadow = true;
  group.add(cm);

  // ---- ship-to-shore cranes along the quay
  const beams: THREE.BufferGeometry[] = [];
  const beam = (x: number, y: number, z: number, w: number, h: number, d: number, rz = 0) => beams.push(new THREE.BoxGeometry(w, h, d).rotateZ(rz).translate(x, y, z));
  for (const sx of [-13, 13]) for (const sz of [-9, 9]) beam(sx, 24, sz, 1.5, 48, 1.5);
  for (const sz of [-9, 9]) { beam(0, 14, sz, 26, 1.4, 1.2); beam(0, 47, sz, 28, 1.8, 1.4); beam(-6, 31, sz, 0.8, 38, 0.8, 0.42); beam(18, 49.5, sz * 0.35, 96, 2.4, 1.2); }
  for (const sx of [-13, 13]) { beam(sx, 14, 0, 1.2, 1.4, 18); beam(sx, 47, 0, 1.4, 1.8, 18); }
  beam(-8, 60, 0, 1.4, 24, 1.4); beam(22, 61, 0, 62, 0.45, 0.45, -0.36); beam(-20, 61, 0, 30, 0.45, 0.45, 0.72); beam(-18, 51, 0, 12, 4.5, 7);
  const craneGeo = mergeGeometries(beams);
  const craneMat = new THREE.MeshStandardMaterial({ color: 0x8a3512, roughness: 0.6, metalness: 0.3, map: tex.metal.map });
  const cranes: [number, number][] = [[178, 420], [190, 100], [196, 20], [178, 520]];
  const ci = new THREE.InstancedMesh(craneGeo, craneMat, cranes.length);
  cranes.forEach(([x, z], i) => { o.position.set(x, 0, z); o.updateMatrix(); ci.setMatrixAt(i, o.matrix); beacons.push(new THREE.Vector3(x - 8, 73, z), new THREE.Vector3(x + 66, 51, z)); });
  ci.castShadow = true;
  ci.computeBoundingSphere();
  group.add(ci);

  // ---- container ship moored inside the bay
  {
    const hull = new THREE.Shape([[-9, 0], [-11, 13], [11, 13], [9, 0]].map(([x, y]) => new THREE.Vector2(x, y)));
    const ship = new THREE.Group();
    const hm = new THREE.Mesh(new THREE.ExtrudeGeometry(hull, { depth: 130, bevelEnabled: true, bevelSize: 1, bevelThickness: 6, bevelSegments: 3 }), new THREE.MeshStandardMaterial({ color: 0x14181d, roughness: 0.55, metalness: 0.2 }));
    const bridge = new THREE.Mesh(new THREE.BoxGeometry(17, 17, 9).translate(0, 21, 14), new THREE.MeshStandardMaterial({ color: 0xb8b2a4, roughness: 0.7 }));
    const win = new THREE.Mesh(new THREE.BoxGeometry(17.3, 1.1, 9.3).translate(0, 27, 14), emissive(0xffd9a0, 3));
    ship.add(hm, bridge, win);
    const deck: THREE.Matrix4[] = [];
    for (let z = 32; z < 122; z += 13.2) for (let x = -8.6; x < 9; x += 2.5) for (let k = 0; k < 2 + Math.floor(r() * 4); k++) { o.position.set(x, 13 + k * 2.62, z); o.updateMatrix(); deck.push(o.matrix.clone()); }
    const dm = new THREE.InstancedMesh(cm.geometry, corr, deck.length);
    deck.forEach((m, i) => { dm.setMatrixAt(i, m); dm.setColorAt(i, new THREE.Color(colors[Math.floor(r() * colors.length)])); });
    ship.add(dm);
    ship.position.set(246, -5, -60);
    ship.rotation.y = 0.04;
    group.add(ship);
  }

  // ---- grandstand on the left of the start straight
  {
    const g = new THREE.Group();
    const steps: THREE.BufferGeometry[] = [];
    for (let k = 0; k < 12; k++) steps.push(new THREE.BoxGeometry(1.1, 0.75 * (k + 1), 74).translate(k * 1.1, (0.75 * (k + 1)) / 2, 0));
    steps.push(new THREE.BoxGeometry(17, 0.35, 78).rotateZ(-0.1).translate(6, 14.6, 0));
    for (let z = -36; z <= 36; z += 12) steps.push(new THREE.BoxGeometry(0.4, 14.5, 0.4).translate(13, 7.2, z));
    const st = new THREE.Mesh(mergeGeometries(steps), new THREE.MeshStandardMaterial({ map: tex.concrete.map, normalMap: tex.concrete.normalMap, roughness: 0.9, color: 0x8d8d8a }));
    st.castShadow = st.receiveShadow = true;
    const crowd: THREE.Matrix4[] = [];
    for (let k = 0; k < 12; k++) for (let z = -36; z < 36; z += 0.62) if (r() < 0.78) {
      o.position.set(k * 1.1 + (r() - 0.5) * 0.2, 0.75 * (k + 1), z + (r() - 0.5) * 0.25); o.scale.setScalar(0.88 + r() * 0.24); o.rotation.y = (r() - 0.5) * 0.8; o.updateMatrix(); crowd.push(o.matrix.clone());
    }
    o.scale.set(1, 1, 1); o.rotation.set(0, 0, 0);
    const person = mergeGeometries([new THREE.CapsuleGeometry(0.2, 0.55, 1, 5).translate(0, 0.5, 0), new THREE.SphereGeometry(0.13, 5, 3).translate(0, 1.12, 0)]);
    const pm = new THREE.InstancedMesh(person, new THREE.MeshStandardMaterial({ roughness: 0.95 }), crowd.length);
    crowd.forEach((m, i) => { pm.setMatrixAt(i, m); pm.setColorAt(i, new THREE.Color().setHSL(r(), r() * r() * 0.35, 0.03 + r() * r() * 0.16)); });
    const flood = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.12, 72).translate(-1.4, 14.2, 0), emissive(0xffdcae, 5));
    g.add(st, pm, flood);
    // stand rises away from the track, which is on the driver's left (+x)
    poseOnTrack(g, track.startS - 36, -(track.at(track.startS).hw + 5));
    group.add(g);
    near.push({ object: pm, at: g.position.clone(), range: 210 });
  }

  // ---- screens: Higgsfield clips or their shader stand-ins are projected onto these
  const screen = (g: THREE.BufferGeometry) => new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: 0x000000 }));
  const billboard = screen(new THREE.PlaneGeometry(52, 22));
  {
    const back = new THREE.Mesh(new THREE.BoxGeometry(54, 24, 1.6), new THREE.MeshStandardMaterial({ map: tex.metal.map, metalness: 0.8, roughness: 0.6, color: 0x33363a }));
    const legs = mergeGeometries([-18, 18].map((x) => new THREE.BoxGeometry(1.6, 26, 1.6).translate(x, -24, 0)));
    const lm = new THREE.Mesh(legs, back.material);
    const g = new THREE.Group();
    back.position.z = -0.9;
    g.add(back, lm, billboard);
    // square-on at the end of the main straight
    const s = track.at(track.nearestS(20, 235));
    g.position.set(s.x - 1, 35, 392); g.scale.setScalar(1.3);
    g.rotation.y = Math.PI - 0.02;
    group.add(g);
  }
  const monolith = screen(new THREE.CylinderGeometry(17, 17, 96, 48, 1, true, -Math.PI * 0.95, Math.PI * 1.9));
  monolith.position.set(262, 52, 178);
  {
    const base = new THREE.Mesh(new THREE.CylinderGeometry(21, 24, 7, 36), new THREE.MeshStandardMaterial({ map: tex.concrete.map, roughness: 0.8 }));
    base.position.set(262, -1.5, 178);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(19, 0.22, 6, 72).rotateX(Math.PI / 2), emissive(0xffb066, 6));
    ring.position.set(262, 2.6, 178);
    group.add(base, ring, monolith);
  }
  // 100 degrees of vista over open water, behind the far shore
  const skyline = screen(new THREE.CylinderGeometry(1950, 1950, 520, 64, 1, true, 0.75, 1.75));
  skyline.position.set(0, 190, 0);
  skyline.renderOrder = -50;
  group.add(skyline);

  // ---- aviation beacons
  const bg = new THREE.BufferGeometry().setFromPoints(beacons);
  const bm = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, uniforms: { uTime: shared.uTime },
    vertexShader: `varying float b; varying vec3 vP; uniform float uTime; void main() { vP = position; b = pow(0.5 + 0.5 * sin(uTime * 2.6 + position.x * 0.31), 6.0) + 0.12; vec4 m = viewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * m; gl_PointSize = clamp(3400.0 / -m.z, 3.0, 40.0); }`,
    fragmentShader: `varying float b; varying vec3 vP; ${FOG_GLSL} void main() { float d = length(gl_PointCoord - 0.5) * 2.0; float a = pow(max(0.0, 1.0 - d), 3.0); gl_FragColor = vec4(vec3(5.0, 0.35, 0.12) * a * b * (1.0 - fogAt(vP).a * 0.7), 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }`,
  });
  group.add(new THREE.Points(bg, bm));

  return { group, screens: { billboard, monolith, skyline }, near, beacons };
}
