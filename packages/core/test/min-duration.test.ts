/** Placeholder videos (okf:decision/placeholder-videos-rejected): the rule, and that a source list applies it. */
import type { Stream } from '@multitap/addon-protocol';
import { DEFAULT_RANKING_SETTINGS } from '@multitap/api';
import { afterEach, describe, expect, it } from 'vitest';
import { minDurationSec } from '../src/selection/min-duration.ts';
import { listSources } from '../src/selection/source-list.ts';
import { startFakeAddon, type FakeAddon } from './fakes/addon.ts';
import { HOME_ENGINE } from './engine-fixture.ts';
import { must } from './selection-fixtures.ts';
import { httpStream, IH_GOOD, sessionRig, torrentStream, type Rig } from './session-setup.ts';

const http = httpStream('film');
const torrent = torrentStream(IH_GOOD);

describe('minDurationSec', () => {
  it.each<[string, Stream, number | undefined, boolean, number | undefined]>([
    ['a quarter of a short episode', http, 12 * 60, true, 180],
    ['never more than five minutes', http, 45 * 60, true, 300],
    ['a mini-series runtime on one episode', http, 9 * 3600, true, 300],
    ['a real three-minute short', http, 3 * 60, true, 45],
    ['a torrent with a runtime', torrent, 45 * 60, true, 300],
    ['a link without a runtime', http, undefined, true, 150],
    ['a runtime of 0 says nothing', http, 0, true, 150],
    ['a torrent without a runtime', torrent, undefined, true, undefined],
    ['a channel or TV item', http, undefined, false, undefined],
  ])('%s', (_name, stream, runtimeSec, ranked, expected) => {
    expect(minDurationSec({ stream, runtimeSec, ranked })).toBe(expected);
  });

  it('refuses every known status video of a normal item and no real one', () => {
    const min = must(minDurationSec({ stream: http, runtimeSec: 23 * 60, ranked: true }));
    // Comet 8 s; MediaFusion 20 and 30 s; StremThru 30 s; AIOStreams 120 s.
    for (const status of [8, 20, 30, 120]) expect(status).toBeLessThan(min);
    // The shortest real play seen was 77% of its runtime.
    expect(23 * 60 * 0.77).toBeGreaterThan(min);
  });
});

describe('a source list', () => {
  const rigs: Rig[] = [];
  const addons: FakeAddon[] = [];
  afterEach(async () => {
    await Promise.all(addons.splice(0).map((a) => a.close()));
    for (const r of rigs.splice(0)) {
      r.service.stop();
      await r.settle();
      await r.db.destroy();
    }
  });

  it('keeps the shortest accepted duration with each stored stream', async () => {
    const r = await sessionRig();
    rigs.push(r);
    const addon = await startFakeAddon({ fixture: 'torrentio-rd' });
    addons.push(addon);
    await r.addons.collection.add(addon.manifestUrl);
    const list = async (runtimeSec: number | undefined) => {
      const { candidates } = await listSources(
        {
          addons: r.addons,
          streams: r.streams,
          meta: { lookup: () => Promise.resolve({ target: { name: 'Show' }, runtimeSec }) },
        },
        {
          type: 'series',
          videoId: 'tt0944947:1:1',
          engine: { id: 'home', capabilities: HOME_ENGINE.capabilities },
          highRes: 'off',
          rank: { settings: DEFAULT_RANKING_SETTINGS },
        },
      );
      expect(candidates.length).toBeGreaterThan(0);
      return new Set(candidates.map((c) => must(r.streams.get(c.key)).minDurationSec));
    };
    expect(await list(600)).toEqual(new Set([150]));
    expect(await list(3600)).toEqual(new Set([300]));
  });
});
