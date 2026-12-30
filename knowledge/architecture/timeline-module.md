---
type: Architecture
title: "Timeline: optional module for timed data about a video (planned)"
description: "Planned optional core module for data tied to moments of a video (skip segments, scenes, appearances, trivia, music): GET /v1/timeline/{type}/{id}, the item kinds and their common fields, a reference cut per source, provider interface in packages/timeline, caching and isolation, candidate providers, timing and the client's part. Replaces the segments module."
tags: [core, timeline, segments, metadata, planned, architecture]
generated: { by: "agent/claude-code", at: "2026-12-29T23:00:00Z" }
status: draft
---

Source of truth for the planned timeline module. Planned, not built; names and
shapes are provisional. It replaces the segments module planned on 2026-10-04:
skip segments are now its first kind ([[decision/timeline-over-segments]]).

Much of what a client may show or act on is **something attached to a stretch
of the video**: an intro to skip, who has appeared, a fact, a song. Core serves
all of it through one route and one set of providers, so browsers never call a
third party and there is one User-Agent, one rate limit and one cache.
What to do with an item is a **client feature**: the player owns the playhead.

## The route

`GET /v1/timeline/{type}/{id}` ([[architecture/core-v1-api]]), additive, keyed by
item and episode the way `videoId` is, not by session, so a client can ask
before it creates one. `?kinds=segment,trivia` limits the answer and asks only
the providers that serve those kinds, so slow trivia never delays a skip button.

```ts
{
  videoId,
  sources: [{
    provider,
    status,                               // like the addon outcomes: a status and error code each
    reference?: { runtimeMs?, edition? }, // the cut this source's times fit
    attribution?, licence?, url?          // what a client must credit
  }],
  items: [{ kind, startMs, endMs?, source, /* the kind's own fields */ }]
}
```

| `kind` | Its own fields | Candidate sources |
|---|---|---|
| `segment` | `segment`: `intro`, `outro`, `recap`, `credits` or `preview` | IntroDB, AniSkip, chapter markers |
| `scene` | `title?` | media-xray-meta, imported files |
| `appearance` | `person` (name, external ids), `character?` | media-xray-meta, imported files |
| `trivia` | `text`, `category?`, `spoiler?`, its own source link | Factrack, imported files |
| `music` | `title`, `artist?` | imported files |

Rules the shape has to keep:

- **Integer milliseconds** from the start of the video.
- **`endMs` is optional.** Some sources say when a person appears and never when
  they leave. Core doesn't invent an end.
- **The reference belongs to the source, not to the timeline.** Two providers can
  have timed two cuts. A client compares `runtimeMs` with what it plays, and can
  shift or hide one source without touching the others.
- **Person and character are separate.** One actor can play two characters in one
  episode.
- **Unknown isn't no.** `spoiler` is `true`, `false` or absent; absent means the
  source doesn't say, and a client mustn't read it as safe.
- **An item names its source**, for credit and for a client's own choice of whom
  to trust.
- **Unknown kinds are ignored by clients**, so a new kind stays additive.
- **Provider data is untrusted input:** times finite and in order, text bounded,
  links and images http(s) only, as for addons
  ([[architecture/normalized-addon-types]]).

Episodes have two identities: core's `videoId` (show, season, episode) and, in
some sources, the episode's own IMDb id. A provider maps its ids to `videoId`;
the route takes only the latter.

## An optional module inside core's process

**Not an addon.** The Stremio addon protocol has no resource for timed data. The
proposals made to Stremio were closed, and the few clients that read skip times
from a stream's `behaviorHints` use different field names (looked at
2026-12-29). An addon would be a custom interface with core as its only consumer.

- A workspace package, `packages/timeline`: the provider interface, normalised
  types, cache policy and the provider adapters. A dependency-cruiser rule
  stops it importing core internals ([[architecture/overview]]), as with core and the client.
- Core mounts it behind configuration: `MULTITAP_TIMELINE_PROVIDERS` ([[architecture/configuration]]), empty and
  therefore off by default. When off, the route answers `404`, as an unmounted
  route would, and nothing else changes.
- A provider declares the kinds it serves. Items are merged from all of them; how
  two providers' items of one kind are ordered or deduplicated is still open.
- Caching: a long positive cache and a short negative one (TTL names in [[architecture/configuration]]).
  Requests are deduplicated per key.
- Isolation: per-provider timeout, circuit breaker and metrics, in the style of
  the addon client ([[concept/addon-aggregation]]). A failing or slow provider is
  reported in `sources`, never fatal, and never affects playback sessions, source
  lists or the rest of `/v1`; the route is off the playback path.

## Providers

They are third-party and may fail or be replaced within a year, so each has to be
optional, removable, isolated and swappable without touching core. What follows
was read on 2026-12-29 unless it says otherwise; nothing was called from core.

- **IntroDB** (`https://api.introdb.app`), first: `segment`. Anonymous
  `GET /segments?imdb_id=tt…&season=…&episode=…`, or `is_movie=true` for a film.
  It returns `intro`, `recap`, `outro` and `post_credits`, each null or with
  `start_ms`, `end_ms`, `confidence` and `submission_count`. Crowdsourced. Its
  terms allow use in players and forbid bulk crawling; the rate limits weren't
  found. `post_credits` is a scene, not credits: how to map it is open.
- **AniSkip**, later: `segment`. Needs a MyAnimeList id, obtainable from a mapping
  metadata addon such as AIOMetadata (core-gap-analysis §4).
- **Embedded chapter markers**, if the engine's probe exposes them (unverified).
- **[Factrack](https://github.com/cmgfender/factrack)**: `trivia`. Sourced notes
  keyed by IMDb id, as static JSON; CC BY-SA 4.0, so credit is required. The
  format is a v0.2 draft and its TV coverage wasn't confirmed.
- **[media-xray-meta](https://github.com/TheBinaryLoop/media-xray-meta)**:
  `scene`, `appearance`. CC0, two titles so far.
- **Imported files**, undecided: a provider that reads timelines an operator put
  in a directory. They stay on that instance; none are ever committed here.
- **An addon resource provider**, only if a convention for one ever appears.

## People

Who a person is (photo, biography, ids) is ordinary metadata, not timeline data;
an `appearance` only points at them. Today `/v1/meta` has cast at most as names,
in `links` with the category `Cast`, when the addon sends them. A cast list with
characters, photos and ids would be a separate, additive change with its own
source, and is worth having without this module. Not designed yet.

## Timing

Additive, planned as a 0.2.x feature ([[process/build-plan]]). Build `segment`
first; the other kinds only fix the shape now, and each waits for a provider
worth having.

## The client's part

A client fetches the timeline through core's typed client and decides what to do
with it: a skip is a seek, trivia is shown when the playhead reaches it. Core
knows nothing about who is watching together ([[architecture/boundary-rule]]).

Related: [[architecture/core-v1-api]], [[architecture/core-modules]], [[architecture/boundary-rule]], [[decision/timeline-over-segments]].
