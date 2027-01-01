---
type: Decision
title: "Engines never chain, and a session may use more than one"
description: "Maintainer decision, 2027-01-01, revised the same day: no engine reads from another inside Multitap, and wrapping one to make it safe is its provider's job; but one engine per session is no longer a rule, so later a session may have renditions from several. Today each still uses one."
tags: [engine, boundaries, security, decision]
generated: { by: "agent/claude-opus-5.6", at: "2027-01-01T18:40:00Z" }
status: stable
---

**Decision (maintainer, 2027-01-01).** Multitap never has one engine read from another. An engine gets the source, resolves it and produces its output itself.

**Revised (maintainer, 2027-01-01, later that day).** The first version also said that one engine serves a session from source to output. That part no longer holds as the project matures: a session may use more than one engine. The case in view is a quality ladder whose top rung is the copied original from one engine and whose lower rungs are another's transcodes. Each would read the source for itself, so nothing is chained.

**Why no chaining.** It is a property of how engines are deployed, so it belongs to whoever provides them. Trust works the same way: registering an engine means trusting it with sources. An operator who doesn't trust an engine shouldn't add it, or should add a project that wraps it safely and speaks the same API.

**What follows.**

- An engine says which deliveries it can produce. Multitap doesn't add what an engine lacks, or guard one engine with another.
- Trying another engine when the first can't serve a source is choosing, as auto-select does with sources. The second engine starts from the source again.
- Multitap's own rules stay as they are: no source URL reaches a player, and a stream that points at the engine itself is refused ([[architecture/engine-security-posture]]).
- Documentation says what a stock engine doesn't protect against; the operator decides.

**Not built.** A session still has one engine (`engineId`, one engine session id in its record) and one `delivery`. Several engines need a master playlist that Multitap writes over both, with codecs and bitrates so that a player skips what it can't play; names in the gateway for each engine's files; segments that start at different times (a copy is cut at the film's keyframes, a transcode every 4 s); and release, load and failure per engine. It belongs with the ladder ([[architecture/abr-ladder-core-api]]).

**Replaces** two drafts of [[architecture/remux-engine]] from the same day, in which a remux engine read its sources through Rivulet Engine.

Related: [[decision/stremio-server-for-remux]], [[architecture/goals-and-non-goals]], [[decision/abr-ladder]].
