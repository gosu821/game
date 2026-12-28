export interface Vehicle {
  id: string;
  name: string;
  tagline: string;
  /** m/s */
  top: number;
  /** m/s^2 off the line */
  accel: number;
  /** lateral grip, m/s^2 */
  grip: number;
  /** relative mass, decides who wins a shunt */
  mass: number;
  /** nitro burn multiplier, lower lasts longer */
  burn: number;
  /** shown in the garage, 0-10 */
  bars: { speed: number; grip: number; weight: number };
}

export const VEHICLES: Vehicle[] = [
  { id: 'kestrel', name: 'Kestrel R', tagline: 'Mid-engine coupe. Does everything well.', top: 86, accel: 27, grip: 34, mass: 1.0, burn: 1.0, bars: { speed: 7, grip: 8, weight: 5 } },
  { id: 'anvil', name: 'Anvil 7.2', tagline: 'Two tonnes of muscle. Wins every shunt.', top: 85, accel: 26, grip: 31, mass: 1.5, burn: 1.05, bars: { speed: 6, grip: 5, weight: 10 } },
  { id: 'vesper', name: 'Vesper LM', tagline: 'Low-drag prototype. Fastest in a straight line.', top: 90, accel: 26, grip: 32, mass: 0.85, burn: 1.1, bars: { speed: 10, grip: 6, weight: 3 } },
  { id: 'ronin', name: 'Ronin S', tagline: 'Short wheelbase. Turns in like a knife.', top: 84, accel: 29, grip: 37, mass: 0.92, burn: 0.95, bars: { speed: 5, grip: 10, weight: 4 } },
];

/** Paint. Chosen to stay distinguishable on the minimap as well as under sodium light. */
export const PAINTS: { id: string; name: string; hex: number }[] = [
  { id: 'bone', name: 'Bone white', hex: 0xe8e4da },
  { id: 'signal', name: 'Signal red', hex: 0xc3170f },
  { id: 'cobalt', name: 'Cobalt', hex: 0x123fb8 },
  { id: 'acid', name: 'Acid yellow', hex: 0xd9c400 },
  { id: 'tangerine', name: 'Tangerine', hex: 0xe2560a },
  { id: 'racing', name: 'Racing green', hex: 0x0b5a34 },
  { id: 'orchid', name: 'Orchid', hex: 0x8a2a9c },
  { id: 'glacier', name: 'Glacier', hex: 0x58b4c9 },
  { id: 'graphite', name: 'Graphite', hex: 0x30343a },
  { id: 'rose', name: 'Rose', hex: 0xd96a86 },
  { id: 'matte', name: 'Matte black', hex: 0x0d0e11 },
  { id: 'carbon', name: 'Bare carbon', hex: 0x24272c },
];
