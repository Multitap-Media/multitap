---
type: Decision
title: "Remux uses Stremio's server unmodified, behind an adapter"
description: "Maintainer decision, 2027-01-01: the first remux engine is Stremio's server.js as published, reached through an adapter; no patch, no Rivulet fork and no remux service of our own for now; films it refuses to copy are transcoded."
tags: [engine, remux, stremio, adapter, decision]
generated: { by: "agent/claude-opus-5.6", at: "2027-01-01T00:30:00Z" }
status: stable
---

**Decision (maintainer, 2027-01-01).** The first engine for `delivery: 'remux'` is Stremio's streaming server as Stremio publishes it, with an adapter in Multitap ([[architecture/remux-engine]]).

**Why.** Rivulet Engine's maintainer doesn't want remux upstream ([[process/upstream-engine-asks]]), and carrying it on a fork means writing it and merging a fast-moving upstream. Stremio's server already does it, on nearly the API Multitap speaks, and embodies years of fixes. The trial showed it working from v4.25.0 ([[discovery/stremio-server-remux-trial]]).

**What follows.**

- **Not patched.** Its keyframe rule refuses to copy some films. The adapter predicts that, and an engine that transcodes plays them, so those films play as they do today.
- **Not shipped.** It is closed source, and no licence to change or redistribute it was found. The operator downloads it from Stremio.
- **Replaceable.** Engines declare what they can produce ([[decision/engines-do-not-chain]]), so another remux engine, or a safer wrapper around this one, can be added without changing sessions or the gateway.

**Not chosen.** A Rivulet fork (upkeep). A patched `server.js` (to be redone each release, and it can't be shared). A remux service of our own, in its own repository: the cleaner answer if Stremio's server becomes a problem. Answering the same `/hlsv2` requests would let it reuse the adapter. No prototype is planned.

**Look again if** many films turn out to be refused, a release breaks the adapter, or Stremio withdraws the download.

Related: [[concept/delivery-modes]], [[architecture/goals-and-non-goals]].
