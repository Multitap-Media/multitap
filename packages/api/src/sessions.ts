/**
 * Playback sessions, media tokens and per-session views (okf:architecture/playback-session,
 * okf:architecture/rendition-and-bandwidth, okf:concept/media-tokens, okf:concept/delivery-modes, okf:architecture/core-v1-api, okf:architecture/media-gateway).
 *
 * Response enums are declared in full even where phase 2 doesn't produce a
 * value yet (`delivery: 'direct'` for a source that isn't live), because adding a value to a response enum later breaks `/v1`
 * clients. Request enums may grow. Raw `Stream`s and engine `mediaURL`s never
 * appear here (okf:architecture/secrets-policy). Plain zod without transforms, so every schema maps
 * one-to-one onto JSON Schema.
 */
import { z } from 'zod';
import { text } from './text.ts';
import { AddonStatusSchema } from './browse.ts';
import { DELIVERIES, ENGINE_ID_PATTERN } from './engines.ts';
import { PICTURE_HDR, PLAYER_CONTAINERS, PlayerCapabilitiesSchema } from './player.ts';
import {
  HIGH_RES_POLICIES,
  LanguageCodeSchema,
  MAX_BINGE_GROUP_LENGTH,
  ParsedSourceSchema,
  PreferredLanguagesSchema,
  SOURCE_KINDS,
  SourceCandidateSchema,
} from './selection.ts';

const timestamp = z.iso.datetime().meta({ example: '2026-09-30T20:00:00.000Z' });

// ---- Enums -----------------------------------------------------------------------

export const PLAYBACK_SESSION_STATUSES = [
  'resolving',
  'preparing',
  'ready',
  'failed',
  'released',
] as const;
export type PlaybackSessionStatus = (typeof PLAYBACK_SESSION_STATUSES)[number];

/** Requested delivery: `auto` lets Multitap choose (`transcode`, `remux` for a `player` that takes the source, or `direct` for a live one). */
export const DELIVERY_REQUESTS = ['auto', ...DELIVERIES] as const;
export type DeliveryRequest = (typeof DELIVERY_REQUESTS)[number];

/** `full` transcodes every segment ahead of time (okf:architecture/engine-prepare-ahead). */
export const SESSION_MODES = ['play', 'full'] as const;
export type SessionMode = (typeof SESSION_MODES)[number];

/** The engine module's phases (okf:architecture/engine-module). */
export const ENGINE_PHASES = [
  'metadata',
  'probing',
  'ready',
  'preparing',
  'prepared',
  'failed',
] as const;
export type EnginePhase = (typeof ENGINE_PHASES)[number];

/** The file a session's media starts from, under `/media/{token}/` (okf:architecture/media-gateway). */
export const MEDIA_ENTRIES = ['master.m3u8', 'stream'] as const;
export type MediaEntry = (typeof MEDIA_ENTRIES)[number];

/** Why a session was released. */
export const RELEASE_REASONS = ['request', 'retention', 'admin'] as const;
export type ReleaseReason = (typeof RELEASE_REASONS)[number];

// ---- Shared parts ----------------------------------------------------------------

/** Lowest and highest `quality.maxHeight` a request may ask for (okf:architecture/rendition-and-bandwidth). */
export const QUALITY_MIN_HEIGHT = 144;
export const QUALITY_MAX_HEIGHT = 2160;
/** Lowest and highest `quality.bitrate`, bits per second, as upstream #25 accepts. */
export const QUALITY_MIN_BITRATE = 100_000;
export const QUALITY_MAX_BITRATE = 200_000_000;

export const SessionItemSchema = z
  .object({
    type: text({ min: 1, max: 100 }).meta({ example: 'series' }),
    id: text({ min: 1, max: 500 }).meta({ description: 'The meta id.', example: 'tt0903747' }),
    videoId: text({ min: 1, max: 500 }).optional().meta({
      description: 'The video id, for an episode.',
      example: 'tt0903747:1:1',
    }),
  })
  .meta({ id: 'SessionItem' });
export type SessionItem = z.infer<typeof SessionItemSchema>;

export const PickedSourceSchema = z
  .object({
    key: text({ min: 1, max: 200 }).meta({
      description:
        'A candidate key from a source list (`SourceCandidate.key`). Keys expire with the list (`MULTITAP_STREAM_STORE_TTL_MS`); an expired one gets `409`.',
    }),
  })
  .meta({ id: 'PickedSource' });

export const AutoSourceSchema = z
  .object({
    auto: z.literal(true).meta({
      description: 'Let Multitap rank the sources and pick.',
    }),
    preferBingeGroup: text({ min: 1, max: MAX_BINGE_GROUP_LENGTH }).optional().meta({
      description:
        "Prefer candidates with this `bingeGroup`: pass the previous episode's session `bingeGroup` to keep its release (auto-next). A strong rank bonus (`binge.matchBonus`); unplayable candidates stay unplayable, and the normal ranking is the fallback. Part of the session's identity.",
      example: 'torrentio|1080p|WEB-DL',
    }),
  })
  .meta({ id: 'AutoSource' });

export const SessionSourceSchema = z
  .union([PickedSourceSchema, AutoSourceSchema])
  .meta({ id: 'SessionSource' });
export type SessionSource = z.infer<typeof SessionSourceSchema>;

export const SessionQualitySchema = z
  .object({
    maxHeight: z.number().int().min(QUALITY_MIN_HEIGHT).max(QUALITY_MAX_HEIGHT).optional().meta({
      description: "Tallest output, in pixels. Capped at the engine's `liveMaxHeight`.",
      example: 720,
    }),
    bitrate: z.number().int().min(QUALITY_MIN_BITRATE).max(QUALITY_MAX_BITRATE).optional().meta({
      description:
        "Video bitrate in bits per second. Capped at `MULTITAP_SESSION_MAX_BITRATE`. A request with `maxHeight` and no `bitrate` gets one derived from the height (`MULTITAP_SESSION_BITRATE_BY_HEIGHT`, at most the engine's `defaultBitrate`), and a session's `quality` shows it.",
      example: 6_000_000,
    }),
  })
  .meta({ id: 'SessionQuality' });
export type SessionQuality = z.infer<typeof SessionQualitySchema>;

/** The engine module's `status(handle)` (okf:architecture/engine-module), as a session's `progress`. */
export const EngineStatusSchema = z
  .object({
    phase: z.enum(ENGINE_PHASES),
    peers: z.number().int().nonnegative().optional().meta({ description: 'Torrents only.' }),
    downloadSpeed: z
      .number()
      .nonnegative()
      .optional()
      .meta({ description: 'Bytes per second; torrents only.' }),
    preparedPct: z.number().min(0).max(100).optional().meta({
      description: "Mode `full` only: the share of the session's segments the engine has cached.",
    }),
  })
  .meta({ id: 'EngineStatus' });
export type EngineStatus = z.infer<typeof EngineStatusSchema>;

/** `none`: the source says it is SDR. */
export const MEDIA_HDR = ['none', ...PICTURE_HDR] as const;
export type MediaHdr = (typeof MEDIA_HDR)[number];

export const MediaVideoSchema = z
  .object({
    codec: z.string().optional().meta({ description: "ffmpeg's name.", example: 'hevc' }),
    profile: z.string().optional().meta({ description: "ffmpeg's name.", example: 'Main 10' }),
    width: z.number().int().positive().optional().meta({ example: 3840 }),
    height: z.number().int().positive().optional().meta({ example: 1600 }),
    frameRate: z.number().positive().optional().meta({
      description:
        "Frames per second, to three decimals. Absent when the engine doesn't say, or not well enough to tell 23.976 from 24. Of an interlaced or variable-rate source it is the engine's best guess.",
      example: 23.976,
    }),
    bitDepth: z.number().int().positive().optional().meta({
      description:
        "Bits per colour sample. What the profile allows, where the engine doesn't say: a `Main 10` source counts as 10.",
      example: 10,
    }),
    hdr: z.enum(MEDIA_HDR).optional().meta({
      description:
        '`none` for SDR; absent when unknown. Of a Dolby Vision source it is what a player without Dolby Vision shows, and absent when that looks wrong (profile 5) or is unknown.',
    }),
    dolbyVision: z
      .object({
        profile: z.number().int().nonnegative().optional().meta({
          description: 'Absent when the engine does not show it.',
          example: 8,
        }),
      })
      .optional()
      .meta({ description: 'Present for a Dolby Vision source.' }),
    bitrate: z.number().int().positive().optional().meta({
      description: 'Bits per second of the video track, where the file says so.',
    }),
  })
  .meta({ id: 'MediaVideo' });
export type MediaVideo = z.infer<typeof MediaVideoSchema>;

/** The playing source as a file: what the engine's probe says of it. Never a URL or a name. */
export const SessionMediaSchema = z
  .object({
    container: z.enum(PLAYER_CONTAINERS).optional().meta({
      description: 'Absent for any other container.',
    }),
    durationSec: z
      .number()
      .positive()
      .optional()
      .meta({ description: 'Absent for a live source.' }),
    bitrate: z.number().int().positive().optional().meta({
      description: 'Average of the whole file, bits per second.',
    }),
    video: MediaVideoSchema.optional(),
  })
  .meta({ id: 'SessionMedia' });
export type SessionMedia = z.infer<typeof SessionMediaSchema>;

export const MediaTrackSchema = z
  .object({
    index: z.number().int().nonnegative().meta({
      description:
        "Position among the session's tracks of this kind, which is the master playlist's rendition order: the hls.js `audioTracks` / `subtitleTracks` index.",
    }),
    lang: z.string().optional().meta({
      description: 'As the file tags it (usually ISO 639-2); absent when untagged.',
      example: 'eng',
    }),
    codec: z.string().optional().meta({ description: 'Source codec.', example: 'eac3' }),
    channels: z.number().int().positive().optional().meta({ description: 'Audio only.' }),
    profile: z.string().optional().meta({
      description: "Audio only: ffmpeg's name of the codec's profile, where the engine says it.",
      example: 'DTS-HD MA',
    }),
    bitrate: z.number().int().positive().optional().meta({
      description: 'Audio only: bits per second, where the file says so.',
    }),
    title: z.string().optional().meta({
      description:
        "The file's own name for the track, where the engine says it: often what sets two tracks of one language apart.",
      example: 'Commentary',
    }),
    default: z.boolean().meta({ description: 'The file marks this track as default.' }),
  })
  .meta({ id: 'MediaTrack' });
export type MediaTrack = z.infer<typeof MediaTrackSchema>;

/** Subtitles that are pictures, which no engine turns into text. */
export const ImageSubtitleSchema = MediaTrackSchema.pick({
  lang: true,
  codec: true,
  title: true,
}).meta({ id: 'ImageSubtitle' });
export type ImageSubtitle = z.infer<typeof ImageSubtitleSchema>;

/** The tracks a session's master playlist offers, from the engine's probe of the source. */
export const SessionTracksSchema = z
  .object({
    audio: z.array(MediaTrackSchema).meta({
      description:
        'Every audio track. With two or more the master has an audio rendition group (one per track, in this order) and the engine starts on the first default-marked one, else the first; with one, a transcode has the audio muxed into the video and there is nothing to select. A `remux` always has the group, and starts on the first track.',
    }),
    subtitles: z.array(MediaTrackSchema).meta({
      description:
        'Embedded text subtitles, one WebVTT rendition each, in this order. Image subtitles are in `imageSubtitles`.',
    }),
    imageSubtitles: z.array(ImageSubtitleSchema).optional().meta({
      description:
        'The subtitles in the file that are pictures (PGS, VobSub, DVB) and so are not offered: a client can say why a language is missing. Absent when there are none.',
    }),
  })
  .meta({ id: 'SessionTracks' });
export type SessionTracks = z.infer<typeof SessionTracksSchema>;

/** What the source list said of the source that plays, whoever picked it. Never a URL. */
export const ChosenSourceSchema = z
  .object({
    addonId: z.string(),
    addonName: z.string(),
    kind: z.enum(SOURCE_KINDS),
    name: z.string().meta({ description: "The stream's short label, as the addon gave it." }),
    title: z.string().meta({ description: "The stream's description, as the addon gave it." }),
    parsed: ParsedSourceSchema,
    local: z.literal(true).optional().meta({ description: 'As `SourceCandidate.local`.' }),
  })
  .meta({ id: 'ChosenSource' });
export type ChosenSource = z.infer<typeof ChosenSourceSchema>;

/** Why a video wasn't copied. Strings, as `failureReason` is: reasons are added without a break. */
export const NotRemuxedSchema = z.array(z.string()).meta({
  id: 'NotRemuxed',
  description:
    'Coarse reasons why the video is not sent as it is. More may be added; treat an unknown one as "not possible". ' +
    "The player or the request: `video-codec`, `video-profile`, `height`, `bit-depth`, `frame-rate`, `hdr`, `hdr-unknown` (it may be HDR, which the player lacks), `audio-codec`, `bitrate` (over `player.maxBitrate`, or unknown against it), `quality` (over the request's), `mode` (`full` always transcodes). " +
    'The file: `container`, `no-keyframe-index`, `keyframe-gap`, `close-keyframes`, `not-copied` (the engine would have transcoded it). ' +
    'The engine: `no-engine` (none that may play it can remux), `engine-height` (over its `liveMaxHeight`), `engine-version` (too old), `engine-busy` (it remuxes as many sessions as it can), `attempt-timeout`, or any engine reason of `failureReason`.',
  example: ['hdr'],
});

// ---- PlaybackSession -------------------------------------------------------------

export const PlaybackSessionSchema = z
  .object({
    id: z.string().meta({ description: '`ps_` + random.', example: 'ps_3q2x7wAbCdEfGhIjKlMnOp' }),
    key: z.string().optional().meta({
      description: "The client's grouping key; creation is idempotent per key.",
      example: 'living-room',
    }),
    item: SessionItemSchema,
    profileId: z.string().optional().meta({
      description: "The create request's `profileId`, when it had one.",
      example: 'pr_3q2x7wAbCdEfGhIjKlMnOp',
    }),
    engineId: z.string().optional().meta({ example: 'home' }),
    source: SessionSourceSchema,
    candidates: z.array(SourceCandidateSchema).optional().meta({
      description: 'Auto-select only: the fallback order.',
    }),
    chosen: z.string().optional().meta({ description: 'The candidate key actually playing.' }),
    bingeGroup: z.string().optional().meta({
      description:
        "The playing source's `bingeGroup`, once `ready`. Pass it as `source.preferBingeGroup` when creating the next episode's session to keep the release.",
      example: 'torrentio|1080p|WEB-DL',
    }),
    media: SessionMediaSchema.optional().meta({
      description:
        "The playing source as the engine's probe found it, set with `chosen`: the source itself, not what a transcode makes of it. A field the engine doesn't know is absent; `tracks` has the audio and subtitles.",
    }),
    fileName: z.string().optional().meta({
      description:
        "The playing source's file name as its addon gave it, without any path, set with `chosen`. Absent when the addon gives none. It names the release: show it only to whoever may see the sources.",
      example: 'Movie.2026.1080p.WEB-DL.mkv',
    }),
    chosenSource: ChosenSourceSchema.optional().meta({
      description:
        'The playing source as its addon listed it, set with `chosen`, for a picked source as well as an auto-selected one: the addon, and the size and debrid cache state where it says them. Like `fileName`, only for whoever may see the sources.',
    }),
    notRemuxed: NotRemuxedSchema.optional().meta({
      description:
        "Why the video is transcoded although the request had a `player` (`delivery: 'auto'`), set with `chosen`; or why a picked source failed with `delivery-unavailable`. Absent otherwise.",
    }),
    tracks: SessionTracksSchema.optional().meta({
      description: 'The audio and subtitle tracks of the playing source, once `ready`.',
    }),
    audioTrack: z.number().int().nonnegative().optional().meta({
      description:
        "Index into `tracks.audio` of the track to start with: the first track in the create request's `audioLanguage`, else in its preferred languages (request, else the profile's, else the instance default), default-marked tracks first. Absent with fewer than two audio tracks or no match. The engine can't choose the default audio track, so clients select it (hls.js `audioTrack = audioTrack`).",
    }),
    delivery: z.enum(DELIVERIES).meta({
      description:
        'How media reaches players: `transcode`; `remux`: the video as it is, in HLS; or `direct` once a live source was chosen (it is proxied, not transcoded). With `auto` it can change until the session is `ready`, and so can `engineId`.',
    }),
    mediaEntry: z.enum(MEDIA_ENTRIES).meta({
      description:
        'The file a player opens under `/media/{token}/`: `master.m3u8` for `transcode`, `remux` and a `live` session, `stream` for any other `direct`. A token response gives the full `mediaPath`.',
    }),
    mode: z.enum(SESSION_MODES),
    highRes: z.enum(HIGH_RES_POLICIES),
    quality: SessionQualitySchema.optional().meta({
      description:
        'What the engine applied. Absent when nothing was requested or the engine has no `sessionOverrides`.',
    }),
    live: z.boolean().optional().meta({
      description:
        "Present and `true` when the chosen source is live. It is played through the engine's HLS proxy without a transcode: `delivery` is `direct`, there is no `quality` and no `tracks`, the playlists have no end, and the player follows the live edge.",
    }),
    readyBy: timestamp.optional().meta({ description: 'Preparation deadline (mode `full`).' }),
    retainUntil: timestamp.optional().meta({ description: 'Client-set retention floor.' }),
    status: z.enum(PLAYBACK_SESSION_STATUSES),
    failureReason: z.string().optional().meta({
      description:
        'Coarse reason for `failed`: an engine reason (`unsupported`, `external`, `live`, `needs-prepare`, `probe-failed`, `too-short`: the source is far shorter than the item, so probably a status video of its addon, `torrent-failed`, `engine-offline`, `engine-error`, `engine-busy`: the engine is at its torrent cap, or remuxes as many sessions as it can; try again shortly, `delivery-unavailable`: the source, the player or the engine rules out the delivery asked for; `transcode` may still play it. Only for `delivery: remux`, or an engine that has nothing else), a preparation reason for a `full` session (`prepare-unsupported`: the engine has no preparation, `prepare-too-large`: the prepared session does not fit the segment cache of the engine, `prepare-failed`: the preparation job failed twice) or a session one (`no-candidates`, `only-flagged`: every playable source is flagged `destructive` and auto-select skips those, `candidates-exhausted`, `attempts-exhausted`, `interrupted`, `internal-error`).',
      example: 'needs-prepare',
    }),
    progress: EngineStatusSchema.optional(),
    tokenEpoch: z.number().int().nonnegative().meta({
      description: 'Bumped by revoke-all; tokens minted under an older epoch stop working.',
    }),
    createdAt: timestamp,
    lastAccess: timestamp.meta({ description: 'Last media request or session read.' }),
    releasedAt: timestamp.optional(),
  })
  .meta({ id: 'PlaybackSession' });
export type PlaybackSession = z.infer<typeof PlaybackSessionSchema>;

/** Body of `POST /v1/sessions`. */
export const CreateSessionSchema = z
  .object({
    key: text({ min: 1, max: 200 }).optional().meta({
      description:
        'Grouping key. A create with the key, item, source, delivery and quality of an open session returns that session (for auto-select, `preferredLanguage` counts too).',
      example: 'living-room',
    }),
    item: SessionItemSchema,
    source: SessionSourceSchema,
    engine: z.string().regex(new RegExp(ENGINE_ID_PATTERN)).optional().meta({
      description:
        "Engine to play on. A candidate's engine affinity wins; default `MULTITAP_SELECTION_DEFAULT_ENGINE`, else the only engine there is.",
    }),
    delivery: z.enum(DELIVERY_REQUESTS).optional().meta({
      description:
        'Default `auto`: with a `player`, a `remux` when it takes the source and an engine can copy it, else `transcode`; without one `transcode`; or for a live source the HLS proxy of the engine with no transcode (the session then says `live: true` and `delivery: direct`). `transcode` refuses a live source (`failureReason: live`). `remux` copies the video into HLS and converts only the audio, to AAC: it needs an engine that can (`engine`, else any that has it in its `deliveries`), shares one session on the engine among its viewers, within the engine’s `liveConcurrency`, and fails with `delivery-unavailable` rather than transcode. `direct` gets `501`.',
    }),
    mode: z.enum(SESSION_MODES).optional().meta({
      description:
        "Default `play`. `full` has the engine transcode every segment ahead of time: the session is `preparing` once its source is chosen and `ready` when the engine has finished (`prepare.progress` and `prepare.done` events). It needs an engine with preparation; without it the session fails with `prepare-unsupported`. A source taller than the engine's `liveMaxHeight`, up to its `preparedMaxHeight`, only plays this way.",
    }),
    highRes: z.enum(HIGH_RES_POLICIES).optional().meta({
      description: 'Default `MULTITAP_SELECTION_DEFAULT_HIGH_RES`.',
    }),
    quality: SessionQualitySchema.optional(),
    player: PlayerCapabilitiesSchema.optional().meta({
      description:
        "What the player can play, so that Multitap can choose the cheapest delivery for it. With `auto` (mode `play`) it lets Multitap remux a source it takes, and transcode any other. When several players share the session, send what all of them can play, or leave it out for a transcode. For `delivery: 'remux'` it says what may be copied; without it only 8-bit H.264 is, with stereo audio. Part of the session's identity for both. That a source could play directly is only logged so far.",
    }),
    readyBy: timestamp.optional().meta({
      description:
        "Preparation deadline, with `mode: 'full'` only (`400` otherwise). Preparation starts early enough to finish by then (`MULTITAP_PREPARE_LEAD_TIME_*`); without it, at once. The session is kept at least until `readyBy` plus `MULTITAP_RETENTION_IDLE_MS`.",
    }),
    retainUntil: timestamp.optional(),
    preferredLanguage: PreferredLanguagesSchema.optional().meta({
      description:
        "Preferred audio languages for this session, most preferred first: auto-select's ranking and the fallback for `audioTrack`. Default: the profile's audio languages (with `profileId`), else the instance's `MULTITAP_SELECTION_PREFERRED_LANGUAGE`. Part of an auto-select session's identity.",
    }),
    audioLanguage: LanguageCodeSchema.optional().meta({
      description:
        "The audio language the client wants to start with. Resolved to the session's `audioTrack` once the source is probed; not part of the identity (the media is the same).",
      example: 'ita',
    }),
    profileId: text({ min: 1, max: 100 }).optional().meta({
      description:
        "The profile this playback is for. Its audio languages are the preferred languages when the request has no `preferredLanguage` (request > profile > instance default); auto-select ranks the source the profile last played for this video up (`lastSource.matchBonus`); and when the session becomes ready its source is recorded as the profile's `lastSource` for the item. An unknown profile gets `400`. Part of an auto-select session's identity. Progress is still reported separately (`POST /v1/profiles/{id}/progress`).",
      example: 'pr_3q2x7wAbCdEfGhIjKlMnOp',
    }),
  })
  .meta({
    id: 'CreateSession',
    example: {
      key: 'living-room',
      item: { type: 'movie', id: 'tt1375666' },
      source: { auto: true },
      quality: { maxHeight: 720 },
    },
  });
export type CreateSession = z.infer<typeof CreateSessionSchema>;

/** Body of `PATCH /v1/sessions/{id}`. `null` clears a value. Quality can't be patched (okf:architecture/rendition-and-bandwidth). */
export const UpdateSessionSchema = z
  .object({
    retainUntil: timestamp.nullable().optional(),
    readyBy: timestamp.nullable().optional().meta({
      description:
        "A new preparation deadline for a `full` session; `null` clears it, and preparation that hasn't started then starts at once. `409` for a `play` session.",
    }),
  })
  .meta({ id: 'UpdateSession' });
export type UpdateSession = z.infer<typeof UpdateSessionSchema>;

// ---- Media tokens (okf:concept/media-tokens) -----------------------------------------------------------

/** Longest `ttl` a mint request can state, in seconds; `MULTITAP_MEDIA_TOKEN_MAX_TTL_MS` may lower it. */
export const TOKEN_MAX_TTL_SEC = 30 * 86_400;
export const TOKEN_MIN_TTL_SEC = 60;

const subject = text({ min: 1, max: 200 }).meta({
  description: 'Opaque viewer id chosen by the client; used for revocation and telemetry.',
  example: 'living-room',
});

/** Body of `POST /v1/sessions/{id}/tokens`. */
export const MintTokenSchema = z
  .object({
    subject: subject
      .refine((s) => s !== 'revoke-all', {
        error: 'The subject value "revoke-all" is reserved and cannot be used.',
      })
      // A URL path drops a `.` or `..` segment (WHATWG URL, also `%2E%2E`), so
      // `DELETE …/tokens/..` would reach `DELETE /v1/sessions/{id}`.
      .refine((s) => s !== '.' && s !== '..', {
        error: 'The subject cannot be "." or "..": a URL path cannot carry it.',
      }),
    ttl: z.number().int().min(TOKEN_MIN_TTL_SEC).max(TOKEN_MAX_TTL_SEC).optional().meta({
      description: 'Lifetime in seconds; default `MULTITAP_MEDIA_TOKEN_TTL_MS` (8 h).',
      example: 28_800,
    }),
  })
  .meta({ id: 'MintToken' });
export type MintToken = z.infer<typeof MintTokenSchema>;

export const MediaTokenSchema = z
  .object({
    token: z
      .string()
      .meta({ description: 'Bearer credential; it is a path segment of `mediaPath`.' }),
    subject,
    sessionId: z.string(),
    mediaPath: z.string().meta({
      description:
        'Path on the media listener: `/media/{token}/master.m3u8` for a transcode, a remux and a live session, `/media/{token}/stream` for any other direct delivery.',
      example: '/media/eyJhbGciOiJIUzI1NiJ9.e30.sig/master.m3u8',
    }),
    mediaUrl: z.string().optional().meta({
      description:
        'Absolute URL (`MULTITAP_MEDIA_PUBLIC_BASE` + `mediaPath`); present when Multitap is configured with a public media base.',
    }),
    exp: timestamp.meta({ description: 'When the token expires.' }),
  })
  .meta({ id: 'MediaToken' });
export type MediaToken = z.infer<typeof MediaTokenSchema>;

/** Response of `POST /v1/sessions/{id}/tokens/revoke-all`. */
export const RevokeAllTokensSchema = z
  .object({ tokenEpoch: z.number().int().nonnegative() })
  .meta({ id: 'RevokeAllTokens' });
export type RevokeAllTokens = z.infer<typeof RevokeAllTokensSchema>;

// ---- Viewers (okf:architecture/media-gateway-proxy telemetry) ------------------------------------------------------

export const ViewerSchema = z
  .object({
    subject,
    lastFile: z.string().optional().meta({
      description: 'The last media file requested (`seg12.ts`, `playlist.m3u8`, …).',
      example: 'seg12.ts',
    }),
    lastSegment: z.number().int().nonnegative().optional().meta({
      description: 'Index of the last video segment requested.',
    }),
    lastRequestAt: timestamp.optional(),
    bytes: z.number().int().nonnegative().meta({ description: 'Bytes sent to this subject.' }),
    requests: z.number().int().nonnegative(),
  })
  .meta({ id: 'Viewer' });
export type Viewer = z.infer<typeof ViewerSchema>;

export const ViewerListSchema = z
  .object({ viewers: z.array(ViewerSchema) })
  .meta({ id: 'ViewerList' });
export type ViewerList = z.infer<typeof ViewerListSchema>;

// ---- Session subtitles (okf:architecture/core-v1-api) ------------------------------------------------------

/** The largest subtitle timing offset, either way. */
export const SUBTITLE_OFFSET_MAX_MS = 600_000;

/** Signed milliseconds: positive shows cues later, negative earlier. */
export const SubtitleOffsetMsSchema = z
  .number()
  .int()
  .min(-SUBTITLE_OFFSET_MAX_MS)
  .max(SUBTITLE_OFFSET_MAX_MS)
  .meta({
    description:
      'Subtitle timing offset in milliseconds, at most 600000 either way: positive shows cues later, negative earlier. ' +
      'A cue that ends at or before 0 afterwards is dropped; a start before 0 becomes 0.',
    example: -1500,
  });

export const SubtitleOffsetSchema = z
  .object({ offsetMs: SubtitleOffsetMsSchema })
  .meta({ id: 'SubtitleOffset' });
export type SubtitleOffset = z.infer<typeof SubtitleOffsetSchema>;

export const SessionSubtitleTrackSchema = z
  .object({
    id: z.string().meta({ description: "Multitap's id for the file; stable while it's cached." }),
    lang: z
      .string()
      .meta({ description: 'As the addon gave it, usually ISO 639-2.', example: 'eng' }),
    label: z.string().optional(),
    addonId: z.string(),
    path: z.string().meta({
      description:
        'Relative to the media base: load it as `/media/{token}/{path}` with the same token, e.g. from a `<track crossorigin>`.',
      example: 'ext/sub/3q2-7wAbCdEfGhIjKlMnOpQrStUvWxYz.vtt',
    }),
    offsetMs: SubtitleOffsetMsSchema.meta({
      description:
        "The session's timing offset for this track, applied by the media listener to every viewer (`PUT /v1/sessions/{id}/subtitles/{fileId}/offset`); 0 when none is set. A request's own `?offsetMs=` is added on top.",
    }),
  })
  .meta({ id: 'SessionSubtitleTrack' });
export type SessionSubtitleTrack = z.infer<typeof SessionSubtitleTrackSchema>;

export const SessionSubtitleListSchema = z
  .object({
    subtitles: z.array(SessionSubtitleTrackSchema).meta({ description: 'In collection order.' }),
    addons: z.array(AddonStatusSchema).meta({
      description: 'Every addon that was asked, in collection order.',
    }),
  })
  .meta({ id: 'SessionSubtitleList' });
export type SessionSubtitleList = z.infer<typeof SessionSubtitleListSchema>;
