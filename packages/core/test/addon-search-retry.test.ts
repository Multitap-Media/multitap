// The search retry (okf:decision/search-retry-without-special-characters): a
// catalog search that finds nothing is asked once more without the characters
// some providers choke on, and nothing else ever is.
import {
  AddonAbortedError,
  AddonHttpStatusError,
  AddonTimeoutError,
  parseResourceResponse,
  type ExtraValue,
  type ParsedResourceResponse,
  type ResourcePathInput,
} from '@multitap/addon-protocol';
import { SearchResultSchema } from '@multitap/api';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AddonClients,
  type AddonCallResult,
  type AddonClientsDeps,
  type ResourceFetcher,
} from '../src/addons/client.ts';
import { plainSearchPath } from '../src/addons/search-text.ts';
import { startFakeAddon, type FakeAddon } from './fakes/addon.ts';
import { bearer, manualClock, memoryLogger, testApp } from './helpers.ts';

const HOST = 'addon.example.com';
const addon = { id: 'a1', manifestUrl: `https://${HOST}/manifest.json`, host: HOST };

const search = (value: string, more: ExtraValue[] = []): ResourcePathInput => ({
  resource: 'catalog',
  type: 'movie',
  id: 'find',
  extra: [{ name: 'search', value }, ...more],
});
const searched = (path: ResourcePathInput | undefined) =>
  path?.extra?.find((e) => e.name === 'search')?.value;

function parsed(body: unknown): ParsedResourceResponse {
  const result = parseResourceResponse(body);
  if (!result.success) throw new Error(result.message);
  return result.data;
}
const NOTHING = { metas: [] };
const found = (name: string, more: object = {}) => ({
  metas: [{ id: 'tt1', type: 'movie', name }],
  ...more,
});
const names = (result: AddonCallResult) =>
  result.status === 'ok' && result.data.response.type === 'metas'
    ? result.data.response.metas.map((m) => m.name)
    : result.status;

/** Clients over an addon that answers by search text; `asked` lists the texts it got. */
function rig(
  answer: (text: string, options: Parameters<ResourceFetcher>[2]) => unknown,
  deps: Partial<AddonClientsDeps> = {},
) {
  const asked: string[] = [];
  const log = memoryLogger();
  const clients = new AddonClients({
    logger: log.logger,
    clock: manualClock(),
    timeoutsMs: { catalog: 1000, meta: 1000, streams: 1000, subtitles: 1000 },
    cacheEntries: 100,
    breaker: { failureThreshold: 5, resetMs: 60_000 },
    fetchResource: async (_url, path, options) => {
      const text = searched(path) ?? path.id;
      asked.push(text);
      return parsed(await answer(text, options));
    },
    ...deps,
  });
  return { clients, asked, log };
}

describe('plainSearchPath', () => {
  it.each([
    ['Dune: Part Two', 'Dune Part Two'],
    ['Blade Runner:2049', 'Blade Runner 2049'],
    [': Mission :: Impossible:', 'Mission Impossible'],
    ['千と千尋: 神隠し', '千と千尋 神隠し'],
  ])('reads %j as %j', (text, plain) => {
    expect(searched(plainSearchPath(search(text)))).toBe(plain);
  });

  it.each(['dune', 'Spider-Man', '  two  spaces ', '', ':', ' : - :'])(
    'has nothing else to ask for %j',
    (text) => {
      expect(plainSearchPath(search(text))).toBeUndefined();
    },
  );

  it('never touches an id, whatever the resource', () => {
    for (const resource of ['stream', 'meta', 'subtitles', 'addon_catalog']) {
      const path = { resource, type: 'series', id: 'tt1234567:1:2' };
      expect(plainSearchPath(path)).toBeUndefined();
      const extra = [{ name: 'search', value: 'a: b' }];
      expect(plainSearchPath({ ...path, extra })).toBeUndefined();
    }
    expect(plainSearchPath({ ...search('a: b'), id: 'list:top' })?.id).toBe('list:top');
  });

  it('keeps the other extras, and only the first page qualifies', () => {
    const genre = { name: 'genre', value: 'Sci-Fi: New' };
    expect(plainSearchPath(search('a: b', [genre]))?.extra).toEqual([
      { name: 'search', value: 'a b' },
      genre,
    ]);
    expect(plainSearchPath({ ...search('dune'), extra: [genre] })).toBeUndefined();
    expect(plainSearchPath(search('a: b', [{ name: 'skip', value: '0' }]))).toBeDefined();
    expect(plainSearchPath(search('a: b', [{ name: 'skip', value: '100' }]))).toBeUndefined();
  });

  it('takes any set of characters, including ones special to a regex', () => {
    const plain = plainSearchPath(search('a: [b]-c^d'), new Set([']', '[', '-', '^']));
    expect(searched(plain)).toBe('a: b c d');
  });
});

describe('AddonClients search retry', () => {
  it('asks once more without the character, and only then', async () => {
    const r = rig((text) => (text.includes(':') ? NOTHING : found('Dune: Part Two')));
    expect(names(await r.clients.request(addon, search('Dune: Part Two')))).toEqual([
      'Dune: Part Two',
    ]);
    expect(r.asked).toEqual(['Dune: Part Two', 'Dune Part Two']);
    // The log says it happened, never what was searched for.
    expect(r.log.text()).toContain('asked again without special characters');
    expect(r.log.text()).not.toContain('Dune');
  });

  it('gives up after one retry', async () => {
    const r = rig(() => NOTHING);
    expect(names(await r.clients.request(addon, search('a: b: c')))).toEqual([]);
    expect(r.asked).toEqual(['a: b: c', 'a b c']);
  });

  it.each([
    ['there are results', 'a: b', () => found('x')],
    ['the text has no such character', 'dune', () => NOTHING],
    ['nothing would be left to search for', '::', () => NOTHING],
    ['every item was invalid', 'a: b', () => ({ metas: [{ id: 42 }] })],
    ['the answer is of another kind', 'a: b', () => ({ streams: [] })],
  ])("doesn't ask again when %s", async (_why, text, answer) => {
    const r = rig(answer);
    await r.clients.request(addon, search(text));
    expect(r.asked).toEqual([text]);
  });

  it.each([
    new AddonHttpStatusError(HOST, 404),
    new AddonHttpStatusError(HOST, 500),
    new AddonTimeoutError(HOST, 1000),
    new Error('unexpected'),
  ])("doesn't ask again after an error (%s)", async (err) => {
    const r = rig(() => Promise.reject(err));
    expect((await r.clients.request(addon, search('a: b'))).status).not.toBe('ok');
    expect(r.asked).toEqual(['a: b']);
  });

  it("doesn't repeat an empty stream request for an episode", async () => {
    const r = rig(() => ({ streams: [] }));
    await r.clients.request(addon, { resource: 'stream', type: 'series', id: 'tt1234567:1:2' });
    expect(r.asked).toEqual(['tt1234567:1:2']);
  });

  it.each([
    ['fails', () => Promise.reject(new AddonHttpStatusError(HOST, 500))],
    ['is of another kind', () => ({ streams: [] })],
    ['has no valid item', () => ({ metas: [{ id: 42 }] })],
  ])('keeps the empty answer when the retry %s', async (_why, answer) => {
    const r = rig((text) => (text.includes(':') ? NOTHING : answer()));
    const result = await r.clients.request(addon, search('a: b'));
    expect(result).toMatchObject({ status: 'ok', data: { dropped: [] } });
    expect(names(result)).toEqual([]);
    expect(r.asked).toHaveLength(2);
  });

  it('counts the retry towards the circuit like any request, and respects an open one', async () => {
    const r = rig((text) =>
      text.includes(':')
        ? { ...NOTHING, cacheMaxAge: 60 }
        : Promise.reject(new AddonHttpStatusError(HOST, 429, 30_000)),
    );
    await r.clients.request(addon, search('a: b'));
    expect(r.clients.circuitState(addon.id)).toBe('open');
    // The empty answer is still cached; the retry is refused by the circuit.
    expect(names(await r.clients.request(addon, search('a: b')))).toEqual([]);
    expect(r.asked).toHaveLength(2);
  });

  it('caches each answer under the text that was asked, with its own hints', async () => {
    const r = rig((text) => (text.includes(':') ? NOTHING : found('x', { cacheMaxAge: 60 })));
    await r.clients.request(addon, search('a: b'));
    expect(await r.clients.request(addon, search('a b'))).toMatchObject({ cache: 'fresh' });
    expect(r.asked).toEqual(['a: b', 'a b']);
    // The empty answer wasn't cacheable, so it's asked for again; the retry's was.
    expect(names(await r.clients.request(addon, search('a: b')))).toEqual(['x']);
    expect(r.asked).toEqual(['a: b', 'a b', 'a: b']);
  });

  it('shares both requests between identical searches', async () => {
    const r = rig((text) => (text.includes(':') ? NOTHING : found('x')));
    const all = await Promise.all([1, 2, 3].map(() => r.clients.request(addon, search('a: b'))));
    expect(all.map(names)).toEqual([['x'], ['x'], ['x']]);
    expect(r.asked).toEqual(['a: b', 'a b']);
  });

  it("doesn't ask again once the caller has gone, or the addon was forgotten", async () => {
    const gone = new AbortController();
    const aborted = rig(() => {
      gone.abort();
      return NOTHING;
    });
    await aborted.clients.request(addon, search('a: b'), gone.signal);
    expect(aborted.asked).toEqual(['a: b']);

    const forgotten = rig(() => {
      forgotten.clients.forget(addon.id); // disabled, or its manifest changed
      return NOTHING;
    });
    await forgotten.clients.request(addon, search('a: b'));
    expect(forgotten.asked).toEqual(['a: b']);
  });

  it("passes the caller's signal to the retry, whose abort is no verdict on the addon", async () => {
    const gone = new AbortController();
    const r = rig(
      (text, options) => {
        if (text.includes(':')) return NOTHING;
        gone.abort();
        expect(options.signal?.aborted).toBe(true);
        return Promise.reject(new AddonAbortedError(HOST));
      },
      { breaker: { failureThreshold: 1 } },
    );
    expect(names(await r.clients.request(addon, search('a: b'), gone.signal))).toEqual([]);
    expect(r.clients.circuitState(addon.id)).toBe('closed');
  });

  it('keeps both requests within one timeout; a late answer is still cached', async () => {
    let answerRetry: (body: unknown) => void = () => undefined;
    const r = rig(
      (text) =>
        text.includes(':')
          ? NOTHING
          : new Promise((resolve) => {
              answerRetry = resolve;
            }),
      { timeoutsMs: { catalog: 50, meta: 1000, streams: 1000, subtitles: 1000 } },
    );
    // The scripted retry never times out by itself: only the shared budget ends the wait.
    expect(names(await r.clients.request(addon, search('a: b')))).toEqual([]);
    answerRetry(found('x', { cacheMaxAge: 60 }));
    await r.clients.idle();
    expect(names(await r.clients.request(addon, search('a: b')))).toEqual(['x']);
    expect(r.asked).toEqual(['a: b', 'a b', 'a: b']);
  });
});

describe('GET /v1/search with a special character', () => {
  const fakes: FakeAddon[] = [];
  afterEach(async () => {
    await Promise.all(fakes.splice(0).map((fake) => fake.close()));
  });

  it("returns the retry's results under the query as given, counted once", async () => {
    const t = await testApp();
    const fake = await startFakeAddon({
      fixture: 'cinemeta',
      manifest: { catalogs: [{ type: 'movie', id: 'find', extra: [{ name: 'search' }] }] },
      routes: { 'catalog/movie/find/search=Dune Part Two': found('Dune: Part Two') },
      emptyWhenUnknown: true,
    });
    fakes.push(fake);
    await t.addons.collection.add(fake.manifestUrl);
    const res = await t.app.request(`/v1/search?q=${encodeURIComponent('Dune: Part Two')}`, {
      headers: bearer(await t.keyFor('client')),
    });
    expect(res.status).toBe(200);
    const result = SearchResultSchema.parse(await res.json());
    expect(result.query).toBe('Dune: Part Two');
    expect(result.sources.map((s) => [s.metas.map((m) => m.name), s.addon.status])).toEqual([
      [['Dune: Part Two'], 'ok'],
    ]);
    expect(fake.resourceRequests()).toEqual([
      '/catalog/movie/find/search=Dune: Part Two.json',
      '/catalog/movie/find/search=Dune Part Two.json',
    ]);
    await t.db.destroy();
  });
});
