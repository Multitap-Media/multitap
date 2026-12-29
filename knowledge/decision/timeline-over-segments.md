---
type: Decision
title: "One timeline module instead of a segments module"
description: "Maintainer decision 2026-12-29: the planned skip-segments module becomes a timeline module, GET /v1/timeline/{type}/{id}, where skip segments are one kind beside scenes, appearances, trivia and music; the reasons and the options considered."
tags: [decision, timeline, segments, api]
generated: { by: "agent/claude-code", at: "2026-12-29T23:00:00Z" }
status: stable
---

**Decision (maintainer, 2026-12-29).** The optional module planned on 2026-10-04 for skip segments is planned as a timeline module instead: `GET /v1/timeline/{type}/{id}` serves anything tied to a moment of a video, and skip segments are its first kind. The design is in [[architecture/timeline-module]], still a draft.

## Why

- **More than one kind is likely.** The maintainer expects several things to use it. Skip times, trivia, who has appeared and music all have the same outline: a start, sometimes an end, a source, and a cut the times fit.
- **They need the same machinery:** providers that can vanish, one cache, timeouts, a status per provider.
- **Changing it now is free.** Nothing was built and `/v1/segments` was never served. Afterwards it would be a second route or a breaking change.

## What showed the shape

X-Ray data for one episode and one film, looked at outside this repository: people are added to a scene and never removed until the next one, one actor played two characters, nothing marked spoilers, and the times fit one release only. The shape follows those facts, not X-Ray's own format, which is mostly screen layout.

## Options considered

1. **One timeline route with kinds: chosen.** `?kinds=` keeps a client that only skips from waiting for the rest.
2. **`/v1/segments` now, and a route per kind later: declined.** Each would repeat the provider, cache and attribution rules.
3. **Fields on `/v1/meta`: declined.** It answers with one addon's meta for a whole show, while this data is per episode and comes from several sources.

Related: [[architecture/timeline-module]], [[process/risk-register]].
