---
type: Architecture
title: "Engines as peers: kinds, deliveries and remux (proposed)"
description: "Proposed design: every engine has a kind and declares which deliveries it can produce; a session's source and its output may come from different engines, both visible; Stremio's server as the first remux engine, with its limits, the cost of several instances, gateway changes, build order and open questions."
tags: [engine, remux, stremio, adapter, delivery, architecture]
generated: { by: "agent/claude-opus-5.6", at: "2026-12-31T23:59:30Z" }
status: draft
---

A proposal; nothing here is built. Decided: Stremio's server, unmodified, is the first remux engine ([[decision/stremio-server-for-remux]]). The design adds `delivery: 'remux'` ([[concept/delivery-modes]]) without a fork of Rivulet Engine, and makes room for other kinds of engine. The evidence is in [[discovery/stremio-server-remux-trial]]. Names and shapes below are suggestions until their step is built.

## The idea

**Engines are peers.** Each registered engine declares what it can produce, and Multitap matches a session to engines by that. No engine is attached to, or hidden behind, another (an earlier draft had a companion; the maintainer was wary of other engines having to do the same, 2027-01-01).

A session has two roles to fill:

- **Source:** resolves the stream (torrent, proxy headers, probe) and serves its bytes.
- **Output:** turns those bytes into what the player gets.

One engine often fills both, and is preferred when it can. An engine that transcodes and remuxes needs no second one. Otherwise the output engine reads from the source engine:

```
internet / swarm -> source engine (Rivulet) -> output engine (Stremio) -> Multitap gateway -> player
```

**An output engine reads only from the source engine,** through `/{infoHash}/{fileIdx}` or `/proxy/stream`, never from an addon's URL. Three reasons: Stremio's server has no guard against private addresses, and Rivulet's applies this way; a debrid link is used from one address; and headers and torrents work with no second implementation.

## Descriptors

| Field | Meaning |
|---|---|
| `kind` | The API it speaks: `rivulet` (default, so stored engines keep working) or `stremio` |
| `roles` | What the operator lets it do: `source`, `transcode`, `remux`, `direct`. Default: what its kind supports |
| `peerAddress` | Its base URL as other engines reach it, for example `http://127.0.0.1:11470` on one host; default `address` |

Each kind has a fixed list of supported roles in code: `rivulet` has source, transcode and direct, and `stremio` has remux only for now. `PUT` refuses a role the kind lacks.

**Picking engines.** The request's `engine` stays what it is today: the source engine, and the one ranking uses. An optional `outputEngine` names the other. Without it, Multitap takes the source engine if it has the role, else the online engines with that role and a free slot, least loaded first, then by id. The session shows both ids, so a client can see and repeat the choice. Only engines with `source` are candidates for the default engine.

## Code shape

`ServerGoEngineModule` does everything in one `#prepare`. It splits in two:

- **Source:** plan, resolve, probe. This is the code of today, and stays Rivulet's. It returns the source engine, the stored `mediaURL` and the probe.
- **Output:** one of `transcode`, `live`, `direct` ([[process/direct-play-plan]]) or `remux`. Each creates its session, fetches a file, releases, and says whether it counts as load.

`EngineModule` stays the interface that sessions and the gateway see. `EngineHandle.engineId` is the output engine; the session already stores the handle's engine. Torrent stats and `/opensubHash` must go to the source engine, so it is stored too.

`engine_sessions` gains `output`, `source_engine_id` and the remux parameters (codecs, channels), so a session survives a restart of Multitap. `output` replaces the `live` flag and covers direct play, in one migration.

The registry builds a client by `kind`. Health becomes a method of the client, because the two kinds answer different paths.

## The Stremio adapter

- **Create.** `GET /hlsv2/{sid}/master.m3u8` with `mediaURL`, `videoCodecs`, `audioCodecs` and `maxAudioChannels`. Every later request repeats the query. The server drops a session idle for two to four minutes, and the query lets any request bring it back, so pauses need no keepalive.
- **Never a silent transcode.** The server decides to re-encode on its own, and answers as if nothing happened. Before creating, the adapter reads `GET /hlsv2/probe?samples=1` and applies the server's own rules; a source that fails them isn't a remux source there:
  - key samples must exist: MKV, WebM and MP4 with an index, and not MPEG-TS;
  - no gap between keyframes over 12 s;
  - no keyframe under 20 frames from its neighbour where joining it would make a segment longer than 12 s. This one refuses ordinary films: 2 of the 7 real MKV files tried.
- **ffmpeg version.** Its transcode path uses `-vsync`, which ffmpeg 9.1 no longer has. Copying works there; an unplanned transcode fails, which suits us.
- **Playlists.** Check every child against the known names, strip its query, and answer `502` if anything else is in it (as live does). Raise the last `EXTINF` so the total is the probed duration. Replace `BANDWIDTH` with the source's average from the probe.
- **HEVC.** Relabel `hev1` as `hvc1` in `video0/init.mp4`.
- **Release.** `GET /hlsv2/{sid}/destroy`. A destroyed id answers `500` until it ages out, so every remux session mints a new `sid` and never reuses a row's. Destroying an unknown id also answers `500`; both count as released.
- **Errors.** Everything is a `500`; the adapter reports it as `502`.
- **Health.** `GET /heartbeat`, then `GET /settings` for `serverVersion` and `transcodeConcurrency`. A version below 4.25.0 is refused for remux (the HEVC timing bug).

## Limits

- **Sessions.** `transcodeConcurrency` is 1 by default: a second session destroys the first, with no error for either. So the limit is hard, unlike `liveConcurrency` today. The slots are the lower of that setting and the engine's `liveConcurrency`. A slot stays taken while a session is in use and for four minutes after its last request or release. Multitap reads the setting and warns when it is lower than configured; the operator raises it.
- **Several instances** work, as separate engines with the role `remux`, and cost little: about 90 to 110 MB of memory each and no measurable CPU. They add ports, settings and processes to run, so one instance with a higher `transcodeConcurrency` is the default advice. More instances are for other hosts, or to keep one crash from ending every session.
- **Positions.** `transcodeTrackConcurrency` is also 1: one ffmpeg per track kind and session. Two viewers at different positions, or on different audio tracks, would keep restarting it. Remux suits one player per session; parties keep `transcode`. (A server session per viewer would lift this, at one ffmpeg each, without more instances.)

## Choosing

The rules are those of [[process/direct-play-plan]], with one more step for `auto` with `player`: direct, else remux, else transcode. Remux needs all of these:

- an engine with the role that is online, recent enough, has a free slot and accepts the source's keyframes;
-  a video codec, profile, height and HDR format the player takes;
- the source within `quality` and the player's `maxBitrate`, as remux can't lower either;
- `mode: 'play'`.

`auto` falls back to a transcode when remux can't be created, and then `liveMaxHeight` applies. An explicit `remux` fails instead. Without `player` it copies H.264 only, with AAC stereo. Direct and remux share one new failure reason, `delivery-unavailable`, so the response enum breaks once. Once `ready`, a session keeps its delivery; a client whose playback fails creates a `transcode` session at its position.

## Gateway

- A remux session's `mediaEntry` is `master.m3u8`, not `stream` as the API now says.
- For remux sessions only, allow `(video|audio|subtitle)N.m3u8`, `(video|audio)N/init.mp4`, `(video|audio)N/segmentN.m4s` and `subtitleN/segmentN.vtt`. `Content-Type` is set by kind of file.
- A request ends with its viewer: nothing else waits for the segment.
- Requests keep the session alive and count as remux load, not as load on the source engine.

## Security and operation

- Stremio's server has no authentication, listens on every interface and can fetch any URL. Only Multitap may reach its port, as for the source engine ([[architecture/engine-security-posture]]).
- **It prints every request URL,** so its console output holds source links and, with a protected source engine, the proxy password. The deployment guide must send that output nowhere.
- Run it with `CASTING_DISABLED=1` and `NO_HTTPS_SERVER=1`, a pinned version, and ideally on the source engine's host: then the video crosses the network once.
- It is closed source and downloaded from Stremio by the operator. Multitap doesn't ship it.
- A remux service of our own could replace it later ([[decision/stremio-server-for-remux]]). The keyframe rule above would be the strongest reason: replaying the samples' keyframes without it, every file could be cut into segments of at most 12 s.

## Build order

Each is one pull request, except the first.

1. **Finish the trial, no code in Multitap:** playback through Rivulet's `/proxy/stream` and a torrent, 4K HDR on a screen, audio switching and subtitles on an iPhone, two hours without a break. It can run beside steps 2 to 4, and must pass before step 5.
2. **Split source from output,** with no change in behaviour. Existing tests must pass untouched.
3. **`player` and the choice function,** logged but not acted on. Shared with direct play, whose step 1 it replaces.
4. **Engine kinds and roles:** descriptor fields, migration, client by kind, health, picking an output engine.
5. **Explicit `delivery: 'remux'`:** the adapter, the gateway and a fake Stremio server that copies its habits (eviction, destroyed ids, `500`s, URLs in playlists).
6. **`auto` chooses remux,** with the fallback.
7. **Deployment guide.** Then the client can ask for it.

Explicit direct play needs only step 2, so it can come at any point after that.

## Tests that matter most

No source URL or password in any response or log. Two sessions at a limit of one. A missing keyframe index. Release, then play the same source again. A pause longer than four minutes. A restart of Multitap and of each engine in mid-play. The output engine going offline before and during playback. Two remux engines, one full.

## Questions for the maintainer

1. Should clients be able to name `outputEngine`, or only see it? *Suggested: both, as `engine` works today.*
2. May Multitap raise `transcodeConcurrency` itself through `POST /settings`? *Suggested: no; it warns, and the operator owns the engine's settings.*
3. Should a party whose players can all decode the source ever use remux? *Suggested: not with this engine, because of the one-position limit.*

Related: [[concept/engine-descriptor]], [[architecture/engine-module]], [[architecture/media-gateway]], [[architecture/engine-session-lifecycle]], [[architecture/secrets-policy]].
