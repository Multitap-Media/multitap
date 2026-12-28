---
type: Decision
title: "A source far shorter than its item is refused as a placeholder"
description: "Debrid addons answer a link they can't serve with a short status video (8 to 120 s) that probes and plays like a film. After the probe, a source shorter than 25% of the item's runtime (at most 5 min; 150 s for a link with no known runtime) fails as `too-short`, so auto-select tries the next one."
tags: [core, auto-select, debrid, decision]
generated: { by: "agent/claude-opus-5.6", at: "2026-12-28T22:24:25Z" }
code_refs:
  - "packages/core/src/selection/min-duration.ts"
  - "packages/core/src/engines/engine-module.ts"
status: stable
---

Source of truth for placeholder ("status") videos.

**The problem.** An addon that can't serve a debrid link (not cached yet, a
limit reached, a bad key) answers with a short video that says so, as a normal
`200`, because a Stremio player can only show a video. The engine probes it like
any file, so the session became `ready`, auto-select stopped there, and the
profile remembered it as its last source. Lengths measured in the addons'
repositories on 2026-12-28: Comet 8 s (all 54), MediaFusion 20 and 30 s,
StremThru 30 s, AIOStreams 120 s. One instance's library held five such plays
(8, 8, 8, 30 and 120 s) against runtimes of 44 min and more; its shortest real
play was 77% of the runtime.

**The rule** (`minDurationSec`), for `movie` and `series` items:

| Known | Shortest accepted |
|---|---|
| The item's runtime (the video's, else the meta's) | 25% of it, at most 300 s |
| No runtime, a `url` source | 150 s |
| No runtime, any other source | any length |

- The 300 s cap means a source of five minutes or more is never refused: a meta
  can give a whole mini-series' length for one episode.
- Without a runtime only links are checked: a torrent's file is never swapped
  for a status video.
- Channels, TV and live sources aren't checked.

**Where.** The source list already looks the runtime up for ranking, so it
stores the minimum with each raw stream; the session service passes it to the
engine module as `minDurationSec`, which compares it with the probe before it
creates an engine session. The failure is `too-short`, not retryable, and counts
as an auto-select attempt. A picked source fails with it too: there is no
fallback ([[decision/auto-select-and-fallback]]), and the client offers the list again.

**Rejected alternatives.** Comparing the file size or the redirect's host, as
AIOStreams does for other addons' links (16 MiB, same host): it needs a request
of core's own to the addon, while the engine's probe already has the duration.
Recognizing each addon's status videos: a list to maintain, and new addons slip
through.

**Known limit.** The engine caches a successful probe per URL for 10 minutes
([[architecture/engine-prepare-stream]]), so a link that starts to work within that time is
still refused until the entry expires.

Uncached links are also ranked down by their marker, so most placeholders are
never tried ([[concept/source-ranking]], rule 2).

Related: [[decision/auto-select-and-fallback]], [[concept/source-ranking]], [[architecture/engine-prepare-stream]], [[process/risk-register]].
