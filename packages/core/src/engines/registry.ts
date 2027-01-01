/**
 * Engine clients and health state (okf:concept/engine-descriptor, okf:architecture/engine-transport-and-health). One
 * client per engine descriptor, of its kind, rebuilt when the descriptor's
 * kind, transport or address changes; `online`/`lastSeen` as the health monitor
 * (health.ts) last saw them. Shared by the engine modules and the monitor.
 */
import type { EngineDescriptor, EngineKind } from '@multitap/api';
import type { Db } from '../db/index.ts';
import type { Secret } from '../lib/secret.ts';
import {
  getEngine,
  getEngineProxyPassword,
  type EngineHealth,
  type EngineHealthView,
} from './index.ts';
import { createTransportFactory } from './lan-transport.ts';
import { createServerGoClient, engineSelfBase, type ServerGoTimeouts } from './server-go.ts';
import type { ServerGoClient } from './server-go-types.ts';
import { createStremioClient, type StremioClient } from './stremio.ts';
import type { EngineTransport, EngineTransportFactory } from './transport.ts';

export interface EngineRegistryOptions {
  db: Db;
  timeouts: ServerGoTimeouts;
  /** Defaults to the real transports (`lan`; `tunnel` fails until phase 5). */
  transportFactory?: EngineTransportFactory;
  /** TCP connect timeout of the default `lan` transport (`MULTITAP_ENGINE_CONNECT_TIMEOUT_MS`). */
  connectTimeoutMs?: number;
}

/** Called with an engine's id whenever one of its requests gets a 2xx response. */
export type EngineAnsweredListener = (engineId: string) => void;

/**
 * Serves {@link EngineRegistry.requestCheck} (the health monitor, health.ts):
 * resolves with whether the engine is online after a fresh or recent check,
 * undefined when it can't tell.
 */
export type EngineCheckHandler = (engineId: string) => Promise<boolean | undefined>;

export interface EngineEntry {
  engine: EngineDescriptor;
  client: ServerGoClient;
  /** `STREMIO_PROXY_PASSWORD` for `/proxy/stream` URLs; absent when none is set. */
  proxyPassword?: Secret;
}

/** An engine of kind `stremio`. */
export interface StremioEntry {
  engine: EngineDescriptor;
  client: StremioClient;
}

/** What the health monitor needs of an engine of any kind. */
export interface CheckedEngine {
  engine: EngineDescriptor;
  client: Pick<ServerGoClient, 'checkHealth' | 'resetCapabilities'>;
}

interface Clients {
  rivulet: ServerGoClient;
  stremio: StremioClient;
}

type CachedClient = { fingerprint: string } & {
  [K in EngineKind]: { kind: K; client: Clients[K] };
}[EngineKind];

type Target = Pick<EngineDescriptor, 'id' | 'transport' | 'address'>;

export class EngineRegistry implements EngineHealthView {
  readonly #db: Db;
  readonly #timeouts: ServerGoTimeouts;
  readonly #factory: EngineTransportFactory;
  readonly #clients = new Map<string, CachedClient>();
  readonly #health = new Map<string, EngineHealth>();
  readonly #answered = new Set<EngineAnsweredListener>();
  #checker: EngineCheckHandler | undefined;

  constructor(options: EngineRegistryOptions) {
    this.#db = options.db;
    this.#timeouts = options.timeouts;
    this.#factory =
      options.transportFactory ??
      createTransportFactory(
        options.connectTimeoutMs === undefined
          ? {}
          : { connectTimeoutMs: options.connectTimeoutMs },
      );
  }

  /**
   * Subscribes to engines answering requests (any request through a client
   * from this registry: control calls, playlists, segments). The health
   * monitor uses it to re-check an engine marked offline at once (health.ts).
   * Returns the unsubscribe function.
   */
  onAnswered(listener: EngineAnsweredListener): () => void {
    this.#answered.add(listener);
    return () => {
      this.#answered.delete(listener);
    };
  }

  /**
   * Lets the health monitor serve {@link requestCheck} (one handler; a later
   * one replaces it). Returns the function that removes it.
   */
  onCheckRequested(handler: EngineCheckHandler): () => void {
    this.#checker = handler;
    return () => {
      if (this.#checker === handler) this.#checker = undefined;
    };
  }

  /**
   * Whether the engine is online, by a health check on demand: the engine
   * module asks before it refuses an engine marked offline, and after a
   * request to the engine got no answer (okf:architecture/engine-transport-and-health). The monitor
   * runs the check at once, unless one ran within its re-check gap (then
   * the latest result counts). Without a monitor, the last known state;
   * undefined while unknown. Never rejects.
   */
  async requestCheck(engineId: string): Promise<boolean | undefined> {
    const checker = this.#checker;
    if (checker === undefined) return this.isOnline(engineId);
    try {
      return await checker(engineId);
    } catch {
      return this.isOnline(engineId);
    }
  }

  async #engine(engineId: string): Promise<EngineDescriptor | undefined> {
    const engine = await getEngine(this.#db, engineId);
    if (engine === undefined) this.forget(engineId);
    return engine;
  }

  /**
   * A `rivulet` engine: the descriptor, a client for it and its proxy password
   * (okf:architecture/secrets-classes-and-engine-password, read on
   * every call so a change through the API or the CLI applies at once);
   * undefined for an unknown engine or one of another kind.
   */
  async get(engineId: string): Promise<EngineEntry | undefined> {
    const engine = await this.#engine(engineId);
    if (engine?.kind !== 'rivulet') return undefined;
    const entry: EngineEntry = { engine, client: this.clientFor(engine) };
    const proxyPassword = await getEngineProxyPassword(this.#db, engineId);
    if (proxyPassword !== undefined) entry.proxyPassword = proxyPassword;
    return entry;
  }

  /** {@link get} for an engine of kind `stremio`. */
  async getStremio(engineId: string): Promise<StremioEntry | undefined> {
    const engine = await this.#engine(engineId);
    return engine?.kind === 'stremio'
      ? { engine, client: this.#clientOf('stremio', engine) }
      : undefined;
  }

  /** An engine of any kind, for its health check. */
  async getChecked(engineId: string): Promise<CheckedEngine | undefined> {
    const engine = await this.#engine(engineId);
    return engine === undefined
      ? undefined
      : { engine, client: this.#clientOf(engine.kind, engine) };
  }

  /** The client of a `rivulet` engine's descriptor. */
  clientFor(engine: Target): ServerGoClient {
    return this.#clientOf('rivulet', engine);
  }

  /**
   * A client for a descriptor, reused while its kind, transport and address are
   * unchanged. When they change, the last health result was about the old
   * address, so the engine's health goes back to unknown (`lastSeen` is kept)
   * until the next check: a replaced engine isn't refused as offline.
   */
  #clientOf<K extends EngineKind>(kind: K, engine: Target): Clients[K] {
    const fingerprint = `${kind}|${engine.transport}|${engine.address ?? ''}`;
    const cached = this.#clients.get(engine.id);
    // The fingerprint names the kind.
    if (cached?.fingerprint === fingerprint) return cached.client as Clients[K];
    const health = this.#health.get(engine.id);
    if (cached !== undefined && health !== undefined) {
      this.#health.set(engine.id, { online: false, lastSeen: health.lastSeen });
    }
    const options = {
      engineId: engine.id,
      transport: this.#observed(engine.id, this.#factory(engine)),
      timeouts: this.#timeouts,
      selfBase: engineSelfBase(engine.address),
    };
    const made: CachedClient =
      kind === 'stremio'
        ? { fingerprint, kind, client: createStremioClient(options) }
        : { fingerprint, kind: 'rivulet', client: createServerGoClient(options) };
    this.#clients.set(engine.id, made);
    return made.client as Clients[K];
  }

  /**
   * The transport, telling {@link onAnswered} listeners about every 2xx
   * response. Only 2xx counts: a 5xx may come from something in front of the
   * engine, and the health probe's own non-200 answer must not count as the
   * engine being back.
   */
  #observed(engineId: string, transport: EngineTransport): EngineTransport {
    return {
      kind: transport.kind,
      request: async (path, init) => {
        const res = await transport.request(path, init);
        if (res.ok) {
          for (const listener of this.#answered) {
            try {
              listener(engineId);
            } catch {
              // A listener's failure is not the request's.
            }
          }
        }
        return res;
      },
    };
  }

  health(engineId: string): EngineHealth | undefined {
    return this.#health.get(engineId);
  }

  /** False only when the last check failed; undefined while unknown. */
  isOnline(engineId: string): boolean | undefined {
    const health = this.#health.get(engineId);
    return health?.checkedAt === undefined ? undefined : health.online;
  }

  /** Records a check result (health.ts). Returns the previous state. */
  recordHealth(engineId: string, health: EngineHealth): EngineHealth | undefined {
    const previous = this.#health.get(engineId);
    this.#health.set(engineId, health);
    return previous;
  }

  /** Drops a removed engine's client and health. */
  forget(engineId: string): void {
    this.#clients.delete(engineId);
    this.#health.delete(engineId);
  }
}
