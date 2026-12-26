import * as THREE from 'three';
import { track } from '../../../shared/track.ts';
import { CAR_LIGHT_GLSL, TRACK_LIGHT_GLSL, shared } from './lighting.ts';
import type { Textures } from './textures.ts';

type Shader = { vertexShader: string; fragmentShader: string; uniforms: Record<string, THREE.IUniform> };

const f = (n: number) => n.toFixed(4);

export function lightUniforms() {
  const { uTime, uTunnel, uCarPos, uCarDir, uFlash } = shared;
  return { uTime, uTunnel, uCarPos, uCarDir, uFlash };
}

/** How many car lights each surface evaluates. Set once per quality tier. */
export const tier = { roadCars: 8, otherCars: 3 };
const carsFor = (road?: boolean) => (road ? tier.roadCars : tier.otherCars);

/**
 * Light a MeshStandard/Physical material with the analytic track lights.
 * Geometry must carry aT = (s, lateral, height above road, half width) and aTan = horizontal tangent.
 */
export function trackLit(mat: THREE.MeshStandardMaterial, opts: { surface?: string; pars?: string; normal?: string; uniforms?: Record<string, THREE.IUniform>; road?: boolean; spec?: string; key: string }) {
  mat.onBeforeCompile = (sh: Shader) => {
    Object.assign(sh.uniforms, lightUniforms(), opts.uniforms ?? {});
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
        attribute vec4 aT; attribute vec2 aTan; attribute vec2 aX;
        varying vec4 vT; varying vec2 vTan; varying vec2 vX; varying vec3 vW; varying vec3 vNw;`)
      .replace('#include <fog_vertex>', `#include <fog_vertex>
        vT = aT; vTan = aTan; vX = aX; vW = (modelMatrix * vec4(transformed, 1.0)).xyz; vNw = normalize(mat3(modelMatrix) * objectNormal);`);
    sh.fragmentShader = `#define CAR_LIGHT_N ${carsFor(opts.road)}\n` + sh.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec4 vT; varying vec2 vTan; varying vec2 vX; varying vec3 vW; varying vec3 vNw;
        ${TRACK_LIGHT_GLSL}${CAR_LIGHT_GLSL}${opts.pars ?? ''}`)
      .replace('#include <map_fragment>', `#include <map_fragment>
        vec3 tT = vec3(normalize(vTan).x, 0.0, normalize(vTan).y), tR = vec3(-tT.z, 0.0, tT.x), tU = vec3(0.0, 1.0, 0.0);
        vec3 Nw = normalize(vNw) * (gl_FrontFacing ? 1.0 : -1.0);
        float wet = 0.0, sheen = 1.0;
        ${opts.surface ?? ''}`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n ROUGH_HOOK')
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        ${opts.normal ?? 'Nw = normalize((vec4(normal, 0.0) * viewMatrix).xyz);'}`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
        {
          float tun = tunnelAmt(vT.x);
          float k = 1.0 - tun * 0.93;
          reflectedLight.directDiffuse *= k; reflectedLight.directSpecular *= k;
          reflectedLight.indirectDiffuse *= k; reflectedLight.indirectSpecular *= k;
          vec3 Vw = normalize(vW - cameraPosition);
          vec3 Rw = reflect(Vw, Nw);
          vec3 d1, s1, d2, s2;
          vec3 p = vec3(vT.x, vT.y, max(vT.z, 0.0));
          // broken concrete scatters far more than a wet road does
          float rL = mix(max(roughnessFactor, 0.55), roughnessFactor, smoothstep(0.3, 0.8, Nw.y));
          trackLights(p, vec3(dot(Nw, tT), dot(Nw, tR), Nw.y), vec3(dot(Rw, tT), dot(Rw, tR), Rw.y), vT.w, rL, d1, s1);
          carLights(vW, Nw, Rw, rL, d2, s2);
          float fr = 0.04 + mix(0.96, 0.07, smoothstep(0.34, 0.6, rL)) * pow(1.0 - clamp(dot(-Vw, Nw), 0.0, 1.0), 5.0);
          fr = mix(fr, 1.0, metalnessFactor * 0.6);
          reflectedLight.directDiffuse += (d1 + d2) * diffuseColor.rgb * 0.318;
          reflectedLight.directSpecular += (s1 + s2) * fr * sheen;
        }`)
      .replace('ROUGH_HOOK', opts.spec ?? '');
  };
  mat.customProgramCacheKey = () => `tl-${opts.key}-${carsFor(opts.road)}`;
  return mat;
}

export function roadMaterial(tex: Textures) {
  const scale = track.length / Math.round(track.length / 2.8);
  const pads = track.pads.map((p) => new THREE.Vector4(p.s, p.lat, p.len, p.w));
  return trackLit(new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0, envMapIntensity: 1 }), {
    key: 'road',
    road: true,
    uniforms: {
      tAlb: { value: tex.asphalt.map }, tNrm: { value: tex.asphalt.normalMap }, tRgh: { value: tex.asphalt.roughnessMap }, tWat: { value: tex.waterNormal },
      uPads: { value: pads }, uRain: shared.uRain,
    },
    pars: /* glsl */ `
      uniform sampler2D tAlb, tNrm, tRgh, tWat; uniform vec4 uPads[${pads.length}]; uniform float uRain;
      float band(float x, float c, float w) { float a = fwidth(x) + 1e-4; return smoothstep(w + a, w - a, abs(x - c)); }
      vec3 padGlow; float roadRough; vec3 roadN;
    `,
    surface: /* glsl */ `
      {
        float s = vT.x, lat = vT.y, hw = vT.w;
        vec2 uv = vec2(lat, s) / ${f(scale)};
        vec4 alb = texture2D(tAlb, uv);
        vec4 far = texture2D(tAlb, uv * 0.125 + 0.37);
        vec4 rg = texture2D(tRgh, uv);
        vec4 big = texture2D(tRgh, vec2(lat / 38.0, s / ${f(scale * 16)}));
        vec3 col = alb.rgb * (0.55 + far.r * 2.0) * 0.8;
        float dist = length(vW - cameraPosition);

        // rubbered-in racing line: darker, smoother
        float groove = exp(-pow((lat - vX.x) / 2.1, 2.0)) * 0.7 + exp(-pow((lat - vX.x) / 0.9, 2.0)) * 0.25;
        col *= 1.0 - groove * 0.42;

        // patched utility trenches
        float tr = step(0.86, fract(sin(floor(s / 57.0) * 91.7) * 4375.5)) * band(lat, 2.0, 1.4);
        col *= 1.0 - tr * 0.35;

        // paint: worn by the same noise that makes the puddles
        float wear = smoothstep(0.18, 0.5, rg.b * 0.5 + far.r * 1.3);
        float lines = band(abs(lat), hw - 0.62, 0.09);
        lines = max(lines, band(lat, 0.0, 0.07) * smoothstep(0.02, 0.03, 0.34 - fract(s / 9.0)));
        float ds = s - ${f(track.startS)};
        // grid boxes
        if (ds < -6.0 && ds > -86.0) {
          float side = lat > 0.0 ? 1.0 : 0.0;
          float g = -ds - 10.0 - side * 4.5 + 3.0;
          float cell = mod(g, 9.0);
          float inBox = band(abs(lat), 4.0, 1.35);
          lines = max(lines, band(cell, 0.35, 0.09) * inBox);
          lines = max(lines, band(abs(abs(lat) - 4.0), 1.3, 0.07) * step(cell, 1.7) * step(0.3, cell));
        }
        col = mix(col, vec3(0.62, 0.6, 0.55), lines * mix(0.35, 0.92, wear));

        // chequered start line
        if (abs(ds) < 1.3) {
          vec2 q = floor(vec2(lat, ds + 1.3) / 0.65);
          col = mix(col, mix(vec3(0.02), vec3(0.72), mod(q.x + q.y, 2.0)), 0.9);
        }

        // kerbs on the inside of real corners
        float edge = hw - lat * sign(vX.y);
        float kerb = smoothstep(0.0085, 0.012, abs(vX.y)) * smoothstep(1.25, 1.2, edge);
        float stripe = smoothstep(0.48, 0.52, abs(fract(s / 3.0) - 0.5) * 2.0);
        col = mix(col, mix(vec3(0.36, 0.022, 0.015), vec3(0.62), stripe) * (0.6 + far.r * 1.6), kerb * 0.95);

        // water: gathers at the edges and in low wear
        float pud = smoothstep(0.5, 0.78, big.r * 0.85 + rg.r * 0.18 + smoothstep(hw * 0.55, hw, abs(lat)) * 0.2 - groove * 0.12) * uRain;
        pud *= 1.0 - tunnelAmt(s) * 0.85;
        wet = mix(0.62, 1.0, pud) * mix(1.0, 0.75, tunnelAmt(s));
        col *= mix(1.0, 0.42, wet * 0.8);
        roadRough = mix(clamp(rg.g * 0.52, 0.0, 1.0), 0.05, pud);
        roadRough = mix(roadRough, roadRough * 0.8, groove);

        vec3 nm = texture2D(tNrm, uv).xyz * 2.0 - 1.0;
        vec3 w1 = texture2D(tWat, vec2(lat, s) * 0.55 + vec2(uTime * 0.31, uTime * 0.17)).xyz * 2.0 - 1.0;
        vec3 w2 = texture2D(tWat, vec2(s, lat) * 0.83 - vec2(uTime * 0.27, -uTime * 0.23)).xyz * 2.0 - 1.0;
        float far01 = clamp(dist / 55.0, 0.0, 1.0);
        vec2 tilt = mix(nm.xy * mix(0.30, 0.05, far01), (w1.xy + w2.xy) * mix(0.05, 0.012, far01), pud);
        roadN = normalize(tR * tilt.x + tT * tilt.y + tU);
        sheen = mix(0.7, 1.0, pud);

        // boost pads
        padGlow = vec3(0.0);
        for (int i = 0; i < ${pads.length}; i++) {
          vec4 p = uPads[i];
          vec2 q = vec2(lat - p.y, s - p.x);
          if (abs(q.x) < p.w * 0.5 && q.y > 0.0 && q.y < p.z) {
            float ch = fract((q.y + abs(q.x) * 0.9) / 2.4 - uTime * 2.6);
            float a = smoothstep(0.0, 0.08, ch) * smoothstep(0.42, 0.34, ch);
            float rim = smoothstep(p.w * 0.5 - 0.12, p.w * 0.5 - 0.06, abs(q.x));
            padGlow += vec3(0.25, 0.62, 1.0) * (a * 3.4 + rim * 5.0 + 0.10);
            col *= 0.4;
          }
        }
        diffuseColor.rgb = col;
      }
    `,
    spec: 'roughnessFactor = roadRough; totalEmissiveRadiance += padGlow;',
    normal: 'Nw = normalize(roadN + (normalize(vNw) - tU)); normal = normalize((viewMatrix * vec4(Nw, 0.0)).xyz);',
  });
}

/** Barriers, tunnel lining, bridge deck: weathered concrete with damp bases and soot. */
export function concreteTrackMaterial(tex: Textures) {
  return trackLit(new THREE.MeshStandardMaterial({ map: tex.concrete.map, normalMap: tex.concrete.normalMap, normalScale: new THREE.Vector2(0.7, 0.7), roughness: 1, side: THREE.DoubleSide }), {
    key: 'concrete',
    uniforms: { tRgh: { value: tex.concrete.roughnessMap }, tAR: { value: tex.asphalt.roughnessMap } },
    pars: 'uniform sampler2D tRgh, tAR; float cR;',
    surface: /* glsl */ `
      {
        vec4 g = texture2D(tAR, vec2(vT.x / 19.0, vT.z / 7.0));
        float damp = smoothstep(0.5, 0.0, vT.z) * 0.8 + g.r * 0.3;
        float scrape = smoothstep(0.62, 0.8, texture2D(tAR, vec2(vT.x / 41.0, vT.z / 2.2)).b) * smoothstep(0.2, 0.45, vT.z) * smoothstep(0.85, 0.6, vT.z);
        diffuseColor.rgb *= mix(1.0, 0.34, clamp(damp, 0.0, 1.0)) * (0.55 + g.b * 0.5);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.012), scrape * 0.75 * (1.0 - tunnelAmt(vT.x)));
        // tunnel tiles are pale and scrubbed
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.42, 0.44, 0.43) * (0.5 + g.b * 0.6), tunnelAmt(vT.x) * smoothstep(1.0, 1.15, vT.z) * 0.75);
        cR = mix(texture2D(tRgh, vec2(vT.x, vT.z) / 4.0).g, 0.28, clamp(damp, 0.0, 1.0) * 0.8);
        cR = mix(cR, 0.32, tunnelAmt(vT.x) * step(1.1, vT.z));
      }
    `,
    spec: 'roughnessFactor = cR;',
  });
}

/** Simple emissive that respects HDR intensity (bloom picks up anything above 1). */
export function emissive(color: THREE.ColorRepresentation, intensity: number) {
  const m = new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(intensity) });
  return m;
}

/**
 * Building facade. Windows are computed from metric position, so every tower has real floors,
 * mullions, whole lit storeys, blinds and unlit glass that catches the sky.
 */
export function facadeMaterial(tex: Textures) {
  const mat = new THREE.MeshStandardMaterial({ roughness: 0.9, metalness: 0, envMapIntensity: 1 });
  mat.onBeforeCompile = (sh: Shader) => {
    Object.assign(sh.uniforms, { tCon: { value: tex.concrete.map }, uTime: shared.uTime });
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
        varying vec3 vB; varying vec3 vBn; varying vec4 vSeed; varying float vWy; attribute vec4 aSeed;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vec3 scl = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
        vB = position * scl; vBn = normal; vSeed = aSeed; vWy = (instanceMatrix * vec4(position, 1.0)).y;`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec3 vB; varying vec3 vBn; varying vec4 vSeed; varying float vWy; uniform sampler2D tCon; uniform float uTime;
        float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
        vec3 winE; float winR;`)
      .replace('#include <map_fragment>', /* glsl */ `
        {
          winE = vec3(0.0); winR = 0.9;
          bool roof = abs(vBn.y) > 0.5;
          vec2 q = roof ? vB.xz : vec2(abs(vBn.x) > 0.5 ? vB.z : vB.x, vB.y);
          vec3 con = texture2D(tCon, q / 9.0 + vSeed.xy).rgb;
          vec3 wall = mix(vec3(0.16, 0.15, 0.14), vec3(0.07, 0.08, 0.10), vSeed.y) * con * 1.7;
          if (!roof) {
            float fh = mix(3.2, 4.2, vSeed.z), ww = mix(1.5, 4.4, fract(vSeed.x * 7.3));
            vec2 g = vec2(q.x / ww + 0.5, q.y / fh);
            vec2 id = floor(g), c = fract(g);
            vec2 fw = fwidth(g) * 0.8 + 1e-4;
            float gx = mix(0.05, 0.2, fract(vSeed.x * 3.1)), gy = mix(0.1, 0.32, fract(vSeed.y * 5.7));
            float win = smoothstep(gx - fw.x, gx + fw.x, c.x) * smoothstep(1.0 - gx + fw.x, 1.0 - gx - fw.x, c.x)
                      * smoothstep(gy - fw.y, gy + fw.y, c.y) * smoothstep(0.96 + fw.y, 0.96 - fw.y, c.y);
            float lod = clamp(max(fw.x, fw.y) * 1.6 - 0.35, 0.0, 1.0);
            win = mix(win, (1.0 - 2.0 * gx) * (0.96 - gy), lod);
            vec2 sid = id + floor(vSeed.xy * 97.0) + (abs(vBn.x) > 0.5 ? 31.0 : 0.0) + (vBn.x + vBn.z > 0.0 ? 11.0 : 0.0);
            float floorLit = step(0.93, h21(vec2(sid.y, floor(vSeed.x * 50.0))));
            float lit = step(1.0 - vSeed.w * 0.30, h21(sid)) + floorLit * step(0.25, h21(sid + 3.0));
            lit = clamp(lit, 0.0, 1.0);
            lit = mix(lit, vSeed.w * 0.24, lod);
            float ct = h21(sid + 7.7);
            vec3 tone = mix(mix(vec3(1.0, 0.62, 0.28), vec3(1.0, 0.82, 0.58), ct), vec3(0.72, 0.86, 1.0), step(0.78, fract(ct * 5.0 + vSeed.y)) * 0.9);
            float blind = mix(1.0, step(c.y, 0.35 + ct * 0.7) * 0.75 + 0.25, 1.0 - lod);
            float ceil_ = mix(0.45, 1.2, smoothstep(0.3, 0.95, c.y));
            winE = tone * lit * win * blind * ceil_ * mix(0.12, 1.5, pow(h21(sid + 1.3), 2.0));
            wall = mix(wall, vec3(0.012, 0.015, 0.02), win);
            winR = mix(0.85, 0.12, win * (1.0 - lod * 0.6));
            // street-level sodium wash and shopfronts
            winE += vec3(1.0, 0.46, 0.15) * wall * 1.5 * exp(-max(vWy, 0.0) / 9.0);
            winE *= 0.95;
          }
          diffuseColor.rgb = wall;
        }`)
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = winR;\n totalEmissiveRadiance += winE;');
  };
  mat.customProgramCacheKey = () => 'facade';
  return mat;
}
