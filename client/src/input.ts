import { clamp } from '../../shared/math.ts';
import { assistSteer, cornerBrake, pursue, type Course } from '../../shared/autopilot.ts';
import type { Car, Input } from '../../shared/physics.ts';
import { track } from '../../shared/track.ts';

/**
 * Keyboard, gamepad and touch merged into one input. The car accelerates by itself; the driver steers,
 * drifts and times the nitro. Keyboard steering is ramped, quickly, and the wheel straightens the car along the road when let go. With auto-steer
 * on, the car follows the road and left/right only choose where on it.
 */
export class Controls {
  readonly state: Input = { steer: 0, throttle: 0, brake: 0, nitro: false, drift: false };
  lookBack = false;
  /** the room's rule, set by the host */
  auto = false;
  private lane = 0;
  /** letters a Vietnamese typing tool swallowed: code -> release timer */
  private pulses = new Map<string, number>();
  /** called when a typing tool is eating the driving keys */
  onTypingTool: () => void = () => {};
  private course: Course = { steer: 0, slideSteer: 0, demand: 0, off: 0 };
  readonly touch = matchMedia('(pointer: coarse)').matches;
  onKey: (code: string) => void = () => {};
  private keys = new Set<string>();
  private steer = 0;
  private t = { left: false, right: false, nitro: false, drift: false };
  private padPrev = 0;

  constructor() {
    addEventListener('keydown', (e) => {
      const el = e.target as HTMLElement;
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const driving = document.body.dataset.screen === 'race' && !el.closest?.('dialog');
      // A clicked button keeps the focus. While driving, Space must be nitro and not that button again.
      if (driving && el instanceof HTMLButtonElement) el.blur();
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'Tab'].includes(e.code) && (driving || !(el instanceof HTMLButtonElement))) e.preventDefault();
      if (!e.code) { this.composed(e.key); return; }
      if (!e.repeat) this.onKey(e.code);
      clearTimeout(this.pulses.get(e.code)); this.pulses.delete(e.code);
      this.keys.add(e.code);
    });
    addEventListener('keyup', (e) => this.keys.delete(e.code));
    addEventListener('blur', () => this.keys.clear());
  }

  /** Telex turns a second A, S or D into an accented letter with no key code. Take it as a tap of that key. */
  private composed(key: string) {
    if (key.length !== 1) return;
    const base = key.toLowerCase().normalize('NFD')[0].replace('đ', 'd'), code = { a: 'KeyA', s: 'KeyS', d: 'KeyD' }[base];
    if (!code || base === key.toLowerCase()) return;
    this.onTypingTool();
    this.keys.add(code);
    clearTimeout(this.pulses.get(code));
    this.pulses.set(code, window.setTimeout(() => { this.keys.delete(code); this.pulses.delete(code); }, 160));
  }

  /** Hands off the wheel (chat or menu open): hold the lane and keep going. */
  cruise(dt: number, car: Car): Input {
    this.keys.clear(); this.steer = 0;
    const s = this.state;
    Object.assign(s, { steer: 0, throttle: 1, brake: cornerBrake(car, true), nitro: false, drift: false });
    this.follow(dt, s, car);
    return s;
  }

  bindTouch(root: HTMLElement) {
    root.querySelectorAll<HTMLElement>('[data-touch]').forEach((b) => {
      const k = b.dataset.touch as keyof typeof this.t;
      const set = (v: boolean) => (e: Event) => { e.preventDefault(); this.t[k] = v; b.classList.toggle('on', v); };
      b.addEventListener('pointerdown', set(true));
      for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(ev, set(false));
      b.addEventListener('contextmenu', (e) => e.preventDefault());
    });
  }

  /** `car` is ours, when racing. */
  update(dt: number, car?: Car) {
    const k = this.keys, s = this.state;
    const left = k.has('KeyA') || k.has('ArrowLeft') || this.t.left, right = k.has('KeyD') || k.has('ArrowRight') || this.t.right;
    const want = Number(right) - Number(left);
    const rate = want === 0 || Math.sign(want) !== Math.sign(this.steer) ? 14 : 8;
    this.steer += clamp(want - this.steer, -rate * dt, rate * dt);
    s.steer = this.steer;
    s.throttle = 1;
    s.brake = car ? cornerBrake(car) : 0;
    s.nitro = k.has('Space') || k.has('ShiftLeft') || k.has('ShiftRight') || this.t.nitro;
    s.drift = k.has('KeyS') || k.has('ArrowDown') || this.t.drift;
    this.lookBack = k.has('KeyQ');

    let stick = false;
    const pad = navigator.getGamepads?.().find((p) => p && p.connected && p.mapping === 'standard');
    if (pad) {
      const ax = pad.axes[0] ?? 0, a = Math.abs(ax) < 0.12 ? 0 : (Math.abs(ax) - 0.12) / 0.88;
      if (a > 0) { s.steer = Math.sign(ax) * Math.pow(a, 1.5); stick = true; }
      const b = (i: number) => pad.buttons[i]?.value ?? 0;
      if (b(0) > 0.5) s.nitro = true;
      if (b(2) > 0.5 || b(1) > 0.5 || b(6) > 0.3) s.drift = true;
      if (b(4) > 0.5) this.lookBack = true;
      const pressed = b(3) > 0.5 ? 1 : 0;
      if (pressed && !this.padPrev) this.onKey('KeyC');
      this.padPrev = pressed;
    }

    if (car && this.auto) { if (!s.drift) s.brake = cornerBrake(car, true); this.follow(dt, s, car); }
    else if (car) s.steer = assistSteer(car, s.steer, want || (stick ? Math.sign(s.steer) : 0));
  }

  private follow(dt: number, s: Input, c: Car) {
    const f = track.samples[c.i], lim = f.hw - 2.2, push = s.steer;
    if (c.wreck > 0) this.lane = 0;
    this.lane = clamp(this.lane + push * 20 * dt, -lim - f.line, lim - f.line);
    let lat = clamp(f.line + this.lane, -lim, lim), precise = false;
    // Aimed roughly at a ramp or a bottle: line up with it.
    for (const r of track.ramps) { const d = track.gap(c.s, r.s); if (d > -r.len && d < 60 && Math.abs(lat - r.lat) < r.w / 2 + 0.3) { lat = r.lat; precise = true; } }
    if (!precise) for (const b of track.bottles) { const d = track.gap(c.s, b.s); if (d > 3 && d < 60 && Math.abs(lat - b.lat) < 2.6) { lat = b.lat; precise = d < 35; break; } }
    // In the air the wheel only drifts the car sideways: leave it alone unless the driver asks.
    if (c.air > 0) return;
    const o = pursue(c, lat, this.course, precise);
    s.steer = c.drift !== 0 ? o.slideSteer : o.steer;
    // In a slide the driver still decides how tight.
    if (c.drift !== 0) s.steer = clamp(s.steer + push * 0.9, -1, 1);
  }
}
