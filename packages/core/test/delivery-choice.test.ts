/**
 * The delivery choice for a player (okf:concept/delivery-modes): the rules, and
 * what a session that is transcoded logs of it.
 */
import {
  CreateSessionSchema,
  type ParsedSource,
  type PlayerCapabilities,
  type SessionQuality,
} from '@multitap/api';
import { afterEach, describe, expect, it } from 'vitest';
import type { SourceFacts } from '../src/engines/module.ts';
import { sourceFacts } from '../src/engines/engine-module.ts';
import {
  bitDepthOf,
  chooseDelivery,
  containerOf,
  remuxRuledOut,
  TYPICAL_PLAYERS,
  type DeliveryBlocker,
  type DeliveryQuestion,
} from '../src/sessions/delivery.ts';
import { PROBE_FIXTURES } from './fakes/engine.ts';
import { httpStream, MOVIE, sessionRig, type Rig, type RigOptions } from './session-setup.ts';

const MP4 = 'mov,mp4,m4a,3gp,3g2,mj2';
const MKV = 'matroska,webm';

const track = (index: number, codec: string, extra: object = {}) => ({
  index,
  codec,
  default: index === 0,
  channels: 2,
  ...extra,
});

const source = (patch: Partial<SourceFacts> = {}): SourceFacts => ({
  formatName: MP4,
  video: { codec: 'h264', height: 1080, profile: 'High' },
  tracks: { audio: [track(0, 'aac')], subtitles: [] },
  ...patch,
});

const PLAYER: PlayerCapabilities = {
  containers: ['mp4'],
  video: [
    { codec: 'h264', maxHeight: 1080, maxBitDepth: 8 },
    { codec: 'hevc', profiles: ['Main', 'main-10'], maxHeight: 2160, hdr: ['hdr10'] },
  ],
  audio: [{ codec: 'aac', maxChannels: 2 }, { codec: 'eac3' }],
};

const choose = (patch: Partial<DeliveryQuestion> = {}) =>
  chooseDelivery({
    source: source(),
    player: PLAYER,
    requested: 'auto',
    mode: 'play',
    ...patch,
  });

const hevc = (video: object): SourceFacts =>
  source({ video: { codec: 'hevc', height: 2160, profile: 'Main 10', ...video } });

describe('remuxRuledOut', () => {
  it.each([
    ['nothing in the name', {}, undefined, []],
    ['a codec it takes', { codec: 'hevc', height: 2160, container: 'mkv' }, undefined, []],
    ['a codec it lacks', { codec: 'av1' }, undefined, ['video-codec']],
    ['a codec no remux has', { codec: 'xvid' }, undefined, ['video-codec']],
    ['a container without an index', { container: 'ts' }, undefined, ['container']],
    ['too tall for every codec', { height: 4320 }, undefined, ['height']],
    ['too tall for its codec', { codec: 'h264', height: 2160 }, undefined, ['height']],
    ['taller than asked for', { height: 1080 }, { maxHeight: 720 }, ['quality']],
    ['as tall as asked for', { height: 720 }, { maxHeight: 720 }, []],
    ['HDR, whichever', { codec: 'hevc', hdr: 'dv' }, undefined, []],
    ['HDR in a codec it has only in SDR', { codec: 'h264', hdr: 'hdr10' }, undefined, ['hdr']],
  ] as [string, ParsedSource, SessionQuality | undefined, DeliveryBlocker[]][])(
    '%s',
    (_name, parsed, quality, expected) => {
      expect(remuxRuledOut(parsed, PLAYER, quality)).toEqual(expected);
    },
  );
});

describe('chooseDelivery', () => {
  const cases: [
    string,
    Partial<DeliveryQuestion>,
    'direct' | 'remux' | 'transcode',
    DeliveryBlocker[],
    DeliveryBlocker[],
  ][] = [
    ['a file the player takes whole', {}, 'direct', [], []],
    ['another container', { source: source({ formatName: MKV }) }, 'remux', ['container'], []],
    [
      'audio it does not decode',
      { source: source({ tracks: { audio: [track(0, 'dts')], subtitles: [] } }) },
      'remux',
      ['audio-codec'],
      [],
    ],
    [
      'too many channels',
      { source: source({ tracks: { audio: [track(0, 'aac', { channels: 6 })], subtitles: [] } }) },
      'remux',
      ['audio-channels'],
      [],
    ],
    [
      'embedded subtitles',
      { source: source({ tracks: { audio: [], subtitles: [track(0, 'subrip')] } }) },
      'remux',
      ['embedded-subtitles'],
      [],
    ],
    [
      'an audio track that is not the default',
      {
        source: source({ tracks: { audio: [track(0, 'aac'), track(1, 'aac')], subtitles: [] } }),
        audioTrack: 1,
      },
      'remux',
      ['audio-track'],
      [],
    ],
    [
      'the same with track selection',
      {
        source: source({
          tracks: { audio: [track(0, 'aac'), track(1, 'aac')], subtitles: [track(0, 'subrip')] },
        }),
        audioTrack: 1,
        player: { ...PLAYER, trackSelection: true },
      },
      'direct',
      [],
      [],
    ],
    [
      'a container without a keyframe index',
      { source: source({ formatName: 'mpegts' }) },
      'transcode',
      ['container'],
      ['container'],
    ],
    [
      'a playlist',
      { source: source({ formatName: 'hls' }) },
      'transcode',
      ['container'],
      ['container'],
    ],
    [
      'a codec the player lacks',
      { source: source({ video: { codec: 'av1', height: 1080 } }) },
      'transcode',
      ['video-codec'],
      ['video-codec'],
    ],
    [
      'no video',
      { source: { formatName: MP4, tracks: { audio: [], subtitles: [] } } },
      'transcode',
      ['video-codec'],
      ['video-codec'],
    ],
    [
      'a codec remux cannot carry',
      {
        source: source({ video: { codec: 'mpeg4', height: 480 }, formatName: 'avi' }),
        player: TYPICAL_PLAYERS.native,
      },
      'direct',
      [],
      ['container', 'video-codec'],
    ],
    [
      'a picture too tall and too deep',
      { source: source({ video: { codec: 'h264', height: 2160, profile: 'High 10' } }) },
      'transcode',
      ['height', 'bit-depth', 'hdr-unknown'],
      ['height', 'bit-depth', 'hdr-unknown'],
    ],
    ['HDR it shows', { source: hevc({ hdr: 'hdr10' }) }, 'direct', [], []],
    ['HDR it does not', { source: hevc({ hdr: 'hlg' }) }, 'transcode', ['hdr'], ['hdr']],
    [
      '10 bits, HDR not reported',
      { source: hevc({}) },
      'transcode',
      ['hdr-unknown'],
      ['hdr-unknown'],
    ],
    [
      'a profile not listed',
      { source: hevc({ profile: 'Rext', hdr: 'hdr10' }) },
      'transcode',
      ['video-profile'],
      ['video-profile'],
    ],
    ['mode full', { mode: 'full' }, 'transcode', ['mode'], ['mode']],
    [
      'a transcode asked for',
      { requested: 'transcode' },
      'transcode',
      ['requested'],
      ['requested'],
    ],
    ['over the quality', { quality: { maxHeight: 720 } }, 'transcode', ['quality'], ['quality']],
    [
      'an unknown bitrate against a limit',
      { player: { ...PLAYER, maxBitrate: 5_000_000 } },
      'transcode',
      ['bitrate'],
      ['bitrate'],
    ],
    [
      'a bitrate within the limits',
      {
        source: source({ bitrate: 4_000_000 }),
        player: { ...PLAYER, maxBitrate: 5_000_000 },
        quality: { maxHeight: 1080, bitrate: 4_000_000 },
      },
      'direct',
      [],
      [],
    ],
    [
      'audio to convert for a player without AAC',
      {
        source: source({ tracks: { audio: [track(0, 'dts')], subtitles: [] } }),
        player: { ...PLAYER, audio: [{ codec: 'opus' }] },
      },
      'transcode',
      ['audio-codec'],
      ['audio-codec'],
    ],
  ];
  it.each(cases)('%s', (_name, question, delivery, notDirect, notRemux) => {
    expect(choose(question)).toEqual({ delivery, notDirect, notRemux });
  });

  it('takes the entry of a codec that allows all of it', () => {
    const player: PlayerCapabilities = {
      ...PLAYER,
      video: [
        { codec: 'h264', maxHeight: 2160, maxBitDepth: 8, profiles: ['Main'] },
        { codec: 'h264', maxHeight: 1080, profiles: ['High'] },
      ],
    };
    expect(choose({ player }).delivery).toBe('direct');
    // No entry allows a 2160p High picture, though each allows a part of it.
    const tall = source({ video: { codec: 'h264', height: 2160, profile: 'High' } });
    expect(choose({ player, source: tall }).delivery).toBe('transcode');
  });
});

describe('a player’s limits', () => {
  const plays = (source: SourceFacts, ...video: PlayerCapabilities['video']) =>
    choose({ source, player: { ...PLAYER, video } }).notRemux;
  const tenBit = { codec: 'hevc' as const, maxBitDepth: 10 };

  it('allow a frame rate by codec and height, and one nobody knows', () => {
    const video: PlayerCapabilities['video'] = [
      { codec: 'h264', maxHeight: 2160, maxFrameRate: 30 },
      { codec: 'h264', maxHeight: 1080, maxFrameRate: 60 },
    ];
    const film = (height: number, frameRate?: number) =>
      source({
        video: { codec: 'h264', height, profile: 'High', ...(frameRate && { frameRate }) },
      });
    expect(plays(film(2160, 23.976), ...video)).toEqual([]);
    expect(plays(film(1080, 59.94), ...video)).toEqual([]);
    expect(plays(film(2160, 59.94), ...video)).toEqual(['frame-rate']);
    expect(plays(film(2160), ...video)).toEqual([]);
  });

  it('let Dolby Vision play by its profile, or as what it is without', () => {
    const eight = hevc({ hdr: 'hdr10', dolbyVision: { profile: 8 } });
    const five = hevc({ dolbyVision: { profile: 5 } });
    const unknown = hevc({ dolbyVision: {} });
    const sdr = { ...tenBit };
    const hdr10: PlayerCapabilities['video'][number] = { ...tenBit, hdr: ['hdr10'] };
    const dolby = { ...tenBit, dolbyVision: [5, 8] };
    expect([eight, five, unknown].map((film) => plays(film, sdr))).toEqual([
      ['hdr'],
      ['hdr'],
      ['hdr'],
    ]);
    expect([eight, five, unknown].map((film) => plays(film, hdr10))).toEqual([
      [],
      ['hdr'],
      ['hdr'],
    ]);
    // An unknown one may be a disc's 7.
    expect([eight, five, unknown].map((film) => plays(film, dolby))).toEqual([[], [], ['hdr']]);
    expect(plays(unknown, { ...tenBit, dolbyVision: [5, 7, 8] })).toEqual([]);
  });
});

describe('what a probe says', () => {
  it('tells WebM from Matroska by its codecs', () => {
    const vp9 = { codec: 'vp9', height: 1080 };
    const opus = { audio: [track(0, 'opus')], subtitles: [] };
    expect(containerOf(source({ formatName: MKV, video: vp9, tracks: opus }))).toBe('webm');
    expect(containerOf(source({ formatName: MKV, video: vp9 }))).toBe('mkv');
    expect(containerOf(source({ formatName: MKV }))).toBe('mkv');
  });

  it('takes the bit depth from the engine, else from the profile', () => {
    expect(bitDepthOf(hevc({}))).toBe(10);
    expect(bitDepthOf(hevc({ bitDepth: 8 }))).toBe(8);
    expect(bitDepthOf(hevc({ profile: 'Main' }))).toBe(8);
    expect(bitDepthOf(hevc({ profile: 'Rext' }))).toBeUndefined();
  });

  it('gives an average bitrate only for a known size', () => {
    const probe = { durationSec: 100, streams: [] };
    expect(sourceFacts(probe, 50_000_000).bitrate).toBe(4_000_000);
    expect(sourceFacts(probe).bitrate).toBeUndefined();
  });
});

describe('a session', () => {
  const rigs: Rig[] = [];
  afterEach(async () => {
    for (const r of rigs.splice(0)) {
      r.service.stop();
      await r.settle();
      await r.db.destroy();
    }
  });
  const rig = async (options: RigOptions = {}) => {
    const r = await sessionRig(options);
    rigs.push(r);
    return r;
  };
  const logged = (r: Rig) =>
    r.log.lines().filter((line) => String(line.msg).startsWith('delivery choice'));

  it('logs the choice for its player and is transcoded all the same', async () => {
    const r = await rig();
    const key = r.list(httpStream('a-secret-name'));
    const request = { key: 'tv', item: MOVIE, source: { key } };
    const { session } = await r.service.create({ ...request, player: PLAYER });
    await r.settle();
    expect(await r.service.get(session.id)).toMatchObject({
      status: 'ready',
      delivery: 'transcode',
      mediaEntry: 'master.m3u8',
    });
    const [line, ...rest] = logged(r);
    expect(rest).toEqual([]);
    expect(line).toMatchObject({
      sessionId: session.id,
      container: 'mkv',
      audio: ['aac'],
      // The fake's probe gives no profile, so the bit depth is unknown.
      wouldChoose: 'transcode',
      notRemux: ['bit-depth', 'hdr-unknown'],
    });
    expect(JSON.stringify(line)).not.toContain('a-secret-name');
    // Part of the identity: with an engine that remuxes, the media can differ.
    expect((await r.service.create({ ...request, player: PLAYER })).created).toBe(false);
    expect((await r.service.create(request)).created).toBe(true);
  });

  it('judges a source too tall to transcode, by the quality asked for and not the capped one', async () => {
    const fixture = PROBE_FIXTURES['hdr-4k'];
    const r = await rig({ fake: { defaultProbe: 'hdr-4k' } });
    const { session } = await r.service.create({
      item: MOVIE,
      source: { key: r.list(httpStream('tall')) },
      quality: { maxHeight: 2160 },
      player: PLAYER,
    });
    await r.settle();
    expect(await r.service.get(session.id)).toMatchObject({
      status: 'failed',
      failureReason: 'needs-prepare',
    });
    expect(fixture.streams[0]?.height).toBe(2160);
    expect(logged(r)).toMatchObject([{ wouldChoose: 'remux', notDirect: ['container'] }]);
  });

  it('logs typical players at debug only', async () => {
    const quiet = await rig();
    await quiet.service.create({ item: MOVIE, source: { key: quiet.list(httpStream('x')) } });
    await quiet.settle();
    expect(logged(quiet)).toEqual([]);

    const r = await rig({ logLevel: 'debug', fake: { defaultProbe: 'hdr-4k' } });
    await r.service.create({
      item: MOVIE,
      source: { key: r.list(httpStream('x')) },
      delivery: 'transcode',
    });
    await r.settle();
    expect(logged(r)).toMatchObject([
      {
        wouldChoose: {
          browser: 'transcode',
          browserHevc: 'remux',
          iphone: 'remux',
          native: 'direct',
        },
      },
    ]);
  });

  it('refuses a malformed player', () => {
    const body = { item: MOVIE, source: { auto: true } };
    expect(CreateSessionSchema.safeParse({ ...body, player: PLAYER }).success).toBe(true);
    for (const player of [
      {},
      { ...PLAYER, containers: ['ogg'] },
      { ...PLAYER, video: [{ codec: 'h264', maxHeight: 0 }] },
      { ...PLAYER, maxBitrate: 1 },
    ]) {
      expect(CreateSessionSchema.safeParse({ ...body, player }).success).toBe(false);
    }
  });
});
