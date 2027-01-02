# Changelog

All notable changes to `@multitap/core` and its `/v1` API. The OpenAPI document
(`packages/api/openapi.json`) carries the same version in `info.version`.

## Versioning rules

- Releases are tagged `vX.Y.Z`. The three packages share the version, and the
  OpenAPI document's `info.version` is the release.
- **`/v1` changes are additive by default:** a new route, a new optional
  request field or parameter, a new response field. They ship in a patch
  release.
- **Checked on every change.** `pnpm run ci` runs `pnpm run api:diff`, which
  compares the generated OpenAPI document with the latest `v*` tag
  (oasdiff) and fails on any change it rates as breaking, including a new value
  in a response enum.
- **While Multitap is `0.x`, a breaking `/v1` change is allowed, but only on
  purpose:** it is accepted in `packages/api/breaking-accepted.txt` (so
  the check passes), ships in a minor release (`0.1.x` to `0.2.0`), and is
  listed here under "Breaking changes". A client that pins a minor version
  gets no breaking change.
- **From `1.0`, `/v1` takes no breaking changes.** They go to a new `/v2`
  path instead.

Releases 0.1.0 to 0.1.4 were made under an earlier name, inside another
repository; their tags are not part of this repository's history.

## Unreleased

The next release is a minor one (`/v1` changes in a breaking way).

### Breaking changes

- **Dolby Vision has a field of its own.** In a session's `media.video`,
  `dvProfile` is now `dolbyVision: { profile? }`, and `hdr` is never `dv`: it
  says what a player without Dolby Vision shows, and is absent when that looks
  wrong (profile 5) or is unknown. In a `player`, `video[].hdr` no longer takes
  `dv` (`400`): send the profiles it shows as `video[].dolbyVision`, such as
  `[5, 8]`. A player without Dolby Vision now gets a profile 8 film as it is when
  it shows the HDR10 or HLG picture in it; before, it was transcoded.
  Migration `0018_media_dolby_vision` rewrites stored sessions. Source lists
  (`parsed.hdr`, `parsed.dvProfile`) are as they were.

### Added and changed

- **A `player` can limit the frame rate** (`video[].maxFrameRate`), by codec and
  height: give two entries for one that does 4K at 30 and 1080p at 60. A source
  whose frame rate is unknown is let through.
- **Local content ranks first.** An admin can mark an addon that serves the
  operator's own library (Streemarr, for example) with `local: true` on
  `PATCH /v1/admin/addons/{id}`. Its sources carry `local` and get
  `local.matchBonus` (a new ranking settings group, `15000`), more than every
  other tier and bonus together. They aren't scored as a title mismatch, since
  such an addon finds files by id and may not name the title; a stated other
  episode still counts. Presets without the `local` group still import.
- **Everyone who watches a remux session shares one session on Stremio's
  server,** and so one reading of the source and one of the engine's
  `liveConcurrency`. Until now each viewer took one. Multitap keeps the last
  segments of each session in memory for it: `MULTITAP_REMUX_CACHE_BYTES`,
  256 MiB per session by default. Viewers far apart in a film slow each other
  down. To let viewers of one session choose different audio or subtitle tracks
  without delays, raise `transcodeTrackConcurrency` on the server
  (`docs/stremio-engine.md`).
- **A session has `fileName`,** its playing source's file name as the addon gave
  it, without any path. Absent when the addon gives none. Show it only to
  whoever may see the sources.
- **A session has `chosenSource`:** the playing source as its addon listed it
  (addon, labels, size, debrid cache state), for a picked source as well.
  Until now only auto-selected sessions had it, among their `candidates`.
- **A session says why its video isn't sent as it is,** in `notRemuxed`: for
  example `hdr`, `keyframe-gap` or `engine-busy`. It is there when `auto` with a
  `player` ends in a transcode, and when a picked source fails with
  `delivery-unavailable` (also on `session.failed`). More reasons may be added.
- **Tracks have a `title`** ("Commentary", "Forced"), where the engine says it.
  Rivulet Engine does for subtitles, and for audio only where a track has no
  language. `tracks.imageSubtitles` lists the PGS and VobSub subtitles, which
  aren't offered.
- **Engines have a `load`** on `/v1/admin/engines`: how many sessions count
  against the engine's concurrency now, and how many it takes.
- Migration `0020_session_source_details`.

## 0.3.0 (2027-01-01)

### Breaking changes

- **`progress.info` is gone; a session has `media` instead**
  (`PlaybackSession.media`, next to `tracks`). `progress` changes while a
  session runs and is kept in memory only, so a ready session lost its `info`
  when Multitap restarted. `media` is stored with the session, from the moment
  its source is chosen. Where the fields went: `durationSec` to
  `media.durationSec`; `height`, `width`, `codec` and `hdr` to `media.video`.
  `EngineMediaInfo` is replaced by `SessionMedia` and `MediaVideo` in
  `@multitap/api`. Migration `0016_session_media`; a session that was ready
  before it has no `media`.

### Added

- **More about the playing source, in `media`:** `container`, `bitrate`, and for
  the video `profile`, `frameRate`, `bitDepth`, `dvProfile` and `bitrate`.
  `video.hdr` can also be `none`, for a source that says it is SDR. It describes
  the source, not what a transcode makes of it. What an engine doesn't know is
  absent: a frame rate that could be 23.976 or 24, for one.
- **Audio tracks have `profile` and `bitrate`** where the engine reports them.

## 0.2.7 (2027-01-01)

### Added

- **`noMeta` on catalog and search items:** present (`true`) when no enabled
  addon serves meta for the item's type and id, so it has no details to open.
  Some catalog addons list such items, e.g. a title card in front of each list.
  They stay listed; a client can leave them out.

## 0.2.6 (2027-01-01)

### Added

- **Engines have a `kind` and `deliveries`.** `kind` is the API an engine
  speaks: `rivulet`, the default, which every engine already stored becomes.
  `deliveries` is what Multitap may have it produce. Nothing changes for an
  existing engine, or for a `PUT` without the new fields. Migration
  `0014_engine_kinds`.
- **Remux: `delivery: 'remux'` on `POST /v1/sessions`** copies a source's video
  into HLS and converts only its audio, to AAC. It takes an engine of kind
  `stremio`: Stremio's own server, 4.25.0 or later, which Multitap doesn't ship.
  `player` says what may be copied; without it, 8-bit H.264 is. Some films can't
  be copied (MPEG-TS, and keyframes that lie wrong): those fail with the new
  `failureReason` `delivery-unavailable`, and nothing is transcoded instead.
  Setting it up: `docs/stremio-engine.md`. Migration `0015_remux_sessions`
  (okf:architecture/remux-engine).
- **`POST /v1/sessions` takes an optional `player`:** the containers, video and
  audio codecs, HDR formats and bitrate a player can play. With it, `auto`
  (the default) remuxes a source the player takes when an engine can copy it,
  and transcodes any other, at most 20 s later than before. The session's
  `delivery` and `engineId` are final once it is `ready`. Nothing changes
  without a `player` or without an engine of kind `stremio`. When several
  players share a session, send what all of them play; each viewer gets an
  engine session of their own, and counts for its limit. Multitap logs when a source
  could have played directly, which isn't built yet (okf:concept/delivery-modes).

### Fixed

- **The document states the size limit of a profile's `settings.client`:** 16384
  bytes of JSON, for a patch and for the merged result. Over it
  `PATCH /v1/profiles/{id}` answers 400 and stores nothing, as before.

## 0.2.5 (2026-12-30)

### Fixed

- **Addons' status videos no longer play as the film.** A debrid addon answers
  a link it can't serve with a short video ("not cached yet"), which became a
  `ready` session. A film or episode source shorter than 25% of the item's
  runtime (at most 5 minutes; 150 s for a link when the runtime is unknown) now
  fails with the new `failureReason` `too-short`, and auto-select tries the
  next one (okf:decision/placeholder-videos-rejected).
- **Comet's uncached links rank as uncached.** `[RD⬇️]` in a stream's name sets
  `parsed.cached: false`, so `debrid.uncachedPenalty` applies; those links used
  to rank as plain HTTP sources, above playable ones.

### Changed

- **Dependencies updated.** hono 5.0.6 (from 4.13.9) and `@hono/node-server`
  2.2.0 (from 2.1.1) bring their security fixes; undici, better-sqlite3, Kysely,
  jose and pino are current too. The image is built on Node 26.15.1.
- `@multitap/api` and `@multitap/addon-protocol` use zod 4.6.7 (from 4.6.5). A
  TypeScript client that combines their schemas with its own needs the same
  zod version: the types of two copies don't mix.
- Release names are parsed with `@aiostreams/release-parser`, the new name of
  the deprecated `@viren070/parse-torrent-title`. The results are the same.

## 0.2.4 (2026-12-19)

### Fixed

- **String length limits count characters.** zod's `.min()` and `.max()`
  count UTF-16 code units, while the document's `minLength` and `maxLength`
  count characters (code points), so a value that fit the document could be
  refused (100 emoji are 200 code units). Validation now counts characters,
  through `text({ min, max, trim })`, which `@multitap/api` exports with
  `codePoints()`. The document is unchanged; requests accepted before are
  still accepted.

## 0.2.3 (2026-12-19)

### Added

- **Preparing ahead: `mode: 'full'` and `readyBy`.** `POST /v1/sessions` with
  `mode: 'full'` has the engine transcode the whole source ahead of time
  (okf:architecture/engine-prepare-ahead). The session is `preparing` once its
  source is chosen and `ready` when the engine has finished; its media answers
  `404` until then. With a `readyBy`, preparation starts a lead time before it
  (`MULTITAP_PREPARE_LEAD_TIME_UP_TO_1080_MS`, `…_ABOVE_1080_MS`); without one,
  at once. `PATCH /v1/sessions/{id}` moves or clears `readyBy`. The events
  `prepare.progress`, `prepare.done`, `prepare.late` (it won't finish by
  `readyBy`) and `prepare.lost` (the engine lost it; it is queued again) are
  now produced, and `progress.preparedPct` is filled. A prepared session is
  checked again ten minutes before `readyBy` and when a token is minted for it.
  Jobs are stored (migration `0012_prepare_jobs`), so a restart of Multitap
  goes on with them.
- It needs an engine with engine-side preparation: Rivulet Engine v0.30.0 or
  later with `RIVULET_HLS_PREPARE=1`, detected at runtime. On any other engine
  a `full` session fails with `prepare-unsupported`; `play` sessions are
  unaffected. New `failureReason` values: `prepare-unsupported`,
  `prepare-too-large` (the engine's segment cache cap can't hold it) and
  `prepare-failed`.
- A `full` session takes sources up to the engine's `preparedMaxHeight`, isn't
  counted against `liveConcurrency`, is never released while `preparing`, and
  is kept for `MULTITAP_PREPARE_SESSION_TTL_MS` (7 days) after its last access
  or its `readyBy`, not for `MULTITAP_RETENTION_IDLE_MS`: a prepared session
  isn't released an hour after its preparation. Its engine session gets the
  same time as its `ttl`.
  `MULTITAP_PREPARE_ALL_AUDIO` prepares every audio rendition;
  `MULTITAP_PREPARE_POLL_MS` sets how often engines are read.

- **Live HLS.** A live source (zero duration on an HLS playlist) used to fail
  with `live`. With the default `delivery: 'auto'` it now plays through the
  engine's HLS proxy, without a transcode (okf:architecture/media-gateway). The
  session is `ready` with the new field `live: true` and `delivery: 'direct'`;
  its `mediaEntry` is still `master.m3u8`, and it has no `quality` and no
  `tracks`. The playlists a player gets list their children as
  `live/{name}.{ext}` under the same `/media/{token}/`, where the name is the
  upstream URL encrypted for that session: the origin's URLs, the addon's
  `proxyHeaders` and the engine's proxy password never leave Multitap. A
  single `Range` on a live segment is passed on (`206`). A live session isn't
  counted as engine load.
- A live source still fails with `live` when the request asks for
  `delivery: 'transcode'` or `mode: 'full'`, or on an engine without
  `/proxy/hls/manifest.m3u8`. Every child a live playlist names is checked
  against `MULTITAP_ADDON_PRIVATE_ALLOW` before the engine is asked for it.
  Migration `0013_live_sessions`.

### Fixed

- **Live and HLS sources with `proxyHeaders`.** Their probe read the playlist
  through the engine's `/proxy/stream`, which passes it on unchanged, so the
  engine could not resolve its relative children and the session failed with
  `probe-failed`. When that probe fails, Multitap now probes through the
  engine's HLS proxy: a live channel becomes a live session, and a recording
  is transcoded through the HLS proxy URL.
- **Live channels the engine can't probe** (AES-128 ones, on Rivulet Engine
  v0.31.0). When the probe of what may be a playlist fails, Multitap reads it
  through the HLS proxy; if its media playlist lists segments and has no
  `#EXT-X-ENDLIST`, the session is live, without `progress.info`. A recording
  still fails with `probe-failed`.
- **Preparations never started after a normal start of Multitap.** A scheduler
  pass that found no jobs (the first one, at startup, unless a job was stored)
  left the scheduler marked as running, so no later job was started until a
  restart with a stored job. Found on the reference engine.
- A preparation start that could not reach the engine was logged at `debug`
  only; it is a warning now (the first time, then every twentieth try), and a
  pass that runs over a minute is reported, since every job waits behind it.

### Changed

- `mode: 'full'` and `readyBy` no longer answer `501`. A create with `readyBy`
  but without `mode: 'full'` gets `400`, and a `readyBy` patch on a `play`
  session gets `409`.

## 0.2.2 (2026-11-04)

### Fixed

- **One hostile addon response can no longer freeze Multitap.** The 8 MiB
  response cap bounded an addon's bytes, not the work they cost: hundreds of
  thousands of tiny streams, one object with half a million keys, or a
  description of thousands of lines each blocked the event loop (every route
  and the media gateway) for seconds to tens of seconds. Responses are now
  parsed within a budget (okf:architecture/addon-response-budget): list
  responses keep their first items up to a per-resource count (1 000 streams,
  500 subtitles, 1 000 catalog items), items nested deeper than 32 levels or
  with more than 256 keys on one object are dropped, metas keep their first
  20 000 videos, manifests their first 500 catalogs, and a stream
  description's first 16 lines are read for release names.
- **A full cache no longer scans every entry on each write.** The stream store,
  item metas, subtitles and tokens drop their least recently used entry in
  constant time; expired entries are swept at most once a minute. A flood of
  streams used to stall Multitap and push out other clients' candidate keys.
- **Marking a long series' season watched takes linear time.** Each video
  lookup scanned the video list, so 40 000 videos took seconds. A stored
  watched bitfield also inflates to at most 1 MiB.
- **Session subtitles keep every session's tracks.** Two sessions of one item
  no longer drop each other's listed files. A file asked for after a restart
  or the 6 h expiry is listed again with the session's own hints, so
  hash-matched tracks no longer answer `404`, and a listed file the subtitle
  service forgot is listed again once before a `404`
  (okf:architecture/core-subtitles-and-player-state).
- **Browser clients can read `X-Events-Replay`, `Retry-After`, `Allow`,
  `Content-Disposition` and `X-Request-Id`:** `/v1` CORS exposes them
  (okf:architecture/core-deployment).
- **`.` and `..` are refused where a URL path would drop them.** Minting a
  token for subject `.` or `..` is a `400` (`DELETE …/tokens/..` used to reach
  `DELETE /v1/sessions/{id}`), and `createMultitapClient` throws a `TypeError`
  instead of sending a request whose path parameter is `.` or `..`
  (okf:concept/media-tokens).
- **Revoked media tokens can't come back through a stale read.** A session's
  token epoch only goes up and a release sticks. Revoke-all on a session
  deleted meanwhile is a `404`, not a `500`, and a subject revocation that
  can't be stored stays in force and answers a documented `503`
  (okf:concept/media-tokens, okf:architecture/media-gateway-proxy).
- **A busy database no longer fails authenticated requests.** The API key's
  `last_used` write isn't awaited, and is written at most once a minute per key
  (okf:architecture/core-api-keys-security).
- **`/v1/events` is bounded.** A reader more than 10 000 events behind is ended
  and resumes with `Last-Event-ID`, a large replay no longer risks a
  `RangeError`, and more than ten open streams no longer trigger Node's
  `MaxListeners` warning (okf:architecture/core-events-sse).
- **The media listener's `500` carries `Cache-Control: no-store`, `nosniff`
  and `no-referrer`.**
- **A slow or reset engine request no longer fails a session as
  `engine-offline`.** Multitap checks the engine's health first: if it
  answers, only that source failed (`engine-error`) and auto-select tries the
  next one (okf:architecture/engine-transport-and-health).
- **A restarted engine plays at once.** A new session on an engine marked
  offline triggers a health check (at most one every 5 s) instead of waiting
  out the backoff.
- **No engine session is left behind** when an auto-selected source becomes
  ready just after its session was released, and a retry no longer joins an
  engine prepare that was already aborted (which failed the session with
  `internal-error`).
- **The retention sweep goes on past a failing release**, and the
  pending-release retries and purges still run
  (okf:architecture/engine-retention).
- **`POST /v1/sessions` answers `503` while Multitap shuts down**, and nothing
  starts resolving after shutdown begins.
- **Addon URLs pointing at loopback or the engine are refused with a trailing
  dot or mixed case too** (`localhost.`), and the engine gets the URL that was
  checked (okf:core-review/sec-input-engine-proxy-password).
- **`/opensubHash` stays on after a per-file `404`**; only a missing route
  turns it off. A subtitle list that goes away no longer ends the shared hash
  lookup or caches it as a miss.
- **A second Multitap on the same data folder stops at startup** instead of
  failing the running one's sessions and migrating under it: startup holds a
  lock on `multitap.lock` in the data folder, which the operating system
  releases if the process dies (okf:architecture/core-persistence).
- **Signals and crashes shut down cleanly.** SIGHUP without TLS no longer kills
  Multitap (it is logged and ignored); an uncaught error or rejection logs,
  flushes the library and logs, and exits 1; a forced shutdown comes after 8 s,
  inside Docker's 10 s grace; a listener that fails to bind no longer closes
  the database under a running sweep (okf:architecture/core-deployment).
- **Configuration is read strictly.** A value of only spaces means unset (it
  used to become 0, turning time limits off), integer settings take digits
  only, an error never echoes a value containing `@` (a URL's credentials),
  and unknown `MULTITAP_*` variables are warned about by name
  (okf:architecture/configuration).
- **Backups can't be silently empty or cut short.** Each copy is written to a
  partial file of its own and only stale partials are removed; verification
  refuses a missing or empty copy or one without the schema; the backup just
  written is never pruned; files with impossible dates are skipped; a download
  survives a concurrent prune. Routine backups use `quick_check`; the
  pre-migration backup keeps the full check.
- **A deleted engine's metric series are removed**, and a health check in
  flight during the delete doesn't bring them back.
- **The CLI refuses to run as root on another user's data folder**, which left
  backups the server couldn't read; a failed pre-migration backup names the
  folder and the cause.
- **A slow addon no longer stalls a profile's progress and edits:** the meta
  lookup runs before the profile's queue. Unreadable library rows are skipped
  with a warning instead of failing the profile's library, and the watched
  bitfield is built only when a report crosses the watched threshold.
- **Addon health follows rate limits and stale answers less.** A `429` counts
  against an addon's circuit, and a `429` or `503` with `Retry-After` keeps it
  open that long (at most 15 minutes). Results of requests that started
  before the circuit changed state no longer steer it, and requests made
  after an addon is disabled or changed no longer join a fetch made with its
  old state (okf:concept/addon-aggregation).
- **Refreshing an unchanged manifest keeps the addon's cached responses and
  circuit**, and a refresh that can't be stored is reported as that addon's
  `refreshError` (`unexpected`) instead of failing refresh-all with a `500`.
- **A manifest URL with a user name or password is refused as `invalid-url`**
  with a message saying why (it used to fail as `network`).
- **Only http(s) images and http(s) or `stremio:` links reach clients** from
  addon metas and manifests, and `stremio:` links that embed an addon URL are
  dropped however many times they are encoded
  (okf:architecture/normalized-addon-types).
- **The private-host guard also refuses IPv4-translated, Teredo, ORCHID,
  benchmarking and `3fff::/20` addresses**, and any IPv6 address outside
  `2000::/3` (okf:architecture/addon-private-host-guard).
- **A search asks at most 20 catalogs per addon, 4 at a time**, instead of
  every search catalog a manifest declares at once.
- **Incremental source lists no longer lose an addon that answers before the
  meta lookup finishes**, and the last partial says `remaining: 0` when the
  meta adds a part (okf:core-review/bugs-library-incremental-partials).
- **Parsed numbers always fit `ParsedSource`** (no height 0, duration 0 or
  infinite seeders), a 0 duration no longer skips the size check, and
  `explain` labels a primary-language match correctly when the two language
  bonuses are equal (okf:concept/source-ranking).
- **The image's `latest` and `X.Y` tags only move forward:** a patch to an
  older line no longer takes them.

### Changed

- **Fewer database reads and less serialising.** `/v1/events` re-checks a key
  at most once a second, shared by its streams; each event is serialised once;
  the replay buffer is a ring. A token for a deleted session reads the
  database at most every 5 s, and `/v1/whoami` answers without a second read.
- Releases on an engine marked offline are queued for retry without
  contacting it, and the sweep releases up to four sessions at a time.
- Multitap warns when an engine address isn't on port 11470: engine-local URLs
  (torrents, YouTube, proxied sources) assume the engine listens there itself.
- New database files are created `0600`, data and log folders `0700`, log
  files `0600` (existing files keep their modes), and SQLite runs with
  `synchronous = NORMAL` under WAL.
- Addon bodies are decoded as they stream; core's response cache keeps no
  validation details it never reads; a failed subtitle file is served from its
  failure for 30 s and shifted files are cached; selection parses each release
  name once, ranks each addon's part once and records each stream's variant
  when it is validated.
- The base image is pinned by digest (Renovate keeps it current, after a
  3-day release age); the release workflow drops unused OIDC and attestation
  permissions and caches its build; CI jobs have time limits, and the
  breaking-change check and full-history secrets scan run on Linux only.
- The `incremental=true` description now says what Multitap does: the `202`
  comes once the item's meta is known, so `addons` counts every part
  (okf:decision/incremental-list-waits-for-meta).

## 0.2.1 (2026-11-02)

### Fixed

- **An all-zero info hash no longer reaches the engine.** The addon protocol
  accepts it, and engines before v0.28.0 panic on it while holding a lock,
  which hangs later requests. A stream with that hash now fails as
  `unsupported`, so auto-select moves on to the next source
  (okf:architecture/engine-endpoints-core-uses).

### Changed

- **The docs follow the engine's rename.** stremio-server-go is now
  [Rivulet Engine](https://github.com/rivulet-kodi/rivulet-engine), renamed at
  v0.26.0. From v0.27.0 it reads `RIVULET_*` settings and silently ignores the
  old `STREMIO_*` names. The README and the OpenAPI descriptions of
  `defaultBitrate` and `proxyPassword` give both spellings, and the log hint for
  a failed `proxyHeaders` probe no longer names a variable. `server-go`
  identifiers in the code are unchanged.

## 0.2.0 (2026-10-29)

The first release as Multitap, from its own repository.

### Security

- **The engine's proxy password goes only where Multitap put it.** Before, an
  addon's plain `url` stream pointing at the engine's own `/proxy/stream` got
  the stored proxy password appended, and a `proxyHeaders` source reached
  hosts the engine allows only for `/proxy` through its media routes. Now the
  password goes only on the `/proxy/stream` URL Multitap builds for a
  `proxyHeaders` source; that source's target must pass the private-host
  guard (a private host only when `MULTITAP_ADDON_PRIVATE_ALLOW` lists it);
  and an addon stream URL on loopback or on the engine's own host is refused
  as `unsupported` (okf:core-review/sec-input-engine-proxy-password).
- **A media token minted while its subject was being revoked no longer comes
  back to life.** The revocation now lasts as long as that token, also after
  a restart (okf:concept/media-tokens).
- **Addons can no longer aim Multitap at the engine or the LAN.** Redirects of
  addon requests, and every hop of a subtitle file fetch, must now reach a
  public address: loopback, private, link-local, CGNAT, metadata and
  unspecified addresses are refused (IPv4-mapped IPv6 included), checked on IP
  literals and at connect time on resolved names, so DNS rebinding can't get
  through. Before, one catalog redirect or subtitle URL could make Multitap call
  the engine's `GET /removeAll`. Installing an addon from a private manifest
  URL still works. A refused addon request fails as `network`, a refused
  subtitle file as a `502` (okf:architecture/addon-private-host-guard).
- **New setting `MULTITAP_ADDON_PRIVATE_ALLOW`** (comma-separated IPs, CIDRs and host
  names, default empty) for LAN addons that redirect within the LAN and LAN
  subtitle hosts. A metadata address is exempt only when listed exactly; an
  invalid entry stops startup (okf:architecture/configuration).
- **Hostile addon text can no longer freeze Multitap.** The regexes Multitap runs over
  stream labels, meta names and runtimes and subtitle files are linear (some
  took hours on a few megabytes), and a stream's `name`, `description`,
  `title`, `behaviorHints.filename` and `bingeGroup` are cut to 4096
  characters when the addon response is parsed (okf:concept/addon-aggregation).
- **Revoking an API key ends its open `/v1/events` streams.** Before, a
  stream opened before the revocation kept delivering every event,
  admin-only ones included, until the client went away. The stream now
  re-checks its key each time it wakes for an event or a heartbeat, before
  sending anything, so it also ends after `multitap api-key revoke` from the CLI
  (within one `MULTITAP_EVENTS_HEARTBEAT_MS` when idle). Multitap logs
  `event stream ended: api key revoked` with the key id
  (okf:architecture/core-events-sse).
- **Multitap warns when the API is exposed over plain HTTP.** At startup, if the
  `/v1` listener is on a non-loopback address (the default, every interface)
  without TLS, Multitap logs a warning: every request carries an API key in
  cleartext. The default bind is unchanged, since a container needs it; in
  Docker the warning is expected as long as 8080 isn't published. The
  Dockerfile's example now publishes the API on loopback only
  (okf:architecture/network-and-deployment-exposure).

### Added

- **SECURITY.md** (repository root): how to report a vulnerability
  privately, which versions get fixes, Multitap's threat model, and what is in
  and out of scope.
- **A licence.** Multitap and its image are AGPL-3.0-only; `@multitap/api` and
  `@multitap/addon-protocol` are MIT. The image carries
  `org.opencontainers.image.licenses` and `/app/LICENSE`. Contributions are
  signed off under the DCO (CONTRIBUTING.md).
- **An automatic backup before migrating.** When an existing database has
  pending migrations, Multitap (and the CLI, if it opens the database first)
  writes a verified online backup to `<MULTITAP_BACKUP_DIR>/pre-migration/` first,
  named after the first pending migration. The newest 3 are kept, apart from
  the `/v1/admin/backups` list and `MULTITAP_BACKUP_KEEP`. If the backup fails, the
  upgrade doesn't start (okf:architecture/core-persistence).

### Changed

- **Multitap has its own repository.** The server is `packages/core`, the
  client packages are `packages/api` and `packages/addon-protocol`, and
  releases are tagged `vX.Y.Z` (see "Versioning rules"). `@multitap/addon-protocol`
  now carries the release version too.
- **The packages work outside the workspace.** Each packs only what it
  needs (`files`: `dist/`, plus `openapi.json` for `@multitap/api` and
  `migrations/` and `dev/` for `@multitap/core`), and its packed manifest
  points `types` and `default` at `dist/` (`publishConfig.exports`), with no
  `development` condition and no `src/`. `@multitap/api` exports
  `./openapi.json`, and `@types/better-sqlite3` is a dependency of
  `@multitap/core`, whose declarations use it. `pnpm run build` builds
  `dist/` with declaration files a consumer can resolve, and
  `pnpm run pack:check` (part of `pnpm run ci`) packs the three packages,
  installs them into a project outside the workspace, imports them with plain
  `node` and typechecks a strict NodeNext consumer.
- **Core is now Multitap** (okf:decision/core-public-name-multitap). Nothing
  answers to the old names any more:
  - the packages are `@multitap/core`, `@multitap/api` (was `@yhm/core-api`)
    and `@multitap/addon-protocol` (was `@yhm/stremio`). The client exports
    `createMultitapClient`, `MultitapClient` and `MultitapEvent*` (were
    `createCoreClient`, `CoreClient` and `CoreEvent*`);
  - every environment variable but `NODE_ENV` has the `MULTITAP_` prefix
    (`MULTITAP_API_PORT`, `MULTITAP_DATA_DIR`, …);
  - every metric has the `multitap_` prefix. The gauge
    `event_subscribers_total` is now `multitap_event_subscribers`, and
    `http_request_duration_ms` is now `multitap_http_request_duration_seconds`,
    counted in seconds;
  - the image is `ghcr.io/multitap-media/multitap` (not published yet), and
    its CLI is `multitap`;
  - the addon `User-Agent` is `Multitap/<version> (+https://multitap.dev)`,
    and the OpenAPI document's title is `Multitap API`;
  - the database file is `multitap.sqlite`, the log files are
    `multitap.<date>.<n>.log`, and backup ids are
    `multitap-<UTC timestamp>`. The `/v1/admin/backups` id pattern changed
    with them.
- **Multitap seeds no engine.** A fresh database no longer gets an engine `home`
  with one particular machine's capabilities (QuickSync, 1080p live, tone
  mapping). Until an admin adds one with `PUT /v1/admin/engines/{id}`, source
  lists and sessions answer `400` saying so, and Multitap logs a warning at
  startup. A database that already has engines keeps them.
- **`MULTITAP_SELECTION_DEFAULT_ENGINE` has no default.** Unset, a request that names
  no engine uses the only engine there is; with several it must name one
  (`400` otherwise). Set it to keep the old behaviour, e.g.
  `MULTITAP_SELECTION_DEFAULT_ENGINE=home`; the engine it names still can't be
  deleted.
- The OpenAPI document's descriptions and examples are written for any
  client (no internal design references, phase numbers or watch-party
  examples). No schema change.
- `/v1` compatibility is now checked by `pnpm run ci` (see "Versioning rules").

### Fixed

- **Migrations are atomic.** The pending migrations and their bookkeeping rows
  now run in one `BEGIN IMMEDIATE` transaction, so a full disk, crash or kill
  part-way leaves the database as it was and the next start completes the
  upgrade. Before, a half-applied migration failed with "table already exists"
  on every later start. Multitap and the CLI migrating the same file now take
  turns instead of racing (okf:architecture/core-persistence).
- **Table rebuilds in a migration no longer cascade-delete child rows.**
  Foreign keys are off while migrations run and `PRAGMA foreign_key_check`
  runs after each one; a migration that leaves a broken reference fails and
  rolls back (okf:architecture/core-persistence).
- **Graceful shutdown no longer hangs while an event stream is open.** Multitap
  now ends open `GET /v1/events` streams when it shuts down, and cuts any other
  response still open after 5 s, so held-back watch progress is flushed and the
  process exits 0. Before, a connected client (most keep one open) made
  every stop hit the 10 s force-exit and lose up to 90 s of progress per
  playing profile. Clients see the stream end and reconnect with
  `Last-Event-ID` (okf:architecture/core-events-sse).

## 0.1.4 (2026-10-15)

### Changed

- **The media gateway retries an engine `502` or `504` on a segment once**,
  for any session, as it already did for a `404` on a session that has served
  segments. An engine with upstream PR #53 reports a source that failed
  mid-stream this way instead of with a `404` (okf:architecture/media-gateway).
- **A torrent create the engine refuses with `503`** (upstream's
  `STREMIO_MAX_ENGINES` cap) is retried once after the engine's
  `Retry-After` (capped at 10 s). If it's refused again the attempt fails with
  the new reason `engine-busy`; auto-select then skips the remaining torrents,
  still tries other sources, and fails the session `engine-busy` if none
  plays. `failureReason` is a string, so the new value isn't a schema change
  (okf:architecture/engine-prepare-stream).

## 0.1.3 (2026-10-09)

### Added

- **Per-item player state** (phase 3 P1, stremio-core's `StreamItemState`):
  `GET`/`PUT /v1/profiles/{id}/items/{type}/{itemId}/state` keep a profile's
  `audioLanguage`, `subtitle` (`embedded` by language and index, `addon` by
  language, addon id and optional file id, or `off`), `subtitleOffsetMs` and
  `playbackSpeed` for an item, one row per profile and item (migration
  `0011_item_player_states`, deleted with the profile). A `PUT` replaces the
  fields it gives (null clears) and keeps the rest; nothing stored reads as the
  empty state with `updatedAt: null`. Library and continue-watching items
  carry it as the optional `playerState`.
- A session created with `profileId` and no `audioLanguage` takes the item's
  stored `audioLanguage` (so `audioTrack` follows it), and starts with the
  stored `subtitleOffsetMs` on the chosen addon subtitle file
  (`GET …/subtitles` reports it as that track's `offsetMs`).

### Changed

- The profile `name` pattern spells out ECMAScript's whitespace class instead
  of `\S` (same validation; other regex engines, such as the contract run's
  generator, read `\S` differently). `api:diff` reports it as a pattern-change
  warning, not a breaking change.

## 0.1.2 (2026-10-06)

### Added

- `GET /v1/whoami`: the calling API key's `id`, `scope`, `label`, `createdAt`
  and `lastUsed` (never the key or its hash), so a client can tell which key it
  holds. Any `client` or `admin` key; a `metrics` key gets 403.

## 0.1.1 (2026-10-06)

### Added

- **Safety flags** (found in a MediaFusion test, 2026-10-06: its debrid
  watchlist lists a "delete all files" item). A new `safety` ranking settings
  group (`titlePatterns`, default `delete all`, `remove all`, `clear all`,
  `wipe`, `purge all`, `format`; `idPrefixes`, default empty) flags matching
  items and their sources `destructive`: an optional `flags` field on
  `MetaPreview`, `MetaDetail` and `SourceCandidate` (present only when
  flagged) and `explain.flags` with the matching setting. Auto-select never
  picks a flagged source and fails with the new `failureReason`
  `only-flagged` when nothing else plays; a source picked by key still plays
  and logs a warning (key and flags only). `GET /v1/streams` still lists them.
- **Uncached debrid sources rank lower.** An hourglass (`⏳`, `⌛`) in a
  stream's label now sets `parsed.cached: false`, like Torrentio's
  `[RD download]`. A new `debrid.uncachedPenalty` setting (default 2000)
  applies to them as the `uncached` explain rule, on top of the HTTP tier, so
  they rank below healthy cached and torrent sources but auto-select still
  reaches them. With the defaults, `[RD download]` sources keep their phase 2
  score (1000); their `explain` now shows `tier` 3000 and `uncached` -2000
  instead of `tier` 1000.
- `debrid` and `safety` are later ranking groups: a `PUT` preset without them
  still imports.

### Changed

- `ENGINE_HEALTH_MAX_BACKOFF_MS` defaults to 60 s (was 5 min), so an offline
  engine nobody sends requests to is checked at least once a minute. The same
  value caps the retry backoff of unconfirmed engine releases, so with the
  default 60 s sweep they are retried every minute (skipping engines seen
  offline) instead of backing off to 5 min.
- New `ENGINE_CONNECT_TIMEOUT_MS` (default 3 s, 100 ms–60 s): the connect
  timeout (TCP and TLS) of `lan` engine requests, below the per-call timeouts.
  Adds the `undici` package (8.10.2, the version Node 26 bundles) for the
  dispatcher; requests still use the global `fetch`.

### Fixed

- A returned engine was treated as offline until its next health check: in a
  engine restart test (engine stopped for ~22 s, 2026-10-05) new sessions
  failed with `engine-offline` for ~10 s after it was back while the gateway's
  segment requests to it succeeded. Now any `2xx` from an engine core has
  offline resets its backoff and triggers a health check at once (one at a
  time, at most every 5 s); the check still decides `online`.
- A stopped engine host that silently drops connections made every engine
  request wait undici's 10 s connect timeout. It now fails after
  `ENGINE_CONNECT_TIMEOUT_MS`, as a network error (`engine-offline`) as before.

- `GET /v1/meta/{type}/{id}` no longer passes on meta `links` that are Stremio
  deep links carrying an addon URL (`stremio:///discover/{transportUrl}/…`,
  e.g. AIOMetadata's genre links). The transport URL is the addon's manifest
  URL and can hold its configuration or credentials; found in the real-addon
  test (2026-10-05). Other links, such as `stremio:///search?…`, are kept.

## 0.1.0 (end of phase 2)

The first tagged release: phases 1 and 2 of the build plan. Core is a complete,
standalone, headless Stremio client with a remote engine.

### Breaking changes

- Relative to the phase 1 baseline: `metrics` was added to the `ApiKey.scope`
  response enum (`GET`/`POST /v1/admin/api-keys`, `DELETE
  /v1/admin/api-keys/{id}`). It affects admin clients only; accepted
  2026-10-01.
- Relative to the phase 1 baseline: the addon `status` response field gained
  the value `needs-configuration` (addons whose manifest asks to be configured),
  on the catalog, meta, streams and subtitles responses. A client that switches
  exhaustively on the status must handle it.

### Addon layer (phase 1)

- Addon collection through the admin API: add by manifest URL (secret, never
  returned or logged), reorder, enable and disable, refresh, patch, delete, and
  `POST /v1/admin/addons/preview` to fetch and validate a manifest without
  storing it. `DEFAULT_ADDONS` installs a first set at startup; `ADDON_USER_AGENT`
  sets the `User-Agent` of addon requests (default: the earlier product name and the version).
- Catalogs and catalog pages with the extras each catalog declares, meta,
  one search across every search-capable catalog (`GET /v1/search`), and
  subtitles converted to WebVTT, with the file hints (`videoHash`, `videoSize`,
  `filename`) passed to addons as extras.
- Aggregation with timeouts, a circuit breaker and a response cache.
- Source lists (`GET /v1/streams/{type}/{videoId}`): release-name parsing,
  playability per engine, addon order or `sort=rank`, incremental delivery
  (`streams.partial` events), and `explain=true` for each candidate's score
  breakdown.
- Ranking as settings (`/v1/admin/ranking`: `GET`, `PATCH`, `PUT`, `DELETE`):
  weights and per-resolution size limits, meta-aware episode and title
  mismatch scoring, a runtime-aware size check, a per-request preferred
  language, and a `bingeGroup` bonus.
- Scoped API keys (`client`, `admin`, `metrics`) and the `core` CLI
  (`api-key create|list|revoke`, `engine proxy-password`).

### Engines and sessions (phase 2)

- Engine descriptors (`/v1/admin/engines`) with health checks and backoff
  (`online`, `lastSeen`), a typed stremio-server-go client and the engine
  module: torrents, URLs, `proxyHeaders` through `/proxy/stream`, VOD HLS and
  YouTube; warm start; per-session quality on engines with `sessionOverrides`.
- The engine's proxy password as a write-only secret; a retrying release
  (`DELETE` on the engine is retried until it is confirmed) and the optional
  `ENGINE_SESSION_TTL_MS` safety net.
- Admission control (`ENGINE_ADMISSION`), a derived bitrate from `maxHeight`
  (`SESSION_BITRATE_BY_HEIGHT`) and an auto-select attempt timeout.
- Playback sessions (`/v1/sessions`): a picked source or auto-select with
  fallback, idempotency by key, retention, release (`released` answers `410`),
  an audio and subtitle track list with `audioTrack`, auto-next through
  `preferBingeGroup`, and streams embedded in an addon's meta. `mode: 'full'`,
  `readyBy`, and `delivery: 'direct' | 'remux'` answer `501`.
- Media tokens and the gateway on the separate media listener: one HLS URL per
  viewer, revocable per subject or all at once, viewer telemetry, and addon
  subtitles under the same token, with a server-side timing offset (`offsetMs`)
  per request and per session.
- `GET /v1/events` (server-sent events) with schemas, `Last-Event-ID` replay
  and heartbeats.

### Profiles and library

- Profiles (create, list, get, rename, delete) with sparse settings, and
  Stremio-format libraries: add, remove, rewind, mark an item, an episode or a
  season watched, progress with stremio-core's rules, continue watching, next
  episode, and the last source played per item.

### Operations

- Environment configuration, validated at startup (
  okf:architecture/configuration), including `API_BIND` and `MEDIA_BIND`.
- CORS from `CORS_ORIGINS`, optional built-in TLS with `SIGHUP` reloads, and
  absolute media URLs from `MEDIA_PUBLIC_BASE`, so core needs no reverse proxy.
- Database backups through `/v1/admin/backups` (online SQLite backup, optional
  schedule, retention).
- Rotating JSON log files (`LOG_DIR`), with redaction at `info` and above.
- Prometheus metrics on `/metrics` behind the `metrics` scope
  (`@prometheus-io/client`).
- A generated OpenAPI 3.1 document and typed client (`@yhm/core-api`), checked
  with Schemathesis (stateful, through OpenAPI links) and oasdiff.
- A development-only `/dev` page with an hls.js player.
