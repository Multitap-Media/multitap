/**
 * The engine module sessions and the gateway use: sends each call to the
 * module of the engine's kind (okf:architecture/remux-engine). It never
 * chains engines (okf:decision/engines-do-not-chain).
 */
import type { EngineKind } from '@multitap/api';
import type {
  EngineHandle,
  EngineModule,
  EnginePrepareResult,
  EngineSlots,
  FetchMediaOptions,
  PrepareRequest,
  PrepareResult,
} from './module.ts';
import type { OpenSubHash, PrepareAudio } from './server-go-types.ts';

/** A module as its owner sees it: with background work to wait for and to stop. */
export interface OwnedEngineModule extends EngineModule {
  idle(): Promise<void>;
  close(): void;
}

export interface EngineRouterOptions {
  /** One module per kind that is built. `rivulet` also serves engines that no longer exist. */
  modules: { rivulet: OwnedEngineModule } & Partial<Record<EngineKind, OwnedEngineModule>>;
  /** The engine's kind; undefined for an unknown engine. */
  kindOf: (engineId: string) => Promise<EngineKind | undefined>;
}

export class EngineRouter implements OwnedEngineModule {
  readonly #o: EngineRouterOptions;
  /** Kinds seen so far, for {@link status}, which can't wait for a lookup. */
  readonly #kinds = new Map<string, EngineKind>();

  constructor(options: EngineRouterOptions) {
    this.#o = options;
  }

  async #moduleFor(engineId: string): Promise<OwnedEngineModule> {
    const kind = (await this.#o.kindOf(engineId)) ?? 'rivulet';
    this.#kinds.set(engineId, kind);
    return this.#module(kind);
  }

  #module(kind: EngineKind): OwnedEngineModule {
    const module = this.#o.modules[kind];
    if (module === undefined) throw new Error(`no engine module for kind '${kind}'`);
    return module;
  }

  #all(): OwnedEngineModule[] {
    return Object.values(this.#o.modules);
  }

  async prepare(request: PrepareRequest): Promise<PrepareResult> {
    return (await this.#moduleFor(request.engineId)).prepare(request);
  }

  /** Before any other call for the engine (after a restart) no module has a state to report. */
  status(handle: EngineHandle): ReturnType<EngineModule['status']> {
    return this.#module(this.#kinds.get(handle.engineId) ?? 'rivulet').status(handle);
  }

  slots(engineId: string): EngineSlots | undefined {
    for (const module of this.#all()) {
      const slots = module.slots?.(engineId);
      if (slots !== undefined) return slots;
    }
    return undefined;
  }

  async release(handle: EngineHandle): Promise<void> {
    return (await this.#moduleFor(handle.engineId)).release(handle);
  }

  /** Each module retries and counts the releases of its own kind. */
  async retryReleases(): Promise<{ released: number; pending: number }> {
    const total = { released: 0, pending: 0 };
    for (const module of this.#all()) {
      const { released, pending } = await module.retryReleases();
      total.released += released;
      total.pending += pending;
    }
    return total;
  }

  async fetchMedia(
    handle: EngineHandle,
    file: string,
    signal?: AbortSignal,
    options?: FetchMediaOptions,
  ): Promise<Response> {
    return (await this.#moduleFor(handle.engineId)).fetchMedia(handle, file, signal, options);
  }

  async startPrepare(handle: EngineHandle, audio: PrepareAudio): Promise<EnginePrepareResult> {
    const module = await this.#moduleFor(handle.engineId);
    return (await module.startPrepare?.(handle, audio)) ?? { kind: 'unsupported' };
  }

  async prepareStatus(handle: EngineHandle): Promise<EnginePrepareResult> {
    const module = await this.#moduleFor(handle.engineId);
    return (await module.prepareStatus?.(handle)) ?? { kind: 'unsupported' };
  }

  async openSubHash(handle: EngineHandle, signal?: AbortSignal): Promise<OpenSubHash | undefined> {
    return (await this.#moduleFor(handle.engineId)).openSubHash?.(handle, signal);
  }

  async idle(): Promise<void> {
    await Promise.all(this.#all().map((module) => module.idle()));
  }

  close(): void {
    for (const module of this.#all()) module.close();
  }
}
