/**
 * The segments of one remux session, shared by everyone who watches it
 * (okf:architecture/remux-engine).
 *
 * Stremio's server keeps only the last segment of each track, and a request
 * for any other restarts its ffmpeg and cancels the one under way. So the
 * requests for a track go to it one at a time, requests for the same segment
 * share one fetch, and the last segments stay here: for a player that has
 * buffered less than the others, or joins them where they are.
 *
 * The oldest segments go first, whatever was asked for since: the one used
 * least recently is what a player further back needs next.
 */
import { EngineTransportError } from './transport.ts';

/** A file as the engine answered it. Only a `200` is kept. */
export interface RemuxSegment {
  status: number;
  bytes: Uint8Array;
}

interface Fetch {
  file: string;
  lane: string;
  load: (signal: AbortSignal) => Promise<RemuxSegment>;
  /** Requests waiting for it. Without any it is given up. */
  waiting: number;
  started: boolean;
  readonly stop: AbortController;
  readonly done: PromiseWithResolvers<RemuxSegment>;
}

export class RemuxCache {
  readonly #engineId: string;
  readonly #maxBytes: number;
  /** In the order they came. */
  readonly #kept = new Map<string, Uint8Array>();
  readonly #fetches = new Map<string, Fetch>();
  /** Per lane, the fetch under way and then those in line. */
  readonly #lanes = new Map<string, Fetch[]>();
  #bytes = 0;

  constructor(engineId: string, maxBytes: number) {
    this.#engineId = engineId;
    this.#maxBytes = maxBytes;
  }

  get bytes(): number {
    return this.#bytes;
  }

  /**
   * The segment `file`, from memory or through `load`. Of each `lane` one
   * `load` runs at a time. It is aborted once every request for it is gone, so
   * that a jump needn't wait for a segment nobody wants any more.
   */
  async get(
    file: string,
    lane: string,
    load: Fetch['load'],
    signal?: AbortSignal,
  ): Promise<RemuxSegment> {
    if (signal?.aborted === true) throw this.#gone();
    const bytes = this.#kept.get(file);
    if (bytes !== undefined) return { status: 200, bytes };
    const fetch = this.#fetches.get(file) ?? this.#enqueue(file, lane, load);
    fetch.waiting += 1;
    let here = true;
    const away = () => {
      if (!here) return;
      here = false;
      fetch.waiting -= 1;
      if (fetch.waiting === 0) this.#drop(fetch);
    };
    const left = Promise.withResolvers<never>();
    const leave = () => {
      left.reject(this.#gone());
      away();
    };
    signal?.addEventListener('abort', leave, { once: true });
    try {
      return await Promise.race([fetch.done.promise, left.promise]);
    } finally {
      signal?.removeEventListener('abort', leave);
      away();
    }
  }

  /** Forgets the segments; fetches under way go on. */
  empty(): void {
    this.#kept.clear();
    this.#bytes = 0;
  }

  /** Forgets everything: who waits is answered as if they had left. */
  close(): void {
    // First, so that none in line is started now.
    this.#lanes.clear();
    for (const fetch of [...this.#fetches.values()]) {
      fetch.done.reject(this.#gone());
      this.#drop(fetch);
    }
    this.empty();
  }

  #gone(): EngineTransportError {
    return new EngineTransportError(this.#engineId, 'aborted', 'nobody waits for the segment');
  }

  #enqueue(file: string, lane: string, load: Fetch['load']): Fetch {
    const fetch: Fetch = {
      file,
      lane,
      load,
      waiting: 0,
      started: false,
      stop: new AbortController(),
      done: Promise.withResolvers<RemuxSegment>(),
    };
    // Who waits has its own handler; nobody may be left when it fails.
    fetch.done.promise.catch(() => undefined);
    this.#fetches.set(file, fetch);
    const line = this.#lanes.get(lane) ?? [];
    this.#lanes.set(lane, line);
    line.push(fetch);
    this.#next(lane);
    return fetch;
  }

  /** Starts the first in a lane, unless it runs already. */
  #next(lane: string): void {
    const first = this.#lanes.get(lane)?.[0];
    if (first === undefined || first.started) return;
    first.started = true;
    void this.#run(first);
  }

  async #run(fetch: Fetch): Promise<void> {
    try {
      const segment = await fetch.load(fetch.stop.signal);
      if (this.#fetches.get(fetch.file) === fetch && segment.status === 200) {
        this.#keep(fetch.file, segment.bytes);
      }
      fetch.done.resolve(segment);
    } catch (err) {
      fetch.done.reject(err);
    } finally {
      this.#drop(fetch);
    }
  }

  /** Ends a fetch, done or not, and starts the next in its lane. */
  #drop(fetch: Fetch): void {
    if (this.#fetches.get(fetch.file) !== fetch) return;
    this.#fetches.delete(fetch.file);
    fetch.stop.abort();
    const line = this.#lanes.get(fetch.lane)?.filter((other) => other !== fetch) ?? [];
    if (line.length === 0) {
      this.#lanes.delete(fetch.lane);
      return;
    }
    this.#lanes.set(fetch.lane, line);
    // Not at once: a player that jumps leaves several requests together.
    queueMicrotask(() => {
      this.#next(fetch.lane);
    });
  }

  #keep(file: string, bytes: Uint8Array): void {
    this.#kept.set(file, bytes);
    this.#bytes += bytes.byteLength;
    for (const [oldest, { byteLength }] of this.#kept) {
      if (this.#bytes <= this.#maxBytes) return;
      this.#kept.delete(oldest);
      this.#bytes -= byteLength;
    }
  }
}

const CHUNK_BYTES = 64 * 1024;

/** A body that hands `bytes` on in small parts as they are read, without a copy per viewer. */
export function bodyOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (at < bytes.byteLength) controller.enqueue(bytes.subarray(at, (at += CHUNK_BYTES)));
        if (at >= bytes.byteLength) controller.close();
      },
    },
    { highWaterMark: 0 },
  );
}
