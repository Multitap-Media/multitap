/**
 * The engine module for Stremio's own server (okf:architecture/remux-engine):
 * remux only. It copies a source's video into HLS segments and never lets the
 * server transcode instead, which it would do without saying so: the source
 * is checked against the server's own rule before a session is made, and the
 * session's output once it is.
 *
 * Each viewer has a session of their own there ({@link RemuxSlots}).
 *
 * The server forgets a session after two to four idle minutes. Every request
 * carries what the session is made of, so the next one brings it back, after a
 * restart too. Its errors are all `500`s; {@link StremioEngineModule.fetchMedia}
 * turns them into `404`, `503` and `502`.
 *
 * `mediaURL`s are secrets (okf:architecture/secrets-policy): they are stored
 * only in `engine_sessions.media_url` and never logged at `info` and above.
 */
import type { EngineStatus, EngineMediaInfo } from '@multitap/api';
import { HDR_FORMATS } from '@multitap/api';
import { defaultPrivateHostGuard, type PrivateHostGuard } from '@multitap/addon-protocol';
import type { Db } from '../db/index.ts';
import type { Clock } from '../lib/clock.ts';
import type { IdGenerator } from '../lib/ids.ts';
import type { Logger } from '../log.ts';
import { detailOf, EngineSessionNotFoundError, isAbort, pointsAtEngine } from './engine-module.ts';
import type {
  EngineHandle,
  FetchMediaOptions,
  PrepareRequest,
  PrepareResult,
  SourceFacts,
  UnplayableEngineReason,
} from './module.ts';
import { correctInit, videoOfInit, type InitVideo } from './mp4-init.ts';
import type { EngineRegistry, StremioEntry } from './registry.ts';
import { EngineReleases } from './releases.ts';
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
/** Used when the server doesn't know the source's bitrate. */
const DEFAULT_BITRATE = 10_000_000;

interface SessionState {
  engineId: string;
  source: StremioSource;
  remux: RemuxSession;
  status: EngineStatus;
  torrent?: { infoHash: string; fileIdx: number };
  statsAt: number;
  statsRefreshing: boolean;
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

const videoOf = (probe: StremioProbe) => probe.streams.find((s) => s.track === 'video');

function factsOf(probe: StremioProbe, init: InitVideo): SourceFacts {
  const facts: SourceFacts = { tracks: remuxTracksOf(probe) };
  const video = videoOf(probe);
  if (probe.formatName !== undefined) facts.formatName = probe.formatName;
  if (probe.bitrate !== undefined) facts.bitrate = probe.bitrate;
  facts.video = { codec: init.codec };
  if (video?.height !== undefined) facts.video.height = video.height;
  if (init.profile !== undefined) facts.video.profile = init.profile;
  if (init.bitDepth !== undefined) facts.video.bitDepth = init.bitDepth;
  const hdr = video?.dolbyVision === true ? 'dv' : video?.hdr10 === true ? 'hdr10' : undefined;
  const found = init.hdr === 'dv' ? 'dv' : (hdr ?? init.hdr);
  if (found !== undefined) facts.video.hdr = found;
  return facts;
}

function infoOf(probe: StremioProbe, facts: SourceFacts): EngineMediaInfo {
  const info: EngineMediaInfo = { durationSec: probe.durationSec };
  const video = videoOf(probe);
  if (video?.height !== undefined) info.height = video.height;
  if (video?.width !== undefined) info.width = video.width;
  if (facts.video !== undefined) info.codec = facts.video.codec;
  const hdr = HDR_FORMATS.find((format) => format === facts.video?.hdr);
  if (hdr !== undefined) info.hdr = hdr;
  return info;
}

export class StremioEngineModule implements OwnedEngineModule {
  readonly #o: StremioModuleOptions;
  readonly #statsRefreshMs: number;
  readonly #releases: EngineReleases;
  readonly #sessions = new Map<string, SessionState>();
  readonly #slots: RemuxSlots;
  readonly #limits = new Map<string, { limit: number; at: number }>();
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
      return fail('delivery-unavailable', false);
    }
    const limit = this.#setLimit(entry, settings.transcodeConcurrency);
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
    const refuse = (why: string): Failure => {
      log.info(
        { why, container: probe.formatName, video: video?.codec },
        'source cannot be copied',
      );
      return fail('delivery-unavailable', false);
    };
    const codec = wanted.videoCodecs.find((c) => c === video?.codec);
    if (video === undefined || codec === undefined) return refuse('video-codec');
    if (video.height !== undefined && video.height > engine.capabilities.liveMaxHeight) {
      return refuse('height');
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
      if (!wanted.accepts(facts)) return refuse('player');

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
      const status: EngineStatus = { phase: 'ready', info: infoOf(probe, facts) };
      this.#sessions.set(keyOf(engine.id, sid), {
        engineId: engine.id,
        source,
        remux,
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
      const others = this.#forgetState(handle);
      await this.#releases.forget(handle);
      const entry = await this.#o.registry.getStremio(request.engineId);
      if (entry !== undefined) this.#track(this.#endAll(entry, [earlier.sid, ...others]));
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

  /** The engine's limit: what its operator configured here, at most what the server keeps. */
  #setLimit({ engine }: StremioEntry, concurrency: number): number {
    const { liveConcurrency } = engine.capabilities;
    const limit = Math.min(concurrency, liveConcurrency);
    if (concurrency < liveConcurrency && this.#limits.get(engine.id)?.limit !== limit) {
      this.#o.logger.warn(
        { engineId: engine.id, transcodeConcurrency: concurrency, liveConcurrency },
        "the engine's transcodeConcurrency setting is lower than its liveConcurrency here; the lower one applies",
      );
    }
    this.#limits.set(engine.id, { limit, at: this.#o.clock() });
    return limit;
  }

  async #limitOf(entry: StremioEntry): Promise<number> {
    const known = this.#limits.get(entry.engine.id);
    if (known !== undefined && this.#o.clock() - known.at < LIMIT_TTL_MS) return known.limit;
    try {
      const { transcodeConcurrency } = await entry.client.settings();
      return this.#setLimit(entry, transcodeConcurrency);
    } catch {
      // The media request itself will say what's wrong.
      return known?.limit ?? entry.engine.capabilities.liveConcurrency;
    }
  }

  // ---- Media ------------------------------------------------------------------------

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
      status: { phase: 'ready' },
      ...(torrent === undefined ? {} : { torrent }),
      statsAt: 0,
      statsRefreshing: false,
    };
    this.#sessions.set(key, state);
    return state;
  }

  async fetchMedia(
    handle: EngineHandle,
    file: string,
    signal?: AbortSignal,
    { viewer }: FetchMediaOptions = {},
  ): Promise<Response> {
    const { registry, logger, ids } = this.#o;
    const { engineId } = handle;
    const entry = await registry.getStremio(handle.engineId);
    if (entry === undefined) throw new EngineSessionNotFoundError(handle);
    const { source, remux } = await this.#session(handle, entry.client.selfBase);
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
    const limit = await this.#limitOf(entry);
    const sid =
      viewer !== undefined
        ? this.#slots.forViewer(engineId, handle.sid, viewer, limit, () => ids.engineSession())
        : this.#slots.claim(engineId, handle.sid, limit)
          ? handle.sid
          : undefined;
    if (sid === undefined) {
      log.info('remux file refused: the engine plays as many sessions as it can');
      return emptyResponse(503);
    }

    const res = await entry.client.file(sid, file, source, { signal });
    if (res.status !== 200) {
      const detail = (await stremioError(res, 'file')).detail ?? '';
      log.debug({ kind, detail }, 'stremio engine: a file failed');
      if (detail.includes('out of range')) return emptyResponse(404);
      // Given up for a newer position: asking again would take that one away.
      if (detail.includes('canceled')) return emptyResponse(503);
      return emptyResponse(502);
    }
    if (kind === 'segment' || kind === 'subtitle') {
      const headers = new Headers({
        'Content-Type': kind === 'segment' ? 'video/mp4' : 'text/vtt; charset=utf-8',
      });
      const length = res.headers.get('content-length');
      if (length !== null) headers.set('Content-Length', length);
      return new Response(res.body, { headers });
    }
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

  /** Returns the engine sessions its further viewers had: they have no row, and no retry. */
  #forgetState(handle: EngineHandle): string[] {
    this.#sessions.delete(keyOf(handle.engineId, handle.sid));
    // The server needs no rest after a destroy: what it keeps of it gives way first.
    return this.#slots.end(handle.engineId, handle.sid);
  }

  /** Ends engine sessions as far as the server answers; it drops idle ones by itself. */
  async #endAll({ client }: StremioEntry, sids: string[]): Promise<void> {
    await Promise.all(sids.map((sid) => client.destroy(sid).catch(() => undefined)));
  }

  async release(handle: EngineHandle): Promise<void> {
    const others = this.#forgetState(handle);
    if (this.#o.registry.isOnline(handle.engineId) === false) {
      await this.#releases.markPending(handle);
      throw new EngineTransportError(
        handle.engineId,
        'network',
        'engine offline; the release stays pending',
      );
    }
    try {
      // Before the torrent they read is removed.
      const entry = await this.#o.registry.getStremio(handle.engineId);
      if (entry !== undefined) await this.#endAll(entry, others);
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
