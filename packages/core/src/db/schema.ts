import type { Generated, Selectable } from 'kysely';

/**
 * Multitap's SQLite schema (okf:architecture/core-persistence), as produced by packages/core/migrations.
 * Timestamps are integer Unix milliseconds. Booleans are 0/1 integers.
 */
export interface Database {
  addons: AddonsTable;
  engines: EnginesTable;
  api_keys: ApiKeysTable;
  playback_sessions: PlaybackSessionsTable;
  engine_sessions: EngineSessionsTable;
  token_revocations: TokenRevocationsTable;
  session_subtitle_offsets: SessionSubtitleOffsetsTable;
  prepare_jobs: PrepareJobsTable;
  profiles: ProfilesTable;
  library_items: LibraryItemsTable;
  last_sources: LastSourcesTable;
  item_player_states: ItemPlayerStatesTable;
  settings: SettingsTable;
}

/**
 * Columns that hold secrets (okf:architecture/secrets-policy): addon manifest URLs, raw addon `Stream`s,
 * engine `mediaURL`s and engine proxy passwords. They never appear in an API view, and log
 * serializers redact them at `info` and above. Select through the
 * `*_PUBLIC_COLUMNS` lists below unless the secret itself is needed.
 */
export const SECRET_COLUMNS = {
  addons: ['manifest_url'],
  engines: ['proxy_password'],
  playback_sessions: ['stream_json'],
  engine_sessions: ['media_url'],
} as const satisfies { [T in keyof Database]?: readonly (keyof Database[T] & string)[] };

type SecretColumn<T extends keyof typeof SECRET_COLUMNS> = (typeof SECRET_COLUMNS)[T][number];

/** Every `playback_sessions` column but the secret ones; a test keeps this complete. */
export const PLAYBACK_SESSION_PUBLIC_COLUMNS = [
  'id',
  'key',
  'item_type',
  'item_id',
  'video_id',
  'source_json',
  'identity',
  'candidates_json',
  'chosen_key',
  'engine_id',
  'sid',
  'delivery',
  'mode',
  'high_res',
  'requested_quality_json',
  'quality_json',
  'ready_by',
  'retain_until',
  'status',
  'failure_reason',
  'token_epoch',
  'created_at',
  'updated_at',
  'last_access',
  'released_at',
  'tracks_json',
  'media_json',
  'file_name',
  'chosen_source_json',
  'not_remuxed_json',
  'audio_track',
  'binge_group',
  'profile_id',
  'live',
] as const satisfies readonly Exclude<
  keyof PlaybackSessionsTable,
  SecretColumn<'playback_sessions'>
>[];

/** Every `engines` column but the secret ones; a test keeps this complete. */
export const ENGINE_PUBLIC_COLUMNS = [
  'id',
  'name',
  'transport',
  'address',
  'capabilities_json',
  'last_seen',
  'local_addon',
  'kind',
  'deliveries_json',
] as const satisfies readonly Exclude<keyof EnginesTable, SecretColumn<'engines'>>[];

/** Every `engine_sessions` column but the secret ones; a test keeps this complete. */
export const ENGINE_SESSION_PUBLIC_COLUMNS = [
  'sid',
  'engine_id',
  'session_key',
  'stream_hash',
  'quality_key',
  'applied_quality_json',
  'created_at',
  'last_used',
  'release_pending_since',
  'release_attempts',
  'release_next_at',
  'prepared',
  'live',
  'remux_json',
] as const satisfies readonly Exclude<keyof EngineSessionsTable, SecretColumn<'engine_sessions'>>[];

export interface AddonsTable {
  id: string;
  /** Secret: manifest URLs embed debrid and other keys (okf:architecture/secrets-policy). Never logged or returned. */
  manifest_url: string;
  enabled: Generated<number>;
  /** 0/1: a provider of local content (migration 0019). */
  local: Generated<number>;
  /** Addon order (okf:concept/addon-aggregation); lower first. */
  position: number;
  manifest_json: string;
  manifest_fetched_at: number;
  created_at: number;
}

export interface EnginesTable {
  id: string;
  name: string;
  transport: string;
  address: string | null;
  capabilities_json: string;
  last_seen: number | null;
  /** 0/1 (migration 0002). */
  local_addon: Generated<number>;
  /** The API it speaks (migration 0014, okf:architecture/remux-engine). */
  kind: Generated<string>;
  /** The deliveries it may produce, as JSON; null = everything built for its kind (migration 0014). */
  deliveries_json: Generated<string | null>;
  /**
   * Secret (migration 0006): the engine's `STREMIO_PROXY_PASSWORD`, sent as
   * `api_password` on `/proxy/stream` URLs (okf:architecture/secrets-classes-and-engine-password). Null = none. Write-only over
   * the API; never logged.
   */
  proxy_password: string | null;
}

export type ApiKeyScope = 'client' | 'admin' | 'metrics';

export interface ApiKeysTable {
  id: string;
  /** SHA-256 of the key, lowercase hex. The key itself is never stored. */
  key_hash: string;
  scope: ApiKeyScope;
  label: string;
  created_at: number;
  last_used: number | null;
  revoked_at: number | null;
}

export type ApiKeyRow = Selectable<ApiKeysTable>;

// ---- Phase 2 (migration 0003) ------------------------------------------------

export type PlaybackSessionStatusValue =
  'resolving' | 'preparing' | 'ready' | 'failed' | 'released';
export type DeliveryValue = 'direct' | 'remux' | 'transcode';
export type SessionModeValue = 'play' | 'full';
export type HighResValue = 'off' | 'prepareOnly' | 'on';

/** A playback session (okf:architecture/playback-session). Enum values match `@multitap/api`'s `PlaybackSession`. */
export interface PlaybackSessionsTable {
  /** `ps_` + random. */
  id: string;
  /** The client's grouping key (okf:architecture/playback-session); null when the create had none. */
  key: string | null;
  item_type: string;
  item_id: string;
  video_id: string | null;
  /** The request's `source` as JSON: `{"key":…}` or `{"auto":true}`. */
  source_json: string;
  /**
   * Idempotency identity: a hash of key, item, source, requested delivery and
   * requested quality. Null without a key (every create is new).
   */
  identity: string | null;
  /** Auto-select only: the fallback order, `SourceCandidate[]` as JSON. */
  candidates_json: string | null;
  /** The candidate key actually playing. */
  chosen_key: string | null;
  /** Secret: the chosen raw addon `Stream` as JSON (okf:architecture/secrets-policy). Never returned or logged. */
  stream_json: string | null;
  engine_id: string | null;
  /** The engine session id (okf:architecture/engine-prepare-stream). */
  sid: string | null;
  delivery: DeliveryValue;
  mode: SessionModeValue;
  high_res: HighResValue;
  /** `{maxHeight?, bitrate?}` as requested (after capping), part of the identity. */
  requested_quality_json: string | null;
  /** `{maxHeight?, bitrate?}` the engine applied; null when none was (okf:architecture/rendition-and-bandwidth). */
  quality_json: string | null;
  ready_by: number | null;
  retain_until: number | null;
  status: PlaybackSessionStatusValue;
  /** Coarse reason for `failed`. */
  failure_reason: string | null;
  token_epoch: Generated<number>;
  created_at: number;
  updated_at: number;
  last_access: number;
  released_at: number | null;
  /** The playing source's audio and subtitle tracks (`SessionTracks` as JSON), once ready. */
  tracks_json: string | null;
  /** The playing source's probe (`SessionMedia` as JSON; migration 0016), once ready. No URL or name. */
  media_json: string | null;
  /** The playing source's file name, from its addon (migration 0017). Never a URL or a path. */
  file_name: string | null;
  /** JSON `ChosenSource`: how the playing source's addon listed it. */
  chosen_source_json: string | null;
  /** JSON string array: why the video isn't copied (`NotRemuxedSchema`). */
  not_remuxed_json: string | null;
  /** Index into the tracks' `audio` to start with (the request's audio language), once ready. */
  audio_track: number | null;
  /** The playing source's `behaviorHints.bingeGroup`, once ready. */
  binge_group: string | null;
  /** The create request's `profileId` (migration 0009); no foreign key. */
  profile_id: string | null;
  /** 1 once a live source was chosen (migration 0013): played through the engine's HLS proxy. */
  live: Generated<number>;
}

export type PlaybackSessionRow = Selectable<PlaybackSessionsTable>;

/** An engine session (okf:architecture/engine-prepare-stream), owned by the engine module. */
export interface EngineSessionsTable {
  /** 22-char base64url, minted by Multitap. */
  sid: string;
  engine_id: string;
  /** The playback session id, opaque to the engine module. */
  session_key: string;
  stream_hash: string;
  /** Canonical quality overrides ('' for none); part of the lookup (okf:architecture/rendition-and-bandwidth). */
  quality_key: Generated<string>;
  /** The overrides the engine applied, `{maxHeight?, bitrate?}` as JSON. */
  applied_quality_json: string | null;
  /** Secret: the engine `mediaURL`, which can embed debrid tokens (okf:architecture/secrets-policy). */
  media_url: string;
  created_at: number;
  last_used: number;
  /**
   * Set when Multitap released the session but the engine's `DELETE` failed
   * (migration 0007, okf:architecture/engine-retention): the retention sweep retries until the engine
   * confirms the session is gone, then deletes the row. Null = in use.
   */
  release_pending_since: number | null;
  /** Failed release attempts so far (backoff). */
  release_attempts: Generated<number>;
  /** When the next release attempt is due, Unix ms. */
  release_next_at: number | null;
  /**
   * 1 for the engine session of a `full` playback session (migration 0012):
   * its master requests carry the prepared `ttl` (okf:architecture/engine-prepare-ahead).
   */
  prepared: Generated<number>;
  /**
   * 1 for a live source (migration 0013, okf:architecture/media-gateway): `media_url`
   * is then the engine's `/proxy/hls/manifest.m3u8` URL of the top playlist,
   * and the engine holds no HLS session under `sid`.
   */
  live: Generated<number>;
  /** A `RemuxSession` (engines/remux.ts) as JSON; null unless the engine remuxes it (migration 0015). */
  remux_json: Generated<string | null>;
}

export type EngineSessionRow = Selectable<EngineSessionsTable>;

/** A per-subject media token revocation (okf:concept/media-tokens), kept until `until`. */
export interface TokenRevocationsTable {
  session_id: string;
  subject: string;
  until: number;
}

export type PrepareJobStateValue = 'scheduled' | 'running' | 'done';

/**
 * The preparation of a `full` playback session (migration 0012,
 * okf:architecture/engine-prepare-ahead): when it starts, how far the engine's job is, and
 * what was told about it. Deleted with its session; a failed preparation
 * fails the session and leaves no row.
 */
export interface PrepareJobsTable {
  session_id: string;
  /** `scheduled` until `start_at`, `running` while the engine's job is, `done` once the session is ready. */
  state: PrepareJobStateValue;
  /** `default` or `all`: the audio renditions prepared besides the video. */
  audio: string;
  /** The source's height from the probe, for the lead time; null when unknown. */
  height: number | null;
  start_at: number;
  ready_by: number | null;
  /** When the engine's job was last started. */
  started_at: number | null;
  /** Segments already cached at `started_at` (the rate behind `prepare.late`). */
  start_segments: Generated<number>;
  total_segments: Generated<number>;
  done_segments: Generated<number>;
  /** Times the engine's job was started again after it failed or left gaps. */
  restarts: Generated<number>;
  /** 1 once `prepare.late` was published for this `ready_by`. */
  late_notified: Generated<number>;
  /** When the check before `ready_by` ran. */
  verified_at: number | null;
  updated_at: number;
}

/** A session's timing offset for one subtitle file (migration 0010); no row = 0. */
export interface SessionSubtitleOffsetsTable {
  session_id: string;
  file_id: string;
  offset_ms: number;
}

export interface ProfilesTable {
  id: string;
  name: string;
  created_at: number;
  /**
   * The stored `ProfileSettings` fields, sparse (migration 0009); null = all
   * defaults. Read merged over `DEFAULT_PROFILE_SETTINGS`.
   */
  settings_json: string | null;
}

/**
 * A stremio-core `LibraryItem` (okf:architecture/library-and-profiles). `state_json` and `behavior_hints_json`
 * hold `LibraryItemState` and `MetaItemBehaviorHints` in stremio-core's own
 * serialized field names; `@multitap/api`'s `LibraryItem` is the shape.
 */
export interface LibraryItemsTable {
  profile_id: string;
  /** stremio-core's `_id`: the meta id (`tt0903747`). */
  item_id: string;
  type: string;
  name: string;
  poster: string | null;
  poster_shape: Generated<string>;
  removed: Generated<number>;
  temp: Generated<number>;
  state_json: string;
  behavior_hints_json: string;
  ctime: number | null;
  mtime: number;
}

export type LibraryItemRow = Selectable<LibraryItemsTable>;

/**
 * The source a profile last played per item (migration 0009, gap analysis
 * §2.3), written when a session created for the profile becomes ready. No
 * secrets: `source_identity` is the candidate key (a hash), the rest is what a
 * source list shows.
 */
export interface LastSourcesTable {
  profile_id: string;
  item_id: string;
  video_id: string;
  source_identity: string;
  addon_id: string;
  addon_name: string;
  name: string;
  title: string;
  binge_group: string | null;
  played_at: number;
}

export type LastSourceRow = Selectable<LastSourcesTable>;

/**
 * A profile's player choices for an item (migration 0011, phase 3 P1),
 * stremio-core's `StreamItemState`: one row per (profile, item), like
 * `last_sources`. Non-secret.
 */
export interface ItemPlayerStatesTable {
  profile_id: string;
  item_id: string;
  /** ISO 639 code; null = no choice. */
  audio_language: string | null;
  /** `ItemSubtitleChoice` as JSON; null = no choice. */
  subtitle_json: string | null;
  subtitle_offset_ms: Generated<number>;
  playback_speed: number | null;
  updated_at: number;
}

export type ItemPlayerStateRow = Selectable<ItemPlayerStatesTable>;

/** Operator overrides of built-in defaults, by key (e.g. `ranking`, okf:concept/ranking-settings). */
export interface SettingsTable {
  key: string;
  value_json: string;
  updated_at: number;
}
