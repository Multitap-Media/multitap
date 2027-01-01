/**
 * Who uses which of a remux engine's sessions (okf:architecture/remux-engine).
 *
 * Stremio's server works on one position per session, so viewers at different
 * ones cancel each other's segments. Each viewer of a playback session
 * therefore gets an engine session of their own. The first uses the one it was
 * prepared with; the others' are made by their first request, as the server
 * does for any id. They exist in memory only: after a restart of Multitap the
 * server drops the ones nobody asks for.
 *
 * The server silently ends a session for each one over its limit, so the limit
 * is kept here, over all playback sessions. When it is reached, a newcomer may
 * take the place of another viewer of the same playback session, never of
 * another one: a client may give one person a new subject (after a reconnect,
 * say), and only what happens next tells that from a further viewer. A
 * displaced viewer who asks again gets the place back, and then keeps it while
 * they play.
 */
import type { Clock } from '../lib/clock.ts';

/** A session counts for its engine's limit this long after its last request: as long as the server may keep it. */
export const SLOT_IDLE_MS = 4 * 60_000;
/**
 * A viewer who asked for nothing for this long isn't playing: segments are at
 * most about 12 s long, and a player asks for one each time it has played one.
 */
export const VIEWER_IDLE_MS = 30_000;

interface Seat {
  viewer?: string;
  /** Whose place it was a moment ago, until they come back or someone else has it. */
  displaced?: string;
  /** The displaced viewer came back: only idleness frees it now. */
  kept: boolean;
}

const keyOf = (engineId: string, sid: string) => `${engineId}\u0000${sid}`;

export class RemuxSlots {
  readonly #clock: Clock;
  /** Per engine, when each of its sessions was last used. */
  readonly #slots = new Map<string, Map<string, number>>();
  /** Per playback session (by the engine session it was prepared with), its engine sessions. */
  readonly #seats = new Map<string, Map<string, Seat>>();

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

  hasRoom(engineId: string, limit: number): boolean {
    return this.#used(engineId).size < limit;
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

  /**
   * The engine session `viewer` uses for the playback session prepared as
   * `sid`, with its slot taken; undefined when there is none for them now.
   * `mint` makes the id of a new one.
   */
  forViewer(
    engineId: string,
    sid: string,
    viewer: string,
    limit: number,
    mint: () => string,
  ): string | undefined {
    const key = keyOf(engineId, sid);
    const seats = this.#seats.get(key) ?? new Map<string, Seat>([[sid, { kept: false }]]);
    this.#seats.set(key, seats);
    const used = this.#used(engineId);
    const all = [...seats];
    const sit = (id: string): string => {
      used.set(id, this.#clock());
      return id;
    };

    const own = all.find(([, seat]) => seat.viewer === viewer);
    if (own !== undefined && this.claim(engineId, own[0], limit)) return own[0];
    // Idle so long that others hold every slot: as anyone new.
    if (own !== undefined) delete own[1].viewer;

    const lost = all.find(([id, seat]) => seat.displaced === viewer && used.has(id));
    if (lost !== undefined) {
      this.#give(lost[1], viewer, true);
      return sit(lost[0]);
    }

    const free = all.find(([id, seat]) => seat.viewer === undefined || !used.has(id));
    if (free !== undefined && this.claim(engineId, free[0], limit)) {
      this.#give(free[1], viewer, false);
      return free[0];
    }
    if (this.hasRoom(engineId, limit)) {
      const id = mint();
      seats.set(id, { viewer, kept: false });
      return sit(id);
    }

    const now = this.#clock();
    const idle = (id: string) => now - (used.get(id) ?? 0);
    const [taken] = all
      .filter(([id, seat]) => used.has(id) && (!seat.kept || idle(id) >= VIEWER_IDLE_MS))
      .sort(([a], [b]) => idle(b) - idle(a));
    if (taken === undefined) return undefined;
    const [id, seat] = taken;
    const before = idle(id) < VIEWER_IDLE_MS ? seat.viewer : undefined;
    this.#give(seat, viewer, false);
    if (before !== undefined) seat.displaced = before;
    return sit(id);
  }

  #give(seat: Seat, viewer: string, kept: boolean): void {
    seat.viewer = viewer;
    seat.kept = kept;
    delete seat.displaced;
  }

  /** Forgets a playback session and frees its slots; the engine sessions to end besides its own. */
  end(engineId: string, sid: string): string[] {
    const key = keyOf(engineId, sid);
    const others = [...(this.#seats.get(key)?.keys() ?? [])].filter((id) => id !== sid);
    this.#seats.delete(key);
    for (const id of [sid, ...others]) this.free(engineId, id);
    return others;
  }
}
