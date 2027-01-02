---
type: Discovery
title: "Stremio's server as a remux engine: works from v4.25.0, but refuses some films (trial)"
description: "A trial of Stremio's closed-source server.js as a remux engine: on v4.25.0 generated files are copied frame for frame and play on an iPhone, and six of eight real files are copied, but two 4K films are refused by a keyframe rule; also session limits, the cost of several instances, and what an adapter must handle."
tags: [engine, remux, hls, stremio, ios, discovery]
generated: { by: "agent/claude-opus-5.6", at: "2027-01-02T12:00:00Z" }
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

**Links** (v4.25.0, 2027-01-01; freely licensed films over HTTPS, and a local source made to misbehave):

- An HTTPS MP4 behind a redirect was copied, with correct timing at the start, middle and end. So was an MKV that needs a `Referer` and a private header, through the server's own proxy: `/proxy/d={origin}&h={Name:value}&h=…/{path}`, a third format beside Rivulet's. The proxy may reach loopback. From the code, it doesn't check TLS certificates.
- **Opening and seeking make several requests one after another:** 4 to 8 to open a file and 3 to 6 for each jump, none for the segment after it. With 0.9 s added to each, opening took 4 to 8 s and a jump 3 to 6 s. A jump in the redirected film took 5 to 10 s, and once 43 s.
- VP9 and AV1 were copied. VP8 was not (`500`); it has no place in fMP4.
- A source at 1.5 MB/s worked. One dropped connection was resumed without an error. A source that drops every connection early gives `500` for larger segments.
- An expired link (`403`) gives `500` in under 0.1 s on every segment. Once the link works again, so does the same session. A wrong or missing link already fails at the master playlist.
- All of these errors are a `500` with a JSON `code` and message, without the source URL in the ones seen.

**Torrents** (two freely licensed films, public trackers):

- `POST /{infoHash}/create` with `peerSearch.sources` and `guessFileIdx` answered in under 1 s with the files and the right guess. The MP4 was probed in 1.2 s and copied; jumps took 1 to 5 s. The other film is VP8 and can't be copied.
- An unknown info hash never answered within 60 s, so the adapter needs its own time limit.
- Destroying the session leaves the torrent loaded; `GET /{infoHash}/remove` unloads it.

**Two requests at once.** One session asked for two distant positions at the same time cancels one or both (`500`, "Segment is canceled"); two viewers reading on at different positions got almost nothing but errors. Taking turns works (0.1 to 0.2 s each), and so does a session per viewer, which the adapter used for a day ([[decision/remux-shared-cache]]). One player that seeks while a segment loads is fine, whether or not it drops the old request.

**How far apart players on one session may be** (v4.25.0, 2027-01-02; a 1080p and a 4K film of 4 and 12 Mbit/s, a source that waits 0.3 s per request and gives 10 MB/s per connection, scripted players, 45 s each). From the code: the server keeps only the last segment of each track (about 6 s of video, 4 s of audio), and a request for any other than that or the next one restarts ffmpeg there. What counts is the segment being asked for, so how far each player has buffered, not only where it plays.

| One session, asked directly (1080p) | Failed requests | Requests to the source | Read from it |
|---|---|---|---|
| Two players, same buffer or 3 s apart | 0 of 129 | 12 | 52 to 54 MB |
| 6 s apart | 21 of 83 | 151 | 173 MB |
| 30 s apart | 21 of 91 | 174 | 213 MB |
| Buffers of 100, 50 and 30 s at one position | 41 of 142, one player stood still for 10.7 s | 212 | 233 MB |
| A third joins at the playhead of two with 30 s | 11 of 81, and it had not started after 30 s | 69 | 106 MB |
| Three jump within 0.5 s, buffers of 30, 30 and 50 s | 19 of 140, two waited 28 s | 99 | 180 MB |

The 4K film gave the same picture. With a local source without delay there were few or no failures (0 to 5), but up to 246 requests to it.

**The same players through a small cache in front** (a stand-in for Multitap: one request at a time per track, the last 16 video and 23 audio segments kept, about 95 s, oldest dropped first) had no failure and no stall in any of the cases above that were run again with it:

| 1080p | One session with the cache | A session per viewer |
|---|---|---|
| Buffers of 100, 50 and 30 s | 12 requests, 95 MB | 36, 212 MB |
| A third joins | 12, 54 MB, started at once | 36, 144 MB, started in 2.4 s |
| Three jump | 24, 115 MB | 72, 297 MB |

It held up to 27 MB for the 1080p film and 171 MB for the 4K one. Dropping the *least recently used* segment instead loses what a slower player still needs: 66 requests and 167 MB in the first case. Two players 500 s apart still don't fit on one session: with the cache they failed at nothing, but stood still for 5 s each. No real player and no debrid link was used. Multitap does this since 2027-01-02, with the same results ([[architecture/remux-engine]]).

**Different tracks on one session** (the same day, two viewers on two audio tracks, then on two subtitle tracks): with `transcodeTrackConcurrency` at its default of 1, asking at the same time failed 12 of 24 audio requests, and taking turns took 2.6 s per segment and 120 requests to the source. At 4 none failed, in 0.3 s on average and with 8 requests. Subtitles never failed: 2.4 s at 1, 0.6 s at 4.

**Audio and subtitles** in desktop Chromium with hls.js: switching the audio track took effect, and the subtitles matched the picture.

**iPhone with real films** (Safari 27.3, 2027-01-01; five whole films and some clips):

- **With hls.js all of it worked:** an H.264 and an HEVC film, and a 4K HDR10 film whose picture and sync the owner judged right; on a 100 s clip of that film, WebVTT subtitles at the right time and switching audio.
- **Safari's own HLS player** played the four SDR films, up to 4K H.264 at 37 Mbit/s and 4K HEVC Main 10, with and without `CODECS`, `VIDEO-RANGE` and `RESOLUTION` in the master. It refused the HDR10 film in every form: "Media failed to decode" after the first segment, or, tagged `VIDEO-RANGE=PQ`, nothing after the master. That film is unusual (PQ marked full range), and the other two HDR films can't be copied, so whether it is HDR in general is open. It matters only to a client that doesn't use hls.js.
- **Sound that starts late is delayed twice.** In the clip the audio began 1.07 s after the video. The server put that delay both in the audio's `init.mp4` (an empty edit) and in its segment times, and after switching audio the owner heard it out of step. The five whole films have no such gap.

**iPhone through a complete Multitap** (Safari 27.3, 2027-01-01): Multitap from this branch with both engines on one Windows laptop (11th-generation i7, QSV), the nine real files behind a small addon, and a test page that sent the phone's `player` with `delivery: auto`. The films' letters are this trial's own.

| Film | `auto` chose | hls.js | Safari's own player |
|---|---|---|---|
| A, F (1080p H.264), B (1080p HEVC), K (4K HEVC) | remux | no stalls | no stalls |
| H (4K H.264, 37 Mbit/s) | remux | one 16 s stall | no stalls |
| J (4K HDR10, full range) | remux | no stalls, HDR shown | "Media failed to decode" |
| G (1080p H.264, MPEG-TS) | transcode | 4 stalls, 4 s | one of 0.1 s |
| C (4K, Dolby Vision 8.1) | transcode | 23 stalls, 44 s | 3 short ones, 16 s to start |
| D (4K, Dolby Vision 5) | transcode | 16 stalls, 30 s, wrong colours | 23 s to start, wrong colours |

- **Every copied film but J in Safari's own player** was rated good, and started in about 2 s. Jumps took 0.4 to 5 s, in H up to 14 s.
- **H's stall** followed two video segments (about 50 MB each) whose download broke on the phone. Multitap logged no error. The same jumps repeated from the PC at 70 Mbit/s broke nothing, so the cause is unknown.
- **J's colours are right in hls.js.** A screenshot of one frame was measured against that frame tone-mapped correctly, with its HDR ignored, and with its range misread. HDR ignored is ruled out. The shadows are a little darker than in the correct one, so a slightly misread range can't be excluded.
- **D's colours are Rivulet Engine's limit:** it detects Dolby Vision profile 5 and doesn't tone-map it.
- **The stalls in G, C and D are this laptop's transcoding speed,** with software decode. Hardware decode (rivulet-engine #117, merged 2026-12-31, after v0.38.2, opt-in) wasn't in the build.
- **Subtitles of C and D** were often not ready within hls.js's 10 s while the engine was transcoding.
- **A second phone** (Galaxy S22, in a browser) reported HEVC without HDR, and `auto` gave it a transcode of J. Nobody rated it.

**Two hours of playback** (v4.25.0, 2027-01-01): a script fetched video and audio at playing speed, 30 s ahead, from a local source, with a six-minute pause after an hour. Every segment arrived at the first try and in time, the slowest in 0.43 s. Segment times stayed within 2 ms (video) and 21 ms (audio) of the playlist. The pause needed no special handling: playback went on at once, with 12 more requests to the source (25 in all). The server's memory stayed between 89 and 140 MB, plus 50 to 70 MB for two ffmpeg processes. Nobody watched or listened to it, and the source was one film three times over.

**Linux** (v4.25.0, Ubuntu in WSL, ffmpeg 8.0, 2027-01-01): the nine real files gave the same results as on Windows, through Multitap's adapter.

**Not tested:** an ordinary HDR10 film (limited range) that can be copied, a real debrid link, Stremio's own Docker image (ffmpeg 4.4.1, Node 14), versions after 4.25.0, and a long run against a remote source.

Related: [[concept/delivery-modes]], [[architecture/goals-and-non-goals]], [[architecture/engine-endpoints-core-uses]].
