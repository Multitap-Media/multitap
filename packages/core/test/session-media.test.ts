/** A session's `media` (okf:architecture/playback-session): what clients learn of the playing source. */
import { SessionMediaSchema } from '@multitap/api';
import { afterEach, describe, expect, it } from 'vitest';
import { nameTracks, tracksOf } from '../src/engines/engine-module.ts';
import { frameRateOf, reportedFrameRate } from '../src/engines/frame-rate.ts';
import { trackTitle } from '../src/engines/tracks.ts';
import { fileNameOf } from '../src/selection/candidates.ts';
import { mediaOf } from '../src/sessions/media.ts';
import { must } from './selection-fixtures.ts';
import { httpStream, MOVIE, sessionRig, type Rig } from './session-setup.ts';

/** Keyframes some 4 s apart, of a film with this rate, in units of `timescale`. */
const index = (rate: number, timescale: number, count = 200) => ({
  timescale,
  frame: Math.round(timescale / rate),
  keyframes: Array.from({ length: count }, (_, i) =>
    Math.round(((i * 97 + (i % 7)) / rate) * timescale),
  ),
});

describe('the frame rate', () => {
  it.each([
    [24_000 / 1001, 23.976],
    [24, 24],
    [25, 25],
    [30_000 / 1001, 29.97],
    [30, 30],
    [50, 50],
    [60_000 / 1001, 59.94],
    [60, 60],
  ])('of %f is told from its neighbours in milliseconds and in finer units', (rate, shown) => {
    expect(frameRateOf(index(rate, 1000))).toBe(shown);
    expect(frameRateOf(index(rate, 90_000))).toBe(shown);
  });

  it('survives a first keyframe that lies off the others', () => {
    const film = index(25, 1000);
    film.keyframes[0] = 5;
    expect(frameRateOf(film)).toBe(25);
  });

  it('is left out when it is not sure', () => {
    // 42 ms a frame, and too few keyframes to tell 23.976 from 24.
    expect(frameRateOf(index(24, 1000, 2))).toBeUndefined();
    // Keyframes at no steady rate.
    const loose = index(25, 1000);
    expect(
      frameRateOf({ ...loose, keyframes: loose.keyframes.map((at, i) => at + ((i * 13) % 40)) }),
    ).toBeUndefined();
    expect(frameRateOf({ timescale: 1000, frame: 42, keyframes: [] })).toBeUndefined();
  });

  it('as reported is rounded, and a time base is none', () => {
    expect(reportedFrameRate(24_000 / 1001)).toBe(23.976);
    for (const fps of [undefined, 0, 1000, 90_000, Number.NaN]) {
      expect(reportedFrameRate(fps)).toBeUndefined();
    }
  });
});

describe('mediaOf', () => {
  it('gives every detail there is, in the schema’s shape', () => {
    const media = mediaOf({
      formatName: 'matroska,webm',
      durationSec: 7200.5,
      bitrate: 20_000_000,
      video: {
        codec: 'hevc',
        profile: 'Main 10',
        width: 3840,
        height: 1600,
        frameRate: 23.976,
        hdr: 'hdr10',
        dolbyVision: { profile: 8 },
        bitrate: 18_000_000,
      },
      tracks: { audio: [], subtitles: [] },
    });
    expect(media).toEqual({
      container: 'mkv',
      durationSec: 7200.5,
      bitrate: 20_000_000,
      video: {
        codec: 'hevc',
        profile: 'Main 10',
        width: 3840,
        height: 1600,
        frameRate: 23.976,
        // From the profile.
        bitDepth: 10,
        hdr: 'hdr10',
        dolbyVision: { profile: 8 },
        bitrate: 18_000_000,
      },
    });
    expect(SessionMediaSchema.parse(media)).toEqual(media);
  });

  it('leaves out what it does not know', () => {
    expect(
      mediaOf({
        formatName: 'flv',
        video: { codec: 'h264', hdr: 'something-new' },
        tracks: { audio: [], subtitles: [] },
      }),
    ).toEqual({ video: { codec: 'h264' } });
    expect(mediaOf({ tracks: { audio: [], subtitles: [] } })).toEqual({});
  });
});

describe('track titles', () => {
  it('are one line, and absent when empty', () => {
    expect(trackTitle(' Director\n\u0000 Commentary ')).toBe('Director Commentary');
    expect(trackTitle('x'.repeat(300))).toHaveLength(200);
    for (const empty of [undefined, '', ' \t']) expect(trackTitle(empty)).toBeUndefined();
  });

  const probe = (title?: string) =>
    tracksOf({
      durationSec: 60,
      streams: [
        { index: 1, track: 'audio', codec: 'aac', lang: 'eng' },
        { index: 2, track: 'audio', codec: 'aac' },
        { index: 3, track: 'subtitle', codec: 'hdmv_pgs_subtitle', lang: 'eng', title: 'Signs' },
        { index: 4, track: 'subtitle', codec: 'subrip', lang: 'eng' },
        { index: 5, track: 'subtitle', codec: 'ass', lang: 'eng', ...(title && { title }) },
        { index: 6, track: 'subtitle', codec: 'subrip' },
      ],
    });
  const MASTER = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="eng",NAME="eng",DEFAULT=YES,URI="sub0.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="eng",NAME="Forced",DEFAULT=NO,URI="sub1.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="und",NAME="Subtitle 3",DEFAULT=NO,URI="sub2.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="und",NAME="Nobody",DEFAULT=NO,URI="sub9.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="eng",NAME="eng",DEFAULT=YES,URI="audio0.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Commentary",DEFAULT=NO,URI="audio1.m3u8"',
  ].join('\n');

  it('come from the master where the probe has none', () => {
    const tracks = probe();
    nameTracks(tracks, MASTER);
    expect(tracks.subtitles.map((t) => t.title)).toEqual([undefined, 'Forced', undefined]);
    expect(tracks.audio.map((t) => t.title)).toEqual([undefined, 'Commentary']);
    const probed = probe('Full');
    nameTracks(probed, MASTER);
    expect(probed.subtitles[1]?.title).toBe('Full');
  });

  it('image subtitles are listed apart', () => {
    expect(probe().imageSubtitles).toEqual([
      { codec: 'hdmv_pgs_subtitle', lang: 'eng', title: 'Signs' },
    ]);
  });
});

describe('fileNameOf', () => {
  const named = (filename: string) =>
    fileNameOf({ ...httpStream('film'), behaviorHints: { filename } } as never);

  it('is the addon’s file name, without its folders', () => {
    expect(named('Film.2026.1080p.mkv')).toBe('Film.2026.1080p.mkv');
    expect(named('Some Pack/Season 1/E01.mkv')).toBe('E01.mkv');
    expect(named('Some Pack\\E01.mkv')).toBe('E01.mkv');
  });

  it('is absent without one, and never a URL', () => {
    expect(fileNameOf(httpStream('film'))).toBeUndefined();
    for (const given of [
      '',
      ' ',
      'folder/',
      'https://debrid.example/key/film.mkv',
      'x'.repeat(501),
    ])
      expect(named(given)).toBeUndefined();
  });
});

describe('a session', () => {
  let rig: Rig | undefined;
  afterEach(async () => {
    rig?.service.stop();
    await rig?.settle();
    await rig?.db.destroy();
  });

  it('shows its source’s media and audio details once ready, kept in the database, and not before', async () => {
    const r = (rig = await sessionRig());
    r.fake.setProbe('https://media.example/film.mkv', {
      duration: 5400,
      formatName: 'matroska,webm',
      streams: [
        {
          index: 0,
          track: 'video',
          codec: 'h264',
          profile: 'High',
          width: 1920,
          height: 1080,
          fps: 24_000 / 1001,
          bitrate: 8_000_000,
        },
        {
          index: 1,
          track: 'audio',
          codec: 'dts',
          profile: 'DTS-HD MA',
          channels: 6,
          bitrate: 1_509_000,
        },
      ],
    });
    const { session } = await r.service.create({
      item: MOVIE,
      source: { key: r.list(httpStream('film')) },
    });
    expect(session.media).toBeUndefined();
    await r.settle();
    const ready = must(await r.service.get(session.id));
    const media = {
      container: 'mkv',
      durationSec: 5400,
      video: {
        codec: 'h264',
        profile: 'High',
        width: 1920,
        height: 1080,
        frameRate: 23.976,
        bitDepth: 8,
        bitrate: 8_000_000,
      },
    };
    expect(ready).toMatchObject({ status: 'ready', media, progress: { phase: 'ready' } });
    expect(ready.media).toEqual(media);
    expect(ready.tracks?.audio).toEqual([
      {
        index: 0,
        codec: 'dts',
        channels: 6,
        profile: 'DTS-HD MA',
        bitrate: 1_509_000,
        default: false,
      },
    ]);
    expect((await r.repo.get(session.id))?.media).toEqual(media);
    // This addon gave no file name.
    expect(ready).not.toHaveProperty('fileName');
  });

  it('shows how its addon listed the source, and its tracks’ names', async () => {
    const r = (rig = await sessionRig());
    r.fake.setProbe('https://media.example/film.mkv', {
      duration: 5400,
      formatName: 'matroska,webm',
      streams: [
        { index: 0, track: 'video', codec: 'h264', width: 1920, height: 1080 },
        { index: 1, track: 'audio', codec: 'aac', lang: 'eng' },
        { index: 2, track: 'subtitle', codec: 'hdmv_pgs_subtitle', lang: 'ita' },
        { index: 3, track: 'subtitle', codec: 'subrip', lang: 'eng', masterName: 'Forced' },
      ],
    });
    const stream = { ...httpStream('film'), title: 'Film.2026.1080p.x264.mkv' };
    const { session } = await r.service.create({
      item: MOVIE,
      source: { key: r.list(stream) },
    });
    expect(session.chosenSource).toBeUndefined();
    await r.settle();
    const ready = must(await r.service.get(session.id));
    expect(ready.chosenSource).toMatchObject({
      kind: 'http',
      title: 'Film.2026.1080p.x264.mkv',
      parsed: { height: 1080, codec: 'h264' },
    });
    expect(ready.chosenSource).not.toHaveProperty('score');
    expect(JSON.stringify(ready)).not.toContain('media.example');
    expect(ready.tracks).toMatchObject({
      subtitles: [{ index: 0, lang: 'eng', title: 'Forced' }],
      imageSubtitles: [{ codec: 'hdmv_pgs_subtitle', lang: 'ita' }],
    });
    // Nobody asked for the film as it is.
    expect(ready).not.toHaveProperty('notRemuxed');
  });

  it('shows its source’s file name once ready, kept in the database', async () => {
    const r = (rig = await sessionRig());
    const stream = {
      ...httpStream('film'),
      behaviorHints: { filename: 'Pack/Film.2026.1080p.mkv' },
    } as ReturnType<typeof httpStream>;
    const { session } = await r.service.create({ item: MOVIE, source: { key: r.list(stream) } });
    expect(session.fileName).toBeUndefined();
    await r.settle();
    expect(must(await r.service.get(session.id)).fileName).toBe('Film.2026.1080p.mkv');
    expect((await r.repo.get(session.id))?.fileName).toBe('Film.2026.1080p.mkv');
  });
});
