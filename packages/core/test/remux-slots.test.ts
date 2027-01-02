/** How many sessions a remux engine plays (okf:architecture/remux-engine). */
import { expect, it } from 'vitest';
import { RemuxSlots, SLOT_IDLE_MS } from '../src/engines/remux-slots.ts';

it('a session keeps its slot while it is used, per engine', () => {
  let now = 0;
  const slots = new RemuxSlots(() => now);
  expect(slots.claim('e', 'one', 1)).toBe(true);
  expect(slots.claim('e', 'two', 1)).toBe(false);
  expect(slots.claim('f', 'two', 1)).toBe(true);
  now = SLOT_IDLE_MS - 1;
  expect(slots.claim('e', 'one', 1)).toBe(true);
  now += SLOT_IDLE_MS - 1;
  expect([slots.hasRoom('e', 1), slots.has('e', 'one')]).toEqual([false, true]);
  now += 1;
  expect([slots.hasRoom('e', 1), slots.has('e', 'one')]).toEqual([true, false]);
  expect(slots.claim('e', 'two', 1)).toBe(true);
  slots.free('e', 'two');
  expect(slots.hasRoom('e', 1)).toBe(true);
});
