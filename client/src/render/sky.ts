import * as THREE from 'three';
import { FOG_BASE, FOG_GLSL, GLOW_DIR, shared } from './lighting.ts';

const SKY_GLSL = /* glsl */ `
float h(vec2 p) { p = fract(p * vec2(123.34, 345.45)); p += dot(p, p + 34.345); return fract(p.x * p.y); }
float n2(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h(i), h(i + vec2(1, 0)), f.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), f.x), f.y); }
float fb(vec2 p) { float a = 0.5, s = 0.0; for (int i = 0; i < 5; i++) { s += a * n2(p); p = mat2(1.6, 1.2, -1.2, 1.6) * p; a *= 0.5; } return s; }
vec3 skyPaint(vec3 d, vec3 g) {
  float y = max(d.y, 0.0);
  float az = max(dot(normalize(d.xz + 1e-5), normalize(g.xz)), 0.0);
  vec3 zen = vec3(0.006, 0.011, 0.032), mid = vec3(0.022, 0.022, 0.066), hor = vec3(0.046, 0.042, 0.092);
  vec3 c = mix(hor, mix(mid, zen, smoothstep(0.16, 0.75, y)), smoothstep(0.0, 0.26, y));
  // night over a big city: pink light in the haze on one side, teal on the other
  float band = exp(-pow((y - 0.03) / 0.06, 2.0));
  c += vec3(0.62, 0.17, 0.24) * band * pow(az, 3.0) * 0.7;
  c += vec3(0.115, 0.030, 0.080) * exp(-y * 5.5) * pow(az, 1.4);
  c = mix(c, vec3(0.018, 0.105, 0.150), (1.0 - smoothstep(-0.9, 0.2, dot(normalize(d.xz + 1e-5), normalize(g.xz)))) * exp(-y * 3.0) * 0.55);
  // broken cloud, lit from beneath by the streets
  vec2 uv = d.xz / (y + 0.13);
  float w = fb(uv * 0.55);
  float cl = smoothstep(0.43, 0.76, fb(uv * 0.9 + w * 1.7 + 3.1));
  float dense = smoothstep(0.02, 0.14, y);
  vec3 cc = mix(vec3(0.050, 0.040, 0.085), vec3(0.012, 0.013, 0.030), smoothstep(0.35, 1.0, cl));
  cc += vec3(0.125, 0.036, 0.085) * pow(az, 1.8) * exp(-y * 3.4) * (0.35 + w) * (1.1 - cl * 0.5);
  cc += vec3(0.030, 0.022, 0.045) * exp(-y * 2.4);
  return mix(c, cc, dense * cl * 0.92);
}
uniform sampler2D tSky;
// upper hemisphere; height is square-rooted so the horizon gets most of the rows
vec3 skyColor(vec3 d) { return texture2D(tSky, vec2(atan(d.x, d.z) * 0.15915494 + 0.5, sqrt(clamp(d.y, 0.0, 1.0)))).rgb; }
`;

const tSky: { value: THREE.Texture | null } = { value: null };

/** Paint the sky once. Per-pixel clouds every frame cost more than the rest of the background together. */
export function bakeSky(renderer: THREE.WebGLRenderer) {
  const rt = new THREE.WebGLRenderTarget(2048, 512, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, wrapS: THREE.RepeatWrapping });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    depthTest: false, depthWrite: false, uniforms: { g: { value: GLOW_DIR } },
    vertexShader: 'varying vec2 vU; void main() { vU = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: `varying vec2 vU; uniform vec3 g; ${SKY_GLSL}
      void main() { float a = (vU.x - 0.5) * 6.2831853, y = vU.y * vU.y, r = sqrt(max(1.0 - y * y, 0.0)); gl_FragColor = vec4(skyPaint(vec3(sin(a) * r, y, cos(a) * r), g), 1.0); }`,
  }));
  const scene = new THREE.Scene(), was = renderer.getRenderTarget();
  quad.frustumCulled = false; scene.add(quad);
  renderer.setRenderTarget(rt); renderer.render(scene, new THREE.Camera()); renderer.setRenderTarget(was);
  quad.geometry.dispose(); quad.material.dispose();
  tSky.value = rt.texture;
}

export function makeSky() {
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, uniforms: { tSky },
    vertexShader: 'varying vec3 vD; void main() { vD = (modelMatrix * vec4(position, 0.0)).xyz; gl_Position = (projectionMatrix * vec4(mat3(viewMatrix) * vD, 1.0)).xyww; }',
    fragmentShader: `varying vec3 vD; ${SKY_GLSL}
      void main() { gl_FragColor = vec4(skyColor(normalize(vD)), 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      }`,
  });
  const m = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), mat);
  m.frustumCulled = false;
  m.renderOrder = 50; // after everything solid, so only visible sky is shaded
  return m;
}

/**
 * Procedural HDRI: the sky plus emissive cards for skyline, street lamps and signage,
 * prefiltered by PMREM so metal and wet surfaces have something believable to reflect.
 */
export function makeEnvironment(renderer: THREE.WebGLRenderer, studio = false) {
  const scene = new THREE.Scene();
  scene.add(makeSky());
  const ground = new THREE.Mesh(new THREE.CircleGeometry(60, 48).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.03, 0.027, 0.034) }));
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
    card(az, tall / 2 - 2.5, 40, 4.4, tall, new THREE.Color(0.03, 0.03, 0.05));
    for (let k = 0; k < 3; k++) card(az + ((k * 31 + i * 17) % 10) * 0.009 - 0.04, -1.5 + (((i * 13 + k * 29) % 10) / 10) * tall * 0.8, 39, 0.5, 0.35, new THREE.Color(3.2, 1.9, 0.9));
  }
  for (let i = 0; i < 8; i++) card((i / 8) * Math.PI * 2 + 0.2, 7, 16, 1.6, 0.5, new THREE.Color(14, 7.6, 2.7));
  // neon down both sides of the street: the coloured edge light on every car
  for (let i = 0; i < 12; i++) { const az = (i / 12) * Math.PI * 2 + 0.4, side = Math.sin(az) > 0; card(az, 3.4 + (i % 3) * 1.6, 20, 1.1, 5.2, side ? new THREE.Color(0.4, 5.5, 8) : new THREE.Color(8, 0.6, 4)); }
  // For the cars only (a wet road would mirror them as arcs). Long light lines above the horizon: what makes lacquer look like lacquer is a crisp highlight sliding over it.
  if (studio) for (const [y, r, tube, c] of [[13, 17, 0.3, 4], [24, 13, 0.45, 2]] as const) {
    const line = new THREE.Mesh(new THREE.TorusGeometry(r, tube, 6, 96).rotateX(Math.PI / 2), new THREE.MeshBasicMaterial({ color: new THREE.Color(c, c * 0.88, c * 0.86) }));
    line.position.y = y; scene.add(line);
  }
  const pm = new THREE.PMREMGenerator(renderer);
  const rt = pm.fromScene(scene, 0.004);
  pm.dispose();
  scene.traverse((o) => { if (o instanceof THREE.Mesh) { o.geometry.dispose(); (o.material as THREE.Material).dispose(); } });
  return rt.texture;
}

/** The harbour: broken reflections of the city glow and of a synthetic far-shore skyline. */
export function makeWater(normal: THREE.Texture) {
  const mat = new THREE.ShaderMaterial({
    uniforms: { uTime: shared.uTime, tSky, tN: { value: normal }, base: { value: FOG_BASE } },
    vertexShader: 'varying vec3 vW; void main() { vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }',
    fragmentShader: `varying vec3 vW; uniform float uTime; uniform sampler2D tN; ${SKY_GLSL}${FOG_GLSL}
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
        vec3 c = skyColor(normalize(vec3(R.x, R.y * 1.15 + 0.015, R.z))) * F + vec3(0.006, 0.020, 0.030);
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
