import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DT, makeCar, placeCar, stepWorld } from '../shared/physics.ts';
import { track } from '../shared/track.ts';

type Handler = (e: Record<string, unknown>) => void;
const on: Record<string, Handler[]> = {};
class FakeButton { blurred = false; blur() { this.blurred = true; } closest() { return null; } }
Object.assign(globalThis, {
  window: globalThis, HTMLButtonElement: FakeButton, HTMLInputElement: class {}, HTMLTextAreaElement: class {}, HTMLElement: class {},
  document: { body: { dataset: { screen: 'race' } }, addEventListener() {} },
  matchMedia: () => ({ matches: false }),
  addEventListener: (k: string, f: Handler) => (on[k] ??= []).push(f),
});
const { Controls } = await import('../client/src/input.ts');
const press = (e: Record<string, unknown>) => { let stopped = false; for (const f of on.keydown) f({ target: new FakeButton(), repeat: false, preventDefault() { stopped = true; }, ...e }); return stopped; };

describe('controls', () => {
  it('auto-steer gets round the circuit without slamming into the walls', () => {
    for (let v = 0; v < 4; v++) {
      const k = new Controls(); k.auto = true;
      const c = makeCar(0, v); placeCar(c, track.startS, 3, 0);
      let hard = 0;
      for (let t = 0; t < 60 * 60; t++) { k.update(DT, c); Object.assign(c.input, k.state); stepWorld({ cars: [c], overtime: false }, DT, { wall: (_: unknown, hit: number) => { if (hit > 8) hard++; } } as never, true); }
      assert.equal(hard, 0, `vehicle ${v}`); assert.ok(c.dist > 3600, `vehicle ${v} covered ${c.dist.toFixed(0)} m`);
    }
  });

  it('keeps Space for nitro after a button was clicked', () => {
    const k = new Controls(), b = new FakeButton();
    assert.ok(press({ code: 'Space', key: ' ', target: b }), 'the button must not see the key'); assert.ok(b.blurred);
    k.update(DT); // a fresh Controls listens too
    assert.equal(k.state.nitro, true);
  });

  it('still steers when a Vietnamese typing tool eats the letter', () => {
    const k = new Controls(); let told = false; k.onTypingTool = () => { told = true; };
    press({ code: '', key: 'đ' });
    for (let i = 0; i < 6; i++) k.update(DT);
    assert.ok(k.state.steer > 0.5); assert.ok(told);
  });
});
