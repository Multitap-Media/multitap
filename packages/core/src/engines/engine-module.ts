/**
 * The engine module (okf:architecture/engine-module–7.4, phase 2 step 3) for
 * stremio-server-go engines. Turns a raw `Stream` into an HLS session:
 * engine session id lookup or mint, the resolution matrix, probe, the
 * creating master request (with per-session quality on an engine with
 * `sessionOverrides`), and a background warm-up of the first segments.
 * The gateway reaches media only through {@link ServerGoEngineModule.fetchMedia},
 * whose master request always carries `mediaURL` so an evicted or restarted
 * session is recreated (self-heal, okf:architecture/engine-session-lifecycle).
 *
 * `mediaURL`s and raw streams are secrets (okf:architecture/secrets-policy): they are stored only in
 * `engine_sessions.media_url` and never logged at `info` and above. The
 * engine's proxy password is added to a `/proxy/stream` `mediaURL` only on the
 * way out (probe and master requests), so it is never stored with it and never
 * logged, `debug` included.
 *
 * A release the engine doesn't confirm (unreachable, or an unexpected status)
 * leaves the `engine_sessions` row pending; {@link ServerGoEngineModule.retryReleases},
 * called by the retention sweep, retries it with backoff until the engine
 * answers that the session is deleted or gone (okf:architecture/engine-retention).
 */
import type {
  EngineDescriptor,
  EngineMediaInfo,
  EngineStatus,
  MediaTrack,
  SessionQuality,
  SessionTracks,
} from '@multitap/api';
import { HDR_FORMATS } from '@multitap/api';
import {
  defaultPrivateHostGuard,
  parseAddress,
  type PrivateHostGuard,
} from '@multitap/addon-protocol';
import type { Db } from '../db/index.ts';
import { sql } from 'kysely';
import type { Clock } from '../lib/clock.ts';
import type { IdGenerator } from '../lib/ids.ts';
import type { Logger } from '../log.ts';
import type {
  EngineHandle,
  EngineModule,
  EnginePrepareResult,
  PrepareRequest,
  PrepareResult,
  SourceFacts,
  UnplayableEngineReason,
} from './module.ts';
import {
  LIVE_MANIFEST_PATH,
  LIVE_PLAYLIST_MAX_BYTES,
  LIVE_PREFIX,
  LiveSealer,
  liveEndpoint,
  parseEngineProxyUrl,
  rewriteLivePlaylist,
  type LiveTarget,
} from './live.ts';
import type { EngineEntry, EngineRegistry } from './registry.ts';
import {
  normalizeQuality,
  planStream,
  qualityKey as toQualityKey,
  streamHash as toStreamHash,
  trackersOf,
  type StreamPlan,
} from './resolve.ts';
import { isRouteNotFound, readEngineDetail } from './server-go.ts';
import {
  ServerGoError,
  type OpenSubHash,
  type PrepareAudio,
  type ProbeResult,
  type ProbeStream,
  type ServerGoClient,
} from './server-go-types.ts';
import { EngineTransportError } from './transport.ts';

/** `fetchMedia` for a handle Multitap has no engine session for (released, or never prepared). */
export class EngineSessionNotFoundError extends Error {
  override name = 'EngineSessionNotFoundError';
  readonly engineId: string;
  readonly sid: string;
  constructor(handle: EngineHandle) {
    super('no such engine session');
    this.engineId = handle.engineId;
    this.sid = handle.sid;
  }
}

export interface EngineModuleOptions {
  db: Db;
  registry: EngineRegistry;
  logger: Logger;
  clock: Clock;
  ids: IdGenerator;
  /** Segments warmed per rendition after create (okf:architecture/engine-prepare-stream step 5). Default 3 (`seg0`–`seg2`); 0 turns warming off. */
  warmSegments?: number;
  /** Torrent stats are refreshed in the background when older than this. Default 5 s. */
  statsRefreshMs?: number;
  /**
   * Per-session engine TTL in seconds (#25), sent on master requests to an
   * engine with `sessionOverrides`: a safety net for sessions Multitap fails to
   * delete (okf:architecture/engine-retention). Default: none (`MULTITAP_ENGINE_SESSION_TTL_MS` unset).
   */
  sessionTtlSec?: number;
  /**
   * Per-session engine TTL in seconds for the session of a `full` playback
   * session (`MULTITAP_PREPARE_SESSION_TTL_MS`, okf:architecture/engine-prepare-ahead): once
   * its job is done the engine's idle TTL applies again. Default: `sessionTtlSec`.
   */
  preparedSessionTtlSec?: number;
  /**
   * The secret live child paths are sealed with (okf:architecture/media-gateway): the
   * media token secret, so they survive a restart exactly when tokens do.
   * Default: a random key for this process.
   */
  liveSecret?: string | null;
  /** First retry of a failed engine release after this long; doubles per failure. Default 60 s. */
  releaseRetryBaseMs?: number;
  /** Longest wait between release retries. Default 5 min. */
  releaseRetryMaxMs?: number;
  /**
   * Longest wait before retrying a torrent create the engine refused with
   * `503` (its `STREMIO_MAX_ENGINES` cap): its `Retry-After`, default 5 s,
   * capped here. Default 10 s.
   */
  busyRetryMaxMs?: number;
  /**
   * Checks the target of a `proxy` plan before the engine gets it with its
   * proxy password: a private host only when `MULTITAP_ADDON_PRIVATE_ALLOW`
   * lists it (okf:architecture/addon-private-host-guard). Default: no allowlist.
   */
  privateHosts?: PrivateHostGuard;
}

interface SessionState {
  engineId: string;
  sid: string;
  mediaURL: string;
  applied: SessionQuality | undefined;
  /** The engine session of a `full` playback session. */
  prepared: boolean;
  /** A live source: `mediaURL` is its `/proxy/hls/manifest.m3u8` URL and the engine holds no session. */
  live: boolean;
  status: EngineStatus;
  torrent?: { infoHash: string; fileIdx: number };
  statsAt: number;
  statsRefreshing: boolean;
  warm: AbortController;
}

interface Failure {
  ok: false;
  reason: UnplayableEngineReason;
  retryable: boolean;
}

const fail = (reason: UnplayableEngineReason, retryable: boolean): Failure => ({
  ok: false,
  reason,
  retryable,
});

/** Non-secret engine detail for the `stream unplayable` log line. */
interface EngineDetail {
  engineStatus?: number;
  engineError?: string;
  /** A request that got no answer: `timeout` or `network`. */
  transportError?: string;
}

function detailOf(err: unknown): EngineDetail {
  if (err instanceof EngineTransportError) return { transportError: err.code };
  if (!(err instanceof ServerGoError)) return {};
  const out: EngineDetail = {};
  if (err.status !== undefined) out.engineStatus = err.status;
  if (err.detail !== undefined) out.engineError = err.detail;
  return out;
}

const handleKey = (engineId: string, sid: string) => `${engineId}\u0000${sid}`;

/** The `mediaURL` to send: plus `api_password` on this engine's `/proxy/stream` URLs (okf:architecture/secrets-classes-and-engine-password). */
const withPassword = (entry: EngineEntry, mediaURL: string) =>
  entry.client.withApiPassword(mediaURL, entry.proxyPassword?.reveal());

/** A URL's host name as DNS compares it: lower-cased, without the root's trailing dot. */
function hostOf(url: string): string {
  return new URL(url).hostname.toLowerCase().replace(/\.+$/, '');
}

/**
 * Whether an addon's own URL points at loopback or at the engine's host. The
 * engine would take its own `/proxy/stream` there as a media URL, so such a
 * source is refused (okf:core-review/sec-input-engine-proxy-password).
 */
export function pointsAtEngine(url: string, engineAddress: string | null): boolean {
  let host: string;
  try {
    host = hostOf(url);
  } catch {
    return false;
  }
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  try {
    if (engineAddress !== null && host === hostOf(engineAddress)) {
      return true;
    }
  } catch {
    // An engine address that isn't a URL matches nothing.
  }
  const bytes = parseAddress(host);
  if (bytes === undefined) return false;
  // 127/8 and 0.0.0.0; ::1 and ::. IPv4-mapped addresses arrive as IPv4.
  if (bytes.length === 4) return bytes[0] === 127 || bytes.every((b) => b === 0);
  return bytes.slice(0, 15).every((b) => b === 0) && (bytes[15] ?? 0) <= 1;
}

function isAbort(err: unknown, signal: AbortSignal | undefined): boolean {
  return (
    signal?.aborted === true ||
    (err instanceof EngineTransportError && err.code === 'aborted') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

/** Resolves after `ms`, or rejects with the signal's reason when it aborts first. */
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason as Error);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Reads a body to its end chunk by chunk, keeping none of it (warm-up: the
 * engine caches a segment only once its transcode completes).
 */
async function drainBody(res: Response): Promise<void> {
  const reader = res.body?.getReader();
  if (reader === undefined) return;
  try {
    for (;;) {
      const { done } = await reader.read();
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}

/** A live child whose host was checked this recently isn't resolved again. */
const LIVE_HOST_CHECK_MS = 60_000;
const LIVE_HOST_CHECKS_MAX = 1_000;

const emptyResponse = (status: number) => new Response(null, { status });

/** A playlist's text, or undefined when it is larger than {@link LIVE_PLAYLIST_MAX_BYTES}. */
async function readPlaylist(res: Response): Promise<string | undefined> {
  const body = res.body as ReadableStream<Uint8Array> | null;
  if (body === null) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LIVE_PLAYLIST_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The video stream the engine transcodes: the default one, else the first. */
function videoOf(probe: ProbeResult) {
  const videos = probe.streams.filter((s) => s.track === 'video');
  return videos.find((s) => s.default === true) ?? videos[0];
}

function mediaInfo(probe: ProbeResult): EngineMediaInfo {
  const info: EngineMediaInfo = { durationSec: probe.durationSec };
  const video = videoOf(probe);
  if (video !== undefined) {
    if (video.height !== undefined) info.height = video.height;
    if (video.width !== undefined) info.width = video.width;
    if (video.codec !== '') info.codec = video.codec;
    const hdr = video.hdr?.toLowerCase();
    if (hdr !== undefined && (HDR_FORMATS as readonly string[]).includes(hdr)) {
      info.hdr = hdr as EngineMediaInfo['hdr'];
    }
  }
  return info;
}

/**
 * Subtitle codecs server-go turns into WebVTT renditions (its `probeMedia`
 * keeps these and drops image subtitles), so a track's index here is its
 * `sub<k>.m3u8` rendition.
 */
const TEXT_SUBTITLE_CODECS: ReadonlySet<string> = new Set([
  'subrip',
  'srt',
  'ass',
  'ssa',
  'mov_text',
  'webvtt',
  'text',
  'jacosub',
  'realtext',
  'sami',
  'subviewer',
]);

/**
 * The tracks a server-go master offers for this probe, in rendition order:
 * every audio stream (`audio<k>.m3u8` when there are two or more) and every
 * text subtitle stream (`sub<k>.m3u8`), both in the probe's stream order, as
 * server-go numbers them.
 */
export function tracksOf(probe: ProbeResult): SessionTracks {
  const track = (s: ProbeStream, index: number): MediaTrack => {
    const out: MediaTrack = { index, default: s.default === true };
    if (s.lang !== undefined && s.lang !== '') out.lang = s.lang;
    if (s.codec !== '') out.codec = s.codec;
    if (s.track === 'audio' && s.channels !== undefined) out.channels = s.channels;
    return out;
  };
  return {
    audio: probe.streams.filter((s) => s.track === 'audio').map(track),
    subtitles: probe.streams
      .filter((s) => s.track === 'subtitle' && TEXT_SUBTITLE_CODECS.has(s.codec.toLowerCase()))
      .map(track),
  };
}

/** The probe as {@link SourceFacts}; `videoSize` is the file's size as the addon gave it. */
export function sourceFacts(probe: ProbeResult, videoSize?: number): SourceFacts {
  const facts: SourceFacts = { tracks: tracksOf(probe) };
  if (probe.formatName !== undefined) facts.formatName = probe.formatName;
  const video = videoOf(probe);
  if (video !== undefined) {
    facts.video = { codec: video.codec };
    if (video.height !== undefined) facts.video.height = video.height;
    if (video.profile !== undefined) facts.video.profile = video.profile;
    if (video.bitDepth !== undefined) facts.video.bitDepth = video.bitDepth;
    if (video.hdr !== undefined) facts.video.hdr = video.hdr.toLowerCase();
  }
  if (videoSize !== undefined && videoSize > 0 && probe.durationSec > 0) {
    facts.bitrate = Math.round((videoSize * 8) / probe.durationSec);
  }
  return facts;
}

/** Variant and default-audio rendition URIs from a server-go master playlist. */
export function warmPlaylists(master: string): string[] {
  const uris: string[] = [];
  for (const raw of master.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    if (
      line.startsWith('#EXT-X-MEDIA:') &&
      line.includes('TYPE=AUDIO') &&
      line.includes('DEFAULT=YES')
    ) {
      const uri = /URI="([^"]+)"/.exec(line)?.[1];
      if (uri !== undefined) uris.push(uri);
    } else if (!line.startsWith('#')) {
      uris.push(line);
    }
  }
  return [...new Set(uris)].filter((uri) => !uri.includes('/') && !uri.includes(':'));
}

/** The first `count` segment URIs of a media playlist. */
export function firstSegments(playlist: string, count: number): string[] {
  return playlist
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .filter((uri) => !uri.includes('/') && !uri.includes(':'))
    .slice(0, count);
}

/** The module's options from Multitap's config (okf:architecture/engine-retention, okf:architecture/configuration). */
export function engineModuleConfig(config: {
  engines: { sessionTtlMs: number | null; healthMaxBackoffMs: number };
  sessions: { sweepIntervalMs: number };
  prepare: { sessionTtlMs: number };
}): Pick<
  EngineModuleOptions,
  'sessionTtlSec' | 'preparedSessionTtlSec' | 'releaseRetryBaseMs' | 'releaseRetryMaxMs'
> {
  return {
    preparedSessionTtlSec: Math.ceil(config.prepare.sessionTtlMs / 1000),
    ...(config.engines.sessionTtlMs === null
      ? {}
      : { sessionTtlSec: Math.ceil(config.engines.sessionTtlMs / 1000) }),
    releaseRetryBaseMs: config.sessions.sweepIntervalMs,
    releaseRetryMaxMs: config.engines.healthMaxBackoffMs,
  };
}

export class ServerGoEngineModule implements EngineModule {
  readonly #o: EngineModuleOptions;
  readonly #warmSegments: number;
  readonly #statsRefreshMs: number;
  readonly #retryBaseMs: number;
  readonly #retryMaxMs: number;
  readonly #busyRetryMaxMs: number;
  readonly #sessions = new Map<string, SessionState>();
  /** Prepares in flight by identity, with the signal of the caller that started each. */
  readonly #inflight = new Map<
    string,
    { promise: Promise<PrepareResult>; signal: AbortSignal | undefined }
  >();
  readonly #background = new Set<Promise<unknown>>();
  readonly #sealer: LiveSealer;
  /** Live sessions read from their row (after a restart): handle key to the stored source. */
  readonly #liveSources = new Map<string, string>();
  /** When a live child's host was last found allowed, by host name. */
  readonly #liveHosts = new Map<string, number>();

  constructor(options: EngineModuleOptions) {
    this.#o = options;
    this.#sealer = new LiveSealer(options.liveSecret);
    this.#warmSegments = options.warmSegments ?? 3;
    this.#statsRefreshMs = options.statsRefreshMs ?? 5_000;
    this.#retryBaseMs = options.releaseRetryBaseMs ?? 60_000;
    this.#retryMaxMs = Math.max(this.#retryBaseMs, options.releaseRetryMaxMs ?? 5 * 60_000);
    this.#busyRetryMaxMs = Math.max(0, options.busyRetryMaxMs ?? 10_000);
  }

  /** Resolves when background work (warm-ups, stats refreshes) has finished. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.#background.size > 0) await Promise.allSettled([...this.#background]);
  }

  /** Aborts every warm-up (shutdown). */
  close(): void {
    for (const state of this.#sessions.values()) state.warm.abort();
  }

  prepare(request: PrepareRequest): Promise<PrepareResult> {
    const key = [
      request.engineId,
      request.sessionKey,
      request.mode,
      toStreamHash(request.stream),
      JSON.stringify(request.quality ?? null),
    ].join('\u0000');
    const existing = this.#inflight.get(key);
    // A run its caller aborted is never joined: it ends with the abort.
    if (existing !== undefined && existing.signal?.aborted !== true) {
      if (existing.signal === request.signal) return existing.promise;
      // Joined, but the run belongs to its first caller: when that caller
      // aborts it, this one (still waiting) starts its own.
      const again = () =>
        existing.signal?.aborted === true && request.signal?.aborted !== true
          ? this.prepare(request)
          : undefined;
      return existing.promise.then(
        (result) => again() ?? result,
        (err: unknown) => {
          const retry = again();
          if (retry === undefined) throw err;
          return retry;
        },
      );
    }
    const promise = this.#prepare(request);
    const entry = { promise, signal: request.signal };
    const forget = () => {
      if (this.#inflight.get(key) === entry) this.#inflight.delete(key);
    };
    this.#inflight.set(key, entry);
    // Aborted: forgotten at once, so a new caller doesn't join it while it winds down.
    request.signal?.addEventListener('abort', forget, { once: true });
    const done = () => {
      request.signal?.removeEventListener('abort', forget);
      forget();
    };
    void promise.then(done, done);
    return promise;
  }

  /**
   * Maps an engine call failure to a coarse reason; rethrows aborts and
   * programming errors. A request that got no answer (timed out, reset,
   * refused) is `engine-offline` only when a health check on demand
   * (okf:architecture/engine-transport-and-health) doesn't find the engine
   * answering; otherwise this source failed on a healthy engine
   * (`engine-error`, retryable), and auto-select moves on to the next.
   */
  async #engineFailure(
    engineId: string,
    err: unknown,
    signal: AbortSignal | undefined,
  ): Promise<Failure> {
    if (isAbort(err, signal)) throw err;
    if (err instanceof EngineTransportError) {
      const online = await this.#o.registry.requestCheck(engineId);
      return fail(online === true ? 'engine-error' : 'engine-offline', true);
    }
    if (err instanceof ServerGoError) return fail('engine-error', true);
    throw err;
  }

  async #prepare(request: PrepareRequest): Promise<PrepareResult> {
    const { db, registry, logger, clock, ids } = this.#o;
    const log = logger.child({ engineId: request.engineId, sessionKey: request.sessionKey });
    let phase: EngineStatus['phase'] | undefined;
    const report = (status: EngineStatus) => {
      phase = status.phase;
      try {
        request.onStatus?.(status);
      } catch (err) {
        log.warn({ err }, 'engine module: onStatus listener threw');
      }
    };
    let torrentRef: SessionState['torrent'] | undefined;
    const ctx: { client?: ServerGoClient; secret?: string } = {};
    // Logs why a source was judged unplayable, with non-secret engine detail only:
    // never URLs, headers, tokens or the proxy password.
    const failed = async (
      result: Failure & { detail?: EngineDetail },
      err?: unknown,
    ): Promise<Failure> => {
      const { detail: own, ...plain } = result;
      const detail: EngineDetail = { ...own, ...detailOf(err) };
      const fields: Record<string, unknown> = {
        reason: plain.reason,
        retryable: plain.retryable,
      };
      if (phase !== undefined) fields.phase = phase;
      if (detail.engineStatus !== undefined) fields.engineStatus = detail.engineStatus;
      if (detail.transportError !== undefined) fields.transportError = detail.transportError;
      if (detail.engineError !== undefined && detail.engineError !== '') {
        let text = detail.engineError;
        if (ctx.secret !== undefined && ctx.secret !== '') {
          text = text.split(ctx.secret).join('[redacted]');
        }
        fields.engineError = text;
      }
      // Not from an engine found offline: the stats request would only wait for its timeout.
      if (
        ctx.client !== undefined &&
        torrentRef !== undefined &&
        plain.reason !== 'engine-offline'
      ) {
        try {
          const stats = await ctx.client.torrentStats(torrentRef.infoHash, torrentRef.fileIdx);
          if (stats !== undefined) {
            fields.torrentPeers = stats.peers;
            fields.torrentDownloadSpeed = stats.downloadSpeed;
          }
        } catch {
          // Best effort: the engine may be what failed.
        }
      }
      log.info(fields, 'stream unplayable');
      report({ phase: 'failed' });
      return plain;
    };

    const entry = await registry.get(request.engineId);
    if (entry === undefined) return failed(fail('engine-offline', false));
    // Marked offline: checked again on demand (at most once per re-check gap),
    // so an engine that came back plays now rather than after its backoff.
    if (
      registry.isOnline(request.engineId) === false &&
      (await registry.requestCheck(request.engineId)) !== true
    ) {
      return failed(fail('engine-offline', true));
    }
    const { engine, client } = entry;
    ctx.client = client;
    const full = request.mode === 'full';
    if (full) {
      // Nothing is prepared by Multitap itself: without engine-side preparation
      // a `full` session can't be made (okf:architecture/engine-prepare-ahead).
      let supported: boolean;
      try {
        supported = await client.supportsPrepare();
      } catch (err) {
        return failed(await this.#engineFailure(request.engineId, err, request.signal), err);
      }
      if (!supported) return failed(fail('prepare-unsupported', false));
    }
    const password = entry.proxyPassword?.reveal();
    if (password !== undefined) ctx.secret = password;
    const plan = planStream(request.stream);
    if (plan.kind === 'unplayable') return failed(fail(plan.reason, false));
    // The proxy password goes only on the `/proxy/stream` URL Multitap builds
    // for a `proxy` plan, and only to a target the private-host guard allows;
    // an addon's own URL never points the engine at itself
    // (okf:core-review/sec-input-engine-proxy-password).
    if (plan.kind === 'url' && pointsAtEngine(plan.url, engine.address)) {
      log.warn('stream refused: its url points at loopback or at the engine');
      return failed(fail('unsupported', false));
    }
    if (plan.kind === 'proxy') {
      let allowed: boolean | undefined;
      try {
        allowed = await (this.#o.privateHosts ?? defaultPrivateHostGuard).allowsUrl(
          new URL(plan.url),
        );
      } catch {
        allowed = false;
      }
      if (allowed === false) {
        log.warn(
          'stream refused: its proxyHeaders target is a private host not in MULTITAP_ADDON_PRIVATE_ALLOW',
        );
        return failed(fail('unsupported', false));
      }
    }
    // What the engine is sent: the mediaURL, plus the proxy password on a `proxy` plan's.
    const outbound = (url: string) => (plan.kind === 'proxy' ? withPassword(entry, url) : url);

    // Quality is applied, and part of the engine session's identity, only where the engine can apply it.
    const requested = normalizeQuality(request.quality);
    const applied = engine.capabilities.sessionOverrides ? requested : undefined;
    if (requested !== undefined && applied === undefined) {
      log.warn('engine has no sessionOverrides; requested quality not applied');
    }
    const hash = toStreamHash(request.stream);
    const qKey = toQualityKey(applied);

    const row = await db
      .selectFrom('engine_sessions')
      .select(['sid'])
      .where('engine_id', '=', request.engineId)
      .where('session_key', '=', request.sessionKey)
      .where('stream_hash', '=', hash)
      .where('quality_key', '=', qKey)
      .executeTakeFirst();
    const sid = row?.sid ?? ids.engineSession();

    // Step 2: mediaURL.
    let mediaURL: string;
    let torrent: SessionState['torrent'];
    if (plan.kind === 'torrent') {
      report({ phase: 'metadata' });
      if (plan.fileIdx !== undefined) {
        torrentRef = { infoHash: plan.infoHash, fileIdx: plan.fileIdx };
      }
      const resolved = await this.#resolveTorrent(request.engineId, client, plan, request.signal);
      if (!resolved.ok) return failed(resolved);
      torrent = { infoHash: plan.infoHash, fileIdx: resolved.fileIdx };
      torrentRef = torrent;
      // The create's trackers ride along in mediaURL (`tr`, as stremio-core does): the
      // engine reopens the torrent from mediaURL alone after a restart or an idle drop.
      mediaURL = client.torrentMediaURL(plan.infoHash, resolved.fileIdx, trackersOf(plan.sources));
    } else if (plan.kind === 'url') {
      mediaURL = plan.url;
    } else if (plan.kind === 'proxy') {
      mediaURL = client.proxyStreamMediaURL({
        url: plan.url,
        requestHeaders: plan.requestHeaders,
        responseHeaders: plan.responseHeaders,
      });
    } else {
      mediaURL = client.youtubeMediaURL(plan.ytId);
    }

    // Step 3: probe.
    report({ phase: 'probing' });
    let probe: ProbeResult | undefined;
    let probeError: ServerGoError | undefined;
    try {
      probe = await client.probe(outbound(mediaURL), request.signal);
    } catch (err) {
      if (!(err instanceof ServerGoError)) {
        return failed(await this.#engineFailure(request.engineId, err, request.signal), err);
      }
      probeError = err;
    }
    if (probe === undefined && plan.kind === 'proxy') {
      // `/proxy/stream` passes a playlist's bytes on as they are, so the engine
      // can't resolve its relative children. Its HLS proxy rewrites them: a
      // playlist with `proxyHeaders` is read, and then transcoded, through that.
      const viaHls = client.proxyHlsMediaURL({
        url: plan.url,
        requestHeaders: plan.requestHeaders,
        responseHeaders: plan.responseHeaders,
      });
      try {
        probe = await client.probe(outbound(viaHls), request.signal);
        mediaURL = viaHls;
      } catch (err) {
        if (!(err instanceof ServerGoError)) {
          return failed(await this.#engineFailure(request.engineId, err, request.signal), err);
        }
      }
    }
    const linear = plan.kind === 'url' || plan.kind === 'proxy' ? plan : undefined;

    /**
     * Makes the session a live one, played through the engine's HLS proxy and
     * never transcoded or prepared (okf:architecture/media-gateway). `probed`
     * is the probe that found it live. Without one (the engine's probe can't
     * read every playlist its proxy can, an AES-128 one for instance) the
     * playlist itself has to show it is live, and undefined means it didn't.
     */
    const goLive = async (
      from: Extract<StreamPlan, { kind: 'url' | 'proxy' }>,
      probed: ProbeResult | undefined,
    ): Promise<PrepareResult | undefined> => {
      const source = client.proxyHlsMediaURL({
        url: from.url,
        ...(from.kind === 'proxy'
          ? { requestHeaders: from.requestHeaders, responseHeaders: from.responseHeaders }
          : {}),
      });
      // The engine fetches it with its proxy password: the same check a `proxy` plan gets.
      if (from.kind === 'url' && !(await this.#liveAllowed(entry, from.url))) {
        log.warn(
          'live stream refused: its url is a private host not in MULTITAP_ADDON_PRIVATE_ALLOW',
        );
        return failed(fail('unsupported', false));
      }
      let first: Response;
      try {
        first = await client.liveFetch({
          endpoint: LIVE_MANIFEST_PATH,
          dest: from.url,
          source,
          apiPassword: password,
          signal: request.signal,
        });
      } catch (err) {
        return failed(await this.#engineFailure(request.engineId, err, request.signal), err);
      }
      if (first.status !== 200) {
        const body = await first.text().catch(() => '');
        if (probed === undefined) return undefined;
        if (first.status === 404 && isRouteNotFound(body)) {
          log.info('engine has no HLS proxy; a live source cannot be played on it');
          return failed(fail('live', false));
        }
        return failed({
          ...fail('probe-failed', false),
          detail: { engineStatus: first.status },
        });
      }
      const playlist = await readPlaylist(first);
      const usable =
        playlist !== undefined &&
        rewriteLivePlaylist(playlist, (t) => this.#sealer.seal(sid, t)) !== undefined;
      if (!usable) {
        if (probed === undefined) return undefined;
        log.warn("the engine's HLS proxy did not answer with a playlist Multitap can pass on");
        return failed(fail('probe-failed', false));
      }
      // No probe said it is live: the playlist has to (a recording isn't played this way).
      if (
        probed === undefined &&
        !(await this.#unended(entry, source, playlist, password, request.signal))
      ) {
        return undefined;
      }
      const at = clock();
      if (row === undefined) {
        await db
          .insertInto('engine_sessions')
          .values({
            sid,
            engine_id: request.engineId,
            session_key: request.sessionKey,
            stream_hash: hash,
            quality_key: qKey,
            applied_quality_json: null,
            media_url: source,
            created_at: at,
            last_used: at,
            live: 1,
          })
          .execute();
      } else {
        await db
          .updateTable('engine_sessions')
          .set({
            media_url: source,
            applied_quality_json: null,
            last_used: at,
            prepared: 0,
            live: 1,
            release_pending_since: null,
            release_attempts: 0,
            release_next_at: null,
          })
          .where('engine_id', '=', request.engineId)
          .where('sid', '=', sid)
          .execute();
      }
      const liveStatus: EngineStatus =
        probed === undefined ? { phase: 'ready' } : { phase: 'ready', info: mediaInfo(probed) };
      this.#sessions.get(handleKey(request.engineId, sid))?.warm.abort();
      this.#sessions.set(handleKey(request.engineId, sid), {
        engineId: request.engineId,
        sid,
        mediaURL: source,
        applied: undefined,
        prepared: false,
        live: true,
        status: liveStatus,
        statsAt: 0,
        statsRefreshing: false,
        warm: new AbortController(),
      });
      report(liveStatus);
      log.debug({ sid, probed: probed !== undefined }, 'live session created');
      return {
        ok: true,
        handle: { engineId: request.engineId, sid },
        status: liveStatus,
        live: true,
      };
    };

    if (probe === undefined) {
      // Only what may be a playlist: by its name, or behind `proxyHeaders`, where the name says little.
      const maybePlaylist = linear !== undefined && (linear.hls || linear.kind === 'proxy');
      if (linear !== undefined && maybePlaylist && request.allowLive === true && !full) {
        const live = await goLive(linear, undefined);
        if (live !== undefined) return live;
      }
      if (plan.kind === 'proxy') {
        log.warn(
          { proxyPasswordSet: entry.proxyPassword !== undefined },
          "probe of a proxyHeaders source failed; if the engine sets a proxy password, check the engine's proxyPassword",
        );
      }
      // A torrent may just lack peers yet; the engine's negative-probe window is short.
      return failed(fail('probe-failed', plan.kind === 'torrent'), probeError);
    }
    if (!(probe.durationSec > 0)) {
      const isHlsFormat = probe.formatName?.split(',').includes('hls') === true;
      if (linear?.hls === true || isHlsFormat) {
        if (request.allowLive !== true || full || linear === undefined) {
          return failed(fail('live', false));
        }
        return (await goLive(linear, probe)) ?? failed(fail('probe-failed', false));
      }
      return failed(fail('probe-failed', plan.kind === 'torrent'));
    }
    if (request.minDurationSec !== undefined && probe.durationSec < request.minDurationSec) {
      log.info(
        { durationSec: probe.durationSec, minDurationSec: request.minDurationSec },
        'source is too short for its item: probably a status video of its addon',
      );
      return failed(fail('too-short', false));
    }
    // Typed as always there, but a stream that skipped the addon schema may lack it.
    const hints = request.stream.behaviorHints as
      PrepareRequest['stream']['behaviorHints'] | undefined;
    request.onSource?.(sourceFacts(probe, hints?.videoSize));
    const info = mediaInfo(probe);
    if (full) {
      if (info.height !== undefined && info.height > engine.capabilities.preparedMaxHeight) {
        log.info({ height: info.height }, "source is taller than the engine's preparedMaxHeight");
        return failed(fail('unsupported', false));
      }
    } else if (info.height !== undefined && info.height > engine.capabilities.liveMaxHeight) {
      return failed(fail('needs-prepare', false));
    }

    // Step 4: create the session.
    const overrides = this.#overrides(engine, applied, full);
    let master: string;
    try {
      const res = await client.master({
        sid,
        mediaURL: outbound(mediaURL),
        overrides,
        signal: request.signal,
      });
      if (res.status !== 200) {
        const engineError = await readEngineDetail(res);
        log.warn({ status: res.status }, 'engine refused the master request');
        // 400: an override out of the engine's range (the caller caps them, so this is a bug or a mismatch).
        return await failed({
          ...fail('engine-error', res.status >= 500),
          detail: { engineStatus: res.status, engineError },
        });
      }
      master = await res.text();
    } catch (err) {
      if (
        isAbort(err, request.signal) ||
        (err instanceof EngineTransportError && err.code === 'timeout')
      ) {
        // Aborted or timed out mid-create: the engine may have made the session
        // anyway. Best effort; a row of an earlier prepare stays pending if the
        // delete fails.
        this.#track(this.release({ engineId: request.engineId, sid }).catch(() => undefined));
      }
      return failed(await this.#engineFailure(request.engineId, err, request.signal), err);
    }

    const now = clock();
    const appliedJson = applied === undefined ? null : JSON.stringify(applied);
    if (row === undefined) {
      await db
        .insertInto('engine_sessions')
        .values({
          sid,
          engine_id: request.engineId,
          session_key: request.sessionKey,
          stream_hash: hash,
          quality_key: qKey,
          applied_quality_json: appliedJson,
          media_url: mediaURL,
          created_at: now,
          last_used: now,
          prepared: full ? 1 : 0,
        })
        .execute();
    } else {
      await db
        .updateTable('engine_sessions')
        .set({
          media_url: mediaURL,
          applied_quality_json: appliedJson,
          last_used: now,
          prepared: full ? 1 : 0,
          live: 0,
          // Wanted again: a release still pending for it is cancelled.
          release_pending_since: null,
          release_attempts: 0,
          release_next_at: null,
        })
        .where('engine_id', '=', request.engineId)
        .where('sid', '=', sid)
        .execute();
    }

    const status: EngineStatus = { phase: 'ready', info };
    const previous = this.#sessions.get(handleKey(request.engineId, sid));
    previous?.warm.abort();
    const state: SessionState = {
      engineId: request.engineId,
      sid,
      mediaURL,
      applied,
      prepared: full,
      live: false,
      status,
      statsAt: 0,
      statsRefreshing: false,
      warm: new AbortController(),
    };
    if (torrent !== undefined) state.torrent = torrent;
    this.#sessions.set(handleKey(request.engineId, sid), state);
    report(status);
    log.debug({ sid, mediaURL, applied }, 'engine session created');

    // Step 5: warm the start in the background. Not for a session to prepare:
    // its job transcodes from the start, at low priority.
    if (!full && this.#warmSegments > 0) this.#track(this.#warm(client, state, master));

    const handle: EngineHandle =
      applied === undefined
        ? { engineId: request.engineId, sid }
        : { engineId: request.engineId, sid, quality: applied };
    return { ok: true, handle, status, tracks: tracksOf(probe) };
  }

  async #resolveTorrent(
    engineId: string,
    client: ServerGoClient,
    plan: Extract<StreamPlan, { kind: 'torrent' }>,
    signal: AbortSignal | undefined,
  ): Promise<{ ok: true; fileIdx: number } | (Failure & { detail?: EngineDetail })> {
    if (signal?.aborted === true) throw signal.reason;
    const create = () =>
      client.createTorrent(plan.infoHash, {
        ...(signal === undefined ? {} : { signal }),
        sources: plan.sources,
        ...(plan.fileIdx === undefined
          ? { guessFileIdx: true, fileMustInclude: plan.fileMustInclude }
          : {}),
      });
    try {
      let stats: Awaited<ReturnType<typeof create>>;
      try {
        stats = await create();
      } catch (err) {
        // 503: the engine is at its active-torrent cap (STREMIO_MAX_ENGINES) and
        // had no idle torrent to evict. One may go idle soon: wait its
        // Retry-After once, then report engine-busy.
        if (!(err instanceof ServerGoError && err.status === 503)) throw err;
        const waitMs = Math.min((err.retryAfterSec ?? 5) * 1000, this.#busyRetryMaxMs);
        this.#o.logger.info(
          { engineId: client.engineId, waitMs },
          'engine at its torrent cap; retrying the create once',
        );
        await sleep(waitMs, signal);
        try {
          stats = await create();
        } catch (again) {
          if (again instanceof ServerGoError && again.status === 503) {
            return { ...fail('engine-busy', true), detail: detailOf(again) };
          }
          throw again;
        }
      }
      const fileIdx = plan.fileIdx ?? stats.guessedFileIdx;
      if (fileIdx === undefined) return fail('torrent-failed', false);
      if (stats.files.length > 0 && fileIdx >= stats.files.length) {
        return fail('torrent-failed', false);
      }
      return { ok: true, fileIdx };
    } catch (err) {
      // 504: no metadata within STREMIO_CREATE_METADATA_TIMEOUT (no peers yet).
      if (err instanceof ServerGoError && err.status === 504) {
        return { ...fail('torrent-failed', true), detail: detailOf(err) };
      }
      return { ...(await this.#engineFailure(engineId, err, signal)), detail: detailOf(err) };
    }
  }

  #overrides(engine: EngineDescriptor, applied: SessionQuality | undefined, prepared: boolean) {
    if (!engine.capabilities.sessionOverrides) return undefined;
    const overrides: { maxHeight?: number; bitrate?: number; ttlSec?: number } = {};
    if (applied?.maxHeight !== undefined) overrides.maxHeight = applied.maxHeight;
    if (applied?.bitrate !== undefined) overrides.bitrate = applied.bitrate;
    const ttlSec = prepared
      ? (this.#o.preparedSessionTtlSec ?? this.#o.sessionTtlSec)
      : this.#o.sessionTtlSec;
    if (ttlSec !== undefined) overrides.ttlSec = ttlSec;
    return Object.keys(overrides).length === 0 ? undefined : overrides;
  }

  async #warm(client: ServerGoClient, state: SessionState, master: string): Promise<void> {
    const signal = state.warm.signal;
    const log = this.#o.logger.child({ engineId: state.engineId, sid: state.sid });
    const fetchText = async (file: string) => {
      const res = await client.file(state.sid, file, signal);
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        throw new ServerGoError('warm', `engine answered ${String(res.status)}`, res.status);
      }
      return res.text();
    };
    const drain = async (file: string) => {
      const res = await client.file(state.sid, file, signal);
      // Read to the end, chunk by chunk and kept nowhere: the engine caches a
      // segment only once its transcode completes.
      await drainBody(res);
    };
    await Promise.all(
      warmPlaylists(master).map(async (playlist) => {
        try {
          const text = await fetchText(playlist);
          for (const segment of firstSegments(text, this.#warmSegments)) {
            if (signal.aborted) return;
            await drain(segment);
          }
        } catch (err) {
          if (!signal.aborted) log.debug({ err, playlist }, 'warm-up failed');
        }
      }),
    );
  }

  status(handle: EngineHandle): EngineStatus {
    const state = this.#sessions.get(handleKey(handle.engineId, handle.sid));
    // A handle exists only after a successful prepare; after a Multitap restart nothing is cached.
    if (state === undefined) return { phase: 'ready' };
    if (
      state.torrent !== undefined &&
      !state.statsRefreshing &&
      this.#o.clock() - state.statsAt >= this.#statsRefreshMs
    ) {
      state.statsRefreshing = true;
      this.#track(this.#refreshStats(state));
    }
    return state.status;
  }

  /** Fetches torrent stats now and returns the updated status (status() does it in the background). */
  async refreshStatus(handle: EngineHandle): Promise<EngineStatus> {
    const state = this.#sessions.get(handleKey(handle.engineId, handle.sid));
    if (state === undefined) return { phase: 'ready' };
    if (state.torrent !== undefined) await this.#refreshStats(state);
    return state.status;
  }

  async #refreshStats(state: SessionState): Promise<void> {
    const torrent = state.torrent;
    if (torrent === undefined) return;
    try {
      const entry = await this.#o.registry.get(state.engineId);
      if (entry === undefined) return;
      const stats = await entry.client.torrentStats(torrent.infoHash, torrent.fileIdx);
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

  /**
   * Deletes the engine session and its row. When the engine doesn't confirm
   * (unreachable, or an unexpected status), the row is kept as a pending
   * release for {@link retryReleases} and the error is rethrown. On an engine
   * the health check sees offline, nothing is sent: the release is pending at
   * once (and rejects).
   */
  async release(handle: EngineHandle): Promise<void> {
    const key = handleKey(handle.engineId, handle.sid);
    const live = this.#sessions.get(key)?.live === true || (await this.#isLiveRow(handle));
    this.#sessions.get(key)?.warm.abort();
    this.#sessions.delete(key);
    this.#liveSources.delete(key);
    if (live) {
      // The engine holds nothing for a live session: there is only the row.
      await this.#forgetRow(handle);
      return;
    }
    if (this.#o.registry.isOnline(handle.engineId) === false) {
      await this.#markReleasePending(handle);
      throw new EngineTransportError(
        handle.engineId,
        'network',
        'engine offline; the release stays pending',
      );
    }
    try {
      await this.#deleteOnEngine(handle);
    } catch (err) {
      await this.#markReleasePending(handle);
      throw err;
    }
    await this.#forgetRow(handle);
  }

  /**
   * Retries the pending releases that are due (okf:architecture/engine-retention), skipping engines the
   * health check sees offline. A `204` or a `404` (already gone, e.g. after an
   * engine restart without persistence) ends one, and so do an engine without
   * `DELETE` and a removed engine. Returns how many ended and how many are
   * still pending.
   */
  async retryReleases(): Promise<{ released: number; pending: number }> {
    const { db, registry, logger, clock } = this.#o;
    // Another kind's sessions are its module's; those of a removed engine end here.
    const otherKinds = db.selectFrom('engines').select('id').where('kind', '!=', 'rivulet');
    const due = await db
      .selectFrom('engine_sessions')
      .select(['engine_id', 'sid'])
      .where('release_pending_since', 'is not', null)
      .where('engine_id', 'not in', otherKinds)
      .where('release_next_at', '<=', clock())
      .orderBy('release_next_at')
      .execute();
    let released = 0;
    for (const row of due) {
      if (registry.isOnline(row.engine_id) === false) continue;
      const handle: EngineHandle = { engineId: row.engine_id, sid: row.sid };
      try {
        await this.#deleteOnEngine(handle);
      } catch (err) {
        const attempts = await this.#markReleasePending(handle);
        logger.debug(
          { err, engineId: row.engine_id, sid: row.sid, attempts },
          'engine release retry failed',
        );
        continue;
      }
      await this.#forgetRow(handle);
      released += 1;
      logger.info({ engineId: row.engine_id, sid: row.sid }, 'engine session released on retry');
    }
    const { pending } = await db
      .selectFrom('engine_sessions')
      .select((eb) => eb.fn.countAll<number>().as('pending'))
      .where('release_pending_since', 'is not', null)
      .where('engine_id', 'not in', otherKinds)
      .executeTakeFirstOrThrow();
    return { released, pending };
  }

  /** `DELETE /hlsv2/{sid}`; resolves once the engine has no such session (or can't delete). */
  async #deleteOnEngine(handle: EngineHandle): Promise<void> {
    const { registry, logger } = this.#o;
    const entry = await registry.get(handle.engineId);
    // A removed engine: nothing to delete on.
    if (entry === undefined) return;
    // Rejects when the engine can't be reached or answers unexpectedly.
    const result = await entry.client.deleteSession(handle.sid);
    if (result === 'unsupported') {
      logger.info(
        { engineId: handle.engineId },
        'engine has no DELETE /hlsv2/{id}; its idle TTL ends the session (no-op release)',
      );
    } else {
      logger.debug(
        { engineId: handle.engineId, sid: handle.sid, result },
        'engine session released',
      );
    }
  }

  /** Records a failed release attempt and schedules the next; returns the attempts so far. */
  async #markReleasePending(handle: EngineHandle): Promise<number> {
    const { db, clock } = this.#o;
    const now = clock();
    const row = await db
      .selectFrom('engine_sessions')
      .select('release_attempts')
      .where('engine_id', '=', handle.engineId)
      .where('sid', '=', handle.sid)
      .executeTakeFirst();
    if (row === undefined) return 0;
    const attempts = row.release_attempts + 1;
    const wait = Math.min(this.#retryBaseMs * 2 ** Math.min(attempts - 1, 30), this.#retryMaxMs);
    await db
      .updateTable('engine_sessions')
      .set({
        release_pending_since: sql<number>`coalesce(release_pending_since, ${now})`,
        release_attempts: attempts,
        release_next_at: now + wait,
      })
      .where('engine_id', '=', handle.engineId)
      .where('sid', '=', handle.sid)
      .execute();
    return attempts;
  }

  async #forgetRow(handle: EngineHandle): Promise<void> {
    await this.#o.db
      .deleteFrom('engine_sessions')
      .where('engine_id', '=', handle.engineId)
      .where('sid', '=', handle.sid)
      .execute();
  }

  /**
   * Whether a playlist the engine's HLS proxy answered is a live one: its media
   * playlist (the first variant's, for a master) lists segments and has no
   * `#EXT-X-ENDLIST`.
   */
  async #unended(
    entry: EngineEntry,
    source: string,
    playlist: string,
    password: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    let text = playlist;
    const lines = text.split('\n').map((line) => line.trim());
    const variant = lines.findIndex((line) => line.startsWith('#EXT-X-STREAM-INF'));
    if (variant !== -1) {
      const uri = lines.slice(variant + 1).find((line) => line !== '' && !line.startsWith('#'));
      const target = uri === undefined ? undefined : parseEngineProxyUrl(uri);
      if (target?.ext !== 'm3u8' || !(await this.#liveAllowed(entry, target.dest))) return false;
      let res: Response;
      try {
        res = await entry.client.liveFetch({
          endpoint: LIVE_MANIFEST_PATH,
          dest: target.dest,
          source,
          apiPassword: password,
          signal,
        });
      } catch (err) {
        if (isAbort(err, signal)) throw err;
        return false;
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        return false;
      }
      const child = await readPlaylist(res);
      if (child === undefined) return false;
      text = child;
    }
    return text.includes('#EXTINF') && !text.includes('#EXT-X-ENDLIST');
  }

  async #isLiveRow(handle: EngineHandle): Promise<boolean> {
    const row = await this.#o.db
      .selectFrom('engine_sessions')
      .select('live')
      .where('engine_id', '=', handle.engineId)
      .where('sid', '=', handle.sid)
      .executeTakeFirst();
    return row !== undefined && row.live !== 0;
  }

  /**
   * Whether the engine may be sent to `url` for a live session: not a private
   * host outside `MULTITAP_ADDON_PRIVATE_ALLOW`, and not the engine itself
   * (okf:architecture/addon-private-host-guard). A host found allowed isn't resolved
   * again for {@link LIVE_HOST_CHECK_MS}.
   */
  async #liveAllowed(entry: EngineEntry, url: string): Promise<boolean> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (pointsAtEngine(url, entry.engine.address)) return false;
    const now = this.#o.clock();
    const host = parsed.hostname.toLowerCase();
    const checked = this.#liveHosts.get(host);
    if (checked !== undefined && now - checked < LIVE_HOST_CHECK_MS) return true;
    let allowed: boolean | undefined;
    try {
      allowed = await (this.#o.privateHosts ?? defaultPrivateHostGuard).allowsUrl(parsed);
    } catch {
      allowed = false;
    }
    if (allowed === false) return false;
    if (this.#liveHosts.size >= LIVE_HOST_CHECKS_MAX) this.#liveHosts.clear();
    this.#liveHosts.set(host, now);
    return true;
  }

  /**
   * A file of a live session (okf:architecture/media-gateway): the engine's HLS proxy for
   * the top playlist (`master.m3u8`) or for the upstream URL sealed in a
   * `live/…` name. Playlists come back with their children renamed to such
   * names; other files are the engine's response as it is.
   */
  async #fetchLive(
    entry: EngineEntry,
    handle: EngineHandle,
    source: string,
    file: string,
    signal: AbortSignal | undefined,
    range: string | undefined,
  ): Promise<Response> {
    const log = this.#o.logger.child({ engineId: handle.engineId, sid: handle.sid });
    let target: LiveTarget | undefined;
    if (file === 'master.m3u8') {
      target = parseEngineProxyUrl(source);
    } else {
      target = this.#sealer.open(handle.sid, file);
      if (target !== undefined && !(await this.#liveAllowed(entry, target.dest))) {
        log.warn('live file refused: it points at a private host or at the engine');
        return emptyResponse(404);
      }
    }
    if (target === undefined) return emptyResponse(404);
    const playlist = target.ext === 'm3u8';
    const res = await entry.client.liveFetch({
      endpoint: liveEndpoint(target.ext),
      dest: target.dest,
      source,
      apiPassword: entry.proxyPassword?.reveal(),
      range: playlist ? undefined : range,
      signal,
    });
    if (!playlist) return res;
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      return emptyResponse(res.status === 404 ? 404 : 502);
    }
    const text = await readPlaylist(res);
    // Children of the top playlist are named from `/media/{token}/`, the others from `…/live/`.
    const prefix = file === 'master.m3u8' ? LIVE_PREFIX : '';
    const rewritten =
      text === undefined
        ? undefined
        : rewriteLivePlaylist(text, (t) => prefix + this.#sealer.seal(handle.sid, t));
    if (rewritten === undefined) {
      log.warn(
        'live playlist refused: too large, not a playlist, or with a url the engine did not proxy',
      );
      return emptyResponse(502);
    }
    return new Response(rewritten, {
      status: 200,
      headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
    });
  }

  async fetchMedia(
    handle: EngineHandle,
    file: string,
    signal?: AbortSignal,
    options?: { range?: string | undefined },
  ): Promise<Response> {
    const { db, registry, clock, logger } = this.#o;
    const entry = await registry.get(handle.engineId);
    if (entry === undefined) throw new EngineSessionNotFoundError(handle);
    const liveFile = file.startsWith(LIVE_PREFIX);
    if (file !== 'master.m3u8' && !liveFile) return entry.client.file(handle.sid, file, signal);

    const key = handleKey(handle.engineId, handle.sid);
    const state = this.#sessions.get(key);
    let mediaURL = state?.mediaURL;
    let applied = state?.applied;
    let prepared = state?.prepared ?? false;
    let live = state?.live ?? false;
    const stored = state === undefined ? this.#liveSources.get(key) : undefined;
    if (stored !== undefined) {
      mediaURL = stored;
      live = true;
    }
    if (mediaURL === undefined) {
      const row = await db
        .selectFrom('engine_sessions')
        .select(['media_url', 'applied_quality_json', 'prepared', 'live'])
        .where('engine_id', '=', handle.engineId)
        .where('sid', '=', handle.sid)
        .executeTakeFirst();
      if (row === undefined) throw new EngineSessionNotFoundError(handle);
      mediaURL = row.media_url;
      prepared = row.prepared !== 0;
      live = row.live !== 0;
      if (live) this.#liveSources.set(key, mediaURL);
      applied =
        row.applied_quality_json === null
          ? undefined
          : (JSON.parse(row.applied_quality_json) as SessionQuality);
    }
    if (live) return this.#fetchLive(entry, handle, mediaURL, file, signal, options?.range);
    // A `live/…` name on a session that isn't live.
    if (liveFile) return emptyResponse(404);
    // Self-heal (okf:architecture/engine-session-lifecycle): the master request always carries mediaURL and the
    // session's overrides, so an evicted or forgotten session comes back alike.
    const res = await entry.client.master({
      sid: handle.sid,
      mediaURL: withPassword(entry, mediaURL),
      overrides: this.#overrides(entry.engine, applied, prepared),
      signal,
    });
    void db
      .updateTable('engine_sessions')
      .set({ last_used: clock() })
      .where('engine_id', '=', handle.engineId)
      .where('sid', '=', handle.sid)
      .execute()
      .catch((err: unknown) => {
        logger.warn({ err }, 'engine session: storing last_used failed');
      });
    return res;
  }

  async startPrepare(handle: EngineHandle, audio: PrepareAudio): Promise<EnginePrepareResult> {
    const entry = await this.#o.registry.get(handle.engineId);
    if (entry === undefined) return { kind: 'lost' };
    if (!(await entry.client.supportsPrepare())) return { kind: 'unsupported' };
    let result = await entry.client.prepareStart(handle.sid, audio);
    if (result.kind === 'not-found') {
      // Evicted, or lost in an engine restart: made again as a master request
      // does (self-heal), then started.
      let res: Response;
      try {
        res = await this.fetchMedia(handle, 'master.m3u8');
      } catch (err) {
        if (err instanceof EngineSessionNotFoundError) return { kind: 'lost' };
        throw err;
      }
      if (res.status !== 200) {
        const detail = await readEngineDetail(res);
        const err = new ServerGoError(
          'master',
          `engine answered ${String(res.status)}`,
          res.status,
        );
        if (detail !== '') err.detail = detail;
        throw err;
      }
      await res.body?.cancel().catch(() => undefined);
      result = await entry.client.prepareStart(handle.sid, audio);
    }
    return result.kind === 'not-found' ? { kind: 'lost' } : result;
  }

  async prepareStatus(handle: EngineHandle): Promise<EnginePrepareResult> {
    const entry = await this.#o.registry.get(handle.engineId);
    if (entry === undefined) return { kind: 'lost' };
    if (!(await entry.client.supportsPrepare())) return { kind: 'unsupported' };
    const result = await entry.client.prepareStatus(handle.sid);
    return result.kind === 'not-found' ? { kind: 'lost' } : result;
  }

  async openSubHash(handle: EngineHandle, signal?: AbortSignal): Promise<OpenSubHash | undefined> {
    const { db, registry } = this.#o;
    const entry = await registry.get(handle.engineId);
    if (entry === undefined) return undefined;
    // A live source has no file to hash.
    const known = this.#sessions.get(handleKey(handle.engineId, handle.sid));
    if (known?.live === true || (known === undefined && (await this.#isLiveRow(handle)))) {
      return undefined;
    }
    let mediaURL = this.#sessions.get(handleKey(handle.engineId, handle.sid))?.mediaURL;
    mediaURL ??= (
      await db
        .selectFrom('engine_sessions')
        .select('media_url')
        .where('engine_id', '=', handle.engineId)
        .where('sid', '=', handle.sid)
        .executeTakeFirst()
    )?.media_url;
    if (mediaURL === undefined) return undefined;
    return entry.client.openSubHash(withPassword(entry, mediaURL), signal);
  }

  #track(promise: Promise<unknown>): void {
    this.#background.add(promise);
    promise
      .finally(() => this.#background.delete(promise))
      .catch((err: unknown) => {
        this.#o.logger.error({ err }, 'engine module background task failed');
      });
  }
}
