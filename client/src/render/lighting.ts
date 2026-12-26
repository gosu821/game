import * as THREE from 'three';
import { track } from '../../../shared/track.ts';

/**
 * The circuit has 140 street lamps, 5 km of LED strip and up to 32 vehicle lamps. Real lights
 * would never run on a laptop, so surfaces that matter (road, barriers, cars) evaluate them
 * analytically in track space: position is (distance along track, lateral, height), which makes
 * the lamp row a simple repeating pattern. Every lamp gets a light pool and a wet, stretched
 * reflection for the same fixed cost, on both quality tiers.
 */

export const LAMP_COUNT = 70;
export const LAMP_GAP = track.length / LAMP_COUNT;
export const LAMP_H = 8.6;
/** distance the lamp head sits inside the wall */
export const LAMP_INSET = 0.6;
export const STRIP_H = 1.02;
export const TUNNEL_H = 6.6;
export const CAR_LIGHTS = 8;

export const PALETTE = {
  sodium: new THREE.Color(1.0, 0.56, 0.2),
  ember: new THREE.Color(1.0, 0.33, 0.12),
  slate: new THREE.Color(0.055, 0.075, 0.105),
  steel: new THREE.Color(0.55, 0.72, 1.0),
  ice: new THREE.Color(0.78, 0.9, 1.0),
  signal: new THREE.Color(1.0, 0.06, 0.03),
};

/** Direction of the last light on the horizon, out over the harbour. */
export const GLOW_DIR = new THREE.Vector3(0.86, 0.05, -0.5).normalize();

export const shared = {
  uTime: { value: 0 },
  uRain: { value: 1 },
  uTunnel: { value: new THREE.Vector2(...track.tunnel) },
  uGlowDir: { value: GLOW_DIR },
  /** xyz world position, w = brake/tail intensity */
  uCarPos: { value: Array.from({ length: CAR_LIGHTS }, () => new THREE.Vector4(0, -999, 0, 0)) },
  /** xz forward, z = headlight intensity, w = nitro grade plus flame intensity as the fraction */
  uCarDir: { value: Array.from({ length: CAR_LIGHTS }, () => new THREE.Vector4(0, 1, 0, 0)) },
  /** transient explosion/flash light: xyz, w intensity */
  uFlash: { value: new THREE.Vector4(0, -999, 0, 0) },
};

const f = (n: number) => n.toFixed(4);

export const TRACK_LIGHT_GLSL = /* glsl */ `
uniform float uTime;
uniform vec2 uTunnel;
const float LG = ${f(LAMP_GAP)};
const vec3 SODIUM = vec3(1.0, 0.52, 0.17);
const vec3 COLD = vec3(0.72, 0.88, 1.0);

float tunnelAmt(float s) { return smoothstep(uTunnel.x - 5.0, uTunnel.x + 12.0, s) * (1.0 - smoothstep(uTunnel.y - 12.0, uTunnel.y + 5.0, s)); }

vec3 stripColor(float s, float side) {
  float seg = mod(floor(s / 61.0) + (side > 0.0 ? 1.0 : 0.0), 5.0);
  vec3 c = seg < 3.0 ? vec3(1.0, 0.36, 0.1) : (seg < 4.0 ? vec3(0.95, 0.97, 1.0) : vec3(1.0, 0.05, 0.03));
  return c * smoothstep(0.0, 4.0, 30.5 - abs(fract(s / 61.0) - 0.5) * 61.0);
}

// p: (s, lateral, height above road), n/r: normal and reflection in the same frame.
void trackLights(vec3 p, vec3 n, vec3 r, float hw, float rough, out vec3 diff, out vec3 spec) {
  float tun = tunnelAmt(p.x);
  diff = vec3(0.0); spec = vec3(0.0);
  float cell = floor(p.x / LG);
  float latL = hw - ${f(LAMP_INSET)};
  // --- sodium lamp pools
  for (int k = -1; k <= 1; k++) for (int j = 0; j < 2; j++) {
    float side = j == 0 ? -1.0 : 1.0;
    float ls = (cell + float(k) + (j == 0 ? 0.25 : 0.75)) * LG;
    vec3 L = vec3(ls - p.x, side * latL - p.y, ${f(LAMP_H)} - p.z);
    float d2 = dot(L, L);
    vec3 l = L / sqrt(d2);
    float cone = smoothstep(0.25, 0.85, l.z);
    diff += SODIUM * max(dot(n, l), 0.0) * cone / d2;
  }
  diff *= 210.0 * (1.0 - tun);
  // --- tunnel ceiling strips
  if (tun > 0.0) {
    float h = max(${f(TUNNEL_H)} - p.z, 0.3);
    for (int j = 0; j < 2; j++) {
      float side = j == 0 ? -1.0 : 1.0;
      vec2 q = vec2(side * 3.4 - p.y, h);
      float d2 = dot(q, q);
      diff += COLD * max(n.y * q.x + n.z * q.y, 0.0) / d2 * 3.6 * tun;
    }
  }
  // --- reflections
  if (r.z > 0.0) {
    float t = (mix(${f(LAMP_H)}, ${f(TUNNEL_H)}, step(0.5, tun)) - p.z) / max(r.z, 0.004);
    t = max(t, 0.0);
    float fade = exp(-t * 0.012) * smoothstep(0.0, 0.03, r.z);
    float hs = p.x + r.x * t, hl = p.y + r.y * t;
    float sp = 0.3 + rough * t * 0.55;
    if (tun < 0.5) {
      for (int j = 0; j < 2; j++) {
        float side = j == 0 ? -1.0 : 1.0;
        float off = j == 0 ? 0.25 : 0.75;
        float ds = (fract(hs / LG - off + 0.5) - 0.5) * LG;
        vec2 e = vec2(ds / (sp + 0.9), (hl - side * latL) / (sp + 0.1));
        spec += SODIUM * 26.0 * exp(-dot(e, e)) / (1.0 + sp * sp * 2.2) * fade;
      }
    } else {
      float dash = smoothstep(0.02, 0.1, abs(fract(hs / 9.0) - 0.5) - 0.06);
      for (int j = 0; j < 2; j++) {
        float e = (hl - (j == 0 ? -3.4 : 3.4)) / (sp * 0.7 + 0.12);
        spec += COLD * 13.0 * dash * exp(-e * e) / (1.0 + sp * 1.4) * tun;
      }
    }
  }
  // --- LED strip on both barriers
  float st = (sign(r.y) * hw - p.y) / (abs(r.y) > 0.01 ? r.y : 0.01);
  if (st > 0.0) {
    float e = (p.z + r.z * st - ${f(STRIP_H)}) / (0.05 + rough * st * 0.5);
    spec += stripColor(p.x + r.x * st, sign(r.y)) * 3.2 * exp(-e * e) / (1.0 + rough * st * 4.5) * exp(-st * 0.02);
  }
  for (int j = 0; j < 2; j++) {
    float side = j == 0 ? -1.0 : 1.0;
    vec2 q = vec2(side * hw - p.y, ${f(STRIP_H)} - p.z);
    float d2 = dot(q, q) + 0.15;
    diff += stripColor(p.x, side) * max(dot(n.yz, q) / sqrt(d2), 0.0) / d2 * 0.3;
  }
}
`;

/** Headlights, tail lights and explosions, evaluated in world space. */
export const CAR_LIGHT_GLSL = /* glsl */ `
uniform vec4 uCarPos[${CAR_LIGHTS}];
uniform vec4 uCarDir[${CAR_LIGHTS}];
uniform vec4 uFlash;
float lineGlow(vec3 o, vec3 d, vec3 c, float rough, float size) {
  vec3 oc = c - o; float t = dot(oc, d);
  if (t < 0.0) return 0.0;
  // standing water smears highlights toward the eye: tight across, long in height
  vec3 m = oc - d * t; m.y *= 0.3;
  float s = size + rough * t * 0.4;
  return exp(-dot(m, m) / (s * s)) / (1.0 + s * s * 9.0);
}
vec3 burnTint(float w) { float g = floor(w); return (g < 1.5 ? vec3(1.0, 0.62, 0.12) : g < 2.5 ? vec3(0.12, 0.55, 1.0) : g < 3.5 ? vec3(1.0, 0.26, 0.05) : vec3(0.72, 0.16, 1.0)) * (g < 0.5 ? 0.0 : fract(w)); }
void carLights(vec3 P, vec3 N, vec3 R, float rough, out vec3 diff, out vec3 spec) {
  diff = vec3(0.0); spec = vec3(0.0);
  for (int i = 0; i < CAR_LIGHT_N; i++) {
    vec4 c = uCarPos[i], q = uCarDir[i];
    vec3 rel = P - c.xyz;
    if (dot(rel, rel) > 5200.0) continue;
    vec3 fw = vec3(q.x, 0.0, q.y), rt = vec3(-q.y, 0.0, q.x);
    float a = dot(rel, fw), b = dot(rel, rt);
    if (a > 1.5 && q.z > 0.0) {
      float d = a - 1.5, w = 1.1 + d * 0.3;
      float beam = exp(-pow((abs(b) - 0.55) / w, 2.0)) * smoothstep(0.0, 5.0, d) / (1.0 + d * d * 0.004) * exp(-d * 0.018);
      diff += vec3(0.95, 0.97, 1.0) * beam * q.z * 1.5 * clamp(1.4 - rel.y * 0.5, 0.0, 1.0);
    }
    float back = length(rel - fw * -2.3 - vec3(0.0, 0.5, 0.0));
    diff += vec3(1.0, 0.04, 0.02) * c.w * 0.5 / (1.0 + back * back * 0.9);
    vec3 burn = burnTint(q.w);
    diff += burn * 3.4 / (1.0 + back * back * 0.4);
    for (int j = 0; j < 2; j++) {
      vec3 sidev = rt * (j == 0 ? -0.7 : 0.7);
      vec3 tail = c.xyz + fw * -2.3 + sidev + vec3(0.0, 0.62, 0.0);
      spec += vec3(1.0, 0.05, 0.03) * c.w * 7.0 * lineGlow(P, R, tail, rough, 0.12);
      vec3 head = c.xyz + fw * 2.25 + sidev + vec3(0.0, 0.6, 0.0);
      spec += vec3(0.95, 0.97, 1.0) * q.z * 9.0 * lineGlow(P, R, head, rough, 0.1);
    }
    spec += burn * 16.0 * lineGlow(P, R, c.xyz + fw * -2.9 + vec3(0.0, 0.4, 0.0), rough, 0.25);
  }
  vec3 fl = uFlash.xyz - P; float fd = dot(fl, fl);
  diff += vec3(1.0, 0.5, 0.18) * uFlash.w * max(dot(N, fl) / sqrt(fd), 0.0) * 60.0 / (4.0 + fd);
  spec += vec3(1.0, 0.5, 0.18) * uFlash.w * 20.0 * lineGlow(P, R, uFlash.xyz, rough, 1.2);
}
`;

export const FOG_BASE = new THREE.Color(0.150, 0.098, 0.150);
const FOG_DENSITY = 0.0015;

/** Directional, height-weighted fog: warm toward the afterglow, denser at street level. */
export const FOG_GLSL = /* glsl */ `
vec4 fogAt(vec3 P) {
  vec3 v = P - cameraPosition;
  float d = length(v);
  vec3 dir = v / max(d, 1e-3);
  float layer = 0.4 + 1.2 * exp(-0.5 * (max(cameraPosition.y, 0.0) + max(P.y, 0.0)) * 0.026);
  float f = 1.0 - exp(-pow(d * ${f(FOG_DENSITY)} * layer, 1.3));
  float sun = pow(max(dot(normalize(dir.xz + 1e-4), normalize(vec2(${f(GLOW_DIR.x)}, ${f(GLOW_DIR.z)}))), 0.0), 3.0);
  vec3 c = vec3(${f(FOG_BASE.r)}, ${f(FOG_BASE.g)}, ${f(FOG_BASE.b)});
  return vec4(c + vec3(0.82, 0.27, 0.085) * sun * exp(-max(dir.y, 0.0) * 5.0), f);
}
`;

/** Final grade in display light: richer colour, a little more bite. Same on every tier. */
export const GRADE_GLSL = (c: string) => `{ float lum0 = dot(${c}, vec3(0.2126, 0.7152, 0.0722)); ${c} = clamp(mix(vec3(lum0), ${c}, 1.24), 0.0, 1.0); ${c} = mix(${c}, ${c} * ${c} * (3.0 - 2.0 * ${c}), 0.22); }`;

/**
 * Swap Three's flat fog for the one above on every built-in material, and apply it in linear light
 * before tone mapping so both quality tiers agree.
 */
export function installFog() {
  const C = THREE.ShaderChunk;
  C.fog_pars_vertex = '#ifdef USE_FOG\n varying vec3 vFogPos;\n#endif';
  C.fog_vertex = '#ifdef USE_FOG\n vFogPos = (inverse(viewMatrix) * vec4(mvPosition.xyz, 1.0)).xyz;\n#endif';
  C.fog_pars_fragment = `#ifdef USE_FOG\n varying vec3 vFogPos;\n ${FOG_GLSL}\n#endif`;
  C.fog_fragment = '';
  C.tonemapping_fragment = `#ifdef USE_FOG
    { vec4 fg = fogAt(vFogPos); gl_FragColor.rgb = mix(gl_FragColor.rgb, fg.rgb, fg.a); }
  #endif\n` + C.tonemapping_fragment + `
  #ifdef TONE_MAPPING
    ${GRADE_GLSL('gl_FragColor.rgb')}
  #endif\n`;
}
