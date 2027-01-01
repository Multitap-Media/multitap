---
type: Decision
title: "One engine per session: Multitap never chains engines"
description: "Maintainer decision, 2027-01-01: a session's engine resolves the source and produces the output itself; Multitap only chooses the engine. Combining engines, or wrapping one to make it safe, is the job of whoever provides the engine."
tags: [engine, boundaries, security, decision]
generated: { by: "agent/claude-opus-5.6", at: "2027-01-01T01:00:00Z" }
status: stable
---

**Decision (maintainer, 2027-01-01).** One engine serves a session from source to output. Multitap chooses which, and never has one engine read from another.

**Why.** Chaining is a property of how engines are deployed, so it belongs to whoever provides them. Trust works the same way: registering an engine means trusting it with sources. An operator who doesn't trust an engine shouldn't add it, or should add a project that wraps it safely and speaks the same API.

**What follows.**

- An engine says which deliveries it can produce. Multitap doesn't add what an engine lacks, or guard one engine with another.
- Trying another engine when the first can't serve a source is still allowed: that is choosing, as auto-select does with sources. The second engine starts from the source again.
- Multitap's own rules stay as they are: no source URL reaches a player, and a stream that points at the engine itself is refused ([[architecture/engine-security-posture]]).
- Documentation says what a stock engine doesn't protect against; the operator decides.

**Replaces** two drafts of [[architecture/remux-engine]] from the same day, in which a remux engine read its sources through Rivulet Engine.

Related: [[decision/stremio-server-for-remux]], [[architecture/goals-and-non-goals]].
