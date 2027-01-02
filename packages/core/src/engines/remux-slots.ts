/**
 * How many sessions a remux engine plays (okf:architecture/remux-engine).
 *
 * Stremio's server silently ends a session for each one over its limit, so
 * the limit is kept here. A playback session takes one slot, however many
 * watch it.
 */
import type { Clock } from '../lib/clock.ts';

/** A session counts for its engine's limit this long after its last request: as long as the server may keep it. */
export const SLOT_IDLE_MS = 4 * 60_000;

export class RemuxSlots {
  readonly #clock: Clock;
  /** Per engine, when each of its sessions was last used. */
  readonly #slots = new Map<string, Map<string, number>>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  /** The engine's taken slots, without those idle for long. */
  #used(engineId: string): Map<string, number> {
    const now = this.#clock();
    const used = this.#slots.get(engineId) ?? new Map<string, number>();
    this.#slots.set(engineId, used);
    for (const [sid, at] of used) if (now - at >= SLOT_IDLE_MS) used.delete(sid);
    return used;
  }

  /** How many are taken. */
  taken(engineId: string): number {
    return this.#used(engineId).size;
  }

  hasRoom(engineId: string, limit: number): boolean {
    return this.taken(engineId) < limit;
  }

  /** Whether a session still has its slot. */
  has(engineId: string, sid: string): boolean {
    return this.#used(engineId).has(sid);
  }

  /** Takes or keeps an engine session's slot; false when others hold them all. */
  claim(engineId: string, sid: string, limit: number): boolean {
    const used = this.#used(engineId);
    if (!used.has(sid) && used.size >= limit) return false;
    used.set(sid, this.#clock());
    return true;
  }

  free(engineId: string, sid: string): void {
    this.#slots.get(engineId)?.delete(sid);
  }
}
