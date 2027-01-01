/**
 * What a player can play (okf:concept/delivery-modes): the optional `player`
 * of `POST /v1/sessions`. Multitap compares it with the engine's probe of the
 * source to choose between direct, remux and transcode.
 */
import { z } from 'zod';
import { HDR_FORMATS } from './selection.ts';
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
    hdr: z.array(z.enum(HDR_FORMATS)).max(HDR_FORMATS.length).optional().meta({
      description: 'HDR formats the player shows properly. Absent or empty: SDR only.',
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
