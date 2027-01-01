---
type: Architecture
title: "Engine kinds, and remux through Stremio's server (proposed)"
description: "Proposed design: engines have a kind and declare the deliveries they can produce; one engine serves a session from source to output and Multitap only chooses it; the adapter for Stremio's server, its limits, the gateway changes, build order and open questions."
tags: [engine, remux, stremio, adapter, delivery, architecture]
generated: { by: "agent/claude-opus-5.6", at: "2026-12-31T23:59:30Z" }
code_refs:
  - "packages/core/src/engines/kinds.ts"
  - "packages/core/src/engines/router.ts"
  - "packages/core/src/sessions/delivery.ts"
status: draft
---

A proposal, of which build steps 2 (engine kinds) and 3 (the choice, logged only) are built. Decided: Stremio's server, unmodified, is the first remux engine ([[decision/stremio-server-for-remux]]). The design adds `delivery: 'remux'` ([[concept/delivery-modes]]) without a fork of Rivulet Engine, and makes room for other kinds of engine. The evidence is in [[discovery/stremio-server-remux-trial]]. Names and shapes below are suggestions until their step is built.

## The idea

**One engine per session** ([[decision/engines-do-not-chain]]). The engine gets the source, resolves it and produces the output, as Rivulet does today. Each engine declares which deliveries it can produce, and Multitap chooses an engine by that:

```
source -> one engine (Rivulet or Stremio) -> Multitap gateway -> player
```

## Descriptors

| Field | Meaning |
|---|---|
| `kind` | The API it speaks: `rivulet` (default, so stored engines keep working) or `stremio` |
| `deliveries` | What the operator lets it produce: `transcode`, `remux`, `direct`. Default: what its kind supports |

Each kind has a fixed list of supported deliveries in code: `rivulet` has transcode (and direct once built), `stremio` has remux only for now. `PUT` refuses one the kind lacks. A wrapper that speaks Stremio's API registers as `kind: 'stremio'`.

**Picking the engine.**

- The request names an `engine`: only that one is used, with the deliveries it has.
- It names none: the default engine ranks the sources, as today. Once a source is chosen, the engines that can produce the wanted delivery are tried, the default first, then the least loaded.
- A source bound to an engine (`requiresEngine`) stays on it.

The session shows the engine it ended up on. Only engines that can transcode are candidates for the default, so adding a remux engine changes nothing for existing clients.

## Code shape

`EngineModule` stays the interface that sessions and the gateway see. Behind it, one module per `kind`, and a small router that sends each call to the module of the handle's engine. `ServerGoEngineModule` becomes the `rivulet` module and barely changes. Classifying a stream (`planStream`) and its checks are shared.

With the first new delivery, `engine_sessions` gains `output` (transcode, live, direct, remux), which replaces the `live` flag, and the remux parameters (codecs, channels), so a session survives a restart of Multitap.

The registry builds a client by `kind`. Health becomes a method of the client, because the two kinds answer different paths.

## The Stremio adapter

- **Sources.** A plain URL goes in as `mediaURL`. Torrents use the server's own `/{infoHash}/create` and `/{infoHash}/{idx}`, whose API Rivulet follows. Sources with `proxyHeaders` use its own `/proxy`, which has another format than Rivulet's. All three were copied in the trial. A torrent create needs the adapter's own time limit, as an unknown torrent never answers.
- **Create.** `GET /hlsv2/{sid}/master.m3u8` with `mediaURL`, `videoCodecs`, `audioCodecs` and `maxAudioChannels`. Every later request repeats the query. The server drops a session idle for two to four minutes, and the query lets any request bring it back, so pauses need no keepalive.
- **Never a silent transcode.** The server decides to re-encode on its own, and answers as if nothing happened. Before creating, the adapter reads `GET /hlsv2/probe?samples=1` and applies the server's own rules; a source that fails them isn't a remux source there:
  - key samples must exist: MKV, WebM and MP4 with an index, and not MPEG-TS;
  - no gap between keyframes over 12 s;
  - a codec fMP4 can hold: H.264, HEVC, VP9 and AV1 were copied, VP8 was not;
  - no keyframe under 20 frames from its neighbour where joining it would make a segment longer than 12 s. This one refuses ordinary films: 2 of the 7 real MKV files tried.
- **ffmpeg version.** Its transcode path uses `-vsync`, which ffmpeg 9.1 no longer has. Copying works there; an unplanned transcode fails, which suits us.
- **Playlists.** Check every child against the known names, strip its query, and answer `502` if anything else is in it (as live does). Raise the last `EXTINF` so the total is the probed duration. Replace `BANDWIDTH` with the source's average from the probe.
- **HEVC.** Relabel `hev1` as `hvc1` in `video0/init.mp4`.
- **Late audio.** Remove an empty edit from `audioN/init.mp4`: the segment times already hold the delay, so it would count twice.
- **Release.** `GET /hlsv2/{sid}/destroy`. A destroyed id answers `500` until it ages out, so every remux session mints a new `sid` and never reuses a row's. Destroying an unknown id also answers `500`; both count as released. A torrent stays loaded after it: the adapter also sends `GET /{infoHash}/remove` once no other session uses that torrent.
- **Errors.** Everything is a `500`; the adapter reports it as `502`.
- **Health.** `GET /heartbeat`, then `GET /settings` for `serverVersion` and `transcodeConcurrency`. A version below 4.25.0 is refused for remux (the HEVC timing bug).

## Limits

- **Sessions.** `transcodeConcurrency` is 1 by default: a second session destroys the first, with no error for either. So the limit is hard, unlike `liveConcurrency` today. The slots are the lower of that setting and the engine's `liveConcurrency`. A slot stays taken while a session is in use and for four minutes after its last request or release. Multitap reads the setting and warns when it is lower than configured; the operator raises it.
- **Several instances** work, as separate engines, and cost little: about 90 to 110 MB of memory each and no measurable CPU. They add ports, settings and processes to run, so one instance with a higher `transcodeConcurrency` is the default advice. More instances are for other hosts, or to keep one crash from ending every session.
- **Positions.** `transcodeTrackConcurrency` is also 1: one ffmpeg per track kind and session. Two viewers at different positions cancel each other's segments: in the trial nearly every request failed with `500`. Remux suits one player per session; parties keep `transcode`. (A server session per viewer would lift this, at one ffmpeg each, without more instances.)

## Choosing

The rules are those of [[process/direct-play-plan]], with one more step for `auto` with `player`: direct, else remux, else transcode. Remux needs all of these:

- an engine that remuxes, is online and recent enough, has a free slot and accepts the source's keyframes;
- a video codec, profile, height and HDR format the player takes;
- the source within `quality` and the player's `maxBitrate`, as remux can't lower either;
- `mode: 'play'`.

`auto` falls back to an engine that transcodes when remux can't be created, and then that engine's `liveMaxHeight` applies. The second engine probes the source again, and a torrent is joined again, so engines are tried in the order most likely to succeed: the release name usually tells the codec and container. An explicit `remux` fails instead. Without `player` it copies H.264 only, with AAC stereo. Direct and remux share one new failure reason, `delivery-unavailable`, so the response enum breaks once. Once `ready`, a session keeps its delivery; a client whose playback fails creates a `transcode` session at its position.

## Gateway

- A remux session's `mediaEntry` is `master.m3u8`, not `stream` as the API now says.
- For remux sessions only, allow `(video|audio|subtitle)N.m3u8`, `(video|audio)N/init.mp4`, `(video|audio)N/segmentN.m4s` and `subtitleN/segmentN.vtt`. `Content-Type` is set by kind of file.
- A request ends with its viewer: nothing else waits for the segment.
- Requests keep the session alive and count as load on its engine.

## Security and operation

- **Registering an engine means trusting it with sources,** links with debrid tokens included. Multitap doesn't make an engine safe ([[decision/engines-do-not-chain]]).
- What the operator should know about the stock server: it has no authentication and listens on every interface, so only Multitap should reach its port; `/hlsv2` fetched a loopback address in the trial without objection, so an addon's link could point it at other machines on the network; and it prints every request URL, so its console output holds source links and shouldn't be kept. A wrapper can fix all three.
- Run it with `CASTING_DISABLED=1` and `NO_HTTPS_SERVER=1`, and a pinned version.
- It is closed source and downloaded from Stremio by the operator. Multitap doesn't ship it.
- A remux service of our own could replace it later ([[decision/stremio-server-for-remux]]). The keyframe rule above would be the strongest reason: replaying the samples' keyframes without it, every file could be cut into segments of at most 12 s.

## Build order

Each is one pull request, except the first.

1. **Finish the trial, no code in Multitap** (passed 2027-01-01, [[discovery/stremio-server-remux-trial]]): an HTTPS link, a torrent, `proxyHeaders`, 4K HDR, audio switching and subtitles on an iPhone with hls.js, two hours of playback. A real debrid link and Linux are still to be tried, with step 4.
2. **Engine kinds** (built 2027-01-01, unreleased): `EngineRouter`, the `kind` and `deliveries` of a descriptor (migration 0014), and a health check per client. Rivulet engines behave as before. Registering a `stremio` engine answers `501` until step 4. Trying other engines for a delivery comes with step 5.
3. **`player` and the choice function** (built 2027-01-01, unreleased), logged but not acted on ([[concept/delivery-modes]]). Shared with direct play, whose step 1 it replaces. It logs at `debug` what typical players would get, for a check on real use. `player` joins the session identity in step 5, when it first changes the media.
4. **Explicit `delivery: 'remux'`:** the Stremio module, the gateway and a fake Stremio server that copies its habits (eviction, destroyed ids, `500`s, URLs in playlists).
5. **`auto` chooses remux,** with the fallback to another engine.
6. **Deployment guide,** with the warnings above. Then the client can ask for it.

Explicit direct play needs only step 2, so it can come at any point after that.

## Tests that matter most

No source URL or password in any response or log. Two sessions at a limit of one. A missing keyframe index. Release, then play the same source again. A pause longer than four minutes. A restart of Multitap and of each engine in mid-play. The engine going offline before and during playback. Two remux engines, one full. A refused film moving to the engine that transcodes.

## Questions for the maintainer

1. When a request names no engine, may Multitap use one other than the default? **Yes** (owner, 2027-01-01): it may choose freely.
2. May Multitap raise `transcodeConcurrency` itself through `POST /settings`? *Suggested: no; it warns, and the operator owns the engine's settings.*
3. Should a party whose players can all decode the source ever use remux? *Suggested: not with this engine, because of the one-position limit.*

Related: [[concept/engine-descriptor]], [[architecture/engine-module]], [[architecture/media-gateway]], [[architecture/engine-session-lifecycle]], [[architecture/secrets-policy]].
