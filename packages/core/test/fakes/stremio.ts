/**
 * A fake of Stremio's own server (v4.25.0) for the remux adapter
 * (okf:architecture/remux-engine): the endpoints Multitap uses, with the
 * habits that matter as the trial found them
 * (okf:discovery/stremio-server-remux-trial). It runs no ffmpeg and never
 * reaches the network.
 *
 * - Every `/hlsv2/{sid}/…` request with a query makes the session when there
 *   is none; without one it is a `500`.
 * - One session more than `transcodeConcurrency` ends the least recently used
 *   ones without an error.
 * - A destroyed id answers `500` until {@link FakeStremio.forgetDestroyed}.
 * - A segment asked for while another one of its track is made cancels that one,
 *   and so does one of another track of its kind over `transcodeTrackConcurrency` 1.
 * - Every URI in a playlist carries the whole query, `mediaURL` included.
 * - What it can't copy it transcodes without saying so (4 s segments, H.264).
 * - Every error is a `500` with a JSON `code` and `message`.
 */
import { Hono, type Context } from 'hono';
import {
  EngineTransportError,
  type EngineRequestInit,
  type EngineTransport,
} from '../../src/engines/transport.ts';

// ---- MP4 ---------------------------------------------------------------------------

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
export const box = (type: string, ...parts: Uint8Array[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'latin1'), body]);
};

export interface FakeInit {
  /** The sample entry: `avc1`, `hev1`, `mp4a`, … */
  entry: string;
  /** The entry's own boxes, for a video one. */
  config?: Buffer[];
  /** An edit list's entries: [duration, media time]. */
  edits?: [number, number][];
}

/** An init segment as small as a parser of its metadata allows. */
export function fakeInit({ entry, config = [], edits }: FakeInit): Buffer {
  const stsd = box('stsd', u32(0), u32(1), box(entry, Buffer.alloc(78), ...config));
  const elst =
    edits === undefined
      ? []
      : [
          box(
            'edts',
            box(
              'elst',
              u32(0),
              u32(edits.length),
              ...edits.flatMap(([duration, time]) => [u32(duration), u32(time), u32(0x10000)]),
            ),
          ),
        ];
  const mdia = box('mdia', box('minf', box('stbl', stsd)));
  return Buffer.concat([
    box('ftyp', Buffer.from('iso5')),
    box('moov', box('trak', ...elst, mdia), box('mvex', Buffer.alloc(4))),
  ]);
}

export const avcC = (profile = 100) => box('avcC', Buffer.from([1, profile, 0, 41]));
export const hvcC = (profile = 2, bitDepth = 10) => {
  const body = Buffer.alloc(23);
  body[0] = 1;
  body[1] = profile;
  body[17] = 0xf8 | (bitDepth - 8);
  return box('hvcC', body);
};
/** `colr` with a transfer characteristic: 1 BT.709, 16 PQ, 18 HLG. */
export const colr = (transfer: number) =>
  box('colr', Buffer.from('nclx'), Buffer.from([0, 9, 0, transfer, 0, 9, 0]));

// ---- The server --------------------------------------------------------------------

export interface FakeMedia {
  durationSec: number;
  formatName: string;
  video: { codec: string; height: number; isHdr?: boolean; config?: Buffer[] };
  audio: { codec: string; channels: number; language?: string; title?: string }[];
  subtitles: { codec: string; language?: string; title?: string }[];
  /** Seconds; none for a container without an index. */
  keyframes: number[];
  /** The segments of a copy, seconds; absent: it is transcoded. */
  segments?: number[];
  /** The source answers no more: its segments fail. */
  broken?: boolean;
  bitrate?: number;
}

const every = (step: number, until: number) =>
  Array.from({ length: Math.ceil(until / step) }, (_, i) => i * step);

/** 100 s of 1080p H.264 with a keyframe every 8 s: 12 segments, without the last interval but for a frame. */
export const fakeMedia = (patch: Partial<FakeMedia> = {}): FakeMedia => ({
  durationSec: 100,
  formatName: 'matroska,webm',
  video: { codec: 'h264', height: 1080 },
  audio: [{ codec: 'ac3', channels: 6, language: 'eng' }],
  subtitles: [],
  keyframes: every(8, 100),
  segments: [...Array<number>(11).fill(8), 8.04],
  bitrate: 6_000_000,
  ...patch,
});

interface Session {
  query: string;
  touched: number;
  destroyed: boolean;
  /** Per track, or kind of track, the segment it makes. */
  making: Map<string, string>;
}

const ENTRIES: Record<string, { entry: string; config: Buffer[] }> = {
  h264: { entry: 'avc1', config: [avcC()] },
  hevc: { entry: 'hev1', config: [hvcC()] },
};

export class FakeStremio {
  version: string | undefined = '4.25.0';
  transcodeConcurrency = 1;
  transcodeTrackConcurrency = 1;
  /** Wait this long before a segment is answered. */
  segmentMs = 0;
  online = true;
  readonly media = new Map<string, FakeMedia>();
  /** By info hash: the files of torrents with peers. Others never answer a create. */
  readonly torrents = new Map<string, { name: string; length: number }[]>();
  readonly loadedTorrents = new Set<string>();
  readonly sessions = new Map<string, Session>();
  /** Every request's path and query, in order. */
  readonly requests: string[] = [];
  /** Answer the next segment request as one given up for a newer position. */
  cancelNext = false;
  /** Added to a playlist, as a version this adapter doesn't know might. */
  extraLine: string | undefined;
  /** An edit list for every audio track. */
  audioEdits: [number, number][] | undefined;
  #tick = 0;
  readonly #app = this.#build();

  /** Sessions it would still serve. */
  get alive(): string[] {
    return [...this.sessions].filter(([, s]) => !s.destroyed).map(([id]) => id);
  }

  /** Two to four idle minutes, or a restart. */
  forget(): void {
    this.sessions.clear();
    this.loadedTorrents.clear();
  }

  forgetDestroyed(): void {
    for (const [id, session] of this.sessions) if (session.destroyed) this.sessions.delete(id);
  }

  requestsTo(part: string): string[] {
    return this.requests.filter((path) => path.includes(part));
  }

  transport(engineId = 'copier'): EngineTransport {
    return {
      kind: 'lan',
      request: async (path: string, init: EngineRequestInit) => {
        if (!this.online) throw new EngineTransportError(engineId, 'network', 'engine unreachable');
        if (init.signal?.aborted === true) {
          throw new EngineTransportError(engineId, 'aborted', 'engine request aborted');
        }
        this.requests.push(path);
        // Torrents without peers: no answer, ever. The timeout is what a caller sees.
        const create = /^\/([0-9a-f]{40})\/create$/.exec(path)?.[1];
        if (create !== undefined && !this.torrents.has(create)) {
          throw new EngineTransportError(engineId, 'timeout', 'engine did not answer');
        }
        return this.#app.fetch(
          new Request(`http://fake-stremio${path}`, {
            method: init.method ?? 'GET',
            headers: init.headers,
            body: init.body,
          }),
        );
      },
    };
  }

  /** The media behind a `mediaURL`, a torrent's file included. */
  #mediaOf(url: string): FakeMedia | undefined {
    return this.media.get(url.split('?tr=')[0] ?? url);
  }

  #segments(media: FakeMedia, query: URLSearchParams): number[] | undefined {
    return query.getAll('videoCodecs').includes(media.video.codec) ? media.segments : undefined;
  }

  #build(): Hono {
    const app = new Hono();
    const error = (c: Context, code: number, message: string) =>
      c.json({ error: { code, message } }, 500);

    app.get('/heartbeat', (c) => c.json({ success: true }));
    app.get('/settings', (c) =>
      c.json({
        options: [],
        values: {
          serverVersion: this.version,
          transcodeConcurrency: this.transcodeConcurrency,
          transcodeTrackConcurrency: this.transcodeTrackConcurrency,
        },
      }),
    );
    app.get('/opensubHash', (c) =>
      c.json({ error: null, result: { hash: '0123456789abcdef', size: 5_000 } }),
    );
    app.post('/:ih{[0-9a-f]{40}}/create', (c) => {
      const infoHash = c.req.param('ih');
      this.loadedTorrents.add(infoHash);
      return c.json({
        infoHash,
        name: 'torrent',
        peers: 3,
        downloadSpeed: 1_000,
        files: this.torrents.get(infoHash),
        guessedFileIdx: 0,
      });
    });
    app.get('/:ih{[0-9a-f]{40}}/remove', (c) => {
      this.loadedTorrents.delete(c.req.param('ih'));
      return c.json({});
    });
    app.get('/:ih{[0-9a-f]{40}}/:idx/stats.json', (c) =>
      c.json({ infoHash: c.req.param('ih'), name: '', peers: 7, downloadSpeed: 2_000, files: [] }),
    );

    app.get('/hlsv2/probe', (c) => {
      const url = c.req.query('mediaURL') ?? '';
      const media = this.#mediaOf(url);
      if (media === undefined) {
        // ffprobe's own words name the source.
        return c.json({ error: { message: `Failed to probe media: ${url}: 404` } }, 500);
      }
      const { video } = media;
      const streams = [
        {
          id: 0,
          track: 'video',
          codec: video.codec,
          width: Math.round((video.height * 16) / 9),
          height: video.height,
          isHdr: video.isHdr ?? false,
          isDoVi: false,
          formatBitRate: media.bitrate ?? 0,
        },
        ...media.audio.map((a, id) => ({ id, track: 'audio', title: null, language: null, ...a })),
        ...media.subtitles.map((s, id) => ({ id, track: 'subtitle', language: null, ...s })),
      ].map((stream, index) => ({ ...stream, index }));
      return c.json({
        format: {
          name: media.formatName,
          duration: media.durationSec === 0 ? null : media.durationSec,
        },
        streams,
        samples:
          media.keyframes.length === 0
            ? {}
            : {
                0: {
                  type: 'video',
                  timescale: 1000,
                  sampleDuration: 40,
                  samples: media.keyframes.map((at) => ({ key: true, pts: at * 1000 })),
                },
                // As the server answers for some AC-3 tracks.
                1: { type: 'audio', timescale: 1000, sampleDuration: null, samples: [] },
              },
      });
    });

    app.get('/hlsv2/:sid/destroy', (c) => {
      const session = this.sessions.get(c.req.param('sid'));
      if (session === undefined) return error(c, 1, 'Failed to create hls converter: no media url');
      session.destroyed = true;
      return c.body(null, 200);
    });

    app.get('/hlsv2/:sid/*', async (c) => {
      const url = new URL(c.req.url);
      const sid = c.req.param('sid');
      const file = url.pathname.split('/').slice(3).join('/');
      const query = url.searchParams;
      let session = this.sessions.get(sid);
      if (session === undefined) {
        if (!query.has('mediaURL')) {
          return error(c, 1, 'Failed to create hls converter: Invalid media url');
        }
        const recent = [...this.sessions].sort(([, a], [, b]) => b.touched - a.touched);
        for (const [id] of recent.slice(this.transcodeConcurrency - 1)) this.sessions.delete(id);
        session = { query: url.search.slice(1), touched: 0, destroyed: false, making: new Map() };
        this.sessions.set(sid, session);
      }
      session.touched = this.#tick += 1;
      if (session.destroyed) return error(c, 10, 'MasterConverter is destroyed');
      const made = new URLSearchParams(session.query);
      const media = this.#mediaOf(made.get('mediaURL') ?? '');
      if (media === undefined) return error(c, 10, 'Failed to read hls playlist: source gone');
      if (!/\/segment\d+\./.test(file) || this.segmentMs === 0) {
        return this.#file(c, file, media, made, session.query, error);
      }
      const { making, query: raw } = session;
      const track = file.slice(0, file.indexOf('/'));
      const key = this.transcodeTrackConcurrency > 1 ? track : track.replace(/\d+$/, '');
      making.set(key, file);
      await new Promise((resolve) => setTimeout(resolve, this.segmentMs));
      if (making.get(key) !== file) {
        return error(c, 30, 'Failed to read media segment: Segment is canceled');
      }
      return this.#file(c, file, media, made, raw, error);
    });
    return app;
  }

  #file(
    c: Context,
    file: string,
    media: FakeMedia,
    query: URLSearchParams,
    raw: string,
    error: (c: Context, code: number, message: string) => Response,
  ): Response {
    const track = /^((?:video|audio|subtitle)\d+)(?:\.m3u8|\/)/.exec(file)?.[1];
    if (track === undefined) return error(c, 10, 'Track not found');
    const copied = track === 'video0' ? this.#segments(media, query) : undefined;
    const each = track.startsWith('subtitle') ? 10 : 4;
    const lengths =
      copied ?? every(each, media.durationSec).map((at) => Math.min(each, media.durationSec - at));
    if (file.endsWith('.m3u8')) {
      const ext = track.startsWith('subtitle') ? 'vtt' : 'm4s';
      const text = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        `#EXT-X-TARGETDURATION:${String(Math.ceil(Math.max(...lengths)))}`,
        '#EXT-X-MEDIA-SEQUENCE:1',
        '#EXT-X-PLAYLIST-TYPE:VOD',
        ...(ext === 'm4s' ? [`#EXT-X-MAP:URI="${track}/init.mp4?${raw}"`] : []),
        ...lengths.flatMap((length, i) => [
          `#EXTINF:${length.toFixed(6)},`,
          `${track}/segment${String(i + 1)}.${ext}?${raw}`,
        ]),
        ...(this.extraLine === undefined ? [] : [this.extraLine]),
        '#EXT-X-ENDLIST',
      ].join('\n');
      return c.body(text, 200, { 'content-type': 'application/vnd.apple.mpegurl' });
    }
    if (media.broken === true) {
      return error(c, 30, `Failed to read media segment: ${query.get('mediaURL') ?? ''} failed`);
    }
    if (file.endsWith('/init.mp4')) {
      const codec = copied === undefined ? 'h264' : media.video.codec;
      const made = ENTRIES[codec] ?? { entry: codec, config: [] };
      const init = track.startsWith('audio')
        ? fakeInit({
            entry: 'mp4a',
            ...(this.audioEdits === undefined ? {} : { edits: this.audioEdits }),
          })
        : fakeInit({ entry: made.entry, config: media.video.config ?? made.config });
      return c.body(new Uint8Array(init), 200, { 'content-type': 'video/mp4' });
    }
    const number = Number(/segment(\d+)\./.exec(file)?.[1]);
    if (!(number >= 1 && number <= lengths.length)) {
      return error(c, 30, 'Failed to read media segment: Sequence number out of range');
    }
    if (this.cancelNext) {
      this.cancelNext = false;
      return error(c, 30, 'Failed to read media segment: Segment is canceled');
    }
    const body = `${track} ${String(number)}`;
    return c.body(body, 200, {
      'content-length': String(body.length),
      'content-type': 'video/mp4',
    });
  }
}
