/**
 * Local content (okf:concept/source-ranking rule 2): an addon an admin marks as
 * `local` ranks first. The addon here answers in the shape Streemarr does: a
 * description with no title in it, the release name only in the file name.
 */
import { SourceListSchema } from '@multitap/api';
import { afterEach, describe, expect, it } from 'vitest';
import { startFakeAddon, type FakeAddon } from './fakes/addon.ts';
import { bearer } from './helpers.ts';
import { sessionRig, type Rig } from './session-setup.ts';

const ID = 'tt0111161';
const LIBRARY = {
  manifest: {
    id: 'org.example.local-media',
    version: '1.0.0',
    name: 'Local Media',
    description: 'A local library.',
    resources: ['stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
  },
  routes: {
    [`stream/movie/${ID}`]: {
      streams: [
        {
          name: 'Local',
          description: 'EN; Bluray-1080p; x265; DTS; 5.1; 9.5 GB',
          url: 'https://library.example.invalid/media/1/2/3',
          behaviorHints: {
            filename: 'The.Shawshank.Redemption.1994.English.BluRay.1080p.HEVC.10bit.DTS.5.1.mkv',
            videoSize: 9_500_000_000,
            notWebReady: true,
          },
        },
      ],
    },
  },
};

const META = {
  routes: {
    [`meta/movie/${ID}`]: {
      meta: {
        id: ID,
        type: 'movie',
        name: 'The Shawshank Redemption',
        releaseInfo: '1994',
        runtime: '142 min',
      },
    },
  },
};

const rigs: Rig[] = [];
const fakes: FakeAddon[] = [];
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((a) => a.close()));
  for (const r of rigs.splice(0)) {
    r.service.stop();
    await r.settle();
    await r.db.destroy();
  }
});

describe('local content', () => {
  it('ranks an addon marked local first, and keeps the addon order otherwise', async () => {
    const r = await sessionRig();
    rigs.push(r);
    const install = async (options: Parameters<typeof startFakeAddon>[0]) => {
      const fake = await startFakeAddon(options);
      fakes.push(fake);
      return r.addons.collection.add(fake.manifestUrl);
    };
    await install({ fixture: 'cinemeta', ...META });
    await install({ fixture: 'torrentio-rd' });
    const library = await install({ fixture: 'torrentio-rd', ...LIBRARY });

    const client = await r.keyFor('client');
    const admin = await r.keyFor('admin');
    const list = async (query: string) => {
      const res = await r.app.request(`/v1/streams/movie/${ID}?explain=true${query}`, {
        headers: bearer(client),
      });
      expect(res.status).toBe(200);
      return SourceListSchema.parse(await res.json()).candidates;
    };

    const before = await list('&sort=rank');
    expect(before.length).toBeGreaterThan(1);
    expect(before.find((c) => c.addonId === library.id)).not.toHaveProperty('local');
    expect(before[0]?.addonId).not.toBe(library.id);

    const res = await r.app.request(`/v1/admin/addons/${library.id}`, {
      method: 'PATCH',
      headers: { ...bearer(admin), 'Content-Type': 'application/json' },
      body: JSON.stringify({ local: true }),
    });
    expect(res.status).toBe(200);

    const [first, ...rest] = await list('&sort=rank');
    expect(first).toMatchObject({ addonId: library.id, local: true, playable: true });
    expect(first?.parsed).toMatchObject({ height: 1080, codec: 'hevc', container: 'mkv' });
    expect(first?.explain?.contributions.map((c) => c.rule)).toContain('local');
    expect(rest.every((c) => c.local === undefined)).toBe(true);
    expect((await list('')).at(-1)?.addonId).toBe(library.id);
  });
});
