---
type: Process
title: "Plan for direct play in core: measure, serve byte ranges, choose by player, rank"
description: "The proposed build order for delivery direct on a file source: a go/no-go measurement, the engine module and gateway byte-range path, the player capabilities and the auto choice, then ranking; with the rules, the hazards of hours-long responses, tests and the open questions."
tags: [core, delivery, direct-play, plan, process]
generated: { by: "agent/claude-opus-5.6", at: "2026-12-31T12:00:00Z" }
status: draft
---

A proposal written on 2026-12-31 from the code at 0.2.5 and Rivulet Engine at `8b2cb84`. Step 1, and the `player` of step 3, are built ([[concept/delivery-modes]]); the rest isn't built or decided. The design is [[concept/delivery-modes]]; this lists what to build, in what order, and where the plan departs from that design. Direct play needs no engine change and no second engine.

**Order (owner, 2026-12-31):** remux probably gets more use first. The first client is mostly a browser app for now, and iPhones stay on it, since iOS has no practical sideloading. Its Android player (Media3) makes direct play useful, for fewer people at first. So remux is looked at first, and step 1's measurement should count what remux would give as well as direct play.

## What it gives, and its limit

The original file reaches the player with no transcode: no engine CPU or GPU load, full quality, and 4K without preparation. But a browser plays few release files as they are: most are MKV, often with AC-3, E-AC-3 or DTS audio. So browsers gain mainly on MP4 and WebM sources, and native players (mpv-based, TV apps) gain on nearly everything. The browser gain on MKV needs remux. Step 1 measures this before the rest is built.

**Measured on one real library** (2027-01-01, several thousand files, mostly TV, by container, video codec, bit depth and default audio track; keyframes not checked):

| Player | Direct | Remux | Transcode |
|---|---|---|---|
| Browser, H.264 only | 1% | 52% | 47% |
| Browser with HEVC | 2% | 92% | 6% |
| iPhone | 3% | 91% | 6% |

Remux is where browsers gain; direct play is for native players. Dolby Vision profile 5 is counted as a transcode. This is a private library, not what addons offer, so step 1's log is still worth having.

## What exists already

- The API has `delivery: 'direct'`, `mediaEntry: 'stream'` and the `/media/{token}/stream` path; `SessionService.create` answers `501`.
- Live sessions are a working precedent: `delivery: 'direct'`, an `engine_sessions` row and no engine HLS session, one `Range` passed on, no engine load, a release that only deletes the row ([[architecture/media-gateway]]).
- The engine serves byte ranges for torrents (`/{infoHash}/{fileIdx}`) and forwards `Range` on `/proxy/stream`, returning `Content-Range`, `Content-Length` and the upstream status.
- Its probe gives container, codecs, `profile`, size, channels, languages and default flags. It gives no codec level, bit depth or HDR format.

## Rules

**Sources.** A torrent file goes through `/{infoHash}/{fileIdx}`. A URL, with or without `proxyHeaders`, goes through `/proxy/stream`, so the source sees the same address for the probe and for playback, and its URL never reaches the player. Not direct: HLS and other playlists (live keeps its own path), and YouTube (`/yt` answers a redirect, which the transport doesn't follow).

**Choosing,** after the probe and before the `liveMaxHeight` check, which limits transcoding only:

1. `mode: 'full'` or `delivery: 'transcode'`: never direct.
2. `delivery: 'auto'` without `player`: exactly as today.
3. `delivery: 'auto'` with `player`: direct when every check below passes, otherwise transcode.
4. `delivery: 'direct'`: direct or failed, never a silent transcode. Without `player`, the client is trusted to play anything.

**Checks.** The container, video codec, profile, height and audio codec are in `player`; the source is within `quality` and the player's bitrate limit; and a one-byte range request answers `206` with a total size. That request proves that seeking works, and size over duration gives the average bitrate. Anything unknown that the player restricts (HDR, bit depth) fails the check.

**Tracks.** A browser can't reliably switch audio in a plain file, nor show its embedded subtitles. Unless `player.trackSelection` is true, direct needs the wanted audio track to be the file's default (or only) one, and the session lists no embedded subtitles. Addon subtitles work as they do now.

**A wrong guess.** Capability answers can be wrong, so the client handles a media error by creating a session with `delivery: 'transcode'` and starting at its position. The delivery is part of the session identity, so this never returns the failed one.

## The work, in build order

Each step is one pull request.

1. **Measure.** A pure `chooseDelivery(probe, source, player, quality)` with table-driven tests, and a debug-level log of what it would have chosen for a few fixed player profiles (Chrome, Safari, a native player). Codec and container only, never names or URLs. Run it on real use. *It sizes direct play and remux for each kind of player.* Built 2027-01-01; the run on real use is still to do.
2. **Serve it: explicit `delivery: 'direct'`.**
   - Engine module: a direct branch in `#prepare` beside `goLive`, storing a row marked direct (a new column and migration), with no master request and no warm-up. `fetchMedia(handle, 'stream', …, { range })` rebuilds the engine path from the stored source and adds the proxy password at request time. Release deletes only the row.
   - A plain `url` source passes the same private-host check as live before it goes to `/proxy/stream` ([[architecture/addon-private-host-guard]]).
   - Gateway: allow `stream` for direct sessions only, and no HLS name on them. Pass on one `Range`, and `206`, `416`, `Content-Range`, `Content-Length` and `Accept-Ranges`; expose the last to CORS. Answer `HEAD`. Cancel upstream when the viewer leaves.
   - The hazards below.
   - The fake engine: ranges on torrents and `/proxy/stream`, a source that ignores `Range`, and one that fails mid-body.
3. **Choose it: `player` and `auto`.** An optional `player` on `POST /v1/sessions`: `containers`, `video` (codec, profiles, `maxHeight`, `maxBitDepth`, `hdr`), `audio` (codec, `maxChannels`), `maxBitrate`, `trackSelection`. It is accepted since step 1 and only logged; once it changes the delivery it joins the session identity, only when given, so stored identities still match.
4. **Rank for it.** Auto-select passes over sources above `liveMaxHeight` and scores transcoding cost. With `player`, a likely direct source (from its parsed name) is playable at any height the player takes and has no tone-mapping penalty. Until this step, 4K direct play works for a picked source only.

Each step updates the README, `CHANGELOG.md`, `ROADMAP.md`, [[concept/delivery-modes]], [[architecture/media-gateway]], [[architecture/playback-session]] and, for steps 2 and 3, [[architecture/core-v1-api]].

## Hazards

HLS makes a new request every few seconds. A direct file may be one response lasting hours, and several things in core rely on the former:

- **Revocation and release.** Tokens are checked when a request starts, so a revoked viewer would keep an open stream. The gateway must track open direct streams by session and subject, and abort them on revocation, an epoch bump and release.
- **Retention.** `touch` runs once per request, so a session could be released as idle while it plays. Touch it periodically while bytes flow.
- **Shutdown.** Open streams must not hold the process; abort them in the shutdown path.
- **Content type.** The bytes and headers come from a third party. Set `Content-Type` from the probed container, never from upstream, so a source can't serve HTML from the media origin.
- **Admission.** Explicit `direct` skips it, and a ready direct session is no engine load. `auto` is admitted as today, because it may end as a transcode.
- **Bandwidth.** The source's full bitrate goes through the engine host, core and the uplink, per viewer. `maxBitrate` is the client's guard; the average hides peaks.

## API effects

`player` is additive. Failing an explicit `direct` needs a new `failureReason`, `delivery-unavailable`, shared with remux ([[architecture/remux-engine]]). That is a new response enum value, so step 2 is a minor release with an accepted breaking change. [[concept/delivery-modes]] says `422`, but creation answers before the probe runs, so the session has to fail instead.

## Tests and exit check

- Offline: the choice table; range, `416` and `HEAD`; a restart between requests; revoke, release and shutdown with a stream open; retention during a long stream; the refused private host; no source URL or password in any response or log.
- On a real engine: an MP4 by URL, by `proxyHeaders` and by torrent, seeking near the end of each, in Chrome and Safari; a 4K HEVC MKV in an mpv-based player; engine CPU idle throughout.

## Left to clients

Detecting capabilities, falling back on an error, and deciding when a shared or moved playback may be direct. A watch party keeps asking for `transcode`.

## Questions for the maintainer

1. Should a source with embedded subtitles still play directly in a browser, without them? *Suggested: yes; such files are mostly MKV, which browsers fail on anyway.*
2. Should the engine's probe report level, bit depth and colour transfer? *Suggested: yes, as a small upstream PR; core works without it by treating them as unknown.*

Related: [[process/build-plan]], [[architecture/engine-prepare-stream]], [[concept/media-tokens]], [[architecture/engine-retention]], [[architecture/engine-session-lifecycle]].
