/**
 * What a player can play (okf:concept/delivery-modes): the optional `player`
 * of `POST /v1/sessions`. Multitap compares it with the engine's probe of the
 * source to choose between direct, remux and transcode.
 */
import { z } from 'zod';
import { text } from './text.ts';

/** Containers of a file played directly. HLS is assumed: every session may use it. */
export const PLAYER_CONTAINERS = ['mp4', 'webm', 'mkv', 'mpegts', 'avi'] as const;
export type PlayerContainer = (typeof PLAYER_CONTAINERS)[number];

export const PLAYER_VIDEO_CODECS = [
  'h264',
  'hevc',
  'av1',
  'vp9',
  'vp8',
  'mpeg2',
  'mpeg4',
  'vc1',
] as const;
export type PlayerVideoCodec = (typeof PLAYER_VIDEO_CODECS)[number];

export const PLAYER_AUDIO_CODECS = [
  'aac',
  'mp3',
  'opus',
  'vorbis',
  'flac',
  'alac',
  'ac3',
  'eac3',
  'dts',
  'truehd',
  'pcm',
] as const;
export type PlayerAudioCodec = (typeof PLAYER_AUDIO_CODECS)[number];

/**
 * What a picture can be besides SDR. Dolby Vision isn't one of them: it comes
 * on top of one of these, or of a picture that looks wrong without it.
 */
export const PICTURE_HDR = ['hdr10', 'hdr10+', 'hlg'] as const;
export type PictureHdr = (typeof PICTURE_HDR)[number];

export const PlayerVideoSchema = z
  .object({
    codec: z.enum(PLAYER_VIDEO_CODECS),
    profiles: z
      .array(text({ min: 1, max: 50 }))
      .max(20)
      .optional()
      .meta({
        description:
          "Profiles the player decodes, by ffmpeg's names (letter case, spaces and punctuation don't matter). Absent: any.",
        example: ['Main', 'Main 10'],
      }),
    maxHeight: z.number().int().min(1).max(8640).optional().meta({
      description: 'Tallest picture, in pixels. Absent: any.',
      example: 2160,
    }),
    maxBitDepth: z.number().int().min(8).max(16).optional().meta({
      description: 'Absent: any.',
      example: 10,
    }),
    maxFrameRate: z.number().min(1).max(1000).optional().meta({
      description:
        'Most frames per second at this codec and height. For a player that does 4K at 30 and 1080p at 60, give two entries. A source whose frame rate is unknown is let through, unlike with the other limits: few are faster than 30. Absent: any.',
      example: 60,
    }),
    hdr: z.array(z.enum(PICTURE_HDR)).max(PICTURE_HDR.length).optional().meta({
      description: 'HDR formats the player shows properly. Absent or empty: SDR only.',
    }),
    dolbyVision: z
      .array(z.number().int().min(0).max(20))
      .max(20)
      .optional()
      .meta({
        description:
          "Dolby Vision profiles the player shows. Absent or empty: none. It then still takes a source whose picture is right without Dolby Vision (the source's `media.video.hdr`) and that the rest of the entry allows.",
        example: [5, 8],
      }),
  })
  .meta({ id: 'PlayerVideo' });
export type PlayerVideo = z.infer<typeof PlayerVideoSchema>;

export const PlayerAudioSchema = z
  .object({
    codec: z.enum(PLAYER_AUDIO_CODECS),
    maxChannels: z.number().int().min(1).max(64).optional().meta({ description: 'Absent: any.' }),
  })
  .meta({ id: 'PlayerAudio' });
export type PlayerAudio = z.infer<typeof PlayerAudioSchema>;

export const PlayerCapabilitiesSchema = z
  .object({
    containers: z.array(z.enum(PLAYER_CONTAINERS)).max(20).meta({
      description: 'Containers the player opens as a plain file. HLS is assumed.',
    }),
    video: z.array(PlayerVideoSchema).max(50).meta({
      description:
        'What it decodes. A codec may have several entries; a source plays when one entry allows all of it.',
    }),
    audio: z.array(PlayerAudioSchema).max(50).meta({
      description: 'As `video`, for audio.',
    }),
    maxBitrate: z.number().int().min(100_000).max(1_000_000_000).optional().meta({
      description:
        "Highest total bitrate of the original, in bits per second, for the viewer's connection. Absent: any.",
    }),
    trackSelection: z.boolean().optional().meta({
      description:
        'Whether the player can switch audio tracks and show embedded subtitles in a plain file. Default false, as in browsers: only a file whose default audio track is the wanted one, and without embedded text subtitles, can then play directly.',
    }),
  })
  .meta({
    id: 'PlayerCapabilities',
    description:
      'What the player can play without a transcode. What the source leaves unknown counts as not playable wherever the player has a limit.',
    example: {
      containers: ['mp4'],
      video: [
        { codec: 'h264', maxBitDepth: 8 },
        { codec: 'hevc', maxHeight: 2160, maxBitDepth: 10, hdr: ['hdr10', 'hlg'] },
      ],
      audio: [{ codec: 'aac' }, { codec: 'eac3' }],
    },
  });
export type PlayerCapabilities = z.infer<typeof PlayerCapabilitiesSchema>;
