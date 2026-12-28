import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Room } from '../server/room.ts';
import { DT, placeCar, type Car } from '../shared/physics.ts';
import { Phase } from '../shared/protocol.ts';
import { track } from '../shared/track.ts';

it('puts a turned-round car back on the road, facing forward, without losing its distance', () => {
  const room = new Room('RESCUE'), emit = () => {};
  const sock = { id: 'a', emit, volatile: { emit } } as never;
  room.add(sock);
  const id = room.join(sock, { name: 'Mai', vehicle: 0, paint: 0 });
  room.start(sock); room.skip(sock);
  const r = room as unknown as { phase: Phase; world: { cars: Car[] } };
  for (let t = 0; t < 60 * 30 && r.phase !== Phase.Race; t++) room.step();
  assert.equal(r.phase, Phase.Race);
  for (let t = 0; t < 60 * 4; t++) room.step();
  const c = r.world.cars.find((x) => x.id === id)!, before = c.dist;
  placeCar(c, c.s, 0, 0); c.dist = before; c.yaw += Math.PI; c.vx = c.vz = 0;
  // traffic may knock it about first, so give it a few seconds
  let ok = false;
  for (let t = 0; t < 6 / DT && !ok; t++) { room.step(); ok = c.wreck <= 0 && c.ghost > 1.8 && Math.cos(c.yaw - track.samples[c.i].yaw) > 0.8; }
  assert.ok(ok, 'faces the right way again');
  assert.ok(c.dist > before - 60, `kept its distance: ${before.toFixed(0)} -> ${c.dist.toFixed(0)}`);
});
