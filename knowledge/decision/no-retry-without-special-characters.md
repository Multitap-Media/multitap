---
type: Decision
title: "An empty addon answer is not asked again without special characters"
description: "Maintainer decision 2026-12-28: Multitap does not repeat an empty addon answer with special characters such as `:` stripped. Stream and meta requests carry an id, so the text that fails is the addon's own query, and no addon checked needs it for catalog searches; the fix belongs in the addon."
tags: [core, addons, search, streams, decision]
generated: { by: "agent/claude-code", at: "2026-12-28T20:30:00Z" }
code_refs:
  - "packages/core/src/addons/client.ts"
  - "packages/addon-protocol/src/request.ts"
status: stable
---

**Decision (maintainer, 2026-12-28).** When an addon answers with no results, Multitap takes that as the answer. It does not ask again with special characters stripped from the text.

**The idea it settles.** Some content providers, such as Easynews, return nothing for a query with a `:`. Multitap would have asked again with a stripped query, so that addons didn't each have to handle it.

## Why

- **Multitap doesn't have the text that fails.** The only free text it sends is the `search` extra of a catalog request. A stream request carries an id (`/stream/series/tt1234567:1:2.json`); the addon looks the title up and builds the provider's query itself. Repeating the request gets the same answer, and the `:` in an id is a separator, so stripping it asks for something else.
- **No addon checked needs it for searches.** A retry of empty catalog searches would not have fired for any failure seen (below), so it would be code and documented `/v1` behaviour for a problem nobody has.
- **The addon is the right place.** It has the text, and every Stremio client gets the fix.

## Evidence (2026-12-28)

Reported by a read-only check of live addons; not reproduced by this repository's tests.

- **Easynews+ streams** (`sleeyax/stremio-easynews-addon`): a `:` is a confirmed cause. The addon looks the title up (IMDb suggestions, then Cinemeta) and sends it to Easynews unchanged. With a `:`, Easynews answers `200` with an empty body, the addon fails to parse it, and it returns `{"streams": []}`. All four titles with a `:` that were tried gave no streams, each with that error logged.
- **Easynews+ search:** its catalog echoes the text back as one item, so it is never empty. The real search runs on the meta request for that item, whose id carries the text. "Thor: Ragnarok" failed there, and gave 132 results with the `:` removed or read as a space.
- **Another addon with search catalogs** gave the same or nearly the same counts with and without each character tried.
- **Other characters, Easynews+ streams:** `?`, `/` and an accented letter also gave few or no streams, for other reasons: `?` probably at Easynews (a guess), `/` because the addon's `sanitizeTitle()` deletes it without leaving a space, the accent undetermined. `'`, `&`, `!`, `,`, `.` and a `-` inside a word worked.
- **Easynews++ is a different addon.** Its captures in this repository (2026-09-27, version 2.6.3) have `catalogs: []`, and 8 streams for "Avengers: Endgame". They say nothing about Easynews+.

## Options considered

1. **Fix the query in the addon: chosen.** Proposed to Easynews+ as [sleeyax/stremio-easynews-addon#85](https://github.com/sleeyax/stremio-easynews-addon/pull/85), open and not merged on 2026-12-28. With it applied on a live install, the titles with a `:` that had returned no streams returned the right releases (same check).
2. **Retry an empty catalog search once, with `:` read as a space: declined.** It was built and removed the same day; commit `1839ffe` has the code, its tests and its design notes, to restore if an addon turns up that answers such a search with an empty catalog.
3. **After an empty stream answer, search the addon's own catalog by title: declined.**
   - It only reaches addons with both streams and a search catalog.
   - It costs at least two more requests per empty addon and source list, one after the other, within the 10 s that addon's streams have.
   - A title is not an id: remakes, same-named shows and wrong episodes could be matched, and auto-select could play the wrong film.
   - It leaves Stremio's model, where an addon answers for an id.
4. **Repeat the stream request: declined.** The same request gets the same answer.

Related: [[concept/addon-aggregation]], [[architecture/core-subtitles-and-player-state]], [[concept/source-ranking]].
