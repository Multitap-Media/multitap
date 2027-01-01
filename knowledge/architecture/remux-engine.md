---
type: Architecture
title: "Engine kinds, and remux through Stremio's server"
description: "Engines have a kind and declare the deliveries they can produce; one engine serves a session from source to output and Multitap only chooses it. The adapter for Stremio's server as built for an explicit remux, its limits and gateway names, and what is still planned: auto choosing it, and a deployment guide."
tags: [engine, remux, stremio, adapter, delivery, architecture]
generated: { by: "agent/claude-opus-5.6", at: "2026-12-31T23:59:30Z" }
code_refs:
  - "packages/core/src/engines/kinds.ts"
  - "packages/core/src/engines/router.ts"
  - "packages/core/src/engines/stremio-module.ts"
  - "packages/core/src/engines/stremio.ts"
  - "packages/core/src/engines/remux.ts"
  - "packages/core/src/engines/mp4-init.ts"
  - "packages/core/src/sessions/delivery.ts"
status: draft
---

Build steps 1 to 4 are done: a client can ask for `delivery: 'remux'`. Steps 5 and 6, `auto` choosing it and the deployment guide, are proposals. Decided: Stremio's server, unmodified, is the first remux engine ([[decision/stremio-server-for-remux]]). The design adds `delivery: 'remux'` ([[concept/delivery-modes]]) without a fork of Rivulet Engine, and makes room for other kinds of engine. The evidence is in [[discovery/stremio-server-remux-trial]].

## The idea

**One engine per session** ([[decision/engines-do-not-chain]]). The engine gets the source, resolves it and produces the output, as Rivulet does today. Each engine declares which deliveries it can produce, and Multitap chooses an engine by that:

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
- It names none and asks for `remux`: of the engines that have it, one that is online, then the one with the fewest sessions. It ranks the sources too, by its own `liveMaxHeight`. Another isn't tried when it fails.
- It names none otherwise: the default engine. *Step 5:* once a source is chosen, the engines that can produce the wanted delivery are tried, the default first, then the least loaded.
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
- **Errors.** Everything is a `500`. A segment past the end becomes `404`; one given up for a newer position becomes `503`, which the gateway doesn't ask for again, as that would take the newer one away; the rest become `502`.
- **Health.** `GET /heartbeat`, then `GET /settings` for `serverVersion` and `transcodeConcurrency`. A version below 4.25.0 is refused for remux (the HEVC timing bug).

## Limits

- **Sessions.** `transcodeConcurrency` is 1 by default: a second session destroys the first, with no error for either. So the limit is hard, unlike `liveConcurrency` today. The slots are the lower of that setting and the engine's `liveConcurrency`. A session has one until it is released or four minutes after its last request. With none free, a new session fails with `engine-busy`, and one that was paused for longer gets an error for its files rather than end another's. A release frees the slot at once, or the next episode would wait: a destroyed session the server still remembers can at worst push out a paused one, which comes back with its next request. Multitap reads the setting and warns when it is lower than configured; the operator raises it.
- **Several instances** work, as separate engines, and cost little: about 90 to 110 MB of memory each and no measurable CPU. They add ports, settings and processes to run, so one instance with a higher `transcodeConcurrency` is the default advice. More instances are for other hosts, or to keep one crash from ending every session.
- **Positions.** `transcodeTrackConcurrency` is also 1: one ffmpeg per track kind and session. Two viewers at different positions cancel each other's segments: in the trial nearly every request failed with `500`. Remux suits one player per session; parties keep `transcode`. (A server session per viewer would lift this, at one ffmpeg each, without more instances.)

## Choosing

**An explicit `remux`, as built.** The `player` says what may be copied, and is part of the session's identity. Without one it is 8-bit H.264 only, with AAC stereo. More channels only for a player that names a number with `aac`. The source must pass the remux rules of [[concept/delivery-modes]], `quality` included; if not, or if the engine can't copy it, the session fails with `delivery-unavailable` and nothing is transcoded instead. Auto-select goes on to the next source, except when the engine is full. `mode: 'full'`, an engine without `remux`, and a player that takes none of its codecs are a `400`.

**`auto`, planned (step 5).** The rules are those of [[process/direct-play-plan]], with one more step for `auto` with `player`: direct, else remux, else transcode. Remux needs all of these:

- an engine that remuxes, is online and recent enough, has a free slot and accepts the source's keyframes;
- a video codec, profile, height and HDR format the player takes;
- the source within `quality` and the player's `maxBitrate`, as remux can't lower either;
- `mode: 'play'`.

`auto` falls back to an engine that transcodes when remux can't be created, and then that engine's `liveMaxHeight` applies. The second engine probes the source again, and a torrent is joined again, so engines are tried in the order most likely to succeed: the release name usually tells the codec and container. Direct and remux share the failure reason `delivery-unavailable` (`failureReason` is plain text, so it broke nothing). Once `ready`, a session keeps its delivery; a client whose playback fails creates a `transcode` session at its position.

## Gateway

- A remux session's `mediaEntry` is `master.m3u8`.
- For remux sessions only: `video0.m3u8`, `(audio|subtitle)N.m3u8`, `{track}/init.mp4`, `{track}/segmentN.m4s` and `subtitleN/segmentN.vtt`, and only for tracks the session has. `Content-Type` is set by kind of file. Segments count from 1; the `lastSegment` of a viewer stays from 0.
- A request ends with its viewer: nothing else waits for the segment.
- Requests keep the session alive and count as load on its engine.

## Security and operation

- **Registering an engine means trusting it with sources,** links with debrid tokens included. Multitap doesn't make an engine safe ([[decision/engines-do-not-chain]]).
- What the operator should know about the stock server: it has no authentication and listens on every interface, so only Multitap should reach its port; `/hlsv2` fetches private addresses without objection (Multitap checks the host it sends, not where a redirect leads); and it prints every request URL, so its console output holds source links and shouldn't be kept. A wrapper can fix all three.
- Run it with `CASTING_DISABLED=1` and `NO_HTTPS_SERVER=1`, and a pinned version.
- It is closed source and downloaded from Stremio by the operator. Multitap doesn't ship it.
- A remux service of our own could replace it later ([[decision/stremio-server-for-remux]]). The keyframe rule above would be the strongest reason: replaying the samples' keyframes without it, every file could be cut into segments of at most 12 s.

## Build order

Each is one pull request, except the first.

1. **Finish the trial, no code in Multitap** (passed 2027-01-01, [[discovery/stremio-server-remux-trial]]): an HTTPS link, a torrent, `proxyHeaders`, 4K HDR, audio switching and subtitles on an iPhone with hls.js, two hours of playback. A real debrid link and Linux are still to be tried.
2. **Engine kinds** (built 2027-01-01, unreleased): `EngineRouter`, the `kind` and `deliveries` of a descriptor (migration 0014), and a health check per client. Rivulet engines behave as before. Trying other engines for a delivery comes with step 5.
3. **`player` and the choice function** (built 2027-01-01, unreleased), logged but not acted on ([[concept/delivery-modes]]). Shared with direct play, whose step 1 it replaces. It logs at `debug` what typical players would get, for a check on real use. `player` is part of the session identity only for an explicit `remux`, where it changes the media.
4. **Explicit `delivery: 'remux'`** (built 2027-01-01, unreleased): the Stremio module, the gateway and a fake Stremio server that copies its habits (eviction, destroyed ids, `500`s, URLs in playlists). Run against the real v4.25.0 on Windows too: nine real files came out as in the trial, as did a torrent, and a generated clip played in Chromium with hls.js.
5. **`auto` chooses remux,** with the fallback to another engine.
6. **Deployment guide,** with the warnings above. Then the client can ask for it.

Explicit direct play needs only step 2, so it can come at any point after that.

## Tests that matter most

In `remux-sessions.test.ts`, all but the last two, which are step 5's. No source URL or password in any response or log. Two sessions at a limit of one. A missing keyframe index. Release, then play the same source again. A pause longer than four minutes. A restart of Multitap and of each engine in mid-play. The engine going offline before and during playback. Two remux engines, one full. A refused film moving to the engine that transcodes.

## Questions for the maintainer

1. When a request names no engine, may Multitap use one other than the default? **Yes** (owner, 2027-01-01): it may choose freely.
2. May Multitap raise `transcodeConcurrency` itself through `POST /settings`? *Suggested: no; it warns, and the operator owns the engine's settings.*
3. Should a party whose players can all decode the source ever use remux? *Suggested: not with this engine, because of the one-position limit.*

Related: [[concept/engine-descriptor]], [[architecture/engine-module]], [[architecture/media-gateway]], [[architecture/engine-session-lifecycle]], [[architecture/secrets-policy]].
