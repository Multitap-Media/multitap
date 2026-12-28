---
type: Decision
title: "An empty catalog search is asked once more without special characters; stream requests are not"
description: "Draft, 2026-12-28, for the maintainer to confirm or drop: a catalog search that comes back empty is repeated once with `:` read as a space, within one timeout. No addon checked so far benefits: Easynews+ fails on a `:` in the query it builds itself for streams and meta, which Multitap can't change, so the fix belongs in the addon."
tags: [core, addons, search, streams, decision]
generated: { by: "agent/claude-code", at: "2026-12-28T19:30:00Z" }
code_refs:
  - "packages/core/src/addons/search-text.ts"
  - "packages/core/src/addons/client.ts"
  - "packages/core/test/addon-search-retry.test.ts"
status: draft
---

**The idea (maintainer, 2026-12).** Some content providers (Easynews was the example) return nothing for a query with a `:`. Multitap, rather than each addon, should ask again with a stripped query when an addon returns no results. `:` is the only character known so far.

**The verdict.** Asking again can only change text Multitap sends, which is only the `search` extra of a catalog request. It can't work for stream requests: they carry an id (`/stream/series/tt1234567:1:2.json`), the addon looks the title up and builds the provider's query itself, and Multitap never sees that text. The `:` in an id is a separator, so stripping it asks for something else.

**Not settled: whether to keep the search retry.** It works as described below, but it would not have fired for any failure seen on live addons (next section). The recommendation is to leave it out until an addon is found that answers such a search with an empty catalog.

## Evidence from live addons (2026-12-28)

Reported by a read-only check of live addons; not reproduced by this repository's tests.

- **Easynews+ streams** (`sleeyax/stremio-easynews-addon`): a `:` is a confirmed cause. The addon gets the id, looks the title up (IMDb suggestions, then Cinemeta) and sends it to Easynews unchanged. With a `:`, Easynews answers `200` with an empty body, the addon fails to parse it, and it returns `{"streams": []}`. All four titles with a `:` that were tried gave no streams, each with that error logged.
- **Easynews+ search:** its catalog echoes the text back as one item, so it is never empty and the retry never fires. The real search runs on the meta request for that item, whose id carries the text. "Thor: Ragnarok" failed there, and gave 132 results with the `:` removed or read as a space.
- **Another addon with search catalogs** gave the same or nearly the same counts with and without each character tried: nothing to retry.
- **Other characters, Easynews+ streams:** `?`, `/` and an accented letter also gave few or no streams, for other reasons: `?` probably at Easynews (a guess), `/` because the addon's `sanitizeTitle()` deletes it without leaving a space, the accent undetermined. `'`, `&`, `!`, `,`, `.` and a `-` inside a word worked. None of this is a reason to add to `SEARCH_RETRY_CHARACTERS`, which only affects catalog searches.
- **Easynews++ is a different addon.** Its captures in this repository (2026-09-27, version 2.6.3) have `catalogs: []`, so the retry can't reach it either, and 8 streams for "Avengers: Endgame". They say nothing about Easynews+.

## Built: the search retry

`AddonClients.request` makes at most one more request, for `plainSearchPath(path)`, when a search is answered successfully with no items at all.

- **What is left out.** `SEARCH_RETRY_CHARACTERS` in `addons/search-text.ts` (only `:` today; adding a character is a one-entry change). Each is read as a space, so `Blade Runner:2049` stays two words. It's a constant, not a setting: it describes how addons and providers behave, not a preference ([[architecture/configuration]]).
- **When it isn't asked again.** On any error, a wrong kind of answer, or items that all failed validation; when the text has no such character, or no letter or digit without it; when the caller has gone; when the addon was removed, disabled or changed meanwhile.
- **Only the first page** (`skip` absent or 0). An empty later page is normally the end of the results, and page two of the looser search would not continue page one of the exact one. The cost: a search answered by the retry has only its first page.
- **Load.** Nothing changes for a search with results or without a `:`. A legitimately empty one with a `:` costs one more request per catalog, under the same limit of 4 catalogs of an addon at a time.
- **Time.** Both requests share one catalog timeout (5 s) as far as the caller can tell. A retry still running then goes on (briefly outside that limit of 4), with its own full timeout, and the empty answer is returned; the late answer can be cached for the next search. Cutting it short instead would report a healthy addon as timed out.
- **Circuit breaker.** The retry is a request like any other: refused by an open circuit, and its failure counts. The first answer was a success, which resets the count, so retries alone don't open a circuit unless the addon answers `429` or `503` with `Retry-After`, or the empty answers come from the cache.
- **Cache.** Each answer is stored under the text that was really asked, with its own hints. Nothing is stored under the other text's key, so a looser answer never outlives, or passes for, the exact one, and `a: b` and `a b` share the second request.
- **In flight.** Identical searches share both requests. A caller with its own abort signal shares neither, as before, and its signal covers the retry.
- **Result.** A retry that fails or finds nothing leaves the empty `ok` answer. `/v1` reports one outcome for the catalog, and `query` as given; the log says that a retry was made and whether it found anything, never the text.
- **False matches.** The words are the same and the exact search found nothing, so the risk is small: an addon that gives `:` a meaning (a `field:value` syntax) may answer more loosely.

## Not built: the stream case (proposal)

1. **Fix the query in the addon (recommended).** It's the only place that has the text, and every Stremio client gets the fix. Easynews+ already has `sanitizeTitle()`, which turns `.`, `-`, `_` and `:` into spaces, but uses it only to filter results, not on the query it sends. The same fix would cover its search, which fails on the meta request.
2. **Search the addon's own catalog by title.** After an empty stream answer, take the item's name from the meta lookup core already makes, search the addon's search catalog with it stripped, match the results, and ask for the streams of the match.
   - *Reach:* only addons that have both streams and a search catalog. Easynews+ has both, but its catalog only echoes the text, so the matching would have to be done on the unfiltered results of the meta request that follows.
   - *Cost:* at least two more requests per empty addon and source list (the search, then a stream or meta request per match), one after the other. The addon's `streams.partial` part waits for them, so they would have to fit in its 10 s.
   - *False matches:* a title is not an id. Remakes, same-named shows and wrong episodes would need an exact name and year match, and for series the season and episode. Auto-select could otherwise play the wrong film, so such sources would have to be marked, and left out of auto-select.
   - *Fit:* it breaks no boundary ([[architecture/boundary-rule]]), but it leaves Stremio's model, where an addon answers for an id. If built, it should be off by default and switched on per addon.
3. **Repeat the stream request.** Declined: the same request gets the same answer.

Related: [[concept/addon-aggregation]], [[architecture/core-subtitles-and-player-state]], [[concept/source-ranking]].
