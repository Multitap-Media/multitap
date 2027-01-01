---
type: Discovery
title: "Stremio's server remuxes to HLS correctly from v4.25.0 (trial, 2026-12-31)"
description: "A trial of Stremio's closed-source server.js as a remux engine: H.264 and open-GOP HEVC copied frame for frame on v4.25.0 (v4.22.5 has a timing bug), played in desktop Chromium and on an iPhone; what an adapter and the gateway must handle, and what wasn't tested."
tags: [engine, remux, hls, stremio, ios, discovery]
generated: { by: "agent/claude-opus-5.6", at: "2026-12-31T23:59:00Z" }
status: draft
---

Multitap needs a remux output that Rivulet Engine won't carry ([[process/upstream-engine-asks]]). Stremio's own streaming server copies video on the same `/hlsv2` API family, so it was tried as a second engine, for remux only. No decision has been made to use it.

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

**Not tested:** real films, 4K, HDR and Dolby Vision, MP4 and WebM sources, subtitles on an iPhone, switching audio, debrid links and torrents, slow or failing sources, several sessions at once, long playback, Linux.

Related: [[concept/delivery-modes]], [[architecture/goals-and-non-goals]], [[architecture/engine-endpoints-core-uses]].
