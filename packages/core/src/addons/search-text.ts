import type { ResourcePathInput } from '@multitap/addon-protocol';

/**
 * Characters that make some content providers find nothing, although the same
 * words without them do (okf:decision/search-retry-without-special-characters).
 * Add a character here to have it left out too; nothing else changes.
 */
export const SEARCH_RETRY_CHARACTERS: ReadonlySet<string> = new Set([':']);

/**
 * `text` with each of `characters` read as a space ("Blade Runner:2049" stays
 * two words), or `undefined` when it has none of them.
 */
function withoutCharacters(text: string, characters: ReadonlySet<string>): string | undefined {
  let plain = '';
  let changed = false;
  for (const c of text) {
    const left = characters.has(c);
    plain += left ? ' ' : c;
    changed ||= left;
  }
  return changed ? plain.replace(/\s+/g, ' ').trim() : undefined;
}

/**
 * The request to make when `path` finds nothing: the same one with the special
 * characters left out of its search text. `undefined` when there's none to
 * make:
 * - it isn't a catalog search. A stream, meta or subtitles request carries an
 *   id, where `:` is a separator (`tt1234567:1:2`), so ids are never touched;
 * - the text has no such character, or no letter or digit without them;
 * - it asks for a later page. An empty one is normally just the end of the
 *   results, and a page of the looser search would not continue them.
 */
export function plainSearchPath(
  path: ResourcePathInput,
  characters: ReadonlySet<string> = SEARCH_RETRY_CHARACTERS,
): ResourcePathInput | undefined {
  if (path.resource !== 'catalog') return undefined;
  let changed = false;
  const extra = [];
  for (const { name, value } of path.extra ?? []) {
    if (name === 'skip' && Number(value) > 0) return undefined;
    const plain = name === 'search' ? withoutCharacters(value, characters) : undefined;
    if (plain === undefined) {
      extra.push({ name, value });
      continue;
    }
    if (!/[\p{L}\p{N}]/u.test(plain)) return undefined;
    extra.push({ name, value: plain });
    changed = true;
  }
  return changed ? { ...path, extra } : undefined;
}
