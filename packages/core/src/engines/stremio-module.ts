/**
 * The engine module for Stremio's own server (okf:architecture/remux-engine):
 * remux only. It copies a source's video into HLS segments and never lets the
 * server transcode instead, which it would do without saying so: the source
 * is checked against the server's own rule before a session is made, and the
 * session's output once it is.
 *
 * Everyone who watches a playback session shares one session there, through
 * the segments kept in {@link RemuxCache}.
 *
 * The server forgets a session after two to four idle minutes. Every request
 * carries what the session is made of, so the next one brings it back, after a
 * restart too. Its errors are all `500`s; {@link StremioEngineModule.fetchMedia}
 * turns them into `404` and `502`.
 *
 * `mediaURL`s are secrets (okf:architecture/secrets-policy): they are stored
 * only in `engine_sessions.media_url` and never logged at `info` and above.
 */
import type { EngineStatus } from '@multitap/api';
import { defaultPrivateHostGuard, type PrivateHostGuard } from '@multitap/addon-protocol';
import type { Db } from '../db/index.ts';
import type { Clock } from '../lib/clock.ts';
import type { IdGenerator } from '../lib/ids.ts';
import type { Logger } from '../log.ts';
import { detailOf, EngineSessionNotFoundError, isAbort, pointsAtEngine } from './engine-module.ts';
import { frameRateOf } from './frame-rate.ts';
import type {
  EngineHandle,
  EngineSlots,
  PrepareRequest,
  PrepareResult,
  SourceFacts,
  UnplayableEngineReason,
} from './module.ts';
import { correctInit, videoOfInit, type InitVideo } from './mp4-init.ts';
import type { EngineRegistry, StremioEntry } from './registry.ts';
import { EngineReleases } from './releases.ts';
import { bodyOf, RemuxCache, type RemuxSegment } from './remux-cache.ts';
import { RemuxSlots } from './remux-slots.ts';
import {
  hasTrackOf,
  remuxFileKind,
  remuxMaster,
  remuxPlaylist,
  remuxTracksOf,
  renditionsOf,
  segmentLengths,
  segmentsOfCopy,
  type RemuxSession,
  type RemuxVideoCodec,
  type StremioProbe,
} from './remux.ts';
import { planStream, streamHash, type StreamPlan } from './resolve.ts';
import type { OwnedEngineModule } from './router.ts';
import { ServerGoError, type OpenSubHash } from './server-go-types.ts';
import {
  isRemuxVersion,
  STREMIO_MIN_VERSION,
  stremioError,
  type StremioSettings,
  type StremioSource,
} from './stremio.ts';
import { EngineTransportError } from './transport.ts';

export interface StremioModuleOptions {
  db: Db;
  registry: EngineRegistry;
  logger: Logger;
  clock: Clock;
  ids: IdGenerator;
  /** Torrent stats are refreshed in the background when older than this. Default 5 s. */
  statsRefreshMs?: number;
  releaseRetryBaseMs?: number;
  releaseRetryMaxMs?: number;
  /** The most segment bytes kept in memory per session. Default 256 MiB. */
  cacheBytes?: number;
  /**
   * Checks every source's host before the engine gets it: Stremio's server
   * fetches private addresses without objection (okf:architecture/addon-private-host-guard).
   * Default: no allowlist.
   */
  privateHosts?: PrivateHostGuard;
}

/** The session limit read from the engine is used this long. */
const LIMIT_TTL_MS = 60_000;
/** Largest playlist read: a long film's has thousands of lines, each with the whole source URL. */
const PLAYLIST_MAX_BYTES = 64 * 1024 * 1024;
const INIT_MAX_BYTES = 1024 * 1024;
/** Largest segment read: 12 s at over 300 Mbit/s. */
const SEGMENT_MAX_BYTES = 512 * 1024 * 1024;
/** Time for a segment's body, which the server sends once it has all of it. */
const SEGMENT_BODY_MS = 60_000;
const DEFAULT_CACHE_BYTES = 256 * 1024 * 1024;
/** Used when the server doesn't know the source's bitrate. */
const DEFAULT_BITRATE = 10_000_000;

interface SessionState {
  engineId: string;
  source: StremioSource;
  remux: RemuxSession;
  segments: RemuxCache;
  status: EngineStatus;
  torrent?: { infoHash: string; fileIdx: number };
  statsAt: number;
  statsRefreshing: boolean;
}

interface Limits {
  /** Sessions at once. */
  sessions: number;
  /** Tracks of one kind a session works on at once. */
  tracks: number;
}

type Failure = Extract<PrepareResult, { ok: false }>;
const fail = (reason: UnplayableEngineReason, retryable: boolean): Failure => ({
  ok: false,
  reason,
  retryable,
});

const keyOf = (engineId: string, sid: string) => `${engineId}\u0000${sid}`;
const emptyResponse = (status: number) => new Response(null, { status });

/** The torrent an engine-local `mediaURL` plays (`http://127.0.0.1:11470/{ih}/{idx}`). */
function torrentOf(
  mediaURL: string,
  selfBase: string,
): { infoHash: string; fileIdx: number } | undefined {
  if (!mediaURL.startsWith(`${selfBase}/`)) return undefined;
  const match = /^\/([0-9a-f]{40})\/(\d+)(?:\?|$)/.exec(mediaURL.slice(selfBase.length));
  return match?.[1] === undefined ? undefined : { infoHash: match[1], fileIdx: Number(match[2]) };
}

/** A body of at most `max` bytes; undefined when it is larger. */
async function readAtMost(res: Response, max: number): Promise<Buffer | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    // Leaving the loop cancels the body.
    if (size > max) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** {@link readAtMost}, given up after `ms` or when `signal` aborts. */
async function readWithin(
  res: Response,
  max: number,
  ms: number,
  signal: AbortSignal,
): Promise<Buffer | undefined> {
  const late = AbortSignal.timeout(ms);
  const ended = Promise.withResolvers<undefined>();
  const end = () => {
    ended.resolve(undefined);
  };
  const stop = AbortSignal.any([late, signal]);
  stop.addEventListener('abort', end, { once: true });
  try {
    return await Promise.race([readAtMost(res, max), ended.promise]);
  } finally {
    stop.removeEventListener('abort', end);
  }
}

const videoOf = (probe: StremioProbe) => probe.streams.find((s) => s.track === 'video');

function factsOf(probe: StremioProbe, init: InitVideo): SourceFacts {
  const facts: SourceFacts = { tracks: remuxTracksOf(probe) };
  const video = videoOf(probe);
  if (probe.formatName !== undefined) facts.formatName = probe.formatName;
  if (probe.bitrate !== undefined) facts.bitrate = probe.bitrate;
  if (probe.durationSec > 0) facts.durationSec = probe.durationSec;
  facts.video = { codec: init.codec };
  if (video?.width !== undefined) facts.video.width = video.width;
  const frameRate = probe.keyframes === undefined ? undefined : frameRateOf(probe.keyframes);
  if (frameRate !== undefined) facts.video.frameRate = frameRate;
  if (video?.height !== undefined) facts.video.height = video.height;
  if (init.profile !== undefined) facts.video.profile = init.profile;
  if (init.bitDepth !== undefined) facts.video.bitDepth = init.bitDepth;
  const dolbyVision = init.dolbyVision ?? (video?.dolbyVision === true ? {} : undefined);
  if (dolbyVision !== undefined) facts.video.dolbyVision = dolbyVision;
  // Under Dolby Vision only the init segment tells what is right without it.
  const hdr = dolbyVision === undefined && video?.hdr10 === true ? 'hdr10' : init.hdr;
  if (hdr !== undefined && (dolbyVision === undefined || init.dolbyVision !== undefined)) {
    facts.video.hdr = hdr;
  }
  return facts;
}

export class StremioEngineModule implements OwnedEngineModule {
  readonly #o: StremioModuleOptions;
  readonly #statsRefreshMs: number;
  readonly #releases: EngineReleases;
  readonly #sessions = new Map<string, SessionState>();
  readonly #slots: RemuxSlots;
  readonly #limits = new Map<string, Limits & { at: number }>();
  /** Torrents a prepare is using before its session's row exists, by engine and info hash. */
  readonly #preparing = new Map<string, number>();
  readonly #background = new Set<Promise<unknown>>();

  constructor(options: StremioModuleOptions) {
    this.#o = options;
    this.#slots = new RemuxSlots(options.clock);
    this.#statsRefreshMs = options.statsRefreshMs ?? 5_000;
    this.#releases = new EngineReleases({
      db: options.db,
      registry: options.registry,
      logger: options.logger,
      clock: options.clock,
      kind: 'stremio',
      deleteOnEngine: (handle) => this.#deleteOnEngine(handle),
      retryBaseMs: options.releaseRetryBaseMs,
      retryMaxMs: options.releaseRetryMaxMs,
    });
  }

  async idle(): Promise<void> {
    while (this.#background.size > 0) await Promise.allSettled([...this.#background]);
  }

  close(): void {
    // Nothing runs on by itself: every background task is one short request.
  }

  // ---- Prepare ----------------------------------------------------------------------

  async prepare(request: PrepareRequest): Promise<PrepareResult> {
    const { registry, logger } = this.#o;
    const { engineId, signal } = request;
    const log = logger.child({ engineId, sessionKey: request.sessionKey });
    const report = (status: EngineStatus) => {
      try {
        request.onStatus?.(status);
      } catch (err) {
        log.warn({ err }, 'engine module: onStatus listener threw');
      }
    };
    let result: PrepareResult;
    const torrent: { infoHash?: string } = {};
    try {
      const entry = await registry.getStremio(engineId);
      if (entry === undefined) {
        result = fail('engine-offline', false);
      } else if (
        registry.isOnline(engineId) === false &&
        (await registry.requestCheck(engineId)) !== true
      ) {
        result = fail('engine-offline', true);
      } else {
        try {
          result = await this.#prepareOn(entry, request, log, report, torrent);
        } finally {
          if (torrent.infoHash !== undefined) {
            this.#holdTorrent(engineId, torrent.infoHash, -1);
            // Kept when a session plays it: this one, when it was made.
            this.#track(this.#dropTorrent(entry, torrent.infoHash));
          }
        }
      }
    } catch (err) {
      if (isAbort(err, signal)) throw err;
      if (err instanceof EngineTransportError) {
        const online = await registry.requestCheck(engineId);
        result = fail(online === true ? 'engine-error' : 'engine-offline', true);
      } else if (err instanceof ServerGoError) {
        result = fail('engine-error', true);
      } else {
        throw err;
      }
      log.debug(detailOf(err), 'stremio engine: a request failed');
    }
    if (!result.ok) {
      log.info({ reason: result.reason, retryable: result.retryable }, 'stream unplayable');
      report({ phase: 'failed' });
    }
    return result;
  }

  async #prepareOn(
    entry: StremioEntry,
    request: PrepareRequest,
    log: Logger,
    report: (status: EngineStatus) => void,
    held: { infoHash?: string },
  ): Promise<PrepareResult> {
    const { engine, client } = entry;
    const { signal, remux: wanted } = request;
    if (request.mode === 'full') return fail('prepare-unsupported', false);
    if (wanted === undefined) return fail('delivery-unavailable', false);

    const settings = await client.settings(signal);
    if (!isRemuxVersion(settings.version)) {
      log.warn(
        { version: settings.version, needed: STREMIO_MIN_VERSION },
        "the engine's version is too old to remux",
      );
      return { ...fail('delivery-unavailable', false), notRemuxed: ['engine-version'] };
    }
    const limit = this.#setLimits(entry, settings).sessions;
    // Asked again below, when the slot is taken: no source is read for nothing.
    if (!this.#slots.hasRoom(engine.id, limit)) return fail('engine-busy', true);

    const plan = planStream(request.stream);
    if (plan.kind === 'unplayable') return fail(plan.reason, false);
    // Its `/yt` was never tried, and YouTube's files hold sound or picture, rarely both.
    if (plan.kind === 'youtube') return fail('unsupported', false);
    if (plan.kind !== 'torrent' && !(await this.#allowed(plan.url, engine.address))) {
      log.warn(
        "stream refused: its url points at the engine or at a private host that isn't in MULTITAP_ADDON_PRIVATE_ALLOW",
      );
      return fail('unsupported', false);
    }

    let mediaURL: string;
    let torrent: SessionState['torrent'];
    if (plan.kind === 'torrent') {
      report({ phase: 'metadata' });
      held.infoHash = plan.infoHash;
      this.#holdTorrent(engine.id, plan.infoHash, 1);
      const fileIdx = await this.#createTorrent(entry, plan, signal);
      if (typeof fileIdx !== 'number') return fileIdx;
      torrent = { infoHash: plan.infoHash, fileIdx };
      mediaURL = client.torrentMediaURL(plan.infoHash, fileIdx, plan.sources);
    } else {
      mediaURL = plan.kind === 'proxy' ? client.proxyMediaURL(plan) : plan.url;
    }

    report({ phase: 'probing' });
    let probe: StremioProbe;
    try {
      probe = await client.probe(mediaURL, signal);
    } catch (err) {
      if (!(err instanceof ServerGoError)) throw err;
      log.debug(detailOf(err), 'stremio engine: the probe failed');
      return fail('probe-failed', plan.kind === 'torrent');
    }
    if (!(probe.durationSec > 0)) {
      const live = plan.kind !== 'torrent' && plan.hls;
      return live || probe.formatName?.split(',').includes('hls') === true
        ? fail('live', false)
        : fail('probe-failed', plan.kind === 'torrent');
    }
    if (request.minDurationSec !== undefined && probe.durationSec < request.minDurationSec) {
      return fail('too-short', false);
    }

    const video = videoOf(probe);
    const refuse = (...why: string[]): Failure => {
      log.info(
        { why, container: probe.formatName, video: video?.codec },
        'source cannot be copied',
      );
      return { ...fail('delivery-unavailable', false), notRemuxed: why };
    };
    const codec = wanted.videoCodecs.find((c) => c === video?.codec);
    if (video === undefined || codec === undefined) return refuse('video-codec');
    if (video.height !== undefined && video.height > engine.capabilities.liveMaxHeight) {
      return refuse('engine-height');
    }
    const segments = segmentsOfCopy(probe.keyframes);
    if (typeof segments !== 'number') return refuse(segments);

    const sid = this.#o.ids.engineSession();
    if (!this.#slots.claim(engine.id, sid, limit)) {
      log.info({ limit }, 'engine plays as many sessions as it can');
      return fail('engine-busy', true);
    }
    const source: StremioSource = {
      mediaURL,
      videoCodecs: wanted.videoCodecs,
      maxAudioChannels: wanted.maxAudioChannels,
    };
    let made = false;
    try {
      const init = await this.#checkCopy(entry, sid, source, codec, segments, signal);
      if (typeof init === 'string') return refuse(init);
      const facts = factsOf(probe, init);
      request.onSource?.(facts);
      const blockers = wanted.blockers(facts);
      if (blockers.length > 0) return refuse(...blockers);

      const remux: RemuxSession = {
        videoCodecs: [...wanted.videoCodecs],
        maxAudioChannels: wanted.maxAudioChannels,
        durationSec: probe.durationSec,
        bitrate: probe.bitrate ?? DEFAULT_BITRATE,
        ...(video.width === undefined ? {} : { width: video.width }),
        ...(video.height === undefined ? {} : { height: video.height }),
        audio: renditionsOf(probe, 'audio'),
        subtitles: renditionsOf(probe, 'subtitle'),
      };
      await this.#store(request, sid, mediaURL, remux);
      made = true;
      const status: EngineStatus = { phase: 'ready' };
      this.#sessions.set(keyOf(engine.id, sid), {
        engineId: engine.id,
        source,
        remux,
        segments: this.#newCache(engine.id),
        status,
        ...(torrent === undefined ? {} : { torrent }),
        statsAt: 0,
        statsRefreshing: false,
      });
      report(status);
      return {
        ok: true,
        handle: { engineId: engine.id, sid },
        status,
        source: facts,
        tracks: facts.tracks,
        remux: true,
      };
    } finally {
      if (!made) {
        this.#slots.free(engine.id, sid);
        this.#track(client.destroy(sid).catch(() => undefined));
      }
    }
  }

  async #allowed(url: string, engineAddress: string | null): Promise<boolean> {
    if (pointsAtEngine(url, engineAddress)) return false;
    try {
      const guard = this.#o.privateHosts ?? defaultPrivateHostGuard;
      return (await guard.allowsUrl(new URL(url))) !== false;
    } catch {
      return false;
    }
  }

  async #createTorrent(
    { client }: StremioEntry,
    plan: Extract<StreamPlan, { kind: 'torrent' }>,
    signal: AbortSignal | undefined,
  ): Promise<number | Failure> {
    try {
      const stats = await client.createTorrent(plan.infoHash, {
        sources: plan.sources,
        ...(signal === undefined ? {} : { signal }),
        ...(plan.fileIdx === undefined
          ? { guessFileIdx: true, fileMustInclude: plan.fileMustInclude }
          : {}),
      });
      const fileIdx = plan.fileIdx ?? stats.guessedFileIdx;
      if (fileIdx === undefined || (stats.files.length > 0 && fileIdx >= stats.files.length)) {
        return fail('torrent-failed', false);
      }
      return fileIdx;
    } catch (err) {
      // The server never answers while it has found no peers.
      if (err instanceof EngineTransportError && err.code === 'timeout') {
        return fail('torrent-failed', true);
      }
      throw err;
    }
  }

  /**
   * Makes the session and looks at what came out: the source's own codec, in
   * as many segments as a copy has. A reason when it isn't a copy.
   */
  async #checkCopy(
    { client }: StremioEntry,
    sid: string,
    source: StremioSource,
    codec: RemuxVideoCodec,
    segments: number,
    signal: AbortSignal | undefined,
  ): Promise<InitVideo | string> {
    const get = async (file: string, max: number) => {
      const res = await client.file(sid, file, source, { signal, creating: true });
      if (res.status !== 200) throw await stremioError(res, file);
      return readAtMost(res, max);
    };
    const bytes = await get('video0/init.mp4', INIT_MAX_BYTES);
    const init = bytes === undefined ? undefined : videoOfInit(bytes);
    if (init?.codec !== codec) return 'not-copied';
    const text = (await get('video0.m3u8', PLAYLIST_MAX_BYTES))?.toString('utf8') ?? '';
    const count = segmentLengths(text).length;
    // A transcode has a segment every 4 s; a copy's count is known, give or take rounding.
    if (Math.abs(count - segments) > Math.max(1, segments * 0.02)) return 'not-copied';
    return init;
  }

  async #store(
    request: PrepareRequest,
    sid: string,
    mediaURL: string,
    remux: RemuxSession,
  ): Promise<void> {
    const { db, clock } = this.#o;
    const hash = streamHash(request.stream);
    const now = clock();
    // A new sid each time: the server answers `500` for a while to one it destroyed.
    const earlier = await db
      .selectFrom('engine_sessions')
      .select('sid')
      .where('engine_id', '=', request.engineId)
      .where('session_key', '=', request.sessionKey)
      .where('stream_hash', '=', hash)
      .where('quality_key', '=', '')
      .executeTakeFirst();
    if (earlier !== undefined) {
      const handle = { engineId: request.engineId, sid: earlier.sid };
      this.#forgetState(handle);
      await this.#releases.forget(handle);
      const entry = await this.#o.registry.getStremio(request.engineId);
      if (entry !== undefined) {
        this.#track(entry.client.destroy(earlier.sid).catch(() => undefined));
      }
    }
    await db
      .insertInto('engine_sessions')
      .values({
        sid,
        engine_id: request.engineId,
        session_key: request.sessionKey,
        stream_hash: hash,
        quality_key: '',
        applied_quality_json: null,
        media_url: mediaURL,
        remux_json: JSON.stringify(remux),
        created_at: now,
        last_used: now,
      })
      .execute();
  }

  // ---- Limits -----------------------------------------------------------------------

  /** The engine's limits: what its operator configured here, at most what the server keeps. */
  /** Undefined until something was asked of the engine, and for another module's. */
  slots(engineId: string): EngineSlots | undefined {
    const limit = this.#limits.get(engineId)?.sessions;
    return limit === undefined ? undefined : { sessions: this.#slots.taken(engineId), limit };
  }

  #setLimits(
    { engine }: StremioEntry,
    { transcodeConcurrency: concurrency, transcodeTrackConcurrency: tracks }: StremioSettings,
  ): Limits {
    const { liveConcurrency } = engine.capabilities;
    const sessions = Math.min(concurrency, liveConcurrency);
    const known = this.#limits.get(engine.id);
    if (concurrency < liveConcurrency && known?.sessions !== sessions) {
      this.#o.logger.warn(
        { engineId: engine.id, transcodeConcurrency: concurrency, liveConcurrency },
        "the engine's transcodeConcurrency setting is lower than its liveConcurrency here; the lower one applies",
      );
    }
    if (tracks === 1 && known?.tracks !== tracks) {
      this.#o.logger.info(
        { engineId: engine.id, transcodeTrackConcurrency: tracks },
        "the engine's transcodeTrackConcurrency setting is 1: viewers of one session who choose different audio or subtitle tracks slow each other down",
      );
    }
    const limits = { sessions, tracks, at: this.#o.clock() };
    this.#limits.set(engine.id, limits);
    return limits;
  }

  async #limitsOf(entry: StremioEntry): Promise<Limits> {
    const known = this.#limits.get(entry.engine.id);
    if (known !== undefined && this.#o.clock() - known.at < LIMIT_TTL_MS) return known;
    try {
      return this.#setLimits(entry, await entry.client.settings());
    } catch {
      // The media request itself will say what's wrong.
      return known ?? { sessions: entry.engine.capabilities.liveConcurrency, tracks: 1 };
    }
  }

  // ---- Media ------------------------------------------------------------------------

  #newCache(engineId: string): RemuxCache {
    return new RemuxCache(engineId, this.#o.cacheBytes ?? DEFAULT_CACHE_BYTES);
  }

  /** Frees the memory of sessions nobody has asked anything of for minutes, as the server does. */
  #emptyIdle(): void {
    for (const [key, { engineId, segments }] of this.#sessions) {
      const sid = key.slice(engineId.length + 1);
      if (segments.bytes > 0 && !this.#slots.has(engineId, sid)) segments.empty();
    }
  }

  /** The session from memory, else (after a restart) from its row. */
  async #session(handle: EngineHandle, selfBase: string): Promise<SessionState> {
    const key = keyOf(handle.engineId, handle.sid);
    const known = this.#sessions.get(key);
    if (known !== undefined) return known;
    const row = await this.#o.db
      .selectFrom('engine_sessions')
      .select(['media_url', 'remux_json'])
      .where('engine_id', '=', handle.engineId)
      .where('sid', '=', handle.sid)
      .executeTakeFirst();
    if (row?.remux_json == null) throw new EngineSessionNotFoundError(handle);
    const remux = JSON.parse(row.remux_json) as RemuxSession;
    const torrent = torrentOf(row.media_url, selfBase);
    const state: SessionState = {
      engineId: handle.engineId,
      source: {
        mediaURL: row.media_url,
        videoCodecs: remux.videoCodecs,
        maxAudioChannels: remux.maxAudioChannels,
      },
      remux,
      segments: this.#newCache(handle.engineId),
      status: { phase: 'ready' },
      ...(torrent === undefined ? {} : { torrent }),
      statsAt: 0,
      statsRefreshing: false,
    };
    this.#sessions.set(key, state);
    return state;
  }

  async fetchMedia(handle: EngineHandle, file: string, signal?: AbortSignal): Promise<Response> {
    const { registry, logger } = this.#o;
    const { engineId } = handle;
    const entry = await registry.getStremio(handle.engineId);
    if (entry === undefined) throw new EngineSessionNotFoundError(handle);
    const { source, remux, segments } = await this.#session(handle, entry.client.selfBase);
    const kind = remuxFileKind(file);
    if (kind === undefined) return emptyResponse(404);
    if (file === 'master.m3u8') {
      this.#touch(handle);
      return new Response(remuxMaster(remux), {
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
      });
    }
    if (!hasTrackOf(remux, file)) return emptyResponse(404);
    const log = logger.child({ engineId, sid: handle.sid });
    const limits = await this.#limitsOf(entry);
    const room = this.#slots.claim(engineId, handle.sid, limits.sessions);
    this.#emptyIdle();
    if (!room) {
      log.info('remux file refused: the engine plays as many sessions as it can');
      return emptyResponse(503);
    }

    const failed = async (res: Response) => {
      const detail = (await stremioError(res, 'file')).detail ?? '';
      log.debug({ kind, detail }, 'stremio engine: a file failed');
      return detail.includes('out of range') ? 404 : 502;
    };
    if (kind === 'segment' || kind === 'subtitle') {
      const track = file.slice(0, file.indexOf('/'));
      // A server that works on one track of a kind would cancel one for the other.
      const lane = limits.tracks > 1 ? track : track.replace(/\d+$/, '');
      const load = async (stop: AbortSignal): Promise<RemuxSegment> => {
        const res = await entry.client.file(handle.sid, file, source, { signal: stop });
        if (res.status !== 200) return { status: await failed(res), bytes: new Uint8Array() };
        const bytes = await readWithin(res, SEGMENT_MAX_BYTES, SEGMENT_BODY_MS, stop);
        if (bytes !== undefined) return { status: 200, bytes };
        log.warn({ kind }, 'remux file refused: too large, or its body took too long');
        return { status: 502, bytes: new Uint8Array() };
      };
      const { status, bytes } = await segments.get(file, lane, load, signal);
      if (status !== 200) return emptyResponse(status);
      return new Response(bodyOf(bytes), {
        headers: {
          'Content-Type': kind === 'segment' ? 'video/mp4' : 'text/vtt; charset=utf-8',
          'Content-Length': String(bytes.byteLength),
        },
      });
    }
    const res = await entry.client.file(handle.sid, file, source, { signal });
    if (res.status !== 200) return emptyResponse(await failed(res));
    const bytes = await readAtMost(res, kind === 'init' ? INIT_MAX_BYTES : PLAYLIST_MAX_BYTES);
    if (bytes !== undefined && kind === 'init') {
      return new Response(correctInit(bytes), { headers: { 'Content-Type': 'video/mp4' } });
    }
    const track = file.slice(0, -'.m3u8'.length);
    const text =
      bytes === undefined
        ? undefined
        : remuxPlaylist(bytes.toString('utf8'), track, remux.durationSec);
    if (text === undefined) {
      log.warn('remux file refused: too large, or a playlist with something unknown in it');
      return emptyResponse(502);
    }
    return new Response(text, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
  }

  #touch(handle: EngineHandle): void {
    const { db, clock } = this.#o;
    this.#track(
      db
        .updateTable('engine_sessions')
        .set({ last_used: clock() })
        .where('engine_id', '=', handle.engineId)
        .where('sid', '=', handle.sid)
        .execute(),
    );
  }

  async openSubHash(handle: EngineHandle, signal?: AbortSignal): Promise<OpenSubHash | undefined> {
    const entry = await this.#o.registry.getStremio(handle.engineId);
    if (entry === undefined) return undefined;
    try {
      const { source } = await this.#session(handle, entry.client.selfBase);
      return await entry.client.openSubHash(source.mediaURL, signal);
    } catch (err) {
      if (err instanceof EngineSessionNotFoundError) return undefined;
      throw err;
    }
  }

  // ---- Status -----------------------------------------------------------------------

  status(handle: EngineHandle): EngineStatus {
    const state = this.#sessions.get(keyOf(handle.engineId, handle.sid));
    if (state === undefined) return { phase: 'ready' };
    if (
      state.torrent !== undefined &&
      !state.statsRefreshing &&
      this.#o.clock() - state.statsAt >= this.#statsRefreshMs
    ) {
      state.statsRefreshing = true;
      this.#track(this.#refreshStats(state, state.torrent));
    }
    return state.status;
  }

  async #refreshStats(
    state: SessionState,
    torrent: NonNullable<SessionState['torrent']>,
  ): Promise<void> {
    try {
      const entry = await this.#o.registry.getStremio(state.engineId);
      const stats = await entry?.client.torrentStats(torrent.infoHash, torrent.fileIdx);
      if (stats !== undefined) {
        state.status = { ...state.status, peers: stats.peers, downloadSpeed: stats.downloadSpeed };
      }
    } catch (err) {
      this.#o.logger.debug({ err, engineId: state.engineId }, 'torrent stats failed');
    } finally {
      state.statsAt = this.#o.clock();
      state.statsRefreshing = false;
    }
  }

  // ---- Release ----------------------------------------------------------------------

  #forgetState({ engineId, sid }: EngineHandle): void {
    const key = keyOf(engineId, sid);
    this.#sessions.get(key)?.segments.close();
    this.#sessions.delete(key);
    // The server needs no rest after a destroy: what it keeps of it gives way first.
    this.#slots.free(engineId, sid);
  }

  async release(handle: EngineHandle): Promise<void> {
    this.#forgetState(handle);
    if (this.#o.registry.isOnline(handle.engineId) === false) {
      await this.#releases.markPending(handle);
      throw new EngineTransportError(
        handle.engineId,
        'network',
        'engine offline; the release stays pending',
      );
    }
    try {
      await this.#deleteOnEngine(handle);
    } catch (err) {
      await this.#releases.markPending(handle);
      throw err;
    }
    await this.#releases.forget(handle);
  }

  retryReleases(): Promise<{ released: number; pending: number }> {
    return this.#releases.retry();
  }

  /** Ends the session, and its torrent when nothing else plays it. */
  async #deleteOnEngine(handle: EngineHandle): Promise<void> {
    const { db, registry } = this.#o;
    const entry = await registry.getStremio(handle.engineId);
    if (entry === undefined) return;
    await entry.client.destroy(handle.sid);
    const row = await db
      .selectFrom('engine_sessions')
      .select('media_url')
      .where('engine_id', '=', handle.engineId)
      .where('sid', '=', handle.sid)
      .executeTakeFirst();
    const torrent = row === undefined ? undefined : torrentOf(row.media_url, entry.client.selfBase);
    if (torrent !== undefined) await this.#dropTorrent(entry, torrent.infoHash, handle.sid);
  }

  #holdTorrent(engineId: string, infoHash: string, by: 1 | -1): void {
    const key = keyOf(engineId, infoHash);
    const count = (this.#preparing.get(key) ?? 0) + by;
    if (count > 0) this.#preparing.set(key, count);
    else this.#preparing.delete(key);
  }

  /** Stops a torrent, unless a prepare or a session other than `except` uses it. */
  async #dropTorrent(entry: StremioEntry, infoHash: string, except?: string): Promise<void> {
    const rows = await this.#o.db
      .selectFrom('engine_sessions')
      .select(['sid', 'media_url'])
      .where('engine_id', '=', entry.engine.id)
      .where('release_pending_since', 'is', null)
      .execute();
    const used =
      this.#preparing.has(keyOf(entry.engine.id, infoHash)) ||
      rows.some(
        (row) =>
          row.sid !== except &&
          torrentOf(row.media_url, entry.client.selfBase)?.infoHash === infoHash,
      );
    if (used) return;
    try {
      await entry.client.removeTorrent(infoHash);
    } catch (err) {
      // Only a release waits for it: its retry comes back here.
      if (except !== undefined) throw err;
      this.#o.logger.debug({ err, engineId: entry.engine.id }, 'removing a torrent failed');
    }
  }

  #track(promise: Promise<unknown>): void {
    this.#background.add(promise);
    promise
      .finally(() => this.#background.delete(promise))
      .catch((err: unknown) => {
        this.#o.logger.error({ err }, 'stremio module background task failed');
      });
  }
}
