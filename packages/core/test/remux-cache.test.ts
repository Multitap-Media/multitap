/** Who waits for, shares and keeps a remux session's segments (okf:architecture/remux-engine). */
import { describe, expect, it } from 'vitest';
import { bodyOf, RemuxCache, type RemuxSegment } from '../src/engines/remux-cache.ts';

/** An engine whose answers wait until the test gives them. */
function rig(maxBytes = 100) {
  const cache = new RemuxCache('copier', maxBytes);
  const asked: string[] = [];
  const stopped: string[] = [];
  const answers = new Map<string, PromiseWithResolvers<RemuxSegment>>();
  const get = (file: string, signal?: AbortSignal, lane = file.split('/')[0] ?? '') =>
    cache.get(
      file,
      lane,
      (stop) => {
        asked.push(file);
        stop.addEventListener('abort', () => {
          if (answers.get(file) === answer) stopped.push(file);
        });
        const answer = Promise.withResolvers<RemuxSegment>();
        answers.set(file, answer);
        return answer.promise;
      },
      signal,
    );
  const answer = async (file: string, size = 10, status = 200) => {
    const waiting = answers.get(file);
    answers.delete(file);
    waiting?.resolve({ status, bytes: new Uint8Array(size) });
    await settle();
  };
  return { cache, asked, stopped, answers, get, answer };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('the segments of a remux session', () => {
  it('asks once for a segment several want, and keeps it', async () => {
    const { asked, get, answer } = rig();
    const both = Promise.all([get('v/1'), get('v/1')]);
    await answer('v/1');
    expect((await both).map(({ status }) => status)).toEqual([200, 200]);
    expect((await get('v/1')).bytes.byteLength).toBe(10);
    expect(asked).toEqual(['v/1']);
  });

  it('asks for one segment of a lane at a time', async () => {
    const { asked, get, answer } = rig();
    const all = Promise.all([get('v/1'), get('v/2'), get('a/1'), get('v/3')]);
    expect(asked).toEqual(['v/1', 'a/1']);
    await answer('v/1');
    expect(asked).toEqual(['v/1', 'a/1', 'v/2']);
    await answer('v/2');
    await answer('v/3');
    await answer('a/1');
    await all;
  });

  it('drops the oldest over its limit, not the one unused for longest', async () => {
    const { cache, asked, get, answer } = rig(30);
    for (const file of ['v/1', 'v/2', 'v/3']) {
      const got = get(file);
      await answer(file);
      await got;
    }
    await get('v/1');
    const got = get('v/4');
    await answer('v/4');
    await got;
    expect(cache.bytes).toBe(30);
    await get('v/2');
    expect(asked).toHaveLength(4);
    void get('v/1').catch(() => undefined);
    expect(asked.at(-1)).toBe('v/1');
  });

  it('keeps nothing larger than its limit, but hands it to all who wait', async () => {
    const { cache, get, answer } = rig(0);
    const both = Promise.all([get('v/1'), get('v/1')]);
    await answer('v/1');
    expect((await both).map(({ bytes }) => bytes.byteLength)).toEqual([10, 10]);
    expect(cache.bytes).toBe(0);
  });

  it('goes on while somebody waits, and stops when nobody does', async () => {
    const { asked, stopped, get, answer } = rig();
    const [a, b] = [new AbortController(), new AbortController()];
    const first = get('v/1', a.signal);
    const second = get('v/1', b.signal);
    a.abort();
    await expect(first).rejects.toMatchObject({ code: 'aborted' });
    expect(stopped).toEqual([]);
    b.abort();
    await expect(second).rejects.toMatchObject({ code: 'aborted' });
    expect(stopped).toEqual(['v/1']);
    // Asked again: by a new request, not the one that was stopped.
    const again = get('v/1');
    expect(asked).toEqual(['v/1', 'v/1']);
    await answer('v/1');
    expect((await again).status).toBe(200);
  });

  it('a jump needn’t wait for the segment it leaves, nor for those in line', async () => {
    const { asked, get, answer } = rig();
    const old = new AbortController();
    const left = Promise.allSettled([get('v/1', old.signal), get('v/2', old.signal)]);
    const jumped = get('v/90');
    old.abort();
    await left;
    expect(asked).toEqual(['v/1', 'v/90']);
    await answer('v/90');
    expect((await jumped).status).toBe(200);
  });

  it('keeps no failure, and goes on with the next', async () => {
    const { asked, get, answer, answers } = rig();
    const failed = get('v/1');
    const thrown = get('v/2');
    const fine = get('v/3');
    await answer('v/1', 0, 502);
    expect((await failed).status).toBe(502);
    answers.get('v/2')?.reject(new Error('engine gone'));
    await expect(thrown).rejects.toThrow('engine gone');
    await answer('v/3');
    expect((await fine).status).toBe(200);
    void get('v/1').catch(() => undefined);
    expect(asked).toEqual(['v/1', 'v/2', 'v/3', 'v/1']);
  });

  it('once closed, answers who waits and forgets what it had', async () => {
    const { cache, stopped, get, answer } = rig();
    const kept = get('v/1');
    await answer('v/1');
    await kept;
    const waits = Promise.allSettled([get('v/2'), get('v/3')]);
    cache.close();
    expect((await waits).map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    await answer('v/2');
    expect([cache.bytes, stopped]).toEqual([0, ['v/2']]);
  });

  it('hands a body on in parts, whole', async () => {
    const bytes = Uint8Array.from({ length: 150_000 }, (_, i) => i % 251);
    const parts: Uint8Array[] = [];
    for await (const part of bodyOf(bytes)) parts.push(part);
    expect(parts.map((part) => part.byteLength)).toEqual([65_536, 65_536, 18_928]);
    expect(Buffer.concat(parts).equals(bytes)).toBe(true);
    expect(await new Response(bodyOf(new Uint8Array())).text()).toBe('');
  });
});
