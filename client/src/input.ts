import { clamp } from '../../shared/math.ts';
import type { Input } from '../../shared/physics.ts';

/** Keyboard, gamepad and touch merged into one input. Keyboard steering is ramped so taps are small corrections. */
export class Controls {
  readonly state: Input = { steer: 0, throttle: 0, brake: 0, nitro: false, drift: false };
  lookBack = false;
  readonly touch = matchMedia('(pointer: coarse)').matches;
  onKey: (code: string) => void = () => {};
  private keys = new Set<string>();
  private steer = 0;
  private t = { left: false, right: false, brake: false, nitro: false, drift: false };
  private padPrev = 0;

  constructor() {
    addEventListener('keydown', (e) => {
      const el = e.target as HTMLElement;
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'Tab'].includes(e.code) && !(el instanceof HTMLButtonElement && e.code !== 'ArrowUp' && e.code !== 'ArrowDown')) e.preventDefault();
      if (!e.repeat) this.onKey(e.code);
      this.keys.add(e.code);
    });
    addEventListener('keyup', (e) => this.keys.delete(e.code));
    addEventListener('blur', () => this.keys.clear());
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

  update(dt: number) {
    const k = this.keys, s = this.state;
    const left = k.has('KeyA') || k.has('ArrowLeft') || this.t.left, right = k.has('KeyD') || k.has('ArrowRight') || this.t.right;
    const want = Number(right) - Number(left);
    const rate = want === 0 ? 8 : Math.sign(want) !== Math.sign(this.steer) ? 11 : 4.6;
    this.steer += clamp(want - this.steer, -rate * dt, rate * dt);
    s.steer = this.steer;
    s.throttle = k.has('KeyW') || k.has('ArrowUp') ? 1 : 0;
    s.brake = k.has('KeyS') || k.has('ArrowDown') || this.t.brake ? 1 : 0;
    s.nitro = k.has('ShiftLeft') || k.has('ShiftRight') || this.t.nitro;
    s.drift = k.has('Space') || this.t.drift;
    this.lookBack = k.has('KeyQ');
    if (this.touch && !s.brake) s.throttle = 1; // phones accelerate by themselves

    const pad = navigator.getGamepads?.().find((p) => p && p.connected && p.mapping === 'standard');
    if (pad) {
      const ax = pad.axes[0] ?? 0, a = Math.abs(ax) < 0.12 ? 0 : (Math.abs(ax) - 0.12) / 0.88;
      if (a > 0) s.steer = Math.sign(ax) * Math.pow(a, 1.5);
      const b = (i: number) => pad.buttons[i]?.value ?? 0;
      if (b(7) > 0.2) s.throttle = 1;
      if (b(6) > 0.2) s.brake = 1;
      if (b(0) > 0.5) s.nitro = true;
      if (b(2) > 0.5 || b(1) > 0.5) s.drift = true;
      if (b(4) > 0.5) this.lookBack = true;
      const pressed = b(3) > 0.5 ? 1 : 0;
      if (pressed && !this.padPrev) this.onKey('KeyC');
      this.padPrev = pressed;
    }
  }
}
