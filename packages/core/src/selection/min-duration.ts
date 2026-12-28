/**
 * `selection/min-duration`: how long a source has to be to pass for its item
 * (okf:decision/placeholder-videos-rejected). A debrid addon answers a link it
 * can't serve with a short status video ("not cached yet", "limit reached"):
 * a healthy `200` the engine probes and plays like any film. Only the length
 * gives it away.
 */
import type { Stream } from '@multitap/addon-protocol';

/** A source shorter than this share of the item's runtime isn't the item. */
export const MIN_RUNTIME_SHARE = 0.25;
/**
 * No source this long is ever refused, whatever the runtime says: a meta can
 * give a whole mini-series' length for one episode, and the longest status
 * videos seen last two minutes.
 */
export const MAX_MIN_DURATION_SEC = 300;
/** Without a runtime, an addon's link has to be longer than the known status videos (8 to 120 s). */
export const UNKNOWN_RUNTIME_MIN_DURATION_SEC = 150;

/**
 * The shortest duration in seconds accepted for a source; undefined accepts
 * any. `runtimeSec` is known for ranked types only (films and episodes). With
 * no runtime only a `url` source is held to a minimum: a torrent's file is
 * what it is, and is never swapped for a status video.
 */
export function minDurationSec(source: {
  stream: Stream;
  runtimeSec?: number | undefined;
  ranked: boolean;
}): number | undefined {
  if (!source.ranked) return undefined;
  if (source.runtimeSec !== undefined && source.runtimeSec > 0) {
    return Math.min(source.runtimeSec * MIN_RUNTIME_SHARE, MAX_MIN_DURATION_SEC);
  }
  return source.stream.url === undefined ? undefined : UNKNOWN_RUNTIME_MIN_DURATION_SEC;
}
