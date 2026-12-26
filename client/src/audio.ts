import type * as THREE from 'three';
import { clamp, damp, lerp } from '../../shared/math.ts';

/**
 * Everything is synthesised: no audio files. Engines are detuned saws through a waveshaper and two
 * formant filters; tyres, wind, rain and impacts are shaped noise; positional sources use HRTF panners.
 */
interface Voice { id: number; osc: OscillatorNode[]; lfo: OscillatorNode; lfoGain: GainNode; f1: BiquadFilterNode; f2: BiquadFilterNode; gain: GainNode; tyre: GainNode; nitro: GainNode; pan: PannerNode; rpm: number; gear: number; dip: number }

const GEARS = [0, 17, 30, 44, 59, 75, 200];
const TONE = [1, 0.72, 1.28, 1.12];

export interface EngineState { id: number; vehicle: number; pos: THREE.Vector3; speed: number; throttle: boolean; slip: number; nitro: number; wreck: boolean; me: boolean }

export class Sound {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private sfx!: GainNode;
  private world!: BiquadFilterNode;
  private noise!: AudioBuffer;
  private verb!: ConvolverNode;
  private verbSend!: GainNode;
  private wind!: GainNode;
  private windF!: BiquadFilterNode;
  private rain!: GainNode;
  private drone!: GainNode;
  private voices: Voice[] = [];
  volume = Number(localStorage.getItem('apex.volume') ?? 0.7);

  /** Browsers require a gesture before audio. Safe to call repeatedly. */
  unlock() {
    if (this.ctx) { if (this.ctx.state === 'suspended') void this.ctx.resume(); return; }
    let ctx: AudioContext;
    try { ctx = new AudioContext({ latencyHint: 'interactive' }); } catch { return; }
    this.ctx = ctx;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16; comp.ratio.value = 5; comp.release.value = 0.2;
    this.master = ctx.createGain(); this.master.gain.value = this.volume;
    comp.connect(this.master).connect(ctx.destination);
    // world bus can be muffled for slow motion
    this.world = ctx.createBiquadFilter(); this.world.type = 'lowpass'; this.world.frequency.value = 20000;
    this.world.connect(comp);
    this.sfx = ctx.createGain(); this.sfx.connect(comp);

    const len = ctx.sampleRate * 3;
    this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;

    // tunnel reverb from decaying noise
    const ir = ctx.createBuffer(2, ctx.sampleRate * 1.8, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) { const a = ir.getChannelData(ch); for (let i = 0; i < a.length; i++) a[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / a.length, 3.2); }
    this.verb = ctx.createConvolver(); this.verb.buffer = ir;
    this.verbSend = ctx.createGain(); this.verbSend.gain.value = 0.04;
    this.world.connect(this.verbSend).connect(this.verb).connect(comp);

    const loop = (type: BiquadFilterType, freq: number, q: number, out: AudioNode) => {
      const s = ctx.createBufferSource(); s.buffer = this.noise; s.loop = true;
      const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
      const g = ctx.createGain(); g.gain.value = 0;
      s.connect(f).connect(g).connect(out); s.start(0, Math.random() * 3);
      return { g, f };
    };
    const w = loop('bandpass', 500, 0.6, this.world); this.wind = w.g; this.windF = w.f;
    this.rain = loop('highpass', 3800, 0.3, this.world).g;

    // ambient drone: harbour hum, a low fifth beating slowly
    this.drone = ctx.createGain(); this.drone.gain.value = 0;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 220; lp.Q.value = 2;
    for (const [f, g] of [[41.2, 0.5], [41.45, 0.5], [61.8, 0.3], [82.7, 0.12]]) {
      const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = f;
      const a = ctx.createGain(); a.gain.value = g * 0.3; o.connect(a).connect(lp); o.start();
    }
    const l = ctx.createOscillator(); l.frequency.value = 0.07; const lg = ctx.createGain(); lg.gain.value = 90; l.connect(lg).connect(lp.frequency); l.start();
    lp.connect(this.drone).connect(comp);
    for (let i = 0; i < 6; i++) this.voices.push(this.makeVoice());
  }

  setVolume(v: number) {
    this.volume = clamp(v, 0, 1);
    localStorage.setItem('apex.volume', String(this.volume));
    if (this.ctx) this.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.03);
  }

  private makeVoice(): Voice {
    const ctx = this.ctx!;
    const mix = ctx.createGain(); mix.gain.value = 0.35;
    const osc = [0.5, 1, 1.007, 1.5].map((_, i) => {
      const o = ctx.createOscillator(); o.type = i === 3 ? 'square' : 'sawtooth';
      const g = ctx.createGain(); g.gain.value = [0.8, 0.6, 0.6, 0.18][i];
      o.connect(g).connect(mix); o.start(); return o;
    });
    const lfo = ctx.createOscillator(); lfo.type = 'square'; const lfoGain = ctx.createGain(); lfoGain.gain.value = 0.12;
    lfo.connect(lfoGain).connect(mix.gain); lfo.start();
    const sh = ctx.createWaveShaper();
    const curve = new Float32Array(512); for (let i = 0; i < 512; i++) { const x = i / 256 - 1; curve[i] = Math.tanh(x * 3.2 + 0.25) - 0.24; }
    sh.curve = curve;
    const f1 = ctx.createBiquadFilter(); f1.type = 'lowpass'; f1.Q.value = 1.2;
    const f2 = ctx.createBiquadFilter(); f2.type = 'peaking'; f2.gain.value = 9; f2.Q.value = 1.4;
    const gain = ctx.createGain(); gain.gain.value = 0;
    const pan = ctx.createPanner(); pan.panningModel = 'HRTF'; pan.distanceModel = 'inverse'; pan.refDistance = 6; pan.rolloffFactor = 1.25; pan.maxDistance = 400;
    mix.connect(sh).connect(f1).connect(f2).connect(gain).connect(pan).connect(this.world);
    const layer = (type: BiquadFilterType, f: number, q: number) => {
      const s = ctx.createBufferSource(); s.buffer = this.noise; s.loop = true;
      const fl = ctx.createBiquadFilter(); fl.type = type; fl.frequency.value = f; fl.Q.value = q;
      const g = ctx.createGain(); g.gain.value = 0; s.connect(fl).connect(g).connect(pan); s.start(0, Math.random() * 3); return g;
    };
    return { id: -1, osc, lfo, lfoGain, f1, f2, gain, tyre: layer('bandpass', 1250, 5), nitro: layer('bandpass', 2600, 0.7), pan, rpm: 0.2, gear: 1, dip: 0 };
  }

  update(dt: number, cam: THREE.Camera, cars: EngineState[], env: { tunnel: number; rain: number; lobby: boolean; slow: boolean; speed: number }) {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    const t = ctx.currentTime, L = ctx.listener;
    const p = cam.position, e = cam.matrixWorld.elements;
    if (L.positionX) {
      L.positionX.value = p.x; L.positionY.value = p.y; L.positionZ.value = p.z;
      L.forwardX.value = -e[8]; L.forwardY.value = -e[9]; L.forwardZ.value = -e[10];
      L.upX.value = 0; L.upY.value = 1; L.upZ.value = 0;
    } else { L.setPosition(p.x, p.y, p.z); L.setOrientation(-e[8], -e[9], -e[10], 0, 1, 0); }

    const v = clamp(env.speed / 95, 0, 1);
    this.wind.gain.setTargetAtTime(v * v * 0.22, t, 0.1);
    this.windF.frequency.setTargetAtTime(300 + v * 900, t, 0.1);
    this.rain.gain.setTargetAtTime(0.022 * env.rain * (1 - env.tunnel), t, 0.2);
    this.drone.gain.setTargetAtTime(env.lobby ? 0.32 : 0.1, t, 0.8);
    this.verbSend.gain.setTargetAtTime(0.05 + env.tunnel * 0.55, t, 0.15);
    this.world.frequency.setTargetAtTime(env.slow ? 700 : 20000, t, 0.12);

    // nearest cars keep their voice; stealing only happens when someone closer arrives
    const near = cars.map((c) => ({ c, d: c.me ? -1 : c.pos.distanceToSquared(p) })).sort((a, b) => a.d - b.d).slice(0, this.voices.length).map((x) => x.c);
    const want = new Set(near.map((c) => c.id));
    for (const c of near) if (!this.voices.some((x) => x.id === c.id)) {
      const free = this.voices.find((x) => !want.has(x.id));
      if (free) { free.id = c.id; free.rpm = 0.3; free.gain.gain.setValueAtTime(0, t); }
    }
    for (const x of this.voices) {
      const c = near.find((n) => n.id === x.id);
      if (!c) { x.gain.gain.setTargetAtTime(0, t, 0.05); x.tyre.gain.setTargetAtTime(0, t, 0.05); x.nitro.gain.setTargetAtTime(0, t, 0.05); continue; }
      const s = Math.abs(c.speed);
      if (s > GEARS[x.gear] * 1.03 && x.gear < 6) { x.gear++; x.dip = 0.13; if (c.me) this.shift(); }
      else if (x.gear > 1 && s < GEARS[x.gear - 1] * 0.86) x.gear--;
      x.dip = Math.max(0, x.dip - dt);
      const lo = GEARS[x.gear - 1], hi = Math.min(GEARS[x.gear], 100);
      const rev = lerp(x.gear === 1 ? 0.16 : 0.5, 1, clamp((s - lo * 0.86) / (hi - lo * 0.86), 0, 1));
      x.rpm += (rev - x.rpm) * damp(x.dip > 0 ? 26 : 11, dt);
      const f = (38 + x.rpm * 118) * TONE[c.vehicle] * (env.slow ? 0.55 : 1);
      [0.5, 1, 1.007, 1.5].forEach((m, i) => x.osc[i].frequency.setTargetAtTime(f * m, t, 0.02));
      x.lfo.frequency.setTargetAtTime(f * 0.25, t, 0.02);
      const load = c.throttle && x.dip <= 0 ? 1 : 0.42;
      x.f1.frequency.setTargetAtTime(260 + x.rpm * 2100 * load + (c.nitro ? 600 + c.nitro * 250 : 0), t, 0.04);
      x.f2.frequency.setTargetAtTime(420 + x.rpm * 900, t, 0.04);
      const base = c.me ? 0.13 : 0.34;
      x.gain.gain.setTargetAtTime(c.wreck ? 0 : base * (0.45 + 0.55 * load) * (env.lobby ? 0.35 : 1), t, 0.05);
      x.tyre.gain.setTargetAtTime(c.wreck ? 0 : clamp((Math.abs(c.slip) - 0.09) * 4, 0, 1) * clamp(s / 20, 0, 1) * (c.me ? 0.34 : 0.6), t, 0.05);
      x.nitro.gain.setTargetAtTime(c.nitro ? (c.me ? 0.24 : 0.45) + c.nitro * 0.04 : 0, t, 0.04);
      x.pan.positionX.setTargetAtTime(c.pos.x, t, 0.015); x.pan.positionY.setTargetAtTime(c.pos.y + 0.5, t, 0.015); x.pan.positionZ.setTargetAtTime(c.pos.z, t, 0.015);
    }
  }

  // ------------------------------------------------------------ one-shots

  private burst(o: { type: BiquadFilterType; f0: number; f1: number; q?: number; dur: number; vol: number; at?: [number, number, number]; delay?: number }) {
    const ctx = this.ctx; if (!ctx) return;
    const t = ctx.currentTime + (o.delay ?? 0);
    const s = ctx.createBufferSource(); s.buffer = this.noise;
    const f = ctx.createBiquadFilter(); f.type = o.type; f.Q.value = o.q ?? 1; f.frequency.setValueAtTime(o.f0, t); f.frequency.exponentialRampToValueAtTime(Math.max(20, o.f1), t + o.dur);
    const g = ctx.createGain(); g.gain.setValueAtTime(o.vol, t); g.gain.exponentialRampToValueAtTime(0.0005, t + o.dur);
    s.connect(f).connect(g).connect(this.out(o.at)); s.start(t, Math.random() * 2); s.stop(t + o.dur + 0.05);
  }
  private tone(o: { type?: OscillatorType; f0: number; f1?: number; dur: number; vol: number; delay?: number; at?: [number, number, number] }) {
    const ctx = this.ctx; if (!ctx) return;
    const t = ctx.currentTime + (o.delay ?? 0);
    const s = ctx.createOscillator(); s.type = o.type ?? 'sine'; s.frequency.setValueAtTime(o.f0, t); if (o.f1) s.frequency.exponentialRampToValueAtTime(o.f1, t + o.dur);
    const g = ctx.createGain(); g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(o.vol, t + 0.006); g.gain.exponentialRampToValueAtTime(0.0005, t + o.dur);
    s.connect(g).connect(this.out(o.at)); s.start(t); s.stop(t + o.dur + 0.05);
  }
  private out(at?: [number, number, number]): AudioNode {
    if (!at) return this.sfx;
    const p = this.ctx!.createPanner(); p.panningModel = 'HRTF'; p.distanceModel = 'inverse'; p.refDistance = 9; p.rolloffFactor = 1;
    p.positionX.value = at[0]; p.positionY.value = at[1]; p.positionZ.value = at[2];
    p.connect(this.world);
    return p;
  }

  hover() { this.tone({ type: 'triangle', f0: 1900, dur: 0.03, vol: 0.04 }); }
  click() { this.tone({ type: 'square', f0: 900, f1: 320, dur: 0.05, vol: 0.07 }); this.burst({ type: 'highpass', f0: 3000, f1: 5000, dur: 0.03, vol: 0.1 }); }
  shift() { this.burst({ type: 'bandpass', f0: 900, f1: 260, dur: 0.07, vol: 0.12 }); }
  beep(go: boolean) { this.tone({ type: 'square', f0: go ? 1174 : 587, dur: go ? 0.7 : 0.17, vol: 0.13 }); if (go) this.tone({ type: 'square', f0: 1760, dur: 0.7, vol: 0.05 }); }
  tick() { this.tone({ type: 'square', f0: 1320, dur: 0.05, vol: 0.07 }); }
  boost() { this.burst({ type: 'bandpass', f0: 400, f1: 4200, q: 1.4, dur: 0.45, vol: 0.45 }); this.tone({ type: 'sawtooth', f0: 170, f1: 900, dur: 0.38, vol: 0.08 }); }
  impact(k: number, at: [number, number, number]) {
    k = clamp(k, 0.05, 1);
    this.tone({ f0: 130, f1: 38, dur: 0.16 + k * 0.2, vol: 0.9 * k, at });
    this.burst({ type: 'lowpass', f0: 3400, f1: 300, dur: 0.1 + k * 0.22, vol: 0.9 * k, at });
    if (k > 0.35) for (const f of [713, 1187, 1911]) this.tone({ type: 'triangle', f0: f * (0.9 + Math.random() * 0.2), dur: 0.22, vol: 0.12 * k, at });
  }
  scrape(k: number, at: [number, number, number]) { this.burst({ type: 'bandpass', f0: 2600 + Math.random() * 900, f1: 1700, q: 3, dur: 0.12, vol: clamp(k, 0.1, 0.8), at }); }
  explode(at: [number, number, number]) {
    this.tone({ f0: 95, f1: 24, dur: 1.1, vol: 1.6, at });
    this.burst({ type: 'lowpass', f0: 5200, f1: 90, dur: 1.4, vol: 1.8, at });
    for (let i = 0; i < 6; i++) this.burst({ type: 'bandpass', f0: 2500 + Math.random() * 3000, f1: 1500, q: 6, dur: 0.08, vol: 0.35, at, delay: 0.25 + Math.random() * 0.8 });
  }
  takedown() { [196, 294, 392, 587].forEach((f, i) => this.tone({ type: 'sawtooth', f0: f, dur: 0.35, vol: 0.08, delay: i * 0.055 })); this.burst({ type: 'lowpass', f0: 900, f1: 60, dur: 0.5, vol: 0.6 }); }
  victory(won: boolean) {
    const ch = won ? [146.8, 220, 293.7, 370, 440] : [146.8, 220, 261.6, 349.2];
    ch.forEach((f, i) => { this.tone({ type: 'sawtooth', f0: f, dur: 4, vol: 0.055, delay: i * 0.09 }); this.tone({ type: 'sawtooth', f0: f * 1.004, dur: 4, vol: 0.05, delay: i * 0.09 }); });
    this.tone({ f0: 73.4, f1: 36, dur: 2.4, vol: 0.9 });
  }
  /** The shockwave: a sub drop, a crack, and a tail that opens up. */
  shockwave(at: [number, number, number]) {
    this.tone({ f0: 140, f1: 28, dur: 0.9, vol: 1.3, at }); this.tone({ type: 'sawtooth', f0: 1400, f1: 90, dur: 0.5, vol: 0.12, at });
    this.burst({ type: 'bandpass', f0: 5200, f1: 380, q: 0.7, dur: 0.7, vol: 1.1, at });
  }
  bottle(full: boolean) { (full ? [523, 659, 784, 1047] : [659, 988]).forEach((f, i) => this.tone({ type: 'triangle', f0: f, dur: 0.16, vol: 0.13, delay: i * 0.05 })); this.burst({ type: 'highpass', f0: 3000, f1: 7000, dur: 0.25, vol: 0.12 }); }
  launch() { this.burst({ type: 'bandpass', f0: 700, f1: 2400, q: 0.8, dur: 0.5, vol: 0.3 }); }
  /** Reward for a stunt; level 2 is the brighter one. */
  chime(level: number) { (level > 1 ? [784, 1175, 1568] : [784, 1047]).forEach((f, i) => this.tone({ type: 'triangle', f0: f, dur: 0.2, vol: 0.09, delay: i * 0.045 })); }
  whoosh() { this.burst({ type: 'bandpass', f0: 200, f1: 1800, q: 0.8, dur: 0.8, vol: 0.35 }); }
  message() { this.tone({ f0: 880, dur: 0.07, vol: 0.06 }); this.tone({ f0: 1318, dur: 0.1, vol: 0.05, delay: 0.06 }); }
}
