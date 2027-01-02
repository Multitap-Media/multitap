/** What both kinds of engine have in common about a source's tracks. */
import type { ImageSubtitle, SessionTracks } from '@multitap/api';

/** Subtitles that are pictures, not text, by ffmpeg's name. No engine offers them. */
export const IMAGE_SUBTITLES: ReadonlySet<string> = new Set([
  'dvb_subtitle',
  'dvd_subtitle',
  'hdmv_pgs_subtitle',
  'xsub',
]);

const MAX_TITLE_LENGTH = 200;

/** A track's title from the file, on one line; undefined when nothing is left of it. */
export function trackTitle(raw: string | undefined): string | undefined {
  const title = (raw ?? '')
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\s\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE_LENGTH);
  return title === '' ? undefined : title;
}

interface ProbedTrack {
  track: string;
  codec: string;
  lang?: string;
  title?: string;
}

/** The source's image subtitles, as a part of its {@link SessionTracks}; empty without any. */
export function imageSubtitlesOf(
  streams: readonly ProbedTrack[],
): Pick<SessionTracks, 'imageSubtitles'> {
  const imageSubtitles = streams
    .filter((s) => s.track === 'subtitle' && IMAGE_SUBTITLES.has(s.codec.toLowerCase()))
    .map((s): ImageSubtitle => {
      const out: ImageSubtitle = { codec: s.codec };
      if (s.lang !== undefined && s.lang !== '') out.lang = s.lang;
      const title = trackTitle(s.title);
      if (title !== undefined) out.title = title;
      return out;
    });
  return imageSubtitles.length === 0 ? {} : { imageSubtitles };
}
