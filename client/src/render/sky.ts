import * as THREE from 'three';
import { FOG_BASE, FOG_GLSL, GLOW_DIR, shared } from './lighting.ts';

const SKY_GLSL = /* glsl */ `
float h(vec2 p) { p = fract(p * vec2(123.34, 345.45)); p += dot(p, p + 34.345); return fract(p.x * p.y); }
float n2(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h(i), h(i + vec2(1, 0)), f.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), f.x), f.y); }
float fb(vec2 p) { float a = 0.5, s = 0.0; for (int i = 0; i < 5; i++) { s += a * n2(p); p = mat2(1.6, 1.2, -1.2, 1.6) * p; a *= 0.5; } return s; }
vec3 skyColor(vec3 d, vec3 g, float t) {
  float y = max(d.y, 0.0);
  float az = max(dot(normalize(d.xz + 1e-5), normalize(g.xz)), 0.0);
  vec3 zen = vec3(0.018, 0.030, 0.056), hor = vec3(0.075, 0.098, 0.135);
  vec3 c = mix(hor, zen, pow(y, 0.45));
  // last light: a thin hot band under the cloud deck
  float band = exp(-pow((y - 0.035) / 0.055, 2.0));
  c += vec3(1.9, 0.52, 0.12) * band * pow(az, 5.0) * 1.15;
  c += vec3(0.42, 0.15, 0.06) * exp(-y * 7.0) * pow(az, 1.6);
  // cloud deck, lit from beneath on the glow side
  vec2 uv = d.xz / (y + 0.13);
  float w = fb(uv * 0.55 + vec2(t * 0.006, 0.0));
  float cl = smoothstep(0.34, 0.74, fb(uv * 0.9 + w * 1.7 + vec2(t * 0.011, t * 0.004)));
  float dense = smoothstep(0.02, 0.16, y);
  vec3 cc = mix(vec3(0.045, 0.056, 0.075), vec3(0.012, 0.016, 0.024), cl);
  cc += vec3(0.95, 0.27, 0.075) * pow(az, 2.5) * exp(-y * 4.2) * (0.25 + w) * 0.9;
  cc += vec3(0.075, 0.040, 0.018) * exp(-y * 3.0);   // city light on the cloud base
  c = mix(c, cc, dense * (0.55 + 0.45 * cl));
  return c;
}
`;

export function makeSky() {
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, depthTest: false,
    uniforms: { uTime: shared.uTime, g: { value: GLOW_DIR } },
    vertexShader: 'varying vec3 vD; void main() { vD = (modelMatrix * vec4(position, 0.0)).xyz; gl_Position = (projectionMatrix * vec4(mat3(viewMatrix) * vD, 1.0)).xyww; }',
    fragmentShader: `varying vec3 vD; uniform vec3 g; uniform float uTime; ${SKY_GLSL}
      void main() { gl_FragColor = vec4(skyColor(normalize(vD), g, uTime), 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      }`,
  });
  const m = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), mat);
  m.frustumCulled = false;
  m.renderOrder = -100;
  return m;
}

/**
 * Procedural HDRI: the sky plus emissive cards for skyline, street lamps and signage,
 * prefiltered by PMREM so metal and wet surfaces have something believable to reflect.
 */
export function makeEnvironment(renderer: THREE.WebGLRenderer) {
  const scene = new THREE.Scene();
  scene.add(makeSky());
  const ground = new THREE.Mesh(new THREE.CircleGeometry(60, 48).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.012, 0.013, 0.016) }));
  ground.position.y = -2.5;
  scene.add(ground);
  const card = (az: number, y: number, r: number, w: number, hgt: number, c: THREE.Color) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, hgt), new THREE.MeshBasicMaterial({ color: c, side: THREE.DoubleSide }));
    m.position.set(Math.sin(az) * r, y, Math.cos(az) * r);
    m.lookAt(0, 0, 0);
    scene.add(m);
  };
  for (let i = 0; i < 46; i++) {
    const az = (i / 46) * Math.PI * 2, tall = 3 + ((i * 7919) % 13);
    if (Math.cos(az - Math.atan2(GLOW_DIR.x, GLOW_DIR.z)) > 0.55) continue;
    card(az, tall / 2 - 2.5, 40, 4.4, tall, new THREE.Color(0.014, 0.017, 0.023));
    for (let k = 0; k < 3; k++) card(az + ((k * 31 + i * 17) % 10) * 0.009 - 0.04, -1.5 + (((i * 13 + k * 29) % 10) / 10) * tall * 0.8, 39, 0.5, 0.35, new THREE.Color(3.2, 1.9, 0.9));
  }
  for (let i = 0; i < 8; i++) card((i / 8) * Math.PI * 2 + 0.2, 7, 16, 1.6, 0.5, new THREE.Color(14, 7.6, 2.7));
  const pm = new THREE.PMREMGenerator(renderer);
  const rt = pm.fromScene(scene, 0.012);
  pm.dispose();
  scene.traverse((o) => { if (o instanceof THREE.Mesh) { o.geometry.dispose(); (o.material as THREE.Material).dispose(); } });
  return rt.texture;
}

/** The harbour: broken reflections of the afterglow and of a synthetic far-shore skyline. */
export function makeWater(normal: THREE.Texture) {
  const mat = new THREE.ShaderMaterial({
    uniforms: { uTime: shared.uTime, g: { value: GLOW_DIR }, tN: { value: normal }, base: { value: FOG_BASE } },
    vertexShader: 'varying vec3 vW; void main() { vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }',
    fragmentShader: `varying vec3 vW; uniform vec3 g; uniform float uTime; uniform sampler2D tN; ${SKY_GLSL}${FOG_GLSL}
      void main() {
        vec3 V = normalize(vW - cameraPosition); float d = length(vW - cameraPosition);
        vec2 u = vW.xz;
        vec3 n1 = texture2D(tN, u / 34.0 + vec2(uTime * 0.012, uTime * 0.007)).xyz * 2.0 - 1.0;
        vec3 n2_ = texture2D(tN, u.yx / 11.0 - vec2(uTime * 0.021, -uTime * 0.013)).xyz * 2.0 - 1.0;
        vec3 n3 = texture2D(tN, u / 160.0 + uTime * 0.003).xyz * 2.0 - 1.0;
        vec2 t = (n1.xy * 0.5 + n2_.xy * 0.35 + n3.xy * 0.4) * mix(0.34, 0.12, clamp(d / 500.0, 0.0, 1.0));
        vec3 N = normalize(vec3(t.x, 1.0, t.y));
        vec3 R = reflect(V, N); R.y = abs(R.y);
        float F = 0.03 + 0.97 * pow(1.0 - max(dot(-V, N), 0.0), 5.0);
        vec3 c = skyColor(normalize(vec3(R.x, R.y * 1.15 + 0.015, R.z)), g, uTime) * F + vec3(0.004, 0.009, 0.012);
        // far-shore lights smeared down the swell
        float az = atan(R.x, R.z) * 90.0;
        float col = step(0.62, h(vec2(floor(az), 3.0))) * smoothstep(0.5, 0.1, abs(fract(az) - 0.5));
        c += mix(vec3(1.0, 0.55, 0.2), vec3(0.5, 0.75, 1.0), step(0.8, h(vec2(floor(az), 9.0)))) * col * smoothstep(0.16, 0.03, R.y) * F * 1.5;
        vec4 fg = fogAt(vW);
        gl_FragColor = vec4(mix(c, fg.rgb, fg.a * 0.85), 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const m = new THREE.Mesh(new THREE.PlaneGeometry(4200, 4200).rotateX(-Math.PI / 2), mat);
  m.position.set(1200, -3.2, 0);
  return m;
}
