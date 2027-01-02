/**
 * Which delivery a source could have on a player (okf:concept/delivery-modes):
 * direct, else remux, else transcode. Pure. It decides whether a source may be
 * remuxed, for `remux` and for `auto` with a `player`; that it could play
 * directly is only logged so far (okf:architecture/remux-engine, build order).
 *
 * It judges the source and the player alone. Whether an engine can remux, has
 * a slot, and accepts the source's keyframes is for the code that acts on it,
 * and so is the range request that proves a direct source can be seeked.
 */
import {
  PICTURE_HDR,
  type ParsedSource,
  type Delivery,
  type PlayerAudioCodec,
  type PlayerCapabilities,
  type PlayerContainer,
  type PlayerVideo,
  type PlayerVideoCodec,
  type SessionMode,
  type SessionQuality,
} from '@multitap/api';
import type { RemuxRequest, SourceFacts } from '../engines/module.ts';
import { REMUX_VIDEO_CODECS } from '../engines/remux.ts';

/** Why a delivery is ruled out. */
export type DeliveryBlocker =
  /** `delivery: 'transcode'` was asked for. */
  | 'requested'
  /** Mode `full` always transcodes. */
  | 'mode'
  | 'container'
  | 'video-codec'
  | 'video-profile'
  | 'height'
  | 'bit-depth'
  | 'frame-rate'
  | 'hdr'
  /** More than 8 bits, and the engine's probe doesn't say whether it is HDR. */
  | 'hdr-unknown'
  | 'audio-codec'
  | 'audio-channels'
  /** The wanted audio track isn't the one a plain file starts with. */
  | 'audio-track'
  | 'embedded-subtitles'
  /** Over the request's `quality`, or unknown against it. */
  | 'quality'
  /** Over the player's `maxBitrate`, or unknown against it. */
  | 'bitrate';

export interface DeliveryChoice {
  delivery: Delivery;
  /** What rules out direct play; empty when nothing does. */
  notDirect: DeliveryBlocker[];
  notRemux: DeliveryBlocker[];
}

export interface DeliveryQuestion {
  source: SourceFacts;
  player: PlayerCapabilities;
  requested: 'auto' | 'remux' | 'transcode';
  mode: SessionMode;
  /** As the client sent it: the session's own is capped for a transcode. */
  quality?: SessionQuality | undefined;
  /** Index into the source's audio tracks of the wanted one; absent = the file's default. */
  audioTrack?: number | undefined;
}

const VIDEO_CODEC_NAMES: Readonly<Record<string, PlayerVideoCodec>> = {
  h264: 'h264',
  hevc: 'hevc',
  av1: 'av1',
  vp9: 'vp9',
  vp8: 'vp8',
  mpeg2video: 'mpeg2',
  mpeg4: 'mpeg4',
  vc1: 'vc1',
};

const AUDIO_CODEC_NAMES: Readonly<Record<string, PlayerAudioCodec>> = {
  aac: 'aac',
  mp3: 'mp3',
  opus: 'opus',
  vorbis: 'vorbis',
  flac: 'flac',
  alac: 'alac',
  ac3: 'ac3',
  eac3: 'eac3',
  dts: 'dts',
  truehd: 'truehd',
};

const WEBM_VIDEO: ReadonlySet<string> = new Set(['vp8', 'vp9', 'av1']);
const WEBM_AUDIO: ReadonlySet<string> = new Set(['opus', 'vorbis']);

/** Containers with the keyframe index a remux needs (okf:discovery/stremio-server-remux-trial). */
const REMUX_CONTAINERS: ReadonlySet<PlayerContainer> = new Set(['mkv', 'webm', 'mp4']);
/** The same, as file extensions. */
const REMUX_EXTENSIONS: ReadonlySet<string> = new Set(['mkv', 'webm', 'mp4', 'm4v', 'mov']);
/** Codecs that can go into fMP4 segments as they are. */
const REMUX_CODECS: ReadonlySet<PlayerVideoCodec> = new Set(REMUX_VIDEO_CODECS);

const videoCodecOf = (source: SourceFacts): PlayerVideoCodec | undefined =>
  VIDEO_CODEC_NAMES[source.video?.codec.toLowerCase() ?? ''];

function audioCodecOf(codec: string | undefined): PlayerAudioCodec | undefined {
  const name = codec?.toLowerCase() ?? '';
  return name.startsWith('pcm_') ? 'pcm' : AUDIO_CODEC_NAMES[name];
}

/**
 * The container, from ffmpeg's format name. It has one name for Matroska and
 * WebM, so a file with nothing but WebM codecs counts as WebM.
 */
export function containerOf(source: SourceFacts): PlayerContainer | undefined {
  const names = (source.formatName ?? '').toLowerCase().split(',');
  if (names.includes('matroska')) {
    const webm =
      WEBM_VIDEO.has(videoCodecOf(source) ?? '') &&
      source.tracks.audio.every((t) => WEBM_AUDIO.has(audioCodecOf(t.codec) ?? ''));
    return webm ? 'webm' : 'mkv';
  }
  if (names.includes('mp4')) return 'mp4';
  if (names.includes('mpegts')) return 'mpegts';
  if (names.includes('avi')) return 'avi';
  return undefined;
}

const profileKey = (profile: string) => profile.toLowerCase().replaceAll(/[^a-z0-9]/g, '');

const EIGHT_BIT_PROFILES: Readonly<Partial<Record<PlayerVideoCodec, ReadonlySet<string>>>> = {
  h264: new Set(['constrainedbaseline', 'baseline', 'main', 'extended', 'high']),
  hevc: new Set(['main', 'mainstillpicture']),
  vp9: new Set(['profile0', 'profile1']),
};
const TEN_BIT_PROFILES: Readonly<Partial<Record<PlayerVideoCodec, ReadonlySet<string>>>> = {
  h264: new Set(['high10', 'high10intra']),
  hevc: new Set(['main10']),
};
/** Codecs with 8-bit video only. */
const EIGHT_BIT_CODECS: ReadonlySet<PlayerVideoCodec> = new Set(['vp8', 'mpeg2', 'mpeg4', 'vc1']);

/** As the engine reports it, else what the codec's profile implies. */
export function bitDepthOf(source: SourceFacts): number | undefined {
  if (source.video?.bitDepth !== undefined) return source.video.bitDepth;
  const codec = videoCodecOf(source);
  if (codec === undefined) return undefined;
  if (EIGHT_BIT_CODECS.has(codec)) return 8;
  const profile = profileKey(source.video?.profile ?? '');
  if (EIGHT_BIT_PROFILES[codec]?.has(profile) === true) return 8;
  // Not exact for a 10-bit profile, which may hold 8 bits: the safe side.
  if (TEN_BIT_PROFILES[codec]?.has(profile) === true) return 10;
  return undefined;
}

/** The profiles films have: 5 has no picture for others, 7 is a disc's, 8 is the usual one. */
const FILM_DOLBY_VISION = [5, 7, 8];

/** Whether the entry shows this Dolby Vision profile; an unknown one may be any. */
const showsDolbyVision = ({ dolbyVision = [] }: PlayerVideo, profile: number | undefined) =>
  (profile === undefined ? FILM_DOLBY_VISION : [profile]).every((one) => dolbyVision.includes(one));

/** What one `video` entry of the player rules out. */
function entryBlockers(entry: PlayerVideo, source: SourceFacts): DeliveryBlocker[] {
  const out: DeliveryBlocker[] = [];
  const { profile, height, frameRate, hdr, dolbyVision } = source.video ?? {};
  if (
    entry.profiles !== undefined &&
    (profile === undefined || !entry.profiles.map(profileKey).includes(profileKey(profile)))
  ) {
    out.push('video-profile');
  }
  if (entry.maxHeight !== undefined && (height === undefined || height > entry.maxHeight)) {
    out.push('height');
  }
  const depth = bitDepthOf(source);
  if (entry.maxBitDepth !== undefined && (depth === undefined || depth > entry.maxBitDepth)) {
    out.push('bit-depth');
  }
  // An unknown one is let through: few films are faster than 30, and an engine
  // often can't tell 23.976 from 24.
  if (frameRate !== undefined && frameRate > (entry.maxFrameRate ?? frameRate)) {
    out.push('frame-rate');
  }
  if (dolbyVision !== undefined && showsDolbyVision(entry, dolbyVision.profile)) return out;
  const shown: readonly string[] = entry.hdr ?? [];
  if (hdr === 'none') return out;
  if (hdr !== undefined) {
    if (!shown.includes(hdr)) out.push('hdr');
  } else if (dolbyVision !== undefined) {
    out.push('hdr');
  } else if (
    depth !== 8 &&
    !(PICTURE_HDR.every((format) => shown.includes(format)) && showsDolbyVision(entry, undefined))
  ) {
    out.push('hdr-unknown');
  }
  return out;
}

const fewest = (lists: DeliveryBlocker[][]): DeliveryBlocker[] | undefined =>
  lists.reduce<DeliveryBlocker[] | undefined>(
    (best, list) => (best === undefined || list.length < best.length ? list : best),
    undefined,
  );

function videoBlockers(source: SourceFacts, player: PlayerCapabilities): DeliveryBlocker[] {
  const codec = videoCodecOf(source);
  const entries = player.video.filter((entry) => entry.codec === codec);
  return fewest(entries.map((entry) => entryBlockers(entry, source))) ?? ['video-codec'];
}

function audioBlockers(question: DeliveryQuestion): DeliveryBlocker[] {
  const { source, player, audioTrack } = question;
  const tracks = source.tracks.audio;
  const first = tracks.find((t) => t.default) ?? tracks[0];
  const track = audioTrack === undefined ? first : tracks[audioTrack];
  if (track === undefined) return [];
  const out: DeliveryBlocker[] = [];
  const codec = audioCodecOf(track.codec);
  const entries = player.audio.filter((entry) => entry.codec === codec);
  if (entries.length === 0) {
    out.push('audio-codec');
  } else if (
    !entries.some(
      ({ maxChannels }) =>
        maxChannels === undefined ||
        (track.channels !== undefined && track.channels <= maxChannels),
    )
  ) {
    out.push('audio-channels');
  }
  if (player.trackSelection !== true && track !== first) out.push('audio-track');
  return out;
}

const over = (value: number | undefined, limit: number | undefined) =>
  limit !== undefined && (value === undefined || value > limit);

export function chooseDelivery(question: DeliveryQuestion): DeliveryChoice {
  const { source, player, quality } = question;
  const shared: DeliveryBlocker[] = [];
  if (question.requested === 'transcode') shared.push('requested');
  if (question.mode === 'full') shared.push('mode');
  shared.push(...videoBlockers(source, player));
  // Neither can lower the picture or the bitrate.
  if (over(source.video?.height, quality?.maxHeight) || over(source.bitrate, quality?.bitrate)) {
    shared.push('quality');
  }
  if (over(source.bitrate, player.maxBitrate)) shared.push('bitrate');

  const container = containerOf(source);
  const codec = videoCodecOf(source);
  const notDirect = [...shared];
  if (container === undefined || !player.containers.includes(container)) {
    notDirect.push('container');
  }
  const audio = audioBlockers(question);
  notDirect.push(...audio);
  if (player.trackSelection !== true && source.tracks.subtitles.length > 0) {
    notDirect.push('embedded-subtitles');
  }

  const notRemux = [...shared];
  if (container === undefined || !REMUX_CONTAINERS.has(container)) notRemux.push('container');
  if (codec !== undefined && !REMUX_CODECS.has(codec) && !notRemux.includes('video-codec')) {
    notRemux.push('video-codec');
  }
  // Every track becomes AAC (or stays it), and HLS carries them all and the subtitles.
  const aac = player.audio.some((entry) => entry.codec === 'aac');
  if (!aac && source.tracks.audio.length > 0) notRemux.push('audio-codec');

  const delivery =
    notDirect.length === 0 ? 'direct' : notRemux.length === 0 ? 'remux' : 'transcode';
  return { delivery, notDirect, notRemux };
}

const H264: PlayerVideo = { codec: 'h264', maxBitDepth: 8 };
const BROWSER: PlayerCapabilities = {
  containers: ['mp4', 'webm'],
  video: [H264, { codec: 'vp8' }, { codec: 'vp9' }, { codec: 'av1' }],
  audio: [
    { codec: 'aac' },
    { codec: 'mp3' },
    { codec: 'opus' },
    { codec: 'vorbis' },
    { codec: 'flac' },
  ],
};

const EVERY_HDR = { hdr: [...PICTURE_HDR], dolbyVision: FILM_DOLBY_VISION };

/** What plays nearly everywhere: whom a request for `remux` without `player` is made for. */
export const PLAIN_PLAYER: PlayerCapabilities = {
  containers: [],
  video: [H264],
  audio: [{ codec: 'aac', maxChannels: 2 }],
};

/**
 * What in the release name already says a remux won't do, so that `auto`
 * needn't have a second engine read the source to find out. A name that is
 * wrong only costs the remux: the session is transcoded, as without one.
 */
export function remuxRuledOut(
  parsed: ParsedSource,
  player: PlayerCapabilities,
  quality: SessionQuality | undefined,
): DeliveryBlocker[] {
  const { codec, container, hdr, height } = parsed;
  const out: DeliveryBlocker[] = [];
  const entries = player.video.filter(
    (entry) => REMUX_CODECS.has(entry.codec) && (codec === undefined || entry.codec === codec),
  );
  const byEntry = entries.map((entry) => {
    const blockers: DeliveryBlocker[] = [];
    if (height !== undefined && height > (entry.maxHeight ?? height)) blockers.push('height');
    // Which format exactly is for the probe: Dolby Vision often has an HDR10 layer.
    const shown = (entry.hdr ?? []).length + (entry.dolbyVision ?? []).length;
    if (hdr !== undefined && shown === 0) blockers.push('hdr');
    return blockers;
  });
  out.push(...(fewest(byEntry) ?? ['video-codec']));
  if (height !== undefined && height > (quality?.maxHeight ?? height)) out.push('quality');
  if (container !== undefined && !REMUX_EXTENSIONS.has(container)) out.push('container');
  return out;
}

/** What the player has an engine copy and convert; undefined when it takes no codec a remux can carry. */
export function remuxCodecs(
  player: PlayerCapabilities,
): Omit<RemuxRequest, 'blockers'> | undefined {
  const videoCodecs = REMUX_VIDEO_CODECS.filter((codec) =>
    player.video.some((entry) => entry.codec === codec),
  );
  if (videoCodecs.length === 0) return undefined;
  // Stereo unless the player names a higher number: any decoder takes it.
  const channels = player.audio
    .filter((entry) => entry.codec === 'aac')
    .map((entry) => entry.maxChannels ?? 2);
  return { videoCodecs, maxAudioChannels: Math.min(Math.max(1, ...channels), 8) };
}

/**
 * Typical players, to learn from real sources what direct play and remux would
 * give (okf:process/direct-play-plan, step 1). Assumptions, not detection: a
 * real client sends its own `player`.
 */
export const TYPICAL_PLAYERS = {
  browser: BROWSER,
  browserHevc: {
    ...BROWSER,
    // Every HDR format, though few browsers show Dolby Vision: Rivulet Engine's
    // probe doesn't report HDR, so all 10-bit HEVC would count as a transcode.
    video: [...BROWSER.video, { codec: 'hevc', maxBitDepth: 10, ...EVERY_HDR }],
  },
  iphone: {
    containers: ['mp4'],
    video: [H264, { codec: 'hevc', maxBitDepth: 10, ...EVERY_HDR }],
    audio: [
      { codec: 'aac' },
      { codec: 'mp3' },
      { codec: 'alac' },
      { codec: 'flac' },
      { codec: 'ac3' },
      { codec: 'eac3' },
    ],
  },
  native: {
    containers: ['mp4', 'webm', 'mkv', 'mpegts', 'avi'],
    video: Object.values(VIDEO_CODEC_NAMES).map((codec) => ({ codec, ...EVERY_HDR })),
    audio: [...Object.values(AUDIO_CODEC_NAMES), 'pcm' as const].map((codec) => ({ codec })),
    trackSelection: true,
  },
} satisfies Record<string, PlayerCapabilities>;
