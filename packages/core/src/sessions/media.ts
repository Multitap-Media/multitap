/** A session's `media` (okf:architecture/playback-session): the probe of its source, for clients. */
import { MEDIA_HDR, type MediaVideo, type SessionMedia } from '@multitap/api';
import type { SourceFacts } from '../engines/module.ts';
import { bitDepthOf, containerOf } from './delivery.ts';

/** What clients may know of a source. Each field is named here, so nothing else of a probe gets out. */
export function mediaOf(source: SourceFacts): SessionMedia {
  const out: SessionMedia = {};
  const container = containerOf(source);
  if (container !== undefined) out.container = container;
  if (source.durationSec !== undefined) out.durationSec = source.durationSec;
  if (source.bitrate !== undefined && source.bitrate > 0) out.bitrate = source.bitrate;
  const { video } = source;
  if (video === undefined) return out;
  const shown: MediaVideo = {};
  if (video.codec !== '') shown.codec = video.codec;
  if (video.profile !== undefined) shown.profile = video.profile;
  if (video.width !== undefined) shown.width = video.width;
  if (video.height !== undefined) shown.height = video.height;
  if (video.frameRate !== undefined) shown.frameRate = video.frameRate;
  const bitDepth = bitDepthOf(source);
  if (bitDepth !== undefined) shown.bitDepth = bitDepth;
  const hdr = MEDIA_HDR.find((format) => format === video.hdr);
  if (hdr !== undefined) shown.hdr = hdr;
  if (video.dolbyVision !== undefined) {
    const { profile } = video.dolbyVision;
    shown.dolbyVision = profile === undefined ? {} : { profile };
  }
  if (video.bitrate !== undefined) shown.bitrate = video.bitrate;
  out.video = shown;
  return out;
}
