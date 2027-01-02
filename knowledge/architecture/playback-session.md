---
type: Component
title: "Core playback session: one source per session, keyed idempotency"
description: "A playback session binds one chosen source to one engine session; its status lifecycle, idempotent creation by key, fixed delivery and source, and how media is reached."
tags: [core, sessions, playback, component]
generated: { by: "agent/claude-opus-5.6", at: "2027-01-02T00:36:05Z" }
code_refs:
  - "packages/core/src/sessions/"
  - "packages/api/src/sessions.ts"
status: stable
---

Source of truth for the playback session (migrated from the former design document; statuses as built in phase 2).

```ts
PlaybackSession {
  id: string                  // 'ps_' + random; never appears in a browser URL
  key?: string                // client-chosen grouping key, e.g. 'room:abc' (see below)
  item: { type, id, videoId? }
  engineId?: string
  source: { key: string } | { auto: true }   // picked by the client, or auto-select (okf:decision/auto-select-and-fallback)
  candidates?: SourceCandidate[]             // auto-select only: the fallback order
  chosen?: string             // candidate key actually playing
  bingeGroup?: string         // the playing source's, for auto-next (okf:decision/auto-select-and-fallback)
  media?: SessionMedia        // the source as the probe found it, set with chosen (below)
  fileName?: string           // as the addon gave it, set with chosen (below)
  chosenSource?: ChosenSource // what the source list said of it, set with chosen (below)
  notRemuxed?: string[]       // why the video isn't copied, though a player was sent (below)
  tracks?: { audio: MediaTrack[], subtitles: MediaTrack[], imageSubtitles?: ImageSubtitle[] }   // from the probe, once ready
  audioTrack?: number         // index into tracks.audio to start with (audioLanguage)
  delivery: 'direct' | 'remux' | 'transcode'   // how media reaches players (okf:concept/delivery-modes)
  mode: 'play' | 'full'       // transcode only; 'full' = transcode every segment (okf:architecture/engine-prepare-ahead)
  highRes: 'off' | 'prepareOnly' | 'on'   // okf:concept/source-ranking
  quality?: { maxHeight?, bitrate? }      // what the engine applied; absent if none (okf:architecture/rendition-and-bandwidth)
  readyBy?: string            // preparation deadline (okf:architecture/engine-prepare-ahead)
  retainUntil?: string        // client-set retention floor (okf:architecture/engine-retention)
  status: 'resolving' | 'preparing' | 'ready' | 'failed' | 'released'
  failureReason?: string      // coarse, for 'failed' (okf:architecture/engine-prepare-stream)
  progress?: EngineStatus
  tokenEpoch: number          // bumping it revokes every token (okf:concept/media-tokens)
  mediaEntry: 'master.m3u8' | 'stream'   // the file a player opens under /media/{token}/
  createdAt: string
  lastAccess: string          // last media request or session read (retention, okf:architecture/engine-retention)
  releasedAt?: string
}
```

**Statuses, as built in phase 2:** `resolving` from creation until the engine work ends in `ready` or `failed`; `released` after `DELETE` or retention. A `full` session (phase 4, [[architecture/engine-prepare-ahead]]) is `preparing` from its source being chosen until the engine has prepared it, and its media answers `404` until it is `ready`; a prepared session whose preparation is lost goes back to `preparing`. A session a previous run left `resolving` is failed with `interrupted` when core starts, since its background work died with the process; a `preparing` one keeps going when its job was stored. `mode` is part of the idempotency identity for `full` only, so identities stored earlier still match. `readyBy` needs `mode: 'full'` (`400` on create, `409` on a patch otherwise). A live source becomes a session with `live: true` and `delivery: 'direct'` once it is chosen ([[architecture/media-gateway]]); `delivery` is otherwise `transcode`.

- **One session plays one source.** Server-go binds `mediaURL` to its session id on first use, so choosing another source means creating a new playback session. With auto-select, fallback can move through several candidates inside one session while it resolves ([[decision/auto-select-and-fallback]]; [[decision/auto-select-and-fallback]]); after `ready`, the source is fixed.
- **`key` makes creation idempotent.** Creating a session with the `key`, `item`, `source`, requested `delivery` and `quality` ([[architecture/rendition-and-bandwidth]]) of an open session returns that session (`200` instead of `201`). That's how a prepared session is found again later. Without a `key`, every create makes a new session. As built: "open" means not `failed` or `released`, so retrying a failed create makes a new session; the delivery compared is the one requested (`auto` and `transcode` stay distinct); the quality compared is the request after capping ([[architecture/rendition-and-bandwidth]]); concurrent creates with one identity are serialized, so the second finds the first. For `delivery: 'remux'`, and for `auto` in mode `play`, the `player` counts too, since it decides what is copied ([[architecture/remux-engine]]).
- **Creation answers at once** (as built in phase 2). `POST /v1/sessions` stores the session and returns it with `status: 'resolving'`; the engine work (torrent metadata, probe, warm start, auto-select's fallback) runs in the background. Clients follow `session.status`, `session.ready` and `session.failed` on `/v1/events?session={id}`, or poll the session. A token can be minted while it resolves; its media answers `404` until `ready`.
- **Tracks and the starting audio track** (as built). Once ready, `tracks` lists the source's audio tracks and embedded text subtitles from the engine's probe, each with its language, codec, a `default` flag (the file's) and its `index`: the master playlist's rendition order, which is the hls.js track index. Server-go can't be told which audio rendition to mark default (it marks the file's default-flagged track, else the first; [[architecture/engine-prepare-stream]]), so the create request's `audioLanguage` (else its preferred languages, else the instance default) is resolved in core to `audioTrack`, which the client selects. It's absent with fewer than two audio tracks (the audio is then muxed) or no match, and it isn't part of the identity: the media is the same, so with a shared key it reflects the creator's request.
- **`media` describes the source** (as built): container, length, average bitrate, and of the video the codec, profile, size, frame rate, bit depth, HDR, Dolby Vision (with its profile) and bitrate. `hdr` of a Dolby Vision source is what it is without it, and absent when that looks wrong ([[concept/delivery-modes]]). It is the file as the probe found it, not what a transcode makes of it, which the player can read from the stream.
  - **On the session, not in `progress`,** because it doesn't change once the source is chosen, and `progress` is kept in memory only: a restart lost it. Stored as `media_json` (migration 0016). A live source has it when the engine could probe it, without a length.
  - **Every field is named** in `mediaOf` (`sessions/media.ts`), so nothing else of a probe gets out: no URL, file name or title.
  - **Unknown is absent.** Rivulet Engine reports no HDR, and no bit depth, which then comes from the profile. Stremio's server gives no track bitrates and no audio profile.
  - **Frame rate.** Clients may switch a screen by it, so an unsure one is left out (`engines/frame-rate.ts`). Rivulet's is ffprobe's `r_frame_rate`, which is a guess for an interlaced or variable-rate source; above 300 it is a time base and dropped. Stremio's server gives the length of a frame only, and in Matroska's whole milliseconds 23.976 and 24 both last 42. The keyframe times tell them apart: only the true rate puts them whole frames apart. Measured from a middle keyframe, as the first can lie a few ms off the others. Tried on eight real files against ffprobe (2027-01-01): all eight right, with the frame length assumed, not read from the server.
- **`fileName` is the source's file name** (as built, 2027-01-02), for a client that shows what plays to whoever picks the sources. It comes from the addon (`behaviorHints.filename`), not the probe: without its folders, and dropped when it is a URL, which may hold a key. Set with `chosen`, stored as `file_name` (migration 0017), and absent when the addon gives none.
- **`chosenSource` is the source as its addon listed it** (as built, 2027-01-02): the addon, the kind, the labels and `parsed` (size, debrid cache state, ...), for a picked source too. `candidates` has the same for auto-select only. No score: that is for one engine and one list. Stored as `chosen_source_json` (migration 0020), it outlives the source list. Like `fileName`, it is for whoever may see the sources.
- **`notRemuxed` says why a film isn't sent as it is** (as built, 2027-01-02), when `auto` came with a `player` and the source is transcoded, or when a picked source fails with `delivery-unavailable` (then on `session.failed` too). It is the reason Multitap acted on: what the remux engine's attempt met, else what the release name rules out, else `no-engine` or `mode`. The transcoding engine's probe doesn't add to it, since Rivulet's knows neither HDR nor every bit depth and would only add guesses. Free strings, as `failureReason` is, so a reason can be added without a break; the schema lists them (`NotRemuxedSchema`). Auto-select that runs out of candidates has none: each failed for its own reason.
- **Track titles and image subtitles** (as built, 2027-01-02). A track has the file's `title` ("Commentary", "Forced"). Stremio's server gives all of them. Rivulet Engine's probe has none (checked at `8b2cb84`), so `nameTracks` takes what its master says: `NAME` is a subtitle's title first, but an audio track's language first, so an audio title is there only for a track without a language. A `title` in the probe is read as soon as the engine sends one. `tracks.imageSubtitles` lists the subtitles that are pictures, which no engine offers, so that a client can say why a language is missing.
- **Sessions aren't shared across keys.** Two clients playing the same source under different keys get two sessions and transcode it twice. That's the price of each session having its own lifecycle (R13). A client that wants sharing uses one key.
- `released` sessions stay in the table for a while so their media URLs return `410`, not `404`.
- **`delivery` is fixed per session** once it's `ready`, like the source. A client that wants another delivery (say, direct play after a transcode) creates a new session ([[concept/delivery-modes]]).

Related: [[concept/engine-descriptor]], [[concept/media-tokens]], [[architecture/rendition-and-bandwidth]], [[architecture/engine-module]], [[architecture/core-scope]].
