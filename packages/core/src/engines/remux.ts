/**
 * The pure half of remuxing through Stremio's server
 * (okf:architecture/remux-engine): whether it will copy a source, and the
 * playlists a player gets. The engine calls are in stremio-module.ts.
 */
import type { MediaTrack, SessionTracks } from '@multitap/api';
import { IMAGE_SUBTITLES, imageSubtitlesOf, trackTitle } from './tracks.ts';

/** Codecs Stremio's server can copy into fMP4 segments. */
export const REMUX_VIDEO_CODECS = ['h264', 'hevc', 'vp9', 'av1'] as const;
export type RemuxVideoCodec = (typeof REMUX_VIDEO_CODECS)[number];

/** Seconds of video the server puts in a segment at least, and at most. */
const SEGMENT_SEC = 6;
const SEGMENT_MAX_SEC = 12;
/** A keyframe this close to its neighbour is always joined to it. */
const CLOSE_FRAMES = 20;

/** Why Stremio's server would transcode a source instead of copying it. */
export type CopyRefusal =
  | 'no-keyframe-index'
  /** Keyframes more than 12 s apart. */
  | 'keyframe-gap'
  /** Close keyframes that don't fit a 12 s segment together. */
  | 'close-keyframes';

export interface KeyframeIndex {
  /** Units per second of `keyframes` and `frame`. */
  timescale: number;
  keyframes: readonly number[];
  /** Length of one frame. */
  frame: number;
}

/** `/hlsv2/probe?samples=1` reshaped (stremio.ts). */
export interface StremioProbe {
  /** Seconds; 0 for live or unknown. */
  durationSec: number;
  formatName?: string;
  /** Bits per second. */
  bitrate?: number;
  streams: {
    /** Its number among the file's tracks of this kind. */
    id: number;
    track: string;
    codec: string;
    width?: number;
    height?: number;
    hdr10?: boolean;
    dolbyVision?: boolean;
    channels?: number;
    lang?: string;
    title?: string;
  }[];
  /** Of the video stream that plays; absent for a container without an index. */
  keyframes?: KeyframeIndex;
}

/**
 * The server cuts a copy at source keyframes and silently transcodes what it
 * can't cut into segments of at most 12 s. This gives its answer beforehand:
 * the number of segments, or why not. Compared with v4.25.0 on real files
 * (okf:discovery/stremio-server-remux-trial).
 */
export function segmentsOfCopy(index: KeyframeIndex | undefined): number | CopyRefusal {
  if (index === undefined || index.keyframes.length === 0 || !(index.timescale > 0)) {
    return 'no-keyframe-index';
  }
  const { keyframes, frame, timescale } = index;
  const enough = Math.ceil(SEGMENT_SEC * timescale);
  const most = enough * (SEGMENT_MAX_SEC / SEGMENT_SEC);
  const close = CLOSE_FRAMES * frame;
  // The last keyframe counts as one frame long.
  const gaps = keyframes.map((at, i) => (keyframes[i + 1] ?? at + frame) - at);
  let segments = 0;
  let length = 0;
  for (const [i, gap] of gaps.entries()) {
    if (!(gap > 0) || gap > most) return 'keyframe-gap';
    const joined = gap < close || (gaps[i - 1] ?? Number.POSITIVE_INFINITY) < close;
    if (segments > 0) {
      const fits = length + gap <= most;
      if (joined && !fits) return 'close-keyframes';
      if (fits && (joined || length < enough)) {
        length += gap;
        continue;
      }
    }
    segments += 1;
    length = gap;
  }
  return segments;
}

/** A rendition the server offers, as the master names it. */
export interface RemuxRendition {
  /** Its number in the server's file names (`audio1`), which skip image subtitles. */
  id: number;
  name: string;
  lang?: string;
}

/** What a remux session's requests and master need after a restart: `engine_sessions.remux_json`. */
export interface RemuxSession {
  videoCodecs: RemuxVideoCodec[];
  maxAudioChannels: number;
  durationSec: number;
  /** Bits per second, average of the source. */
  bitrate: number;
  width?: number;
  height?: number;
  audio: RemuxRendition[];
  subtitles: RemuxRendition[];
}

/** Safe inside a quoted playlist attribute, which has no escapes. */
const attribute = (text: string) =>
  text
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u001f\u007f"]+/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .slice(0, 100);

type Stream = StremioProbe['streams'][number];

const offered = (probe: StremioProbe, track: 'audio' | 'subtitle'): Stream[] =>
  probe.streams.filter((s) => s.track === track && !IMAGE_SUBTITLES.has(s.codec));

/** The renditions of a probed source, in the order of its tracks. */
export function renditionsOf(probe: StremioProbe, track: 'audio' | 'subtitle'): RemuxRendition[] {
  const names = new Set<string>();
  return offered(probe, track).map((s, i) => {
    const lang = attribute(s.lang ?? '');
    const wanted = attribute(s.title ?? '') || lang || `Track ${String(i + 1)}`;
    // Names within a group must differ.
    let name = wanted;
    for (let n = 2; names.has(name); n += 1) name = `${wanted} (${String(n)})`;
    names.add(name);
    return lang === '' ? { id: s.id, name } : { id: s.id, name, lang };
  });
}

/** The session's tracks, in the master's order. The server starts on the first audio track. */
export function remuxTracksOf(probe: StremioProbe): SessionTracks {
  const track = (s: Stream, index: number): MediaTrack => {
    const out: MediaTrack = { index, default: s.track === 'audio' && index === 0 };
    if (s.lang !== undefined) out.lang = s.lang;
    if (s.codec !== '') out.codec = s.codec;
    if (s.channels !== undefined) out.channels = s.channels;
    const title = trackTitle(s.title);
    if (title !== undefined) out.title = title;
    return out;
  };
  return {
    audio: offered(probe, 'audio').map(track),
    subtitles: offered(probe, 'subtitle').map(track),
    ...imageSubtitlesOf(probe.streams),
  };
}

/**
 * The master playlist, written by Multitap rather than passed on: the
 * server's has the source URL on every line, track titles it doesn't escape,
 * and a fixed `BANDWIDTH`.
 */
export function remuxMaster(session: RemuxSession): string {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7'];
  const rendition = (type: 'AUDIO' | 'SUBTITLES', r: RemuxRendition, first: boolean) => {
    const audio = type === 'AUDIO';
    const attributes = [
      `TYPE=${type}`,
      `GROUP-ID="${audio ? 'audio' : 'subtitles'}"`,
      `NAME="${r.name}"`,
      ...(r.lang === undefined ? [] : [`LANGUAGE="${r.lang}"`]),
      `AUTOSELECT=${audio ? 'YES' : 'NO'}`,
      `DEFAULT=${audio && first ? 'YES' : 'NO'}`,
      `URI="${audio ? 'audio' : 'subtitle'}${String(r.id)}.m3u8"`,
    ];
    lines.push(`#EXT-X-MEDIA:${attributes.join(',')}`);
  };
  for (const [i, r] of session.audio.entries()) rendition('AUDIO', r, i === 0);
  for (const r of session.subtitles) rendition('SUBTITLES', r, false);
  const variant = [`BANDWIDTH=${String(session.bitrate)}`];
  if (session.width !== undefined && session.height !== undefined) {
    variant.push(`RESOLUTION=${String(session.width)}x${String(session.height)}`);
  }
  if (session.audio.length > 0) variant.push('AUDIO="audio"');
  if (session.subtitles.length > 0) variant.push('SUBTITLES="subtitles"');
  lines.push(`#EXT-X-STREAM-INF:${variant.join(',')}`, 'video0.m3u8', '');
  return lines.join('\n');
}

/** A remux session's files besides the master (okf:architecture/media-gateway). */
const REMUX_FILE =
  /^(?:(?<playlist>(?:video0|(?:audio|subtitle)\d{1,3})\.m3u8)|(?:video0|audio\d{1,3})\/(?:init\.mp4|segment\d{1,7}\.m4s)|subtitle\d{1,3}\/segment\d{1,7}\.vtt)$/;

export type RemuxFileKind = 'playlist' | 'init' | 'segment' | 'subtitle';

/** What a name is among a remux session's files; undefined for any other name. */
export function remuxFileKind(file: string): RemuxFileKind | undefined {
  if (file === 'master.m3u8') return 'playlist';
  const match = REMUX_FILE.exec(file);
  if (match === null) return undefined;
  if (match.groups?.playlist !== undefined) return 'playlist';
  if (file.endsWith('.vtt')) return 'subtitle';
  return file.endsWith('.mp4') ? 'init' : 'segment';
}

/** Whether the session has the track a file belongs to. */
export function hasTrackOf(session: RemuxSession, file: string): boolean {
  const match = /^(video|audio|subtitle)(\d+)[./]/.exec(file);
  const id = Number(match?.[2]);
  if (match?.[1] === 'video') return id === 0;
  return (match?.[1] === 'audio' ? session.audio : session.subtitles).some((r) => r.id === id);
}

/** The lengths of a media playlist's segments. */
export const segmentLengths = (playlist: string): number[] =>
  [...playlist.matchAll(/^#EXTINF:([\d.]+),/gm)].map((m) => Number(m[1]));

/** Playlist tags that hold no URL. */
const PLAIN_TAG =
  /^#(?:EXTM3U|EXT-X-(?:VERSION:\d+|MEDIA-SEQUENCE:\d+|PLAYLIST-TYPE:VOD|ENDLIST|INDEPENDENT-SEGMENTS))$/;

/**
 * A media playlist of `track` (`audio1`) for players: each name without its
 * query, which holds the source URL, and for the video a last segment that
 * reaches `durationSec` (the server leaves the last keyframe interval out).
 * Undefined when the text has anything else in it, so nothing of the engine's
 * ever gets through unseen.
 */
export function remuxPlaylist(
  text: string,
  track: string,
  durationSec: number,
): string | undefined {
  const name = (uri: string): string | undefined => {
    const file = uri.split('?', 1)[0] ?? '';
    const kind = remuxFileKind(file);
    return kind !== undefined && kind !== 'playlist' && file.startsWith(`${track}/`)
      ? file
      : undefined;
  };
  const lengths = segmentLengths(text);
  const total = lengths.reduce((sum, length) => sum + length, 0);
  const missing = track === 'video0' ? durationSec - total : 0;
  const last = (lengths.at(-1) ?? 0) + (missing > 0 ? missing : 0);
  const out: string[] = [];
  let segment = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    const target = /^#EXT-X-TARGETDURATION:(\d+)$/.exec(line)?.[1];
    const map = /^#EXT-X-MAP:URI="([^"]+)"$/.exec(line)?.[1];
    if (PLAIN_TAG.test(line)) {
      out.push(line);
    } else if (target !== undefined) {
      out.push(`#EXT-X-TARGETDURATION:${String(Math.max(Number(target), Math.ceil(last)))}`);
    } else if (/^#EXTINF:\d+(?:\.\d+)?,$/.test(line)) {
      segment += 1;
      out.push(segment === lengths.length ? `#EXTINF:${last.toFixed(6)},` : line);
    } else {
      const file = name(map ?? line);
      if (file === undefined) return undefined;
      out.push(map === undefined ? file : `#EXT-X-MAP:URI="${file}"`);
    }
  }
  return out[0] === '#EXTM3U' ? `${out.join('\n')}\n` : undefined;
}
