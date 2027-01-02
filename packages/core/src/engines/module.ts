/**
 * The engine module's contract (okf:architecture/engine-module): turns a raw addon `Stream`
 * into a playable HLS session on an engine. It knows nothing about playback
 * sessions beyond an opaque key, and nothing about how the stream was chosen.
 * It is the only code that knows `Stream` internals and engine APIs. Types
 * only; phase 2 step 3 implements it (engines/engine-module.ts).
 */
import type { EngineStatus, SessionQuality, SessionTracks } from '@multitap/api';
import type { Stream } from '@multitap/addon-protocol';
import type { RemuxVideoCodec } from './remux.ts';
import type { EnginePrepareStatus, OpenSubHash, PrepareAudio } from './server-go-types.ts';

/**
 * Identifies one engine session. Opaque outside the engine module: callers
 * store it (as `engine_id` + `sid` on the playback session) and hand it back.
 */
export interface EngineHandle {
  readonly engineId: string;
  readonly sid: string;
  /** Overrides the engine applied when it created the session; absent = its defaults (okf:architecture/rendition-and-bandwidth). */
  readonly quality?: SessionQuality;
}

/** What the engine's probe says about a source, for choosing a delivery (sessions/delivery.ts). */
export interface SourceFacts {
  /** ffmpeg's format name (`matroska,webm`). */
  formatName?: string;
  /** Seconds; absent for a live source. */
  durationSec?: number;
  /** The video stream that plays; absent without one. */
  video?: {
    /** ffmpeg's codec name. */
    codec: string;
    width?: number;
    height?: number;
    /** Frames per second; absent when it isn't known well (engines/frame-rate.ts). */
    frameRate?: number;
    profile?: string;
    bitDepth?: number;
    /**
     * Lower case; `none` for SDR, and absent when the engine doesn't say. Of a
     * Dolby Vision source: what it is without Dolby Vision, if that looks right.
     */
    hdr?: string;
    dolbyVision?: { profile?: number };
    /** Bits per second of the track. */
    bitrate?: number;
  };
  /** Every audio track, and the text subtitles only. */
  tracks: SessionTracks;
  /** Average of the whole file, bits per second. */
  bitrate?: number;
}

/** What a session to remux asks of its engine (okf:architecture/remux-engine). */
export interface RemuxRequest {
  /** Codecs the player takes, among those a remux can carry. Never empty. */
  videoCodecs: readonly RemuxVideoCodec[];
  /** Audio becomes AAC with at most this many channels. */
  maxAudioChannels: number;
  /** What keeps the player from taking the source as it is; empty when nothing does. */
  blockers: (source: SourceFacts) => readonly string[];
}

export interface PrepareRequest {
  engineId: string;
  /** The playback session id. With the stream and quality, it selects the engine session (okf:architecture/engine-prepare-stream). */
  sessionKey: string;
  /** Raw, exactly as the addon returned it. Secret. */
  stream: Stream;
  /**
   * `full` makes a session to prepare ahead (okf:architecture/engine-prepare-ahead): the source may
   * be as tall as `preparedMaxHeight`, nothing is warmed, the engine must have
   * preparation, and the session gets the prepared `ttl`. The job itself is
   * started with {@link EngineModule.startPrepare}.
   */
  mode: 'play' | 'full';
  /**
   * Copy the video instead of transcoding it. A source this can't be done for
   * is unplayable (`delivery-unavailable`); nothing is transcoded instead.
   */
  remux?: RemuxRequest;
  /**
   * Requested overrides, already capped by the caller at `liveMaxHeight` and
   * `MULTITAP_SESSION_MAX_BITRATE`. Sent only to an engine with `sessionOverrides`;
   * part of the engine session's identity.
   */
  quality?: SessionQuality;
  /**
   * Whether a live source may be played through the engine's HLS proxy,
   * without a transcode (okf:architecture/media-gateway). Off: a live source is
   * unplayable (`live`), as it is in mode `full`.
   */
  allowLive?: boolean;
  /**
   * The shortest duration in seconds that passes for the item; a VOD source the
   * probe finds shorter is unplayable (`too-short`). Absent: any length.
   */
  minDurationSec?: number | undefined;
  /** Reports `status` changes while preparing, for `session.status` events. */
  onStatus?: (status: EngineStatus) => void;
  /**
   * Called once a source that isn't live was probed and is long enough, before
   * the engine's height limits are checked. Must not throw.
   */
  onSource?: (source: SourceFacts) => void;
  signal?: AbortSignal;
}

/**
 * Why a stream can't play. Coarse on purpose (okf:decision/auto-select-and-fallback): callers only decide
 * whether to fall back.
 * - `unsupported`: a stream kind the module doesn't handle (archives, NZB, …)
 * - `external`: `externalUrl` only
 * - `live`: a live source where one can't be played: the request asked for a
 *   transcode or a preparation, or the engine has no HLS proxy
 * - `needs-prepare`: the probe found a height above `liveMaxHeight` in mode `play`
 * - `probe-failed`: the probe failed, or found zero duration for VOD
 * - `too-short`: the probe found less than the request's `minDurationSec`: an
 *   addon's status video, not the item (okf:decision/placeholder-videos-rejected)
 * - `torrent-failed`: create timed out or found no file
 * - `engine-offline`: the engine didn't answer
 * - `engine-error`: the engine answered with an unexpected status
 * - `engine-busy`: the engine refused a torrent create with `503` (at its
 *   `STREMIO_MAX_ENGINES` cap), again after waiting its `Retry-After` once; or
 *   it remuxes as many sessions as it can
 * - `prepare-unsupported`: mode `full` on an engine without engine-side
 *   preparation (okf:architecture/engine-prepare-ahead)
 * - `delivery-unavailable`: the source, the player or the engine rules out the
 *   delivery that was asked for (okf:concept/delivery-modes)
 */
export const UNPLAYABLE_ENGINE_REASONS = [
  'unsupported',
  'external',
  'live',
  'needs-prepare',
  'probe-failed',
  'too-short',
  'torrent-failed',
  'engine-offline',
  'engine-error',
  'engine-busy',
  'prepare-unsupported',
  'delivery-unavailable',
] as const;
export type UnplayableEngineReason = (typeof UNPLAYABLE_ENGINE_REASONS)[number];

export type PrepareResult =
  | {
      ok: true;
      handle: EngineHandle;
      status: EngineStatus;
      /** What the probe said; absent for a live source it couldn't read. */
      source?: SourceFacts;
      /** The audio and subtitle tracks the session's master offers, in rendition order (from the probe). */
      tracks?: SessionTracks;
      /** A live source, proxied and not transcoded: no quality, no tracks, no engine HLS session. */
      live?: boolean;
      /** The video is copied, as {@link PrepareRequest.remux} asked. */
      remux?: boolean;
    }
  | {
      ok: false;
      reason: UnplayableEngineReason;
      retryable: boolean;
      /** With `delivery-unavailable`: why the video can't be copied (`NotRemuxedSchema`). */
      notRemuxed?: readonly string[];
    };

/** What the engine said about a session's preparation job (okf:architecture/engine-prepare-ahead). */
export type EnginePrepareResult =
  | { kind: 'status'; status: EnginePrepareStatus }
  /** The engine has no such session, and it couldn't be made again. */
  | { kind: 'lost' }
  /** The engine has no engine-side preparation. */
  | { kind: 'unsupported' }
  /** The session's duration is unknown to the engine. */
  | { kind: 'no-duration' }
  /** The prepared session wouldn't fit the engine's segment cache cap. */
  | { kind: 'too-large' };

/** An engine's hard limit of sessions, and how many it has. */
export interface EngineSlots {
  sessions: number;
  limit: number;
}

export interface FetchMediaOptions {
  /** For a live segment. */
  range?: string | undefined;
}

export interface EngineModule {
  /**
   * okf:architecture/engine-prepare-stream: find or mint the engine session id, resolve `mediaURL` (the matrix),
   * probe, create the session with the master request, and warm `seg0`–`seg2`
   * in the background. Never throws for an unplayable stream; rejects only on
   * programming or database errors.
   */
  prepare(request: PrepareRequest): Promise<PrepareResult>;

  /**
   * How many sessions the engine plays and how many it takes, where it has a
   * hard limit that the module keeps. Optional: the others count by load.
   */
  slots?(engineId: string): EngineSlots | undefined;

  /** The latest known status (phases, peers and speed from stats, probe info). */
  status(handle: EngineHandle): EngineStatus;

  /**
   * `DELETE /hlsv2/{sid}` when the engine supports it, otherwise a logged
   * no-op (okf:architecture/engine-retention). Rejects when the engine doesn't confirm; the release then
   * stays pending for {@link retryReleases}.
   */
  release(handle: EngineHandle): Promise<void>;

  /**
   * Retries pending releases that are due, with backoff, until the engine
   * confirms each session is gone (okf:architecture/engine-retention). The retention sweep calls it.
   */
  retryReleases(): Promise<{ released: number; pending: number }>;

  /**
   * Only the gateway calls this. `file` is already allowlisted (okf:architecture/media-gateway).
   * `master.m3u8` always goes through `master.m3u8?mediaURL=…` so an evicted
   * session is recreated (self-heal, okf:architecture/engine-session-lifecycle). Returns the engine's response
   * unbuffered; the caller streams it and decides what an abort does.
   *
   * For a live session, `master.m3u8` and every `live/…m3u8` are the engine's
   * proxied playlists with their children renamed to `live/…` files; the other
   * `live/…` files are passed through, with `options.range` sent on.
   */
  fetchMedia(
    handle: EngineHandle,
    file: string,
    signal?: AbortSignal,
    options?: FetchMediaOptions,
  ): Promise<Response>;

  /**
   * Starts (or re-checks) the engine's preparation job of a session made with
   * mode `full`. A session the engine no longer has is made again first, as
   * for a master request. Rejects when the engine doesn't answer or answers
   * unexpectedly. Optional: without it nothing can be prepared.
   */
  startPrepare?(handle: EngineHandle, audio: PrepareAudio): Promise<EnginePrepareResult>;

  /** The engine's progress on a session's preparation job. Rejects like {@link startPrepare}. */
  prepareStatus?(handle: EngineHandle): Promise<EnginePrepareResult>;

  /**
   * The OpenSubtitles hash and size of the session's source, read by the
   * engine (`/opensubHash`), for subtitle requests (�5.2). Undefined when the
   * engine can't tell (no such endpoint, or the session is unknown); rejects on
   * a failed read. Optional: a module without it just gives no hash.
   */
  openSubHash?(handle: EngineHandle, signal?: AbortSignal): Promise<OpenSubHash | undefined>;
}
