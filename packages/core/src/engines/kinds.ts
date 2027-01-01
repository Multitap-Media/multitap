/**
 * Engine kinds (okf:architecture/remux-engine): which API an engine speaks and
 * what Multitap can have it produce. One engine serves a session from source
 * to output (okf:decision/engines-do-not-chain).
 */
import type { Delivery, EngineKind } from '@multitap/api';

/**
 * The deliveries built for each kind. `direct` for a live source isn't listed:
 * the engine that transcodes passes it on. A kind with none can't be registered.
 */
export const KIND_DELIVERIES: Readonly<Record<EngineKind, readonly Delivery[]>> = {
  rivulet: ['transcode'],
  stremio: [],
};

/** Whether requests that name no engine may fall to this one: it must play any source. */
export function canBeDefault(engine: { deliveries: readonly Delivery[] }): boolean {
  return engine.deliveries.includes('transcode');
}
