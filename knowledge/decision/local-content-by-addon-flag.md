---
type: Decision
title: "Local content is an addon an admin marks, and it ranks first"
description: "Maintainer request, 2027-01-02: sources of the operator's own library rank above everything else. An admin marks the addon (`local`), because nothing in an addon's answer says so reliably, and a marked addon is never scored as a title mismatch."
tags: [addons, ranking, local-files, decision]
generated: { by: "agent/claude-opus-5.6", at: "2027-01-02T12:00:00Z" }
code_refs:
  - "packages/core/src/selection/rank.ts"
  - "packages/core/src/addons/collection.ts"
status: stable
---

**Decision (maintainer request, 2027-01-02).** A source from the operator's own library has the highest score. An admin marks the addon that serves it: `local: true` on `PATCH /v1/admin/addons/{id}`. Its candidates carry `local` and gain `local.matchBonus` ([[concept/source-ranking]] rule 2, [[concept/ranking-settings]]).

**Why a flag and not detection.** Checked against [Streemarr](https://codeberg.org/nicklog/streemarr) (Radarr and Sonarr files as an addon) and AIOStreams, which Streemarr's guide puts in front of it:

- Streemarr's only sign is the stream name `Local`. Its manifest says nothing a program could rely on, and other library addons use other names.
- AIOStreams rewrites names with its own formatter. It knows a `library` mark, but leaves it out of the streams unless asked to provide its stream data, and the mark is the user's own setting for an addon.
- Private addresses prove nothing: a library can have a public address (Streemarr's guide gives it one), and a LAN address can be a debrid proxy.

**What follows.**

- The flag is for the whole addon, so a library addon is installed in Multitap directly. Marking an aggregator would mark every source it returns.
- The bonus is above every other tier and bonus together, the last source and the binge group included: a film begun from a debrid link continues from the library once it is there.
- A marked addon is never a title mismatch. Streemarr's description holds only the quality (`EN; Bluray-1080p; x265`), which rule 7 would otherwise read as another title and sink. A stated other episode still counts, and takes the bonus away.
- The flag only ranks. It doesn't bind a source to an engine: that is `requiresEngine` ([[architecture/future-remote-engines]]).

Related: [[concept/source-ranking]], [[concept/ranking-settings]], [[concept/addon-aggregation]], [[architecture/core-persistence]], [[architecture/future-remote-engines]].
