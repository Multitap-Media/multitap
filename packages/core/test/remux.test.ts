/** The pure half of remuxing (okf:architecture/remux-engine): the copy rule, playlists and init segments. */
import { describe, expect, it } from 'vitest';
import { correctInit, videoOfInit } from '../src/engines/mp4-init.ts';
import {
  remuxFileKind,
  remuxMaster,
  remuxPlaylist,
  renditionsOf,
  segmentLengths,
  segmentsOfCopy,
  type RemuxSession,
  type StremioProbe,
} from '../src/engines/remux.ts';
import { isRemuxVersion } from '../src/engines/stremio.ts';
import { avcC, box, colr, fakeInit, hvcC } from './fakes/stremio.ts';

/** Keyframes at these seconds, 25 frames a second. */
const at = (...seconds: number[]) => ({
  timescale: 1000,
  frame: 40,
  keyframes: seconds.map((s) => s * 1000),
});

// The last keyframe counts as one frame long, so it always joins the segment before it.
describe('segmentsOfCopy', () => {
  it.each([
    ['one segment per interval of 6 s or more', at(0, 8, 16), 2],
    ['short intervals joined up to 6 s', at(0, 2, 4, 6, 8, 10, 12), 2],
    ['not joined past 12 s', at(0, 5, 13, 21), 3],
    ['an interval of exactly 12 s', at(0, 12, 20), 2],
    ['one of 12 s before the last keyframe', at(0, 12), 'close-keyframes'],
    ['an interval over 12 s', at(0, 12.1, 20), 'keyframe-gap'],
    ['keyframes that go back', at(0, 8, 8), 'keyframe-gap'],
    ['close keyframes that fit', at(0, 8, 8.5, 11), 1],
    ['close keyframes that do not fit', at(0, 11.8, 12.2, 20), 'close-keyframes'],
    ['a long interval right after a close one', at(0, 8, 8.5, 16), 'close-keyframes'],
    ['no keyframes', at(), 'no-keyframe-index'],
    ['no index', undefined, 'no-keyframe-index'],
  ])('%s', (_name, index, expected) => {
    expect(segmentsOfCopy(index)).toBe(expected);
  });
});

describe('versions', () => {
  it.each([
    ['4.25.0', true],
    ['4.26.1', true],
    ['5.0.0', true],
    ['4.24.9', false],
    ['3.99.0', false],
    ['next', false],
    [undefined, false],
  ])('%s', (version, expected) => {
    expect(isRemuxVersion(version)).toBe(expected);
  });
});

const SECRET = 'https://debrid.example/key-abc/film.mkv';
const QUERY = `mediaURL=${encodeURIComponent(SECRET)}&videoCodecs=h264`;
const playlist = (...extra: string[]) =>
  [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:8',
    '#EXT-X-MEDIA-SEQUENCE:1',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `#EXT-X-MAP:URI="video0/init.mp4?${QUERY}"`,
    '#EXTINF:8.000000,',
    `video0/segment1.m4s?${QUERY}`,
    '#EXTINF:0.040000,',
    `video0/segment2.m4s?${QUERY}`,
    ...extra,
    '#EXT-X-ENDLIST',
  ].join('\n');

describe('remuxPlaylist', () => {
  it('drops the source, and lets the last video segment reach the end', () => {
    const text = remuxPlaylist(playlist(), 'video0', 20.5) ?? '';
    expect(text).not.toContain('mediaURL');
    expect(text).toContain('#EXT-X-MAP:URI="video0/init.mp4"\n');
    expect(text).toContain('\nvideo0/segment1.m4s\n');
    expect(segmentLengths(text)).toEqual([8, 12.5]);
    expect(text).toContain('#EXT-X-TARGETDURATION:13\n');
    // Nothing is missing when the playlist is already as long.
    expect(segmentLengths(remuxPlaylist(playlist(), 'video0', 5) ?? '')).toEqual([8, 0.04]);
  });

  it.each([
    ['an absolute URL', SECRET],
    ['a tag it does not know', `#EXT-X-KEY:METHOD=AES-128,URI="${SECRET}"`],
    ['another track', `audio0/segment1.m4s?${QUERY}`],
    ['a path out of the session', `video0/../settings?${QUERY}`],
    ['a comment', `# ${SECRET}`],
  ])('refuses %s', (_name, line) => {
    expect(remuxPlaylist(playlist(line), 'video0', 20)).toBeUndefined();
  });

  it('refuses what is no playlist', () => {
    expect(remuxPlaylist('', 'video0', 20)).toBeUndefined();
    expect(remuxPlaylist('<html>', 'video0', 20)).toBeUndefined();
  });
});

describe('the master', () => {
  const probe: StremioProbe = {
    durationSec: 100,
    streams: [
      { id: 0, track: 'video', codec: 'h264' },
      { id: 0, track: 'audio', codec: 'ac3', lang: 'eng', title: 'Surround' },
      { id: 1, track: 'audio', codec: 'aac', lang: 'eng', title: 'Surround' },
      { id: 2, track: 'audio', codec: 'aac', title: 'a",URI="https://evil.example/\n#EXT' },
      { id: 0, track: 'subtitle', codec: 'hdmv_pgs_subtitle', lang: 'eng' },
      { id: 1, track: 'subtitle', codec: 'subrip', lang: 'ita' },
    ],
  };
  const session: RemuxSession = {
    videoCodecs: ['h264'],
    maxAudioChannels: 2,
    durationSec: 100,
    bitrate: 6_000_000,
    width: 1920,
    height: 1080,
    audio: renditionsOf(probe, 'audio'),
    subtitles: renditionsOf(probe, 'subtitle'),
  };

  it('names every rendition once, and the server’s own numbers in the files', () => {
    const text = remuxMaster(session);
    expect(text).toContain(
      'NAME="Surround",LANGUAGE="eng",AUTOSELECT=YES,DEFAULT=YES,URI="audio0.m3u8"',
    );
    expect(text).toContain(
      'NAME="Surround (2)",LANGUAGE="eng",AUTOSELECT=YES,DEFAULT=NO,URI="audio1.m3u8"',
    );
    // Image subtitles are left out, and keep their number.
    expect(text).toContain(
      'NAME="ita",LANGUAGE="ita",AUTOSELECT=NO,DEFAULT=NO,URI="subtitle1.m3u8"',
    );
    expect(text).not.toContain('subtitle0');
    expect(text).toContain(
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="audio",SUBTITLES="subtitles"\nvideo0.m3u8\n',
    );
  });

  it('a track title can’t add an attribute or a line', () => {
    const text = remuxMaster(session);
    expect(text).toContain('NAME="a ,URI= https://evil.example/ #EXT",AUTOSELECT');
    expect(text.split('\n')).toHaveLength(9);
  });
});

describe('remuxFileKind', () => {
  it.each([
    ['master.m3u8', 'playlist'],
    ['video0.m3u8', 'playlist'],
    ['audio12.m3u8', 'playlist'],
    ['audio1/init.mp4', 'init'],
    ['video0/segment12.m4s', 'segment'],
    ['subtitle3/segment1.vtt', 'subtitle'],
    ['video1.m3u8', undefined],
    ['video0/segment1.ts', undefined],
    ['video0/../destroy', undefined],
    ['destroy', undefined],
    ['source/subtitle/0.ass', undefined],
    ['video0/segment1.m4s?x', undefined],
    ['seg1.ts', undefined],
  ])('%s', (file, kind) => {
    expect(remuxFileKind(file)).toBe(kind);
  });
});

describe('init segments', () => {
  it.each([
    [
      'H.264 High',
      { entry: 'avc1', config: [avcC()] },
      { codec: 'h264', profile: 'High', bitDepth: 8 },
    ],
    [
      'H.264 High 10',
      { entry: 'avc1', config: [avcC(110)] },
      { codec: 'h264', profile: 'High 10', bitDepth: 10 },
    ],
    [
      'HEVC in PQ',
      { entry: 'hev1', config: [hvcC(), colr(16)] },
      { codec: 'hevc', profile: 'Main 10', bitDepth: 10, hdr: 'hdr10' },
    ],
    [
      'HEVC in HLG',
      { entry: 'hvc1', config: [colr(18), hvcC()] },
      { codec: 'hevc', profile: 'Main 10', bitDepth: 10, hdr: 'hlg' },
    ],
    [
      '10-bit SDR',
      { entry: 'hev1', config: [hvcC(), colr(1)] },
      { codec: 'hevc', profile: 'Main 10', bitDepth: 10, hdr: 'none' },
    ],
    [
      'Dolby Vision over PQ',
      {
        entry: 'hev1',
        config: [hvcC(), colr(16), box('dvvC', Buffer.from([1, 0, 0x10, 0x35, 0x10]))],
      },
      {
        codec: 'hevc',
        profile: 'Main 10',
        bitDepth: 10,
        hdr: 'hdr10',
        dolbyVision: { profile: 8 },
      },
    ],
    [
      'Dolby Vision that looks wrong without it',
      { entry: 'hev1', config: [hvcC(), box('dvcC', Buffer.from([1, 0, 0x0a, 0x35, 0x00]))] },
      { codec: 'hevc', profile: 'Main 10', bitDepth: 10, dolbyVision: { profile: 5 } },
    ],
    [
      'Dolby Vision under a name of its own, which other players refuse',
      {
        entry: 'dvh1',
        config: [hvcC(), colr(16), box('dvvC', Buffer.from([1, 0, 0x10, 0x35, 0x10]))],
      },
      { codec: 'hevc', profile: 'Main 10', bitDepth: 10, dolbyVision: { profile: 8 } },
    ],
    [
      'unspecified colours',
      { entry: 'avc1', config: [avcC(), colr(2)] },
      { codec: 'h264', profile: 'High', bitDepth: 8 },
    ],
    ['sound only', { entry: 'mp4a' }, undefined],
  ])('reads %s', (_name, init, expected) => {
    expect(videoOfInit(fakeInit(init))).toEqual(expected);
  });

  it('renames HEVC and changes nothing else', () => {
    const before = fakeInit({ entry: 'hev1', config: [hvcC()], edits: [[0, 1024]] });
    const after = fakeInit({ entry: 'hvc1', config: [hvcC()], edits: [[0, 1024]] });
    expect(Buffer.from(correctInit(before))).toEqual(after);
  });

  it('drops a leading empty edit, and the edit list with it when that was all', () => {
    const late = fakeInit({
      entry: 'mp4a',
      edits: [
        [1070, -1],
        [0, 1024],
      ],
    });
    expect(Buffer.from(correctInit(late))).toEqual(fakeInit({ entry: 'mp4a', edits: [[0, 1024]] }));
    const only = fakeInit({ entry: 'mp4a', edits: [[1070, -1]] });
    expect(Buffer.from(correctInit(only))).toEqual(fakeInit({ entry: 'mp4a' }));
  });

  it('takes broken input as it is', () => {
    const whole = fakeInit({ entry: 'hev1', config: [hvcC()], edits: [[1070, -1]] });
    for (let length = 0; length < whole.length; length += 1) {
      const part = whole.subarray(0, length);
      expect(() => videoOfInit(part)).not.toThrow();
      expect(correctInit(part).byteLength).toBeLessThanOrEqual(length);
    }
    const lying = Buffer.from(whole);
    lying.writeUInt32BE(0xffffffff, lying.indexOf('elst') + 8);
    expect(() => correctInit(lying)).not.toThrow();
  });
});
