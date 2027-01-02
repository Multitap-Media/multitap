---
type: Component
title: "Delivery modes: direct, remux, transcode"
description: "How media reaches players: direct play, remux and transcode; core picks the cheapest that works from client capabilities and the engine probe; watch parties always transcode."
tags: [core, delivery, transcode, remux, component]
generated: { by: "agent/claude-sonnet-5.5", at: "2026-10-17T01:46:11Z" }
code_refs:
  - "packages/core/src/sessions/"
  - "packages/core/src/sessions/delivery.ts"
  - "packages/core/src/gateway/"
status: stable
---

Source of truth for delivery modes 

Transcoding every session is the right default for a watch party but wasteful for a single viewer whose player can already decode the source. Stremio's own clients avoid it: stremio-video's `canPlayStream` probes the stream and plays it as-is when the browser can. Core does the same, per session.

| `delivery` | What the engine does | What the gateway serves | Cost |
|---|---|---|---|
| `direct` | Nothing beyond fetching: the torrent file stream, or its proxy for HTTP sources | The original bytes, byte ranges passed through, behind the media token | Nearly free; no bitrate cap |
| `remux` | Copies the video stream and converts only what the player can't take (usually the audio to AAC, and the container) | A stream in a container the player accepts | Light: audio encode only |
| `transcode` | Today's full HLS transcode ([[architecture/engine-hls-model]], [[architecture/engine-module]]) | HLS ([[architecture/media-gateway]]) | The expensive path this design is sized around |

- **The client says what it can play.** A session request carries the player's capabilities: for a browser, what `MediaCapabilities` / `MediaSource.isTypeSupported` report (containers, video codecs with profile, bit depth, maximum size and HDR, audio codecs); for a native or mpv-based player, simply "everything". A client may also give a maximum bitrate.
- **Core picks the cheapest delivery that works**, using the engine's probe of the source ([[architecture/engine-prepare-stream]]): `direct` when the container, video and audio are all playable and within the bitrate limit; `remux` when the video is playable but the container or audio isn't; otherwise `transcode`. A client can also ask for a specific delivery; the session fails with `delivery-unavailable` if that one can't work for the source.
- **No capabilities means `transcode`.** A request without them, or with `delivery: 'auto'` and nothing to go on, behaves exactly as sessions always have, so the default stays safe.
- **A watch party uses `transcode`.** The bitrate cap for the weakest viewer ([[architecture/rendition-and-bandwidth]]) only exists on the transcode path, and every viewer must be able to play what is copied. A remux can serve several viewers ([[architecture/remux-engine]]); whether they stay in sync on one is untested. The client decides, by what it sends as `player`.
- **Tokens and the gateway work the same way for all three.** A direct session's token opens a single stream path instead of an HLS tree; a remux is HLS ([[architecture/media-gateway]]); revocation, expiry, telemetry and CORS are unchanged, with `Range` passed through for direct play ([[concept/media-tokens]]).
- **Remux comes from a second engine** ([[decision/stremio-server-for-remux]]). server-go never uses `-c:v copy`; its HLS path re-encodes every segment. Its maintainer doesn't want remux upstream ([[process/upstream-engine-asks]]). Stream copy doesn't fit server-go's fixed 4 s segments, because source keyframes don't land on segment boundaries, so remux has its own output: HLS with fMP4 segments of varying length, cut at the source's keyframes. A source that can't be copied that way is transcoded.
- **Status:** phase 2 declares `delivery` in the session API with all three values and builds only `transcode` ([[process/build-plan]]). `remux` is built, on an engine that has it ([[architecture/remux-engine]]): asked for, or chosen by `auto` when the client sends a `player` that takes the source. Requesting `direct` returns `501`. One case of `direct` is built: a live source under `delivery: 'auto'` is proxied HLS, with `mediaEntry: 'master.m3u8'` instead of `stream` ([[architecture/media-gateway]]). That a source could play directly is so far only logged (below). Direct play (capability detection in the client, the gateway's byte-range path) comes later.

## The choice, as built (`direct` is only logged)

`POST /v1/sessions` takes `player`: `containers`, `video` (codec, and optionally `profiles`, `maxHeight`, `maxBitDepth`, `maxFrameRate`, `hdr`, `dolbyVision`), `audio` (codec, `maxChannels`), `maxBitrate` and `trackSelection`. `chooseDelivery` (`sessions/delivery.ts`) compares it with the probe and answers direct, else remux, else transcode, with what ruled out each.

- **Unknown counts as not playable** wherever the player has a limit. An absent limit means any, except `hdr` and `dolbyVision`, where absent means SDR only, and none.
- **Frame rate** is the exception: an unknown one passes `maxFrameRate`. An engine often can't tell 23.976 from 24, few films are faster than 30, and refusing those would cost far more than it saves. Players that do 4K at 30 and 1080p at 60 send an entry for each.
- **Dolby Vision is judged apart from HDR** (2027-01-02). It lies over a picture that is HDR10, HLG or SDR by itself (profile 8, 7), or one that looks wrong alone (5). `media.video.hdr` says what the picture is without it, from the source's own compatibility id, and is absent for the latter. A player takes such a source if it shows its profile, or shows that other picture. An unknown profile needs a player that shows 5, 7 and 8. Before, `hdr: 'dv'` hid what was underneath, and every player without Dolby Vision got a transcode. Not tried on a real player that shows HDR10 and not Dolby Vision.
- **Bit depth** comes from the probe, else from the codec's profile. **HDR** comes from the probe; Rivulet Engine's doesn't report it, so more than 8 bits without it is `hdr-unknown` unless the player takes every HDR format.
- **Container.** ffmpeg has one name for Matroska and WebM; a file with WebM codecs alone counts as WebM.
- **Bitrate** is the size the addon gives over the duration; without a size it is unknown.
- **`quality` is the request's own,** not the session's, which is capped at what the engine transcodes.
- **Tracks.** Without `trackSelection`, direct needs the wanted audio track to be the file's default and no embedded text subtitles.
- **Remux** needs MKV, WebM or MP4, a codec that fits fMP4, and a player that takes AAC, which all its audio becomes.

It judges the source and the player only. The engine's side (a free slot, the keyframes) and the range request that proves seeking belong to the steps that act on it ([[architecture/remux-engine]]).

**The log.** With `player`, one `info` line for each source probed for a transcode: the codecs, `wouldChoose`, `notDirect` and `notRemux`. At `debug`, another line judges the source for four typical players (`browser`, `browserHevc`, `iphone`, `native`), leaving the request's limits out, so real use shows what direct play and remux would give. A source too tall to transcode is logged too. Lines carry no names or URLs. Clients get the reason for a transcode as the session's `notRemuxed` ([[architecture/playback-session]]).

**Identity.** `player` isn't part of a session's identity while nothing depends on it. The step that acts on it adds it, only when given, so stored identities still match.

Related: [[architecture/playback-session]], [[process/engine-upstream-prs]], [[process/direct-play-plan]] (the proposed build order for direct play), [[discovery/stremio-server-remux-trial]] (a second engine tried for remux), [[architecture/remux-engine]] (the design for it).
