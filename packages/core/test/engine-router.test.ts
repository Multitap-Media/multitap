/** The router sends each engine's calls to its kind's module (okf:architecture/remux-engine). */
import type { EngineKind } from '@multitap/api';
import { describe, expect, it } from 'vitest';
import type { EngineHandle, PrepareRequest } from '../src/engines/module.ts';
import { EngineRouter, type OwnedEngineModule } from '../src/engines/router.ts';

/** A module that records its calls and answers with its name. */
function fakeModule(name: string, releases = { released: 0, pending: 0 }) {
  const calls: string[] = [];
  const module: OwnedEngineModule = {
    prepare: (request) => {
      calls.push(`prepare ${request.engineId}`);
      return Promise.resolve({
        ok: true,
        handle: { engineId: request.engineId, sid: name },
        status: { phase: 'ready' },
      });
    },
    status: () => {
      calls.push('status');
      return { phase: 'ready' };
    },
    release: (handle) => {
      calls.push(`release ${handle.engineId}`);
      return Promise.resolve();
    },
    retryReleases: () => Promise.resolve(releases),
    fetchMedia: (_handle, file, _signal, options) =>
      Promise.resolve(new Response(`${name} ${file} ${options?.range ?? ''}`)),
    idle: () => {
      calls.push('idle');
      return Promise.resolve();
    },
    close: () => {
      calls.push('close');
    },
  };
  return { module, calls };
}

const KINDS: Record<string, EngineKind> = { home: 'rivulet', copier: 'stremio' };
const at = (engineId: string): EngineHandle => ({ engineId, sid: 's' });

function setup() {
  const rivulet = fakeModule('rivulet', { released: 1, pending: 2 });
  const stremio = fakeModule('stremio', { released: 3, pending: 4 });
  const router = new EngineRouter({
    kindOf: (id) => Promise.resolve(KINDS[id]),
    modules: { rivulet: rivulet.module, stremio: stremio.module },
  });
  return { rivulet, stremio, router };
}

describe('EngineRouter', () => {
  it('sends every call to the module of the engine’s kind, and only there', async () => {
    const { rivulet, stremio, router } = setup();
    const request = { engineId: 'copier', sessionKey: 'k', stream: {}, mode: 'play' };
    const result = await router.prepare(request as PrepareRequest);
    expect(result).toMatchObject({ ok: true, handle: { engineId: 'copier', sid: 'stremio' } });
    router.status(at('copier'));
    await router.release(at('copier'));
    expect(stremio.calls).toEqual(['prepare copier', 'status', 'release copier']);
    expect(rivulet.calls).toEqual([]);

    const media = await router.fetchMedia(at('home'), 'seg1.ts', undefined, { range: 'bytes=0-1' });
    expect(await media.text()).toBe('rivulet seg1.ts bytes=0-1');
  });

  it('treats a removed engine as a rivulet one, which ends its sessions', async () => {
    const { rivulet, router } = setup();
    await router.release(at('gone'));
    expect(rivulet.calls).toEqual(['release gone']);
  });

  it('answers for what a module does not have', async () => {
    const { router } = setup();
    expect(await router.startPrepare(at('copier'), 'default')).toEqual({ kind: 'unsupported' });
    expect(await router.prepareStatus(at('copier'))).toEqual({ kind: 'unsupported' });
    expect(await router.openSubHash(at('copier'))).toBeUndefined();
  });

  it('adds up release retries, and waits for and closes every module', async () => {
    const { rivulet, stremio, router } = setup();
    expect(await router.retryReleases()).toEqual({ released: 4, pending: 6 });
    await router.idle();
    router.close();
    expect(rivulet.calls).toEqual(['idle', 'close']);
    expect(stremio.calls).toEqual(['idle', 'close']);
  });

  it('fails loudly for a kind with no module', async () => {
    const router = new EngineRouter({
      kindOf: () => Promise.resolve('stremio'),
      modules: { rivulet: fakeModule('rivulet').module },
    });
    await expect(router.release(at('copier'))).rejects.toThrow(
      "no engine module for kind 'stremio'",
    );
  });
});
