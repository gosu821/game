import * as THREE from 'three';
import { BlendFunction, BloomEffect, Effect, EffectAttribute, EffectComposer, EffectPass, NoiseEffect, RenderPass, SMAAEffect, SMAAPreset, ToneMappingEffect, ToneMappingMode, VignetteEffect } from 'postprocessing';
import { N8AOPostPass } from 'n8ao';
import { GLOW_DIR, GRADE_GLSL, installFog, shared } from './lighting.ts';
import { tier } from './materials.ts';
import { bakeSky, makeEnvironment, makeSky } from './sky.ts';
import { makeTextures, type Textures } from './textures.ts';

export type Quality = 'smooth' | 'balanced' | 'ultra';
const LOWER: Record<Quality, Quality | null> = { ultra: 'balanced', balanced: 'smooth', smooth: null };

/** Lens pass: radial motion blur that grows with speed, plus lateral chromatic aberration, in HDR. */
class LensEffect extends Effect {
  constructor(taps: number) {
    super('LensEffect', /* glsl */ `
      uniform float uSpeed, uCA; uniform vec2 uCentre;
      float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
      void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
        vec2 d = uv - uCentre; float r = dot(d * vec2(aspect, 1.0), d * vec2(aspect, 1.0));
        float j = ign(gl_FragCoord.xy);
        vec3 c = vec3(0.0), w = vec3(0.0);
        for (int i = 0; i < ${taps}; i++) {
          float t = (float(i) + j) / ${taps}.0;
          float k = t * uSpeed * r + (t - 0.5) * uCA * r;
          vec3 m = vec3(1.0 - t, 1.0 - abs(t * 2.0 - 1.0) * 0.8, t) + 0.12;
          m = mix(vec3(1.0), m, clamp(uCA * 40.0, 0.0, 1.0));
          c += clamp(texture2D(inputBuffer, uv - d * k).rgb, 0.0, 24.0) * m; w += m;
        }
        c /= w;
        outputColor = vec4(c, 1.0);
      }`, {
      attributes: EffectAttribute.CONVOLUTION,
      uniforms: new Map<string, THREE.Uniform>([['uSpeed', new THREE.Uniform(0)], ['uCA', new THREE.Uniform(0.012)], ['uCentre', new THREE.Uniform(new THREE.Vector2(0.5, 0.5))]]),
    });
  }
}

/** Last step, after tone mapping. */
class GradeEffect extends Effect {
  constructor() { super('GradeEffect', `void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) { vec3 c = inputColor.rgb; ${GRADE_GLSL('c')} outputColor = vec4(c, 1.0); }`); }
}

export class Stage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(62, 1, 0.12, 5200);
  readonly tex: Textures;
  readonly key = new THREE.DirectionalLight(0x8ea6f0, 1.15);
  readonly rim = new THREE.DirectionalLight(0xff6fb4, 1.2);
  quality: Quality = 'ultra';
  ultraOnly: THREE.Object3D[] = [];
  private composer: EffectComposer | null = null;
  private lens: LensEffect | null = null;
  private scale = 1;
  private slow = 0;
  private fast = 0;

  constructor(canvas: HTMLCanvasElement) {
    installFog();
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', stencil: false });
    const r = this.renderer;
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.4;
    // PCFSoftShadowMap was folded into PCFShadowMap in recent Three releases: same soft filter, new name.
    r.shadowMap.type = THREE.PCFShadowMap;
    this.tex = makeTextures(Math.min(8, r.capabilities.getMaxAnisotropy()));

    this.scene.fog = new THREE.FogExp2(0x0c0b17, 0.0021);
    bakeSky(r);
    this.scene.add(makeSky());
    this.scene.environment = makeEnvironment(r);
    this.scene.environmentIntensity = 1.5;
    this.carEnv = makeEnvironment(r, true);

    // Key: cold moonlight through the cloud gap, casting the shadows. Rim: the city's pink glow, low over the harbour.
    this.key.shadow.mapSize.set(2048, 2048);
    const sc = this.key.shadow.camera;
    sc.left = sc.bottom = -48; sc.right = sc.top = 48; sc.near = 10; sc.far = 260;
    this.key.shadow.bias = -0.0006; this.key.shadow.normalBias = 0.05; this.key.shadow.radius = 3;
    this.rim.position.copy(GLOW_DIR).multiplyScalar(100).setY(16);
    this.scene.add(this.key, this.key.target, this.rim);
    addEventListener('resize', () => this.resize());
  }

  /** Reflections for bodywork: the city's, plus the light lines a car studio would hang. */
  readonly carEnv: THREE.Texture;
  /** Called when even the lowest resolution of this tier is too slow. */
  onStruggle: (next: Quality) => void = () => {};

  static detect(renderer: THREE.WebGLRenderer): Quality {
    const gl = renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const name = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    if (/swiftshader|llvmpipe|software|basic render/i.test(name)) return 'smooth';
    if (/Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)) return 'smooth';
    if (/iris|arc|vega \d|radeon(\(tm\))? (graphics|[67]\d\dm)|apple/i.test(name)) return 'balanced';
    if (/intel|uhd|hd graphics|mali|adreno/i.test(name)) return 'smooth';
    return 'ultra';
  }

  setQuality(q: Quality) {
    this.quality = q;
    const ultra = q === 'ultra';
    const post = q !== 'smooth';
    tier.roadCars = ultra ? 8 : post ? 5 : 3;
    tier.otherCars = ultra ? 3 : 1;
    tier.lite = !post;
    this.renderer.shadowMap.enabled = post;
    this.key.castShadow = post;
    const size = ultra ? 2048 : 1024;
    if (this.key.shadow.mapSize.x !== size) { this.key.shadow.mapSize.set(size, size); this.key.shadow.map?.dispose(); this.key.shadow.map = null; }
    for (const o of this.ultraOnly) o.visible = ultra;
    this.scene.traverse((o) => {
      const m = (o as THREE.Mesh).material;
      if (m) for (const x of Array.isArray(m) ? m : [m]) x.needsUpdate = true;
    });
    this.composer?.dispose();
    this.composer = null; this.lens = null;
    if (post) this.buildComposer(ultra);
    this.scale = 1; this.slow = this.fast = 0;
    this.resize();
  }

  private buildComposer(ultra: boolean) {
    const c = new EffectComposer(this.renderer, { frameBufferType: THREE.HalfFloatType, multisampling: 0, stencilBuffer: false });
    c.addPass(new RenderPass(this.scene, this.camera));
    if (ultra) {
    const ao = new N8AOPostPass(this.scene, this.camera, innerWidth, innerHeight);
    Object.assign(ao.configuration, { aoRadius: 2.2, distanceFalloff: 1.0, intensity: 3.2, halfRes: true, depthAwareUpsampling: true, gammaCorrection: false });
    ao.setQualityMode('Low');
    c.addPass(ao);
    }
    this.lens = new LensEffect(ultra ? 8 : 5);
    c.addPass(new EffectPass(this.camera, this.lens));
    // HDR threshold makes the bloom selective: only emitters brighter than white contribute.
    const bloom = new BloomEffect({ mipmapBlur: true, luminanceThreshold: 1.1, luminanceSmoothing: 0.35, intensity: 0.8, radius: 0.72, levels: ultra ? 7 : 5 });
    const vignette = new VignetteEffect({ offset: 0.3, darkness: 0.52 });
    const grain = new NoiseEffect({ blendFunction: BlendFunction.OVERLAY, premultiply: false });
    grain.blendMode.opacity.value = 0.06;
    c.addPass(new EffectPass(this.camera, bloom, new ToneMappingEffect({ mode: ToneMappingMode.ACES_FILMIC }), new GradeEffect(), vignette, grain));
    c.addPass(new EffectPass(this.camera, new SMAAEffect({ preset: ultra ? SMAAPreset.HIGH : SMAAPreset.LOW })));
    this.composer = c;
  }

  resize() {
    const w = innerWidth, h = innerHeight;
    const base = Math.min(devicePixelRatio, { ultra: 1.75, balanced: 1.25, smooth: 1 }[this.quality]);
    this.renderer.setPixelRatio(base * this.scale);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (this.composer) this.composer.setSize(w, h);
    else this.renderer.setSize(w, h);
  }

  /** Trade resolution for frame rate in small steps, and give it back when there is headroom. */
  adapt(fps: number) {
    if (document.hidden) return;
    if (fps < 52) { this.slow++; this.fast = 0; } else if (fps > 57) { this.fast++; this.slow = 0; } else this.slow = this.fast = 0;
    const min = this.quality === 'ultra' ? 0.65 : this.quality === 'balanced' ? 0.65 : 0.55;
    if (this.slow >= 2 && this.scale > min) { this.scale = Math.max(min, this.scale - (fps < 38 ? 0.2 : 0.1)); this.slow = 0; this.resize(); }
    else if (this.slow >= 8 && fps < 46) { this.slow = 0; const next = LOWER[this.quality]; if (next) this.onStruggle(next); }
    else if (this.fast >= 14 && this.scale < 1) { this.scale = Math.min(1, this.scale + 0.06); this.fast = 0; this.resize(); }
  }
  get renderScale() { return this.scale; }

  lensState(speed: number, ca: number) {
    if (!this.lens) return;
    this.lens.uniforms.get('uSpeed')!.value = speed;
    this.lens.uniforms.get('uCA')!.value = ca;
  }

  followShadows(x: number, y: number, z: number) {
    // Snap to texels so shadow edges do not crawl.
    const t = 96 / this.key.shadow.mapSize.x;
    x = Math.round(x / t) * t; z = Math.round(z / t) * t;
    this.key.target.position.set(x, y, z);
    this.key.position.set(x + 74, y + 96, z - 52);
  }

  render(dt: number) {
    shared.uTime.value += dt;
    if (this.composer) this.composer.render(dt);
    else this.renderer.render(this.scene, this.camera);
  }
}
