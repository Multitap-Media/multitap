---
type: Architecture
title: "Engine kinds, and remux through Stremio's server"
description: "Engines have a kind and declare the deliveries they can produce, and Multitap chooses one for a session. The adapter for Stremio's server as built, its limits and gateway names, and how auto chooses a remux and falls back to a transcode."
tags: [engine, remux, stremio, adapter, delivery, architecture]
generated: { by: "agent/claude-opus-5.6", at: "2027-01-02T12:00:00Z" }
code_refs:
  - "packages/core/src/engines/kinds.ts"
  - "packages/core/src/engines/router.ts"
  - "packages/core/src/engines/stremio-module.ts"
  - "packages/core/src/engines/stremio.ts"
  - "packages/core/src/engines/remux.ts"
  - "packages/core/src/engines/remux-slots.ts"
  - "packages/core/src/engines/remux-cache.ts"
  - "packages/core/src/engines/mp4-init.ts"
  - "packages/core/src/sessions/delivery.ts"
status: draft
---

Build steps 1 to 5 are done: a client can ask for `delivery: 'remux'`, and `auto` chooses it for a `player` that takes the source. Step 6, the deployment guide, is `docs/stremio-engine.md`. Decided: Stremio's server, unmodified, is the first remux engine ([[decision/stremio-server-for-remux]]). The design adds `delivery: 'remux'` ([[concept/delivery-modes]]) without a fork of Rivulet Engine, and makes room for other kinds of engine. The evidence is in [[discovery/stremio-server-remux-trial]].

## The idea

**Engines are peers and never chain** ([[decision/engines-do-not-chain]]). A session has one today. It gets the source, resolves it and produces the output, as Rivulet does today. Each engine declares which deliveries it can produce, and Multitap chooses an engine by that:

```
source -> one engine (Rivulet or Stremio) -> Multitap gateway -> player
```

## Descriptors

| Field | Meaning |
|---|---|
| `kind` | The API it speaks: `rivulet` (default, so stored engines keep working) or `stremio` |
| `deliveries` | What the operator lets it produce: `transcode`, `remux`, later `direct`. Default: what its kind supports |

Each kind has a fixed list of supported deliveries in code: `rivulet` has transcode (and direct once built), `stremio` has remux only for now. `PUT` refuses one the kind lacks. A wrapper that speaks Stremio's API registers as `kind: 'stremio'`.

**Picking the engine.**

- The request names an `engine`: only that one is used, with the deliveries it has.
- It names none and asks for `remux`: of the engines that have it, one that is online, then the one with the fewest sessions. It ranks the sources too, by its own `liveMaxHeight`. Another is tried only when it is full or offline.
- It names none otherwise: the default engine, after the engines that remux when `auto` may ([Choosing](#choosing)).
- A source bound to an engine (`requiresEngine`) stays on it.

The session shows the engine it ended up on. Only engines that can transcode are candidates for the default, so adding a remux engine changes nothing for existing clients.

## Code shape

`EngineModule` stays the interface that sessions and the gateway see. Behind it, one module per `kind`, and a small router that sends each call to the module of the handle's engine. `ServerGoEngineModule` becomes the `rivulet` module and barely changes. Classifying a stream (`planStream`) and its checks are shared.

`engine_sessions.remux_json` (migration 0015) holds what a remux session is made of: codecs, channels, tracks, length. So it survives a restart of Multitap. It isn't a secret; the source URL stays in `media_url`. `EngineReleases` holds the pending releases of both modules.

The registry builds a client by `kind`, and each kind has its own lookup, so a module can't get another kind's engine. Health is a method of the client, because the two kinds answer different paths.

## The Stremio adapter

As built: `StremioEngineModule`, its client `stremio.ts`, and the rules in `remux.ts` and `mp4-init.ts`.

- **Sources.** A plain URL goes in as `mediaURL`. Torrents use the server's own `/{infoHash}/create` and `/{infoHash}/{idx}`, whose API Rivulet follows. Sources with `proxyHeaders` use its own `/proxy`, which has another format than Rivulet's. All three were copied in the trial. An unknown torrent never answers its create, so the time limit (`MULTITAP_ENGINE_TIMEOUT_PREPARE_MS`) ends it as `torrent-failed`. YouTube ids are refused: never tried there.
- **Hosts.** The server fetches private addresses without objection, so Multitap checks the host of every source first, not only of those with `proxyHeaders` ([[architecture/addon-private-host-guard]]). A redirect, or a name that resolves differently later, gets past that.
- **Create.** Any request under `/hlsv2/{sid}/` makes the session. The adapter's first is `video0/init.mp4`, then `video0.m3u8`, each with `mediaURL`, `videoCodecs`, `audioCodecs` and `maxAudioChannels`. Every later request repeats the query. The server drops a session idle for two to four minutes, and the query lets any request bring it back, so pauses need no keepalive.
- **Never a silent transcode.** The server decides to re-encode on its own, and answers as if nothing happened. Before creating, the adapter reads `GET /hlsv2/probe?samples=1` and applies the server's own rules; a source that fails them isn't a remux source there:
  - key samples must exist: MKV, WebM and MP4 with an index, and not MPEG-TS;
  - no gap between keyframes over 12 s;
  - a codec fMP4 can hold: H.264, HEVC, VP9 and AV1 were copied, VP8 was not;
  - no keyframe under 20 frames from its neighbour where joining it would make a segment longer than 12 s. This one refuses ordinary films: 2 of the 7 real MKV files tried. The last keyframe counts as one frame long.

  After creating, it checks the result too: the source's own codec in `init.mp4`, and as many segments as the rule gives. Anything else is a transcode, and the session is ended.
- **What the source is.** The server's probe has no profile or bit depth, and knows HDR10 only. Both, and HLG and Dolby Vision, are read from `init.mp4`, so a player's limits can be checked. A 10-bit film without colour tags counts as unknown HDR: it may be SDR, or Dolby Vision profile 5, which looks wrong without support. A player that doesn't show every HDR format is refused it.
- **ffmpeg version.** Its transcode path uses `-vsync`, which ffmpeg 9.1 no longer has. Copying works there; an unplanned transcode fails, which suits us.
- **Playlists.** Multitap writes the master itself: the server's has the source URL on every line, a fixed `BANDWIDTH`, and track titles it doesn't escape. In the others every line is checked against what is known, its query is stripped, and anything else makes it a `502` (as live does). The last video `EXTINF` is raised so the total is the probed duration.
- **HEVC.** Relabel `hev1` as `hvc1` in `video0/init.mp4`.
- **Late audio.** Remove an empty edit from `audioN/init.mp4`: the segment times already hold the delay, so it would count twice. Tried with sound 1.5 s late: hls.js placed it right. It starts such a film where the sound does, past the first silent moments.
- **Release.** `GET /hlsv2/{sid}/destroy`. A destroyed id answers `500` until it ages out, so every remux session mints a new `sid` and never reuses a row's. Destroying an unknown id also answers `500`; any answer counts as released. A torrent stays loaded after it: the adapter also sends `GET /{infoHash}/remove` once no other session uses that torrent.
- **Errors.** Everything is a `500`. A segment past the end becomes `404`; the rest become `502`, which the gateway asks for once more.
- **Health.** `GET /heartbeat`, then `GET /settings` for `serverVersion`, `transcodeConcurrency` and `transcodeTrackConcurrency`. A version below 4.25.0 is refused for remux (the HEVC timing bug).

## Limits

- **Sessions.** `transcodeConcurrency` is 1 by default: a second session destroys the first, with no error for either. So the limit is hard, unlike `liveConcurrency` today. The slots are the lower of that setting and the engine's `liveConcurrency`. A session has one until it is released or four minutes after its last request. With none free, a new session fails with `engine-busy`, and one that was paused for longer gets an error for its files rather than end another's. An engine's `load` on the admin routes shows the slots taken and the limit. A release frees the slot at once, or the next episode would wait: a destroyed session the server still remembers can at worst push out a paused one, which comes back with its next request. Multitap reads the setting and warns when it is lower than configured; the operator raises it.
- **Several instances** work, as separate engines, and cost little: about 90 to 110 MB of memory each and no measurable CPU. They add ports, settings and processes to run, so one instance with a higher `transcodeConcurrency` is the default advice. More instances are for other hosts, or to keep one crash from ending every session.
- **Positions.** The server keeps the last segment of each track and works on one position: a request for any other than that segment or the next restarts ffmpeg and cancels the one under way.
- **Viewers share the session** ([[decision/remux-shared-cache]]), through the segments the adapter keeps (`RemuxCache`). A segment in memory is served from there. Requests for the same one share its fetch. Anything else is asked of the server, one request at a time per track. The oldest segments go once a session has more than `MULTITAP_REMUX_CACHE_BYTES` (256 MiB): not the least recently used, as that is what a viewer who has buffered less needs next. Playlists and `init.mp4` aren't kept.
- **What the limit covers.** It has to hold the film between the viewer who has buffered least, or joins, and the one who has buffered most: with hls.js up to about 60 MB or 30 s, whichever is more. Under that, segments are made again: more reads of the source, and stalls when a source is slow.
- **A fetch goes on while anybody waits for it,** and is given up once nobody does, so a jump needn't wait for the segment it leaves. A failure is kept by nobody: the next request asks again. A segment is sent on once Multitap has all of it, as the server does too.
- **Memory** is freed when the session ends. One that is idle for four minutes loses its segments at the next request for any session.
- **Tracks.** `transcodeTrackConcurrency` is 1 by default: one audio track and one subtitle track per session. Then the adapter asks for one segment per *kind* of track at a time, which works but is slow when viewers choose different ones (2.6 s per segment in a test with a source that waits 0.3 s, against 0.3 s with the setting at 4). Multitap says so in its log once; the operator raises it.
- **Measured** (2027-01-02, v4.25.0 and a complete Multitap on one Windows laptop, scripted players, a source that waits 0.3 s per request): two or three viewers with buffers of 30 to 100 s, one who joins, and all who jump: none of some 1050 requests failed, at 4, 12 and 37 Mbit/s. Three viewers cost 12 requests to the source and 54 to 94 MB, against 36 and 144 to 212 MB with a server session each. Somebody who joined started at once. Multitap used some 200 MB at 4 Mbit/s and 600 to 730 MB with two or three 4K sessions. Two viewers 500 s apart stood still for 5 s each in 45 s, without an error.

## Choosing

**An explicit `remux`, as built.** The `player` says what may be copied, and is part of the session's identity. Without one it is 8-bit H.264 only, with AAC stereo. More channels only for a player that names a number with `aac`. The source must pass the remux rules of [[concept/delivery-modes]], `quality` included; if not, or if the engine can't copy it, the session fails with `delivery-unavailable` and nothing is transcoded instead. Auto-select goes on to the next source, except when the engine is full. `mode: 'full'`, an engine without `remux`, and a player that takes none of its codecs are a `400`.

**`auto`, as built.** In mode `play`, with a `player` that takes one of the codecs. Without a `player` nothing changes: a client with several players on one session sends what all of them play, or leaves it out to keep them on a transcode.

1. The release name is asked first (`remuxRuledOut`): a codec, container, height or HDR the player or the request rules out means a transcode at once, without a second engine reading the source. A wrong name costs only the remux.
2. Each engine that remuxes is tried, those online and least loaded first. One that is full or offline gives way to the next; any other refusal is about the source and ends the tries.
3. Else the source is transcoded on the default engine, where `liveMaxHeight`, `quality` and admission apply as always. Only a status video (`too-short`) isn't tried again.

- **Time.** A try has 20 s (`REMUX_TRY_MS`), less when auto-select's own limit is lower; the transcode then has its full time. So the worst case starts 20 s later than without a remux engine. Measured with local files, a refusal by the source costs about 0.3 s.
- **A second engine reads the source again,** and joins a torrent again.
- **Auto-select** ranks as before, by the default engine: a source too tall for that one is still not picked, though a remux could play it. Picked by hand, it is remuxed. Each source gets its remux and its transcode before the next one is tried.
- **A named engine** is the only one used. If it only remuxes, there is no fallback.
- **The session** says `transcode` and names the default engine until it is `ready`; then its `delivery` and `engineId` are what it got, and stay. A client whose playback fails creates a `transcode` session at its position.
- `player` is part of the identity of every `auto` session that has one.

Direct and remux share the failure reason `delivery-unavailable` (`failureReason` is plain text, so it broke nothing).

## Gateway

- A remux session's `mediaEntry` is `master.m3u8`.
- For remux sessions only: `video0.m3u8`, `(audio|subtitle)N.m3u8`, `{track}/init.mp4`, `{track}/segmentN.m4s` and `subtitleN/segmentN.vtt`, and only for tracks the session has. `Content-Type` is set by kind of file. Segments count from 1; the `lastSegment` of a viewer stays from 0.
- A request ends with its viewer; the fetch behind it goes on while others wait for it.
- Requests keep the session alive and count as load on its engine.

## Security and operation

- **Registering an engine means trusting it with sources,** links with debrid tokens included. Multitap doesn't make an engine safe ([[decision/engines-do-not-chain]]).
- What the operator should know about the stock server: it has no authentication and listens on every interface, so only Multitap should reach its port; `/hlsv2` fetches private addresses without objection (Multitap checks the host it sends, not where a redirect leads); and it prints every request URL, so its console output holds source links and shouldn't be kept. A wrapper can fix all three.
- Run it with `CASTING_DISABLED=1` and `NO_HTTPS_SERVER=1`, and a pinned version.
- **Its port.** It asks for 11470 and has no setting for it. On Windows it gets that port even when Rivulet Engine holds `127.0.0.1:11470`, and its requests to itself then reach Rivulet. A small preload in the guide gives it an address and port of its own without touching `server.js`.
- Stremio's Docker image has ffmpeg 4.4.1, whose `-vsync` still works: an unplanned transcode succeeds there. Multitap's check of the result catches it.
- It is closed source and downloaded from Stremio by the operator. Multitap doesn't ship it.
- A remux service of our own could replace it later ([[decision/stremio-server-for-remux]]). The keyframe rule above would be the strongest reason: replaying the samples' keyframes without it, every file could be cut into segments of at most 12 s.

## Build order

Each is one pull request, except the first.

1. **Finish the trial, no code in Multitap** (passed 2027-01-01, [[discovery/stremio-server-remux-trial]]): an HTTPS link, a torrent, `proxyHeaders`, 4K HDR, audio switching and subtitles on an iPhone with hls.js, two hours of playback. A real debrid link is still to be tried. Linux was, later that day: the nine real files came out the same (ffmpeg 8.0).
2. **Engine kinds** (built 2027-01-01, in 0.2.6): `EngineRouter`, the `kind` and `deliveries` of a descriptor (migration 0014), and a health check per client. Rivulet engines behave as before.
3. **`player` and the choice function** (built 2027-01-01, in 0.2.6), logged but not acted on ([[concept/delivery-modes]]). Shared with direct play, whose step 1 it replaces. It logs at `debug` what typical players would get, for a check on real use. 
4. **Explicit `delivery: 'remux'`** (built 2027-01-01, in 0.2.6): the Stremio module, the gateway and a fake Stremio server that copies its habits (eviction, destroyed ids, `500`s, URLs in playlists). Run against the real v4.25.0 on Windows too: nine real files came out as in the trial, as did a torrent, and a generated clip played in Chromium with hls.js.
5. **`auto` chooses remux** (built 2027-01-01, in 0.2.6), with the fallback to a transcode. Run with the real server and nine real files, for a player with HEVC and one without: what can be copied was, the rest was transcoded (on a fake engine).
6. **Deployment guide** (written 2027-01-01): `docs/stremio-engine.md`, for Docker, Linux and Windows. Its Docker setup, firewall rules and services are still to be run for real.
7. **Viewers share a server session** (built 2027-01-02, not released): the segment cache, in place of a server session per viewer.

Explicit direct play needs only step 2, so it can come at any point after that.

## Tests that matter most

In `remux-sessions.test.ts`. No source URL or password in any response or log. Two sessions at a limit of one. A missing keyframe index. Release, then play the same source again. A pause longer than four minutes. A restart of Multitap and of each engine in mid-play. The engine going offline before and during playback. Two remux engines, one full. Viewers of one session at different segments and audio tracks (and `remux-cache.test.ts`). A refused film moving to the engine that transcodes.

## Questions for the maintainer

1. When a request names no engine, may Multitap use one other than the default? **Yes** (owner, 2027-01-01): it may choose freely.
2. May Multitap raise `transcodeConcurrency` itself through `POST /settings`? *Suggested: no; it warns, and the operator owns the engine's settings.*
3. Should a party whose players can all decode the source ever use remux? *Open again: the one-position limit is gone for viewers who watch together ([[decision/remux-shared-cache]]). Every copied stream has the film's full bitrate, and keeping viewers in sync on a remux is untested.*

Related: [[concept/engine-descriptor]], [[architecture/engine-module]], [[architecture/media-gateway]], [[architecture/engine-session-lifecycle]], [[architecture/secrets-policy]].
