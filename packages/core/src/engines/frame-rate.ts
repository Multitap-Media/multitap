/**
 * A source's frame rate from what an engine says of it. A player may switch
 * its screen by it, so a rate that isn't sure is left out.
 */
import type { KeyframeIndex } from './remux.ts';

/** The rates films and television come in. */
const USUAL = [
  24_000 / 1001,
  24,
  25,
  30_000 / 1001,
  30,
  48_000 / 1001,
  48,
  50,
  60_000 / 1001,
  60,
  100,
  120_000 / 1001,
  120,
] as const;

/** Above this it is the time base of a file without a fixed rate (ffprobe then says 1000 or 90000). */
const MOST = 300;

const rounded = (rate: number) => Math.round(rate * 1000) / 1000;

/** A rate an engine reports as such. */
export function reportedFrameRate(fps: number | undefined): number | undefined {
  return fps !== undefined && fps >= 1 && fps <= MOST ? rounded(fps) : undefined;
}

/**
 * The rate of a source with this index. Matroska keeps times in whole
 * milliseconds, where a frame of 23.976 and of 24 per second both last 42. The
 * keyframes settle it: they lie whole numbers of frames apart, and over a film
 * only the true rate fits. Undefined when no rate fits or several do: a
 * variable rate, or too few keyframes.
 */
export function frameRateOf({ timescale, frame, keyframes }: KeyframeIndex): number | undefined {
  // Not from the first, which can lie a few milliseconds off all the others.
  const from = keyframes[keyframes.length >> 1];
  if (!(timescale > 0) || !(frame > 0) || from === undefined) return undefined;
  const strays = Math.max(1, keyframes.length * 0.02);
  // Times are rounded to the time base, or were to a millisecond in an earlier container.
  const slack = Math.max(1, timescale / 1000) * 1.01;
  const fits = USUAL.filter((rate) => {
    const length = timescale / rate;
    const near = Math.abs(length - frame);
    if (near >= 1 || near > length / 10) return false;
    const off = keyframes.filter((at) => {
      const frames = (at - from) / length;
      return Math.abs(frames - Math.round(frames)) * length > slack;
    });
    return off.length <= strays;
  });
  return fits.length === 1 && fits[0] !== undefined ? rounded(fits[0]) : undefined;
}
