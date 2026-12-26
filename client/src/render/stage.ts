import * as THREE from 'three';
import { BlendFunction, BloomEffect, Effect, EffectAttribute, EffectComposer, EffectPass, NoiseEffect, RenderPass, SMAAEffect, SMAAPreset, ToneMappingEffect, ToneMappingMode, VignetteEffect } from 'postprocessing';
import { N8AOPostPass } from 'n8ao';
import { GLOW_DIR, installFog, shared } from './lighting.ts';
import { tier } from './materials.ts';
import { makeEnvironment, makeSky } from './sky.ts';
import { makeTextures, type Textures } from './textures.ts';

export type Quality = 'smooth' | 'ultra';

/** Lens pass: radial motion blur that grows with speed, plus lateral chromatic aberration, in HDR. */
class LensEffect extends Effect {
  constructor() {
    super('LensEffect', /* glsl */ `
      uniform float uSpeed, uCA; uniform vec2 uCentre;
      float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
      void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
        vec2 d = uv - uCentre; float r = dot(d * vec2(aspect, 1.0), d * vec2(aspect, 1.0));
        float j = ign(gl_FragCoord.xy);
        vec3 c = vec3(0.0), w = vec3(0.0);
        for (int i = 0; i < 8; i++) {
          float t = (float(i) + j) / 8.0;
          float k = t * uSpeed * r + (t - 0.5) * uCA * r;
          vec3 m = vec3(1.0 - t, 1.0 - abs(t * 2.0 - 1.0) * 0.8, t) + 0.12;
          m = mix(vec3(1.0), m, clamp(uCA * 40.0, 0.0, 1.0));
          c += clamp(texture2D(inputBuffer, uv - d * k).rgb, 0.0, 24.0) * m; w += m;
        }
        c /= w;
        // gentle grade: cool the toe, keep highlights honest
        float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
        c = mix(c, c * vec3(0.90, 0.99, 1.12), exp(-l * 7.0) * 0.6);
        outputColor = vec4(c, 1.0);
      }`, {
      attributes: EffectAttribute.CONVOLUTION,
      uniforms: new Map<string, THREE.Uniform>([['uSpeed', new THREE.Uniform(0)], ['uCA', new THREE.Uniform(0.012)], ['uCentre', new THREE.Uniform(new THREE.Vector2(0.5, 0.5))]]),
    });
  }
}

export class Stage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(62, 1, 0.12, 5200);
  readonly tex: Textures;
  readonly key = new THREE.DirectionalLight(0x9fb8dc, 0.9);
  readonly rim = new THREE.DirectionalLight(0xff8a45, 0.9);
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
    r.toneMappingExposure = 1.25;
    // PCFSoftShadowMap was folded into PCFShadowMap in recent Three releases: same soft filter, new name.
    r.shadowMap.type = THREE.PCFShadowMap;
    this.tex = makeTextures(Math.min(8, r.capabilities.getMaxAnisotropy()));

    this.scene.fog = new THREE.FogExp2(0x0d1118, 0.002);
    this.scene.add(makeSky());
    this.scene.environment = makeEnvironment(r);
    this.scene.environmentIntensity = 1.35;

    // Key: cold skylight through the cloud gap, casting the shadows. Rim: the afterglow, low over the harbour.
    this.key.shadow.mapSize.set(2048, 2048);
    const sc = this.key.shadow.camera;
    sc.left = sc.bottom = -48; sc.right = sc.top = 48; sc.near = 10; sc.far = 260;
    this.key.shadow.bias = -0.0006; this.key.shadow.normalBias = 0.05; this.key.shadow.radius = 3;
    this.rim.position.copy(GLOW_DIR).multiplyScalar(100).setY(16);
    this.scene.add(this.key, this.key.target, this.rim);
    addEventListener('resize', () => this.resize());
  }

  static detect(renderer: THREE.WebGLRenderer): Quality {
    const gl = renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const name = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    if (/swiftshader|llvmpipe|software|basic render/i.test(name)) return 'smooth';
    if (/Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)) return 'smooth';
    if (/intel|uhd|iris|hd graphics|mali|adreno|vega \d\b|radeon\(tm\) graphics/i.test(name) && !/arc/i.test(name)) return 'smooth';
    return 'ultra';
  }

  setQuality(q: Quality) {
    this.quality = q;
    const ultra = q === 'ultra';
    tier.roadCars = ultra ? 8 : 3;
    tier.otherCars = ultra ? 3 : 1;
    this.renderer.shadowMap.enabled = ultra;
    this.key.castShadow = ultra;
    for (const o of this.ultraOnly) o.visible = ultra;
    this.scene.traverse((o) => {
      const m = (o as THREE.Mesh).material;
      if (m) for (const x of Array.isArray(m) ? m : [m]) x.needsUpdate = true;
    });
    this.composer?.dispose();
    this.composer = null; this.lens = null;
    if (ultra) this.buildComposer();
    this.scale = 1; this.slow = this.fast = 0;
    this.resize();
  }

  private buildComposer() {
    const c = new EffectComposer(this.renderer, { frameBufferType: THREE.HalfFloatType, multisampling: 0, stencilBuffer: false });
    c.addPass(new RenderPass(this.scene, this.camera));
    const ao = new N8AOPostPass(this.scene, this.camera, innerWidth, innerHeight);
    Object.assign(ao.configuration, { aoRadius: 2.2, distanceFalloff: 1.0, intensity: 3.2, halfRes: true, depthAwareUpsampling: true, gammaCorrection: false });
    ao.setQualityMode('Medium');
    c.addPass(ao);
    this.lens = new LensEffect();
    c.addPass(new EffectPass(this.camera, this.lens));
    // HDR threshold makes the bloom selective: only emitters brighter than white contribute.
    const bloom = new BloomEffect({ mipmapBlur: true, luminanceThreshold: 1.05, luminanceSmoothing: 0.35, intensity: 0.85, radius: 0.72, levels: 7 });
    const vignette = new VignetteEffect({ offset: 0.28, darkness: 0.58 });
    const grain = new NoiseEffect({ blendFunction: BlendFunction.OVERLAY, premultiply: false });
    grain.blendMode.opacity.value = 0.075;
    c.addPass(new EffectPass(this.camera, bloom, new ToneMappingEffect({ mode: ToneMappingMode.ACES_FILMIC }), vignette, grain));
    c.addPass(new EffectPass(this.camera, new SMAAEffect({ preset: SMAAPreset.HIGH })));
    this.composer = c;
  }

  resize() {
    const w = innerWidth, h = innerHeight, ultra = this.quality === 'ultra';
    const base = ultra ? Math.min(devicePixelRatio, 1.75) : Math.min(devicePixelRatio, 1);
    this.renderer.setPixelRatio(base * this.scale);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (this.composer) this.composer.setSize(w, h);
    else this.renderer.setSize(w, h);
  }

  /** Trade resolution for frame rate in small steps, and give it back when there is headroom. */
  adapt(fps: number) {
    if (document.hidden) return;
    if (fps < 50) { this.slow++; this.fast = 0; } else if (fps > 57) { this.fast++; this.slow = 0; } else this.slow = this.fast = 0;
    const min = this.quality === 'ultra' ? 0.6 : 0.5;
    if (this.slow >= 3 && this.scale > min) { this.scale = Math.max(min, this.scale - 0.12); this.slow = 0; this.resize(); }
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
    const t = 96 / 2048;
    x = Math.round(x / t) * t; z = Math.round(z / t) * t;
    this.key.target.position.set(x, y, z);
    this.key.position.set(x - 62, y + 118, z + 46);
  }

  render(dt: number) {
    shared.uTime.value += dt;
    if (this.composer) this.composer.render(dt);
    else this.renderer.render(this.scene, this.camera);
  }
}
