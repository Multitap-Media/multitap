/** Who gets which of a remux engine's sessions (okf:architecture/remux-engine). */
import { describe, expect, it } from 'vitest';
import { RemuxSlots, SLOT_IDLE_MS, VIEWER_IDLE_MS } from '../src/engines/remux-slots.ts';
import { manualClock } from './helpers.ts';

function setup(limit: number) {
  const clock = manualClock();
  const slots = new RemuxSlots(clock);
  let made = 0;
  /** The engine session `viewer` gets for the playback session prepared as `sid`. */
  const ask = (viewer: string, sid = 'p') =>
    slots.forViewer('e', sid, viewer, limit, () => `new${String((made += 1))}`);
  slots.claim('e', 'p', limit);
  return { clock, slots, ask };
}

describe('RemuxSlots', () => {
  it('gives each viewer one session, the prepared one first', () => {
    const { ask } = setup(3);
    expect(['a', 'b', 'a', 'c', 'b'].map((v) => ask(v))).toEqual([
      'p',
      'new1',
      'p',
      'new2',
      'new1',
    ]);
  });

  it('a viewer on a new subject carries on at once, when the old one is heard from no more', () => {
    const { ask } = setup(1);
    expect(['a', 'a2', 'a2', 'a2'].map((v) => ask(v))).toEqual(['p', 'p', 'p', 'p']);
  });

  it('a displaced viewer who still plays gets the place back, and keeps it', () => {
    const { clock, ask } = setup(1);
    expect(['a', 'b', 'a', 'b', 'a', 'b'].map((v) => ask(v))).toEqual([
      'p',
      'p',
      'p',
      undefined,
      'p',
      undefined,
    ]);
    clock.advance(VIEWER_IDLE_MS);
    expect(ask('b')).toBe('p');
    // Back after a pause: the one who plays now isn't pushed out for good.
    expect([ask('a'), ask('b'), ask('a')]).toEqual(['p', 'p', undefined]);
  });

  it('a newcomer takes the place of the one idle longest', () => {
    const { clock, ask } = setup(2);
    ask('a');
    ask('b');
    clock.advance(1_000);
    ask('a');
    expect(ask('c')).toBe('new1');
    expect(ask('a')).toBe('p');
  });

  it('never takes another playback session’s place', () => {
    const { clock, slots, ask } = setup(2);
    ask('a');
    slots.claim('e', 'q', 2);
    clock.advance(VIEWER_IDLE_MS);
    expect(ask('x', 'q')).toBe('q');
    expect(ask('y', 'q')).toBe('q');
    expect(ask('a')).toBe('p');
    expect(slots.claim('e', 'r', 2)).toBe(false);
  });

  it('a place idle as long as the server may keep it is free, and is used again', () => {
    const { clock, slots, ask } = setup(2);
    ask('a');
    ask('b');
    clock.advance(SLOT_IDLE_MS);
    expect(slots.hasRoom('e', 2)).toBe(true);
    expect([ask('c'), ask('d')]).toEqual(['p', 'new1']);
    // The first comes back to a full engine, as anyone new, and has one place only.
    expect(ask('a')).toBe('p');
    expect(ask('d')).toBe('new1');
    expect(ask('a')).toBe('p');
  });

  it('ending it frees every slot, and names the sessions to end', () => {
    const { slots, ask } = setup(3);
    for (const v of ['a', 'b', 'c']) ask(v);
    expect(slots.end('e', 'p')).toEqual(['new1', 'new2']);
    expect(slots.hasRoom('e', 1)).toBe(true);
    expect(slots.end('e', 'unknown')).toEqual([]);
  });
});
