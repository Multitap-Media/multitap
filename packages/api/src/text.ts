/**
 * Strings with length limits that mean the same in validation and in the
 * OpenAPI document. zod's `.min()` and `.max()` count UTF-16 code units
 * (`string.length`), while JSON Schema's `minLength` and `maxLength` count
 * characters (code points), so a string of emoji could fit the document and
 * still be refused. `text()` counts characters.
 */
import { z } from 'zod';

/** The number of characters (code points) in `value`; a lone surrogate counts as one. */
export function codePoints(value: string): number {
  return Array.from(value).length;
}

/**
 * A string of at least `min` and at most `max` characters, documented as such.
 * With `trim`, the value is trimmed first and the limits apply to the result.
 */
export function text(limits: { min?: number; max?: number; trim?: boolean }) {
  const { min, max, trim = false } = limits;
  let schema = trim ? z.string().trim() : z.string();
  // Up to 1, code units and characters agree (any non-empty string has both).
  if (min !== undefined && min <= 1) schema = schema.min(min);
  if (min !== undefined && min > 1) {
    schema = schema.refine((value) => codePoints(value) >= min, {
      message: `Too short: expected at least ${String(min)} characters`,
    });
  }
  if (max !== undefined) {
    schema = schema.refine((value) => codePoints(value) <= max, {
      message: `Too long: expected at most ${String(max)} characters`,
    });
  }
  return schema.meta({
    ...(min !== undefined && min > 1 ? { minLength: min } : {}),
    ...(max !== undefined ? { maxLength: max } : {}),
  });
}
