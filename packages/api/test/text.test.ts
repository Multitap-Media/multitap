import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { codePoints, text } from '../src/text.ts';

describe('text()', () => {
  it('counts characters, not UTF-16 code units, as JSON Schema does', () => {
    const name = text({ min: 1, max: 4 });
    expect(name.safeParse('\u{1f600}'.repeat(4)).success).toBe(true);
    expect(name.safeParse('\u{1f600}'.repeat(5)).success).toBe(false);
    expect(name.safeParse('abcd').success).toBe(true);
    expect(name.safeParse('abcde').success).toBe(false);
    expect(name.safeParse('').success).toBe(false);
  });

  it('counts a minimum above 1 in characters too', () => {
    const value = text({ min: 3, max: 10 });
    // Three code units, two characters.
    expect(value.safeParse('\u{1f600}@').success).toBe(false);
    expect(value.safeParse('\u{1f600}@b').success).toBe(true);
  });

  it('trims first when asked, and checks the trimmed value', () => {
    const label = text({ min: 1, max: 3, trim: true });
    expect(label.parse('  abc  ')).toBe('abc');
    expect(label.safeParse('   ').success).toBe(false);
    expect(label.safeParse(' abcd ').success).toBe(false);
  });

  it('documents the same limits', () => {
    const schema = z.object({
      a: text({ min: 1, max: 4 }).meta({ example: 'ab' }),
      b: text({ min: 3, max: 10 }).optional(),
      c: text({ max: 2 }).nullable(),
    });
    const json = z.toJSONSchema(schema) as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(json.properties.a).toMatchObject({ type: 'string', minLength: 1, maxLength: 4 });
    expect(json.properties.b).toMatchObject({ minLength: 3, maxLength: 10 });
    expect(JSON.stringify(json.properties.c)).toContain('"maxLength":2');
  });

  it('codePoints counts a surrogate pair once', () => {
    expect(codePoints('a\u{1f600}b')).toBe(3);
    expect('a\u{1f600}b'.length).toBe(4);
  });
});
