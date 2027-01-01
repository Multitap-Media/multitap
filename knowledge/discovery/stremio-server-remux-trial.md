---
type: Discovery
title: "Stremio's server as a remux engine: works from v4.25.0, but refuses some films (trial)"
description: "A trial of Stremio's closed-source server.js as a remux engine: on v4.25.0 generated files are copied frame for frame and play on an iPhone, and six of eight real files are copied, but two 4K films are refused by a keyframe rule; also session limits, the cost of several instances, and what an adapter must handle."
tags: [engine, remux, hls, stremio, ios, discovery]
generated: { by: "agent/claude-opus-5.6", at: "2026-12-31T23:59:00Z" }
status: draft
---

Multitap needs a remux output that Rivulet Engine won't carry ([[process/upstream-engine-asks]]). Stremio's own streaming server copies video on the same `/hlsv2` API family, so it was tried as a second engine, for remux only. It works, with one serious limit: it refuses to copy some ordinary films (below). It was then chosen, unmodified ([[decision/stremio-server-for-remux]]).

**Setup.** `server.js` v4.22.5 and v4.25.0 from Stremio's download host, on Windows with Node 26 and ffmpeg 9.1, bound to loopback. Two generated 96 s, 720p MKV files: H.264 High with AC-3 5.1, and open-GOP HEVC Main 10 with E-AC-3 5.1; each with a second AAC track. Requests named `videoCodecs=h264,hevc`, `audioCodecs=aac` and `maxAudioChannels=2`. A small page server stood in for the gateway.

**Result on v4.25.0.**

- Every video frame decodes identically to the source, with no gaps, duplicates or backward decode times, both from the start and from a session first asked for segment 6.
- Segments are cut at source keyframes (about 8 s here), as fMP4. The first took under 0.2 s from a local source. 5.1 audio became stereo AAC, in its own playlist per track.
- Desktop Chromium and an iPhone (Safari 27.3), each with native HLS and with hls.js 1.7.5: every stream started, played at normal speed after each of three seeks, and ended without a fatal error. Seeks took 0.5 to 1.5 s. This is from the page's own measurements (position, size, errors); Safari's frame counts were not usable.
- **v4.22.5 has the open-GOP HEVC timing bug** (Stremio/stremio-bugs#2941): 12 holes of up to 209 ms in the same file. An adapter should require a version with the fix; only v4.25.0 was run.

**What an adapter and the gateway must handle.**

- File names are `video0.m3u8`, `audio0.m3u8`, `video0/init.mp4` and `video0/segment1.m4s`; the gateway allows none of them ([[architecture/media-gateway]]).
- Every playlist URI carries the whole query, `mediaURL` included, so playlists must be rewritten before a player sees them ([[architecture/secrets-policy]]). Stripping it worked; the query is added back for each request.
- Health is `GET /heartbeat` (there is no `/metrics`), and release is `GET /hlsv2/{id}/destroy` (`DELETE` answers `404`).
- HEVC is labelled `hev1`. The iPhone reported no support for it, yet played it as well as a copy relabelled `hvc1` in `init.mp4`. Relabelling is cheap and safer.
- The video playlist leaves out the last keyframe interval, so the shown duration was 4 to 8 s short. Playback still reached the end. Take the duration from the probe.
- `BANDWIDTH` was 164000 for a 4.8 Mbit/s file, and there is no `CODECS`.
- The probe reports `isHdr` and `isDoVi`, which Rivulet Engine's doesn't ([[process/direct-play-plan]]).
- It has no authentication and listens on every interface by default, so only Multitap may reach it, as with the other engine.

**Session behaviour** (v4.25.0, a second short run):

- `transcodeConcurrency` is 1 by default, and a second session destroys the first silently. `POST /settings` raised it, and three sessions then lived side by side.
- A destroyed id answers `500` ("MasterConverter is destroyed") when used again, and while one lingers `/hlsv2/status` fails as a whole. Destroying an unknown id is a `500`.
- From the code, not run: idle sessions go after two to four minutes, one ffmpeg runs per track kind and session, and video without a keyframe index is re-encoded rather than refused.
- `/hlsv2/probe?samples=1` listed 12 key samples for the MKV and none for an MPEG-TS file.
- An embedded SubRip track came out as a WebVTT rendition with the right times.
- The console output prints every request, `mediaURL` included.

**Real files** (v4.25.0, 2027-01-01; eight MKV and MP4 files and one MPEG-TS, 1080p to 4K, 2 to 37 Mbit/s, served from a local disk):

- Six were copied and served segments when asked, without being watched on a screen. Three of them were started in the middle and read at playing speed: first video in 0.6 to 2.8 s, 4K at 37 Mbit/s included.
- **Two 4K HEVC MKV files were not copied** (one Dolby Vision profile 8, one profile 5). The cause isn't Dolby Vision: the server gives up copying with "Video segment duration cannot be bounded" when a keyframe lies under 20 frames from its neighbour and joining the two would pass 12 s. It then transcodes without saying so. Replaying that rule on the keyframes of all eight predicts every outcome, and the segment count wherever it was compared.
- The transcode then failed, because ffmpeg 9.1 no longer has `-vsync`. MPEG-TS failed the same way, having no index.

**One instance or several** (four sessions asked for; the fourth was a refused file; 8 logical cores):

| | One instance | Four instances |
|---|---|---|
| Start-up | 0.25 s | 0.2 to 0.3 s each |
| Memory, idle | 93 MB | 370 MB |
| Memory, playing (servers + ffmpeg) | 403 + 199 MB | 725 + 200 MB |
| CPU time for about 23 s of starting and playing | 11.3 s | 11.8 s |

ffmpeg's share is per session either way.

**Not tested:** HDR on a screen, WebM sources, subtitles on an iPhone, switching audio, debrid links and torrents, slow or failing sources, long playback, Linux.

Related: [[concept/delivery-modes]], [[architecture/goals-and-non-goals]], [[architecture/engine-endpoints-core-uses]].
