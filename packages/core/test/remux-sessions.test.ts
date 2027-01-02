/**
 * Remux sessions on Stremio's server (okf:architecture/remux-engine), from the
 * create to the media a player gets, against a fake with the server's habits.
 */
import type { CreateSession, PlayerCapabilities } from '@multitap/api';
import type { Stream } from '@multitap/addon-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { putEngine } from '../src/engines/index.ts';
import { SLOT_IDLE_MS } from '../src/engines/remux-slots.ts';
import { StremioEngineModule } from '../src/engines/stremio-module.ts';
import { EngineTransportError } from '../src/engines/transport.ts';
import { createMediaApp } from '../src/gateway/app.ts';
import { createGatewayServices } from '../src/gateway/services.ts';
import { REMUX_TRY_MS } from '../src/sessions/service.ts';
import { avcC, colr, fakeMedia, FakeStremio, hvcC, type FakeMedia } from './fakes/stremio.ts';
import { HOME_ENGINE, PUBLIC_DNS_GUARD } from './engine-fixture.ts';
import { bearer } from './helpers.ts';
import {
  httpStream,
  IH_DEAD,
  IH_GOOD,
  MOVIE,
  sessionRig,
  torrentStream,
  type RigOptions,
} from './session-setup.ts';

const rigs: Awaited<ReturnType<typeof sessionRig>>[] = [];
afterEach(async () => {
  for (const rig of rigs.splice(0)) {
    rig.service.stop();
    await rig.settle();
    await rig.db.destroy();
  }
});

const FILM = 'https://media.example/film.mkv';
const IPHONE: PlayerCapabilities = {
  containers: ['mp4'],
  video: [
    { codec: 'h264', maxBitDepth: 8 },
    { codec: 'hevc', maxBitDepth: 10, hdr: ['hdr10'] },
  ],
  audio: [{ codec: 'aac' }, { codec: 'eac3' }],
};

async function setup(
  options: RigOptions & { media?: Partial<FakeMedia>; stremio?: Record<string, FakeStremio> } = {},
) {
  const copier = options.stremio?.copier ?? new FakeStremio();
  copier.media.set(FILM, fakeMedia(options.media));
  const r = await sessionRig({
    ...options,
    stremio: { copier, ...options.stremio },
    env: { MULTITAP_MEDIA_TOKEN_SECRET: 'remux-test-secret-0123456789abcdef', ...options.env },
  });
  rigs.push(r);
  const gateway = createGatewayServices({
    config: r.config,
    sessions: r.service,
    repo: r.repo,
    subtitles: {
      list: () => Promise.resolve({ subtitles: [], addons: [] }),
      file: () => Promise.reject(new Error('no subtitles')),
    },
    clock: r.clock,
    logger: r.log.logger,
  });
  const media = createMediaApp({
    config: r.config,
    logger: r.log.logger,
    services: { sessions: r.service, engines: r.engines, gateway, metrics: r.metrics },
  });
  const create = async (stream: Stream, extra: Partial<CreateSession> = {}) => {
    const { session } = await r.service.create({
      item: MOVIE,
      source: { key: r.list(stream) },
      delivery: 'remux',
      ...extra,
    });
    await r.settle();
    const resolved = await r.service.get(session.id);
    if (resolved === undefined) throw new Error('no session');
    return resolved;
  };
  /** A `GET` of a session's files, as a player with a token makes it. */
  const viewer = async (id: string, subject = 'tv') => {
    const record = await r.repo.get(id);
    const { token } = await gateway.tokens.mint(id, subject, record?.tokenEpoch ?? 0, 3_600_000);
    return (file: string) => media.request(`/media/${token}/${file}`);
  };
  const sidOf = async (id: string) => (await r.repo.get(id))?.sid ?? '';
  return { r, copier, create, viewer, sidOf, gateway };
}

const film = () => httpStream('film');

describe('a remux session', () => {
  it('copies the video on the engine that remuxes, and says so', async () => {
    const { r, copier, create } = await setup({
      media: {
        audio: [
          { codec: 'ac3', channels: 6, language: 'eng' },
          { codec: 'aac', channels: 2, language: 'ita', title: 'Commentary' },
        ],
        subtitles: [
          { codec: 'hdmv_pgs_subtitle', language: 'eng', title: 'Full' },
          { codec: 'subrip', language: 'ita' },
        ],
      },
    });
    const session = await create(film(), { audioLanguage: 'ita' });
    expect(session).toMatchObject({
      status: 'ready',
      engineId: 'copier',
      delivery: 'remux',
      mediaEntry: 'master.m3u8',
      audioTrack: 1,
      tracks: {
        audio: [
          { index: 0, codec: 'ac3', channels: 6, lang: 'eng', default: true },
          { index: 1, codec: 'aac', channels: 2, lang: 'ita', title: 'Commentary', default: false },
        ],
        subtitles: [{ index: 0, codec: 'subrip', lang: 'ita' }],
        imageSubtitles: [{ codec: 'hdmv_pgs_subtitle', lang: 'eng', title: 'Full' }],
      },
      media: {
        container: 'mkv',
        durationSec: 100,
        video: { codec: 'h264', width: 1920, height: 1080, frameRate: 25 },
      },
      progress: { phase: 'ready' },
    });
    expect(session.quality).toBeUndefined();
    expect(session).not.toHaveProperty('notRemuxed');
    expect(r.fake.requests).toEqual([]);
    // Without `player`: H.264 only, and stereo.
    const made = new URL(copier.requestsTo('init.mp4')[0] ?? '', 'http://x').searchParams;
    expect(made.getAll('videoCodecs')).toEqual(['h264']);
    expect(made.getAll('audioCodecs')).toEqual(['aac']);
    expect(made.get('maxAudioChannels')).toBe('2');
  });

  it('plays through the gateway without the source showing anywhere', async () => {
    const { r, copier, create, viewer } = await setup({
      logLevel: 'info',
      media: { subtitles: [{ codec: 'subrip', language: 'eng' }] },
    });
    copier.audioEdits = [
      [1_070, -1],
      [0, 1_024],
    ];
    const session = await create(film());
    const get = await viewer(session.id);
    const texts: string[] = [];
    for (const file of ['master.m3u8', 'video0.m3u8', 'audio0.m3u8', 'subtitle0.m3u8']) {
      const res = await get(file);
      expect([file, res.status]).toEqual([file, 200]);
      expect(res.headers.get('content-type')).toBe('application/vnd.apple.mpegurl');
      texts.push(await res.text());
    }
    expect(texts[1]).toContain('\nvideo0/segment12.m4s\n');
    // The last segment reaches the end of the film.
    expect(texts[1]).toContain('#EXTINF:12.000000,\nvideo0/segment12.m4s');

    const init = await get('audio0/init.mp4');
    expect(init.headers.get('content-type')).toBe('video/mp4');
    expect(Buffer.from(await init.arrayBuffer()).includes(Buffer.from('ffffffff', 'hex'))).toBe(
      false,
    );
    const segment = await get('video0/segment2.m4s');
    expect(segment.headers.get('content-type')).toBe('video/mp4');
    expect(await segment.text()).toBe('video0 2');
    const subtitle = await get('subtitle0/segment1.vtt');
    expect(subtitle.headers.get('content-type')).toBe('text/vtt; charset=utf-8');

    for (const text of [...texts, r.log.text(), JSON.stringify(session)]) {
      expect(text).not.toContain('media.example');
      expect(text).not.toContain('127.0.0.1');
    }
  });

  it('serves no name of another delivery, and its own to no other session', async () => {
    const { create, viewer, copier } = await setup();
    const get = await viewer((await create(film())).id);
    const before = copier.requests.length;
    for (const file of [
      'seg1.ts',
      'playlist.m3u8',
      'audio7.m3u8',
      'subtitle0.m3u8',
      'video0/segment1.ts',
      'destroy',
    ]) {
      expect([file, (await get(file)).status]).toEqual([file, 404]);
    }
    expect(copier.requests.length).toBe(before);
    const transcode = await viewer((await create(film(), { delivery: 'transcode' })).id);
    expect((await transcode('master.m3u8')).status).toBe(200);
    expect((await transcode('video0.m3u8')).status).toBe(404);
    expect((await transcode('video0/segment1.m4s')).status).toBe(404);
  });

  it('counts video segments from 0 for telemetry', async () => {
    const { create, viewer, gateway } = await setup();
    const { id } = await create(film());
    await (
      await viewer(id)
    )('video0/segment5.m4s');
    expect(gateway.viewers.list(id)).toMatchObject([
      { lastFile: 'video0/segment5.m4s', lastSegment: 4 },
    ]);
  });
});

describe('what is never transcoded instead', () => {
  const refused: [string, string[], Partial<FakeMedia>, Partial<CreateSession>?][] = [
    [
      'a container without an index',
      ['no-keyframe-index'],
      { formatName: 'mpegts', keyframes: [], segments: undefined },
    ],
    ['keyframes too far apart', ['keyframe-gap'], { keyframes: [0, 13, 20] }],
    [
      'a codec the player doesn’t take',
      ['video-codec'],
      { video: { codec: 'hevc', height: 1080 } },
    ],
    [
      'a codec a remux can’t carry',
      ['video-codec'],
      { video: { codec: 'mpeg2video', height: 480 } },
      { player: { ...IPHONE, video: [...IPHONE.video, { codec: 'mpeg2' }] } },
    ],
    [
      '10-bit H.264',
      ['bit-depth', 'hdr-unknown'],
      { video: { codec: 'h264', height: 1080, config: [avcC(110)] } },
    ],
    ['a picture over `quality`', ['quality'], {}, { quality: { maxHeight: 720 } }],
    [
      'a bitrate over the player’s',
      ['bitrate'],
      {},
      { player: { ...IPHONE, maxBitrate: 1_000_000 } },
    ],
    [
      'Dolby Vision or HLG on a player with HDR10 only',
      ['hdr'],
      { video: { codec: 'hevc', height: 2160, config: [hvcC(), colr(18)] } },
      { player: IPHONE },
    ],
    [
      'a taller picture than the engine may play',
      ['engine-height'],
      { video: { codec: 'h264', height: 4320 } },
    ],
  ];
  it.each(refused)('%s', async (_name, notRemuxed, media, extra) => {
    const { r, copier, create } = await setup({ media });
    const session = await create(film(), extra);
    const failure = { failureReason: 'delivery-unavailable', notRemuxed };
    expect(session).toMatchObject({ status: 'failed', ...failure });
    expect(r.events.filter((e) => e.type === 'session.failed')).toMatchObject([
      { data: { sessionId: session.id, notRemuxed } },
    ]);
    expect(copier.alive).toEqual([]);
  });

  it('a server that transcodes after all is found out, and its session ended', async () => {
    // Its rule says it copies; it doesn't.
    for (const video of [
      { codec: 'h264', height: 1080 },
      { codec: 'hevc', height: 1080 },
    ]) {
      const { copier, create } = await setup({ media: { video, segments: undefined } });
      expect(await create(film(), { player: IPHONE })).toMatchObject({
        status: 'failed',
        failureReason: 'delivery-unavailable',
      });
      expect(copier.alive).toEqual([]);
    }
  });

  it('a 4K HDR10 film on a player that shows it is copied', async () => {
    const { create, viewer } = await setup({
      media: { video: { codec: 'hevc', height: 2160, isHdr: true, config: [hvcC(), colr(16)] } },
    });
    const session = await create(film(), { player: IPHONE });
    expect(session).toMatchObject({
      status: 'ready',
      media: {
        video: { codec: 'hevc', profile: 'Main 10', bitDepth: 10, hdr: 'hdr10', height: 2160 },
      },
    });
    const init = Buffer.from(
      await (await (await viewer(session.id))('video0/init.mp4')).arrayBuffer(),
    );
    expect(init.includes('hvc1')).toBe(true);
    expect(init.includes('hev1')).toBe(false);
  });

  it('10-bit SDR plays on a player without HDR', async () => {
    const { create } = await setup({
      media: { video: { codec: 'hevc', height: 1080, config: [hvcC(), colr(1)] } },
    });
    const player = { ...IPHONE, video: [{ codec: 'hevc' as const, maxBitDepth: 10 }] };
    expect((await create(film(), { player })).status).toBe('ready');
  });

  it('an old or unknown server version', async () => {
    for (const version of ['4.22.5', undefined]) {
      const copier = new FakeStremio();
      copier.version = version;
      const { create } = await setup({ stremio: { copier } });
      expect((await create(film())).failureReason).toBe('delivery-unavailable');
    }
  });
});

describe('sources', () => {
  it('headers go through the server’s own proxy', async () => {
    const copier = new FakeStremio();
    const proxied =
      'http://127.0.0.1:11470/proxy/d=https%3A%2F%2Fmedia.example&h=Referer%3Ahttps%3A%2F%2Fsite.example%2F&r=X-A%3Ab/a%20b.mkv?t=1';
    copier.media.set(proxied, fakeMedia());
    const { create } = await setup({ stremio: { copier } });
    const session = await create({
      url: 'https://media.example/a b.mkv?t=1',
      behaviorHints: {
        proxyHeaders: { request: { Referer: 'https://site.example/' }, response: { 'X-A': 'b' } },
      },
    } as unknown as Stream);
    expect(session.status).toBe('ready');
  });

  it.each(['http://192.168.1.9/film.mkv', 'http://127.0.0.1:11470/settings', 'http://[::1]/x.mkv'])(
    'refuses %s before the engine hears of it',
    async (url) => {
      const { copier, create } = await setup();
      const session = await create({ url, name: 'Fake', title: 'x' } as Stream);
      expect(session.failureReason).toBe('unsupported');
      expect(copier.requestsTo('/hlsv2')).toEqual([]);
    },
  );

  it('a dead link, a live source and a status video have their own reasons', async () => {
    const { create, copier, r } = await setup();
    expect((await create(httpStream('gone'))).failureReason).toBe('probe-failed');
    copier.media.set('https://media.example/tv.m3u8', fakeMedia({ durationSec: 0 }));
    const live = { url: 'https://media.example/tv.m3u8', name: 'Fake', title: 'TV' } as Stream;
    expect((await create(live)).failureReason).toBe('live');
    const result = await r.engines.prepare({
      engineId: 'copier',
      sessionKey: 'k',
      stream: film(),
      mode: 'play',
      minDurationSec: 1_000,
      remux: { videoCodecs: ['h264'], maxAudioChannels: 2, blockers: () => [] },
    });
    expect(result).toMatchObject({ ok: false, reason: 'too-short' });
    expect(r.log.text()).not.toContain('media.example');
  });

  it('a torrent ends with the last session that plays it', async () => {
    const copier = new FakeStremio();
    copier.transcodeConcurrency = 2;
    copier.torrents.set(IH_GOOD, [{ name: 'film.mkv', length: 5_000 }]);
    copier.media.set(`http://127.0.0.1:11470/${IH_GOOD}/0`, fakeMedia());
    const { r, create } = await setup({ stremio: { copier } });
    const one = await create(torrentStream(IH_GOOD));
    const two = await create(torrentStream(IH_GOOD));
    expect([one.status, two.status]).toEqual(['ready', 'ready']);
    await r.settle();
    expect((await r.service.get(one.id))?.progress).toMatchObject({ peers: 7 });
    await r.service.release(one.id, 'request');
    expect([...copier.loadedTorrents]).toEqual([IH_GOOD]);
    await r.service.release(two.id, 'request');
    expect([...copier.loadedTorrents]).toEqual([]);
  });

  it('a torrent nobody has, and one that can’t be copied, are not left behind', async () => {
    const copier = new FakeStremio();
    copier.torrents.set(IH_GOOD, [{ name: 'film.mkv', length: 5_000 }]);
    copier.media.set(`http://127.0.0.1:11470/${IH_GOOD}/0`, fakeMedia({ keyframes: [] }));
    const { create } = await setup({ stremio: { copier } });
    expect((await create(torrentStream(IH_DEAD))).failureReason).toBe('torrent-failed');
    expect(copier.requestsTo(`/${IH_DEAD}/remove`)).toHaveLength(1);
    expect((await create(torrentStream(IH_GOOD))).failureReason).toBe('delivery-unavailable');
    expect([...copier.loadedTorrents]).toEqual([]);
  });
});

describe('the engine’s limit', () => {
  it('one more session than it keeps is refused, and the one that plays goes on', async () => {
    const { r, copier, create, viewer, sidOf } = await setup();
    const first = await create(film());
    expect(await create(film())).toMatchObject({ status: 'failed', failureReason: 'engine-busy' });
    expect(copier.alive).toEqual([await sidOf(first.id)]);
    expect((await (await viewer(first.id))('video0/segment3.m4s')).status).toBe(200);
    // Released: the next one gets in at once, though the server still remembers the first.
    await r.service.release(first.id, 'request');
    expect((await create(film())).status).toBe('ready');
    expect(r.log.text()).toContain('lower than its liveConcurrency');
  });

  it('a session paused for long gives way, and waits its turn after that', async () => {
    const { r, create, viewer } = await setup();
    const paused = await viewer((await create(film())).id);
    r.clock.advance(SLOT_IDLE_MS);
    const second = await create(film());
    expect(second.status).toBe('ready');
    expect((await paused('video0/segment3.m4s')).status).toBe(502);
    expect((await (await viewer(second.id))('video0/segment3.m4s')).status).toBe(200);
    await r.service.release(second.id, 'request');
    expect((await paused('video0/segment3.m4s')).status).toBe(200);
  });

  it('a request that names no engine takes the free one that answers', async () => {
    const stremio = { a: new FakeStremio(), b: new FakeStremio(), copier: new FakeStremio() };
    for (const engine of Object.values(stremio)) engine.media.set(FILM, fakeMedia());
    const { r, create } = await setup({ stremio });
    r.registry.recordHealth('a', { online: false, lastSeen: null, checkedAt: 1 });
    for (const id of ['b', 'copier']) {
      r.registry.recordHealth(id, { online: true, lastSeen: 1, checkedAt: 1 });
    }
    const first = await create(film());
    expect(first.engineId).toBe('b');
    await r.service.touch(first.id, 'segment');
    expect((await create(film())).engineId).toBe('copier');
  });
});

describe('several viewers of one session', () => {
  const segments = (copier: FakeStremio) =>
    copier.requests.flatMap((path) => /([a-z]+\d+\/segment\d+)/.exec(path)?.[1] ?? []);

  it('share one engine session and one slot, and each segment is made once', async () => {
    const { copier, create, viewer, sidOf } = await setup();
    copier.segmentMs = 5;
    const { id } = await create(film());
    const all = await Promise.all(['a', 'b', 'c'].map((name) => viewer(id, name)));
    const play = async (get: (typeof all)[number], from: number) => {
      const bodies: string[] = [];
      for (let n = from; n < from + 4; n += 1) {
        const res = await get(`video0/segment${String(n)}.m4s`);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('video/mp4');
        bodies.push(await res.text());
      }
      return bodies;
    };
    // Each has buffered more than the next; on the engine itself they would cancel each other.
    const played = await Promise.all(all.map((get, i) => play(get, 5 - 2 * i)));
    expect(played[2]).toEqual([1, 2, 3, 4].map((n) => `video0 ${String(n)}`));
    expect(segments(copier).sort()).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `video0/segment${String(n)}`),
    );
    expect(copier.alive).toEqual([await sidOf(id)]);
  });

  it('choose different audio tracks, whether or not the engine works on both at once', async () => {
    for (const tracks of [1, 4]) {
      const two = [1, 2].map(() => ({ codec: 'ac3', channels: 6 }));
      const { copier, create, viewer, r } = await setup({ media: { audio: two } });
      copier.transcodeTrackConcurrency = tracks;
      copier.segmentMs = 5;
      const { id } = await create(film());
      const get = await viewer(id);
      const answers = await Promise.all(
        [1, 2, 3].flatMap((n) =>
          [0, 1].map(async (track) => get(`audio${String(track)}/segment${String(n)}.m4s`)),
        ),
      );
      expect(answers.map(({ status }) => status)).toEqual(Array(6).fill(200));
      expect(r.log.text().includes('transcodeTrackConcurrency setting is 1')).toBe(tracks === 1);
    }
  });

  it('a viewer who leaves takes nothing from another who waits', async () => {
    const { r, copier, create, sidOf } = await setup();
    copier.segmentMs = 20;
    const handle = { engineId: 'copier', sid: await sidOf((await create(film())).id) };
    const leaves = new AbortController();
    const left = r.engines.fetchMedia(handle, 'video0/segment3.m4s', leaves.signal);
    const stays = r.engines.fetchMedia(handle, 'video0/segment3.m4s');
    setTimeout(() => {
      leaves.abort();
    }, 5);
    await expect(left).rejects.toMatchObject({ code: 'aborted' });
    expect(await (await stays).text()).toBe('video0 3');
    expect(segments(copier)).toEqual(['video0/segment3']);
  });

  it('segments stay until the session is released, or nobody asked for minutes', async () => {
    const { r, copier, create, viewer } = await setup();
    copier.transcodeConcurrency = 2;
    const [one, two] = [await create(film()), await create(film())];
    const [a, b] = [await viewer(one.id), await viewer(two.id)];
    for (const get of [a, a, b]) await get('video0/segment1.m4s');
    expect(segments(copier)).toHaveLength(2);
    r.clock.advance(SLOT_IDLE_MS);
    await b('video0/segment2.m4s');
    await a('video0/segment1.m4s');
    expect(segments(copier).filter((file) => file === 'video0/segment1')).toHaveLength(3);
    await r.service.release(one.id, 'request');
    expect((await a('video0/segment1.m4s')).status).toBe(410);
  });
});

describe('a session that goes on', () => {
  it('after the server forgot it, and after Multitap restarted', async () => {
    const { r, copier, create, viewer, sidOf } = await setup();
    const { id } = await create(film());
    copier.forget();
    expect((await (await viewer(id))('video0/segment4.m4s')).status).toBe(200);
    copier.forget();
    const restarted = new StremioEngineModule({
      db: r.db,
      registry: r.registry,
      logger: r.log.logger,
      clock: r.clock,
      ids: { ...r.appDeps.ids } as never,
      privateHosts: PUBLIC_DNS_GUARD,
    });
    const handle = { engineId: 'copier', sid: await sidOf(id) };
    for (const file of ['master.m3u8', 'video0.m3u8', 'video0/segment5.m4s']) {
      expect((await restarted.fetchMedia(handle, file)).status).toBe(200);
    }
    await restarted.release(handle);
    await restarted.idle();
    expect(copier.alive).toEqual([]);
  });

  it('plays the same source again after a release', async () => {
    const { r, create } = await setup();
    const first = await create(film());
    await r.service.release(first.id, 'request');
    expect((await create(film())).status).toBe('ready');
  });

  it('the same source prepared twice for one session gets a new id', async () => {
    const { r, copier } = await setup();
    copier.transcodeConcurrency = 2;
    const prepare = () =>
      r.engines.prepare({
        engineId: 'copier',
        sessionKey: 'k',
        stream: film(),
        mode: 'play',
        remux: { videoCodecs: ['h264'], maxAudioChannels: 2, blockers: () => [] },
      });
    const [one, two] = [await prepare(), await prepare()];
    await r.settle();
    if (!one.ok || !two.ok) throw new Error('not ready');
    expect(two.handle.sid).not.toBe(one.handle.sid);
    expect(copier.alive).toEqual([two.handle.sid]);
  });
});

describe('errors', () => {
  it('a segment past the end is a 404, one the engine gave up is asked for again', async () => {
    const { copier, create, viewer } = await setup();
    const get = await viewer((await create(film())).id);
    expect((await get('video0/segment99.m4s')).status).toBe(404);
    copier.cancelNext = true;
    expect((await get('video0/segment9.m4s')).status).toBe(200);
  });

  it('a source that fails is a 502 without its name, and plays on when it is back', async () => {
    const { r, copier, create, viewer } = await setup();
    const get = await viewer((await create(film())).id);
    copier.media.set(FILM, fakeMedia({ broken: true }));
    const res = await get('video0/segment2.m4s');
    expect([res.status, await res.text()]).toEqual([502, '']);
    expect(r.log.text()).not.toContain('media.example');
    copier.media.set(FILM, fakeMedia());
    expect((await get('video0/segment2.m4s')).status).toBe(200);
  });

  it('a playlist with something unknown in it isn’t passed on', async () => {
    const { copier, create, viewer } = await setup();
    const get = await viewer((await create(film())).id);
    copier.extraLine = `#EXT-X-SESSION-DATA:VALUE="${FILM}"`;
    const res = await get('video0.m3u8');
    expect([res.status, await res.text()]).toEqual([502, '']);
  });

  it('an engine that is gone: before, during and at the end', async () => {
    const { r, copier, create, viewer } = await setup();
    const session = await create(film());
    const get = await viewer(session.id);
    copier.online = false;
    expect((await get('video0/segment2.m4s')).status).toBe(502);
    r.registry.recordHealth('copier', { online: false, lastSeen: null, checkedAt: 1 });
    expect((await create(film())).failureReason).toBe('engine-offline');
    await r.service.release(session.id, 'request');
    expect(await r.engines.retryReleases()).toMatchObject({ pending: 1 });
    copier.online = true;
    r.registry.recordHealth('copier', { online: true, lastSeen: 1, checkedAt: 1 });
    r.clock.advance(60_000);
    expect(await r.engines.retryReleases()).toEqual({ released: 1, pending: 0 });
    expect(copier.alive).toEqual([]);
  });
});

describe('auto-select', () => {
  it('goes on past a source that can’t be copied', async () => {
    const { r, copier } = await setup();
    copier.media.set('https://media.example/gaps.mkv', fakeMedia({ keyframes: [0, 30] }));
    r.auto(httpStream('gaps'), film());
    const { session } = await r.service.create({
      item: MOVIE,
      source: { auto: true },
      delivery: 'remux',
    });
    await r.settle();
    expect(await r.service.get(session.id)).toMatchObject({ status: 'ready', delivery: 'remux' });
  });

  it('stops at once when the engine is full', async () => {
    const { r, copier, create } = await setup();
    await create(film());
    r.auto(film(), httpStream('other'));
    const { session } = await r.service.create({
      item: MOVIE,
      source: { auto: true },
      delivery: 'remux',
    });
    await r.settle();
    expect((await r.service.get(session.id))?.failureReason).toBe('engine-busy');
    expect(copier.requestsTo('other.mkv')).toEqual([]);
  });
});

describe('`auto` with a player', () => {
  const auto = { delivery: 'auto', player: IPHONE } as const;

  it('remuxes what the player takes', async () => {
    const { r, create, viewer } = await setup();
    const session = await create(film(), auto);
    expect(session).toMatchObject({
      status: 'ready',
      engineId: 'copier',
      delivery: 'remux',
      mediaEntry: 'master.m3u8',
    });
    expect(session.quality).toBeUndefined();
    expect(r.fake.requests).toEqual([]);
    expect((await (await viewer(session.id))('video0/segment1.m4s')).status).toBe(200);
    await r.service.release(session.id, 'request');
  });

  it.each([
    ['without a player', { delivery: 'auto' }, undefined],
    ['when a transcode is asked for', { delivery: 'transcode', player: IPHONE }, undefined],
    ['in mode `full`', { ...auto, mode: 'full' }, ['mode']],
    ['on a named engine that only transcodes', { ...auto, engine: 'home' }, ['no-engine']],
    [
      'for a player without a codec to copy',
      { ...auto, player: { ...IPHONE, video: [{ codec: 'vp8' }] } },
      ['video-codec'],
    ],
  ] as [string, Partial<CreateSession>, string[] | undefined][])(
    'never asks that engine %s',
    async (_name, extra, why) => {
      const { copier, create } = await setup({ fake: { supportsPrepare: true } });
      const session = await create(film(), extra);
      expect(session).toMatchObject({ engineId: 'home', delivery: 'transcode' });
      expect(session.notRemuxed).toEqual(why);
      expect(copier.requests).toEqual([]);
    },
  );

  it('asks no second engine about a source its name rules out', async () => {
    const { copier, create } = await setup();
    const named = (title: string) => ({ url: FILM, name: 'Fake', title }) as Stream;
    const session = await create(named('Film.2026.1080p.AV1.mkv'), auto);
    expect(session).toMatchObject({ status: 'ready', delivery: 'transcode' });
    expect(session.notRemuxed).toEqual(['video-codec']);
    expect(copier.requests).toEqual([]);
    expect((await create(named('Film.2026.1080p.x265.mkv'), auto)).delivery).toBe('remux');
  });

  it('transcodes what can’t be copied, and never says it failed', async () => {
    const { r, copier, create } = await setup({ media: { keyframes: [0, 13, 20] } });
    const session = await create(film(), { ...auto, quality: { maxHeight: 1080 } });
    expect(session).toMatchObject({
      status: 'ready',
      engineId: 'home',
      delivery: 'transcode',
      quality: { maxHeight: 1080 },
      notRemuxed: ['keyframe-gap'],
    });
    expect(copier.alive).toEqual([]);
    expect(JSON.stringify(r.events)).not.toContain('"failed"');
    expect(r.log.text()).toContain('no remux of this source; transcoding it');
  });

  it.each([
    ['full', 'engine-busy', (c: FakeStremio) => (c.transcodeConcurrency = 1)],
    ['gone', 'engine-offline', (c: FakeStremio) => (c.online = false)],
    ['too old', 'engine-version', (c: FakeStremio) => (c.version = '4.22.5')],
    [
      'at a loss for the source',
      'probe-failed',
      (c: FakeStremio) => {
        c.media.clear();
      },
    ],
  ] as [string, string, (c: FakeStremio) => void][])(
    'transcodes when that engine is %s',
    async (why, reason, change) => {
      const { copier, create } = await setup();
      if (why === 'full') await create(film());
      change(copier);
      expect(await create(film(), auto)).toMatchObject({
        status: 'ready',
        engineId: 'home',
        delivery: 'transcode',
        notRemuxed: [reason],
      });
    },
  );

  it('goes to the next engine that remuxes when the first has no room', async () => {
    const stremio = { a: new FakeStremio(), copier: new FakeStremio() };
    stremio.a.media.set(FILM, fakeMedia());
    const { r, create } = await setup({ stremio });
    await create(film(), { engine: 'a' });
    for (const id of ['a', 'copier']) {
      r.registry.recordHealth(id, { online: true, lastSeen: 1, checkedAt: 1 });
    }
    // Paused just now: `a` has no load to see, but no slot either.
    expect(await create(film(), auto)).toMatchObject({ engineId: 'copier', delivery: 'remux' });
  });

  it('doesn’t wait for long: past its time the source is transcoded', async () => {
    const copier = new FakeStremio();
    const { promise: waiting, resolve: asked } = Promise.withResolvers<undefined>();
    const inner = copier.transport('copier');
    copier.transport = () => ({
      kind: 'lan',
      request: (path, init) => {
        if (!path.startsWith('/hlsv2/probe')) return inner.request(path, init);
        asked(undefined);
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new EngineTransportError('copier', 'aborted', 'aborted'));
          });
        });
      },
    });
    const { r } = await setup({ stremio: { copier } });
    const { session } = await r.service.create({
      item: MOVIE,
      source: { key: r.list(film()) },
      ...auto,
    });
    await waiting;
    expect(r.attemptTimers.map((t) => t.ms)).toEqual([REMUX_TRY_MS]);
    r.attemptTimers[0]?.fire();
    await r.settle();
    expect(await r.service.get(session.id)).toMatchObject({
      status: 'ready',
      delivery: 'transcode',
      notRemuxed: ['attempt-timeout'],
    });
  });

  it('a release while it tries leaves nothing behind', async () => {
    const { r, copier } = await setup();
    const { session } = await r.service.create({
      item: MOVIE,
      source: { key: r.list(film()) },
      ...auto,
    });
    await r.service.release(session.id, 'request');
    await r.settle();
    expect(copier.alive).toEqual([]);
    expect(r.fake.sessions.size).toBe(0);
  });

  it('auto-select tries a remux of each source before its transcode, in order', async () => {
    const { r, copier } = await setup();
    r.auto(httpStream('first'), film());
    const { session } = await r.service.create({ item: MOVIE, source: { auto: true }, ...auto });
    await r.settle();
    // `first` is unknown to the one engine and plays on the other: the order of the sources counts.
    expect(await r.service.get(session.id)).toMatchObject({ delivery: 'transcode' });
    expect(copier.requestsTo('film.mkv')).toEqual([]);
  });

  it('a full engine is refused only when it has to transcode', async () => {
    const { r, copier, create } = await setup({
      env: { MULTITAP_ENGINE_ADMISSION: 'reject' },
      caps: { liveConcurrency: 1 },
    });
    const busy = await create(film(), { delivery: 'transcode' });
    await r.service.touch(busy.id, 'segment');
    const first = await create(film(), auto);
    expect(first).toMatchObject({ status: 'ready', delivery: 'remux' });
    await r.service.release(first.id, 'request');
    copier.media.set(FILM, fakeMedia({ keyframes: [] }));
    expect(await create(film(), auto)).toMatchObject({
      status: 'failed',
      failureReason: 'engine-busy',
    });
    // Known from the name that it has to: refused at once, as ever.
    const av1 = { url: FILM, name: 'Fake', title: 'Film.1080p.AV1.mkv' } as Stream;
    await expect(create(av1, auto)).rejects.toThrow('live concurrency');
  });

  it('on a named engine that only remuxes there is no fallback', async () => {
    const { r, copier, create } = await setup();
    expect(await create(film(), { ...auto, engine: 'copier' })).toMatchObject({
      status: 'ready',
      delivery: 'remux',
    });
    copier.media.set(FILM, fakeMedia({ keyframes: [] }));
    r.clock.advance(SLOT_IDLE_MS);
    expect(await create(film(), { ...auto, engine: 'copier' })).toMatchObject({
      status: 'failed',
      failureReason: 'delivery-unavailable',
    });
    expect(r.fake.requests).toEqual([]);
  });
});

describe('the API', () => {
  const post = async (
    r: Awaited<ReturnType<typeof setup>>['r'],
    body: Record<string, unknown>,
  ): Promise<{ status: number; detail: string }> => {
    const res = await r.app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...bearer(await r.keyFor('client')), 'Content-Type': 'application/json' },
      body: JSON.stringify({ item: MOVIE, source: { key: r.list(film()) }, ...body }),
    });
    const { detail } = (await res.json()) as { detail?: string };
    await r.settle();
    return { status: res.status, detail: detail ?? '' };
  };

  it('a 400 says why a remux, or a transcode, isn’t possible', async () => {
    const { r } = await setup();
    expect(await post(r, { delivery: 'remux', engine: 'home' })).toMatchObject({ status: 400 });
    // Without `player`, `auto` is a transcode.
    expect((await post(r, { delivery: 'auto', engine: 'copier' })).detail).toContain('remux');
    expect(await post(r, { engine: 'copier', mode: 'full', player: IPHONE })).toMatchObject({
      status: 400,
    });
    expect(await post(r, { delivery: 'remux', mode: 'full' })).toMatchObject({ status: 400 });
    const player = { containers: [], video: [{ codec: 'vp8' }], audio: [] };
    expect(await post(r, { delivery: 'remux', player })).toMatchObject({ status: 400 });
    expect(await post(r, { delivery: 'direct' })).toMatchObject({ status: 501 });
    expect(await post(r, { delivery: 'remux' })).toMatchObject({ status: 201 });
  });

  it('without an engine that remuxes, a 400', async () => {
    const r = await sessionRig();
    rigs.push(r);
    expect(await post(r, { delivery: 'remux' })).toEqual({
      status: 400,
      detail: 'No engine can remux.',
    });
  });

  it('the player is part of a remux’s identity, as it changes the media', async () => {
    const { r, copier } = await setup();
    copier.transcodeConcurrency = 2;
    const create = (player?: PlayerCapabilities) =>
      r.service.create({
        key: 'room',
        item: MOVIE,
        source: { key: r.list(film()) },
        delivery: 'remux',
        ...(player === undefined ? {} : { player }),
      });
    const first = await create(IPHONE);
    expect((await create(IPHONE)).session.id).toBe(first.session.id);
    expect((await create()).session.id).not.toBe(first.session.id);
  });

  it('an engine of kind `stremio` can be added, for remux only', async () => {
    const { r } = await setup();
    const { name, transport, capabilities } = HOME_ENGINE;
    const input = { name, transport, capabilities, address: null };
    const put = async (body: object) =>
      r.app.request('/v1/admin/engines/other', {
        method: 'PUT',
        headers: { ...bearer(await r.keyFor('admin')), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const made = await put({ ...input, kind: 'stremio' });
    expect(made.status).toBe(201);
    expect(await made.json()).toMatchObject({ kind: 'stremio', deliveries: ['remux'] });
    expect((await put({ ...input, kind: 'stremio', deliveries: ['transcode'] })).status).toBe(400);
  });

  it('an engine says how many sessions it has and takes', async () => {
    const { r, create } = await setup();
    const loads = async () => {
      const headers = bearer(await r.keyFor('admin'));
      const res = await r.app.request('/v1/admin/engines', { headers });
      const engines = (await res.json()) as { id: string; load: object }[];
      return Object.fromEntries(engines.map(({ id, load }) => [id, load]));
    };
    const limit = HOME_ENGINE.capabilities.liveConcurrency;
    expect((await loads()).copier).toEqual({ sessions: 0, limit });
    const session = await create(film());
    // Its own setting is lower.
    expect(await loads()).toEqual({
      home: { sessions: 0, limit },
      copier: { sessions: 1, limit: 1 },
    });
    await r.service.release(session.id, 'request');
    expect((await loads()).copier).toEqual({ sessions: 0, limit: 1 });
  });

  it('an engine that becomes another kind is asked as that kind', async () => {
    const { r, copier } = await setup();
    expect(await (await r.registry.getChecked('copier'))?.client.checkHealth(1_000)).toBe(200);
    expect(copier.requests.at(-1)).toBe('/heartbeat');
    await putEngine(r.db, 'copier', {
      ...HOME_ENGINE,
      address: 'http://copier.test:11470',
    });
    expect(await r.registry.getStremio('copier')).toBeUndefined();
    expect((await r.registry.get('copier'))?.engine.kind).toBe('rivulet');
  });
});
