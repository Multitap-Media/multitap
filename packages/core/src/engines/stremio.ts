/**
 * The client for Stremio's own server, or a wrapper with its API
 * (okf:architecture/remux-engine). Torrents, statistics and subtitle hashes
 * have the API Rivulet Engine took over, so those calls are
 * {@link createServerGoClient}'s. Errors never carry a URL: `mediaURL`s are
 * secrets (okf:architecture/secrets-policy).
 */
import { z } from 'zod';
import type { RemuxVideoCodec, StremioProbe } from './remux.ts';
import { createServerGoClient, safeEngineText, type ServerGoClientOptions } from './server-go.ts';
import { ServerGoError, type ServerGoClient } from './server-go-types.ts';

/** The first version that copies open-GOP HEVC without holes (okf:discovery/stremio-server-remux-trial). */
export const STREMIO_MIN_VERSION = '4.25.0';

/** Whether a server version is {@link STREMIO_MIN_VERSION} or later. */
export function isRemuxVersion(version: string | undefined): boolean {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
  if (parts === null) return false;
  const least = STREMIO_MIN_VERSION.split('.').map(Number);
  for (const [i, min] of least.entries()) {
    const part = Number(parts[i + 1]);
    if (part !== min) return part > min;
  }
  return true;
}

export interface StremioSettings {
  /** Absent when the server doesn't say. */
  version?: string;
  /** Sessions it keeps at once; one more ends the least recent, without an error. */
  transcodeConcurrency: number;
  /** Tracks of one kind a session works on at once; asking for one more cancels the least recent. */
  transcodeTrackConcurrency: number;
}

/** What selects a session's output. The server needs it on every request: it forgets idle sessions. */
export interface StremioSource {
  /** Secret. */
  mediaURL: string;
  videoCodecs: readonly RemuxVideoCodec[];
  maxAudioChannels: number;
}

export interface StremioClient extends Pick<
  ServerGoClient,
  'engineId' | 'selfBase' | 'createTorrent' | 'torrentStats' | 'openSubHash'
> {
  settings(signal?: AbortSignal): Promise<StremioSettings>;
  /** `GET /hlsv2/probe?samples=1`: the tracks, and where the video's keyframes are. */
  probe(mediaURL: string, signal?: AbortSignal): Promise<StremioProbe>;
  /** `GET /hlsv2/{sid}/{file}` with the source: creates the session if there is none. Raw response. */
  file(
    sid: string,
    file: string,
    source: StremioSource,
    options?: { signal?: AbortSignal | undefined; creating?: boolean },
  ): Promise<Response>;
  /** `GET /hlsv2/{sid}/destroy`. Any answer means it's gone: an unknown session is a `500`. */
  destroy(sid: string): Promise<void>;
  /** `GET /{infoHash}/remove`: stops a torrent, which a session's end doesn't. */
  removeTorrent(infoHash: string): Promise<void>;
  /** The server's own URL of a torrent's file, with the sources to find peers by. */
  torrentMediaURL(infoHash: string, fileIdx: number, sources: readonly string[]): string;
  /** The server's own URL that fetches `url` with the given headers. */
  proxyMediaURL(request: {
    url: string;
    requestHeaders: Record<string, string>;
    responseHeaders: Record<string, string>;
  }): string;
  /** The status of `GET /heartbeat`. Rejects when nothing answers. */
  checkHealth(timeoutMs: number): Promise<number>;
  resetCapabilities(): void;
}

const SettingsSchema = z.looseObject({
  values: z.looseObject({
    serverVersion: z.string().optional().catch(undefined),
    transcodeConcurrency: z.number().int().positive().catch(1),
    transcodeTrackConcurrency: z.number().int().positive().catch(1),
  }),
});

const positive = z.number().positive().optional().catch(undefined);
const words = z.string().min(1).optional().catch(undefined);
const ProbeSchema = z.looseObject({
  format: z.looseObject({
    name: z.string().catch(''),
    duration: z.number().nonnegative().catch(0),
  }),
  streams: z.array(
    z.looseObject({
      id: z.number().int().nonnegative(),
      index: z.number().int().nonnegative(),
      track: z.string(),
      codec: z.string().catch(''),
      width: positive,
      height: positive,
      isHdr: z.boolean().optional().catch(undefined),
      isDoVi: z.boolean().optional().catch(undefined),
      formatBitRate: positive,
      channels: z.number().int().positive().optional().catch(undefined),
      language: words,
      title: words,
    }),
  ),
  // By stream index. Each on its own: an audio track's can lack a duration.
  samples: z.record(z.string(), z.unknown()).catch({}),
});

const SamplesSchema = z.looseObject({
  timescale: z.number().positive(),
  sampleDuration: z.number().positive(),
  samples: z.array(z.looseObject({ key: z.boolean(), pts: z.number() })),
});

type ParsedProbe = z.output<typeof ProbeSchema>;

function toProbe(parsed: ParsedProbe): StremioProbe {
  const out: StremioProbe = {
    durationSec: parsed.format.duration,
    streams: parsed.streams.map((s) => ({
      id: s.id,
      track: s.track,
      codec: s.codec,
      ...(s.width === undefined ? {} : { width: s.width }),
      ...(s.height === undefined ? {} : { height: s.height }),
      ...(s.isHdr === undefined ? {} : { hdr10: s.isHdr }),
      ...(s.isDoVi === undefined ? {} : { dolbyVision: s.isDoVi }),
      ...(s.channels === undefined ? {} : { channels: s.channels }),
      ...(s.language === undefined ? {} : { lang: s.language }),
      ...(s.title === undefined ? {} : { title: s.title }),
    })),
  };
  if (parsed.format.name !== '') out.formatName = parsed.format.name;
  const video = parsed.streams.find((s) => s.track === 'video');
  if (video?.formatBitRate !== undefined) out.bitrate = Math.round(video.formatBitRate);
  const index = SamplesSchema.safeParse(parsed.samples[String(video?.index)]).data;
  const keyframes = index?.samples.filter((s) => s.key).map((s) => s.pts) ?? [];
  if (index !== undefined && keyframes.length > 0) {
    out.keyframes = { timescale: index.timescale, frame: index.sampleDuration, keyframes };
  }
  return out;
}

/** A failed answer's error, with its text made safe to log (consumes the body). */
export async function stremioError(res: Response, endpoint: string): Promise<ServerGoError> {
  const err = new ServerGoError(endpoint, `engine answered ${String(res.status)}`, res.status);
  const text = await res.text().catch(() => '');
  let message: unknown;
  try {
    message = (JSON.parse(text) as { error?: { message?: unknown } }).error?.message;
  } catch {
    // Not the server's JSON.
  }
  const detail = safeEngineText(typeof message === 'string' ? message : text);
  if (detail !== '') err.detail = detail;
  return err;
}

export function createStremioClient(options: ServerGoClientOptions): StremioClient {
  const { transport, timeouts } = options;
  const shared = createServerGoClient(options);
  const { selfBase } = shared;
  const sidPath = (sid: string) => `/hlsv2/${encodeURIComponent(sid)}`;

  const json = async (res: Response, endpoint: string): Promise<unknown> => {
    if (res.status !== 200) throw await stremioError(res, endpoint);
    try {
      return await res.json();
    } catch {
      throw new ServerGoError(endpoint, 'engine answered with invalid JSON', res.status);
    }
  };
  /** A call whose answer doesn't matter, only that there is one. */
  const poke = async (path: string) => {
    const res = await transport.request(path, { timeoutMs: timeouts.control });
    await res.body?.cancel().catch(() => undefined);
    return res.status;
  };

  return {
    engineId: shared.engineId,
    selfBase,
    createTorrent: (infoHash, request) => shared.createTorrent(infoHash, request),
    torrentStats: (infoHash, fileIdx) => shared.torrentStats(infoHash, fileIdx),
    openSubHash: (mediaURL, signal) => shared.openSubHash(mediaURL, signal),

    async settings(signal) {
      const res = await transport.request('/settings', {
        timeoutMs: timeouts.control,
        ...(signal === undefined ? {} : { signal }),
      });
      const parsed = SettingsSchema.safeParse(await json(res, 'settings'));
      if (!parsed.success) {
        throw new ServerGoError('settings', 'unexpected settings shape', res.status);
      }
      const { serverVersion, transcodeConcurrency, transcodeTrackConcurrency } = parsed.data.values;
      const limits = { transcodeConcurrency, transcodeTrackConcurrency };
      return serverVersion === undefined ? limits : { version: serverVersion, ...limits };
    },

    async probe(mediaURL, signal) {
      const query = new URLSearchParams({ samples: '1', mediaURL });
      const res = await transport.request(`/hlsv2/probe?${query.toString()}`, {
        timeoutMs: timeouts.prepare,
        ...(signal === undefined ? {} : { signal }),
      });
      const parsed = ProbeSchema.safeParse(await json(res, 'probe'));
      if (!parsed.success) throw new ServerGoError('probe', 'unexpected probe shape', res.status);
      return toProbe(parsed.data);
    },

    file(sid, file, source, { signal, creating } = {}) {
      const query = new URLSearchParams([
        ['mediaURL', source.mediaURL],
        ...source.videoCodecs.map((codec) => ['videoCodecs', codec]),
        ['audioCodecs', 'aac'],
        ['maxAudioChannels', String(source.maxAudioChannels)],
      ]);
      return transport.request(`${sidPath(sid)}/${file}?${query.toString()}`, {
        timeoutMs: creating === true ? timeouts.prepare : timeouts.media,
        ...(signal === undefined ? {} : { signal }),
      });
    },

    async destroy(sid) {
      await poke(`${sidPath(sid)}/destroy`);
    },

    async removeTorrent(infoHash) {
      if (!/^[0-9a-f]{40}$/.test(infoHash)) throw new Error('invalid info hash');
      await poke(`/${infoHash}/remove`);
    },

    torrentMediaURL(infoHash, fileIdx, sources) {
      const base = shared.torrentMediaURL(infoHash, fileIdx);
      const query = new URLSearchParams(sources.map((source) => ['tr', source])).toString();
      return query === '' ? base : `${base}?${query}`;
    },

    proxyMediaURL({ url, requestHeaders, responseHeaders }) {
      const target = new URL(url);
      const headers = (key: string, values: Record<string, string>) =>
        Object.entries(values).map(
          ([name, value]) => `${key}=${encodeURIComponent(`${name}:${value}`)}`,
        );
      const head = [
        `d=${encodeURIComponent(target.origin)}`,
        ...headers('h', requestHeaders),
        ...headers('r', responseHeaders),
      ].join('&');
      return `${selfBase}/proxy/${head}${target.pathname}${target.search}`;
    },

    checkHealth: async (timeoutMs) => {
      const res = await transport.request('/heartbeat', { timeoutMs });
      await res.body?.cancel().catch(() => undefined);
      return res.status;
    },

    resetCapabilities() {
      shared.resetCapabilities();
    },
  };
}
