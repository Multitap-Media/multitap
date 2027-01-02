---
type: Component
title: "Normalized addon types (packages/api): SourceCandidate and friends"
description: "The normalized types clients see instead of raw addon data: CatalogRef, MetaPreview, MetaDetail and SourceCandidate with its parsed fields, playable flags and unplayable reasons; raw Stream objects stay in core."
tags: [core, core-api, addons, types]
generated: { by: "agent/claude-sonnet-5.5", at: "2026-10-17T01:46:11Z" }
code_refs:
  - "packages/api/src/browse.ts"
  - "packages/api/src/selection.ts"
  - "packages/core/src/selection/candidates.ts"
  - "packages/core/src/addons/meta-view.ts"
status: stable
---

Source of truth , in `packages/api`.

```ts
CatalogRef     { addonId, type, id, name, extraSupported[] }
MetaPreview    { type, id, name, poster, year?, …, noMeta?: true }
MetaDetail     { …, videos?: Episode[], links, trailers }
SourceCandidate {
  key: string                // core-side lookup to the raw Stream
  addonName: string
  kind: 'torrent' | 'http' | 'youtube' | 'live' | 'external' | 'engine-local'
  title: string
  parsed: { height?, hdr?: 'hdr10'|'hdr10+'|'dv'|'hlg', dvProfile?, codec?, bitDepth?,
            audio?, sizeBytes?, seeders?, cached?: boolean }
  requiresEngine?: string    // engine affinity (local content, okf:architecture/future-remote-engines)
  local?: true               // from an addon marked `local` (okf:decision/local-content-by-addon-flag)
  score: number                        // okf:concept/source-ranking
  playable: boolean
  unplayableReason?: 'external' | 'dv5' | 'other-engine' | 'too-high' | 'unsupported'
  playableWhen?: 'live' | 'prepared'   // e.g. 4K on the reference engine
  // also: addonId, name (the stream's short label); parsed also carries
  // container, source (bluray/web/cam…), languages, durationSec
}
```

URLs in the meta views (and an addon's manifest `logo`) are filtered by scheme in core (`addons/meta-view.ts`), since a client may load or follow them: `poster`, `background`, `logo` and episode `thumbnail` must be http(s), and `links[].url` http(s) or `stremio:`. Anything else (`javascript:`, `data:`, …) is left out. A `stremio:` link that carries an `http:`/`https:` URL (a manifest URL can hold an addon's configuration) is dropped too, looking through up to eight layers of percent-encoding; one still encoded after that is dropped as well.

**`noMeta`** is on a catalog or search item when no enabled, configured addon serves meta for its type and id (the capability index decides; nobody is asked), so `GET /v1/meta` has no one to ask. Catalog addons list such items: a title card in front of a list, or an id of their own source. Like destructive items ([[decision/destructive-items-flagged]]) they stay listed, and the client decides. It is a field of its own and not an `ItemFlags` value, on its merits and not only for compatibility: flags are safety warnings, and auto-select passes over a source with any of them; sources share the enum, where `noMeta` could never apply; and it depends on which addons are enabled, not on the item. An addon that serves meta for its own cards (an error notice, say) is not caught.

Clients only ever see `SourceCandidate`s. Raw `Stream` objects stay in core. stremio-core's `StreamSource` also has archive (`Rar`, `Zip`, `Zip7`, `Tgz`, `Tar`), `Nzb` and `PlayerFrame` variants; they're parsed and listed with `unplayableReason: 'unsupported'` until the engine module handles them ([[architecture/engine-prepare-stream]], [[architecture/engine-module]]).

Related: [[concept/source-ranking]], [[architecture/last-source-per-item]], [[architecture/core-v1-api]].
