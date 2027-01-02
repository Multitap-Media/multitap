---
type: Decision
title: "Viewers of a remux share one engine session, through a segment cache"
description: "Maintainer decision, 2027-01-02: a remux session has one session on Stremio's server for all its viewers, and Multitap keeps its last segments in memory (256 MiB per session by default), only in that engine's adapter."
tags: [engine, remux, stremio, cache, bandwidth, decision]
generated: { by: "agent/claude-opus-5.6", at: "2027-01-02T12:00:00Z" }
status: stable
---

**Decision (maintainer, 2027-01-02).** Everyone who watches a remux session shares one session on Stremio's server. The adapter keeps the last segments in memory ([[architecture/remux-engine]]).

**Why.** A server session per viewer, as built a day earlier, reads the source once per viewer: that bandwidth is the cost that matters, more than memory. One session asked directly fails, as the server keeps one segment per track, and players that are in step still ask for segments up to minutes apart: what each has buffered differs, and somebody joins or reloads ([[discovery/stremio-server-remux-trial]]).

**What follows.**

- One slot and one reading of the source per playback session, however many watch.
- Viewers far apart on one session are served by turns, slowly. That is accepted: the case is people who watch together.
- An end of the engine session is felt by all its viewers.

**Not chosen.**

- *No cache, but rules* (only forwards, at a limited pace, a new session for each jump): more to coordinate, in Multitap and in every client, and somebody who joins or reloads is locked out.
- *A cache for every engine.* Rivulet Engine keeps finished segments on disk and makes each once. It also leaves broken ones out of its cache on purpose, which one in front would keep.

Related: [[decision/stremio-server-for-remux]], [[decision/engines-do-not-chain]], [[architecture/media-gateway-proxy]].
