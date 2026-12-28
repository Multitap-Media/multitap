import {
  AddonError,
  encodeResourcePath,
  fetchResource as stremioFetchResource,
  type AddonErrorCode,
  type AddonHttpStatusError,
  type AddonRequestOptions,
  type DroppedItem,
  type ParsedResourceResponse,
  type PrivateHostGuard,
  type ResourcePathInput,
} from '@multitap/addon-protocol';
import type { Clock } from '../auth/keys.ts';
import type { Config } from '../config.ts';
import type { Logger } from '../log.ts';
import {
  CircuitBreaker,
  type CircuitBreakerOptions,
  type CircuitState,
} from './circuit-breaker.ts';
import { ResponseCache } from './response-cache.ts';
import { plainSearchPath } from './search-text.ts';

/** What the client needs to know about an addon. */
export interface ClientAddon {
  id: string;
  /** Secret: passed to the stremio client only. */
  manifestUrl: string;
  host: string;
}

export type AddonCallStatus = 'ok' | 'timeout' | 'error' | 'circuit-open' | 'needs-configuration';

/** How an `ok` answer was served. */
export type CacheOutcome = 'miss' | 'fresh' | 'stale';

export type AddonCallResult =
  | { status: 'ok'; data: ParsedResourceResponse; cache: CacheOutcome }
  | {
      status: 'timeout' | 'error' | 'circuit-open';
      /** The stremio client's error code; absent for `circuit-open`. */
      errorCode?: AddonErrorCode | 'unexpected';
    };

export type ResourceFetcher = (
  url: string,
  path: ResourcePathInput,
  options: AddonRequestOptions,
) => Promise<ParsedResourceResponse>;

export interface AddonClientsDeps {
  logger: Logger;
  clock: Clock;
  timeoutsMs: Config['addons']['timeoutsMs'];
  /** Most responses kept across all addons. */
  cacheEntries: number;
  breaker?: CircuitBreakerOptions;
  /** The `User-Agent` sent to addons; the runtime's default when unset. */
  userAgent?: string;
  /** Default: `@multitap/addon-protocol`'s `fetchResource`. */
  fetchResource?: ResourceFetcher;
  /** Guards redirects (okf:architecture/addon-private-host-guard); the stremio client's default when unset. */
  guard?: PrivateHostGuard;
}

/** The per-request timeout for a resource (okf:concept/addon-aggregation). */
export function timeoutFor(timeouts: Config['addons']['timeoutsMs'], resource: string): number {
  switch (resource) {
    case 'meta':
      return timeouts.meta;
    case 'stream':
      return timeouts.streams;
    case 'subtitles':
      return timeouts.subtitles;
    default:
      return timeouts.catalog;
  }
}

/**
 * Errors that say the addon is unhealthy and count towards opening its
 * circuit: no answer, a 5xx, or a 429 (the addon asks to be left alone). Any
 * other failure (a 4xx, a response that fails validation, one that's too
 * large) means the addon answered.
 */
export function isHealthFailure(err: unknown): boolean {
  if (!(err instanceof AddonError)) return true;
  switch (err.code) {
    case 'timeout':
    case 'network':
    case 'invalid-json':
      return true;
    case 'http-status': {
      const { status } = err as AddonHttpStatusError;
      return status >= 500 || status === 429;
    }
    default:
      return false;
  }
}

/** The `Retry-After` of a 429 or 503, which keeps the circuit open at least that long. */
function retryAfterMs(err: unknown): number | undefined {
  if (!(err instanceof AddonError) || err.code !== 'http-status') return undefined;
  const { status, retryAfterMs: ms } = err as AddonHttpStatusError;
  return status === 429 || status === 503 ? ms : undefined;
}

const NO_ISSUES: DroppedItem['issues'] = [];

/**
 * The response as core keeps it: dropped items keep their index but not their
 * validation issues, which core never reads (only how many were dropped) and
 * which can be much larger than the items themselves.
 */
function withoutIssues(data: ParsedResourceResponse): ParsedResourceResponse {
  if (data.dropped.length === 0) return data;
  return { ...data, dropped: data.dropped.map(({ index }) => ({ index, issues: NO_ISSUES })) };
}

/** How many items a catalog answer has, invalid ones included; `undefined` for any other result. */
function catalogItems(result: AddonCallResult): { valid: number; sent: number } | undefined {
  if (result.status !== 'ok' || result.data.response.type !== 'metas') return undefined;
  const valid = result.data.response.metas.length;
  return { valid, sent: valid + result.data.dropped.length };
}

/** What `promise` resolves to, or `undefined` once `ms` have passed. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, ms, undefined);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The client wrapper (okf:architecture/core-modules `addons/client`): every addon request goes through
 * here for its timeout, the addon's circuit breaker, and the response cache.
 * Never throws for addon failures; logs only an error code, the host and the
 * addon id.
 */
export class AddonClients {
  readonly #logger: Logger;
  readonly #clock: Clock;
  readonly #timeouts: Config['addons']['timeoutsMs'];
  readonly #breakerOptions: CircuitBreakerOptions | undefined;
  readonly #fetchResource: ResourceFetcher;
  readonly #headers: Record<string, string> | undefined;
  readonly #guard: PrivateHostGuard | undefined;
  readonly #cache: ResponseCache<ParsedResourceResponse>;
  readonly #breakers = new Map<string, CircuitBreaker>();
  readonly #inFlight = new Map<string, Promise<AddonCallResult>>();
  readonly #background = new Set<Promise<unknown>>();

  constructor(deps: AddonClientsDeps) {
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#timeouts = deps.timeoutsMs;
    this.#breakerOptions = deps.breaker;
    this.#fetchResource = deps.fetchResource ?? stremioFetchResource;
    this.#headers = deps.userAgent === undefined ? undefined : { 'user-agent': deps.userAgent };
    this.#guard = deps.guard;
    this.#cache = new ResponseCache(deps.clock, deps.cacheEntries);
  }

  /** The addon's circuit state (for admin views and tests). */
  circuitState(addonId: string): CircuitState {
    return this.#breakers.get(addonId)?.state ?? 'closed';
  }

  /**
   * Forgets an addon's cached responses, circuit and in-flight requests (on
   * removal or a manifest or state change), so the next request is made with
   * the new state rather than joining one made with the old.
   */
  forget(addonId: string): void {
    const prefix = `${addonId}\u0000`;
    this.#breakers.delete(addonId);
    this.#cache.deletePrefix(prefix);
    for (const key of this.#inFlight.keys()) {
      if (key.startsWith(prefix)) this.#inFlight.delete(key);
    }
  }

  /** Resolves once background revalidations and search retries have finished (tests). */
  async idle(): Promise<void> {
    while (this.#background.size > 0) await Promise.allSettled([...this.#background]);
  }

  /**
   * Requests a resource from one addon. A catalog search that finds nothing is
   * asked once more without the special characters in its text
   * (okf:decision/search-retry-without-special-characters).
   */
  async request(
    addon: ClientAddon,
    path: ResourcePathInput,
    signal?: AbortSignal,
  ): Promise<AddonCallResult> {
    const plainPath = plainSearchPath(path);
    if (plainPath === undefined) return this.#ask(addon, path, signal);

    const breaker = this.#breaker(addon.id);
    const startedAt = performance.now();
    const asked = await this.#ask(addon, path, signal);
    if (catalogItems(asked)?.sent !== 0 || signal?.aborted === true) return asked;
    // forget() ran meanwhile: `addon` may be out of date, so it isn't asked again.
    if (this.#breakers.get(addon.id) !== breaker) return asked;
    // Both requests share one timeout as far as the caller can tell.
    const leftMs = timeoutFor(this.#timeouts, path.resource) - (performance.now() - startedAt);
    if (leftMs <= 0) return asked;

    // An ordinary request: its own cache entry, in-flight sharing and circuit
    // verdict. One that outlasts the caller's wait still finishes, so its
    // timeout is the addon's full one and its answer can be cached.
    const retry = this.#ask(addon, plainPath, signal);
    this.#inBackground(retry);
    const retried = await within(retry, leftMs);
    const found = retried !== undefined && (catalogItems(retried)?.valid ?? 0) > 0;
    this.#logger.info(
      { addonId: addon.id, host: addon.host, resource: path.resource, found },
      'addon search found nothing; asked again without special characters',
    );
    return found ? retried : asked;
  }

  #inBackground(work: Promise<unknown>): void {
    this.#background.add(work);
    void work.finally(() => this.#background.delete(work));
  }

  /** One request, answered from the cache when it can be. */
  async #ask(
    addon: ClientAddon,
    path: ResourcePathInput,
    signal: AbortSignal | undefined,
  ): Promise<AddonCallResult> {
    const key = `${addon.id}\u0000${encodeResourcePath(path)}`;
    const cached = this.#cache.get(key);
    if (cached?.use === 'fresh') return { status: 'ok', data: cached.value, cache: 'fresh' };
    if (cached?.use === 'revalidate') {
      if (!this.#inFlight.has(key)) {
        this.#inBackground(this.#shared(key, addon, path, undefined));
      }
      return { status: 'ok', data: cached.value, cache: 'stale' };
    }

    // Callers with their own abort signal don't share an in-flight request.
    const result =
      signal === undefined
        ? await this.#shared(key, addon, path, undefined)
        : await this.#fetch(key, addon, path, signal);
    if (result.status !== 'ok' && cached?.use === 'on-error') {
      return { status: 'ok', data: cached.value, cache: 'stale' };
    }
    return result;
  }

  #shared(
    key: string,
    addon: ClientAddon,
    path: ResourcePathInput,
    signal: AbortSignal | undefined,
  ): Promise<AddonCallResult> {
    const joined = this.#inFlight.get(key);
    if (joined !== undefined) return joined;
    const pending: Promise<AddonCallResult> = this.#fetch(key, addon, path, signal).finally(() => {
      // forget() may have dropped it, and a newer request taken its place.
      if (this.#inFlight.get(key) === pending) this.#inFlight.delete(key);
    });
    this.#inFlight.set(key, pending);
    return pending;
  }

  #breaker(addonId: string): CircuitBreaker {
    let breaker = this.#breakers.get(addonId);
    if (breaker === undefined) {
      breaker = new CircuitBreaker(this.#clock, this.#breakerOptions);
      this.#breakers.set(addonId, breaker);
    }
    return breaker;
  }

  async #fetch(
    key: string,
    addon: ClientAddon,
    path: ResourcePathInput,
    signal: AbortSignal | undefined,
  ): Promise<AddonCallResult> {
    const breaker = this.#breaker(addon.id);
    const ticket = breaker.tryAcquire();
    if (ticket === undefined) return { status: 'circuit-open' };
    try {
      const options: AddonRequestOptions = { timeoutMs: timeoutFor(this.#timeouts, path.resource) };
      if (signal !== undefined) options.signal = signal;
      if (this.#headers !== undefined) options.headers = this.#headers;
      if (this.#guard !== undefined) options.guard = this.#guard;
      const data = withoutIssues(await this.#fetchResource(addon.manifestUrl, path, options));
      breaker.success(ticket);
      if (data.dropped.length > 0) {
        this.#logger.info(
          {
            addonId: addon.id,
            host: addon.host,
            resource: path.resource,
            dropped: data.dropped.length,
          },
          'addon response items failed validation and were dropped',
        );
      }
      if (data.truncated > 0) {
        this.#logger.info(
          {
            addonId: addon.id,
            host: addon.host,
            resource: path.resource,
            truncated: data.truncated,
          },
          'addon response had more items than the response budget keeps; the rest were left out',
        );
      }
      // Only a current breaker's cache is written: forget() may have run meanwhile.
      if (this.#breakers.get(addon.id) === breaker) this.#cache.set(key, data, data.cache);
      return { status: 'ok', data, cache: 'miss' };
    } catch (err) {
      const code = err instanceof AddonError ? err.code : 'unexpected';
      if (code === 'aborted') breaker.cancel(ticket);
      else if (isHealthFailure(err)) breaker.failure(ticket, retryAfterMs(err));
      else breaker.success(ticket);
      this.#logger.warn(
        { addonId: addon.id, host: addon.host, resource: path.resource, code },
        'addon request failed',
      );
      return { status: code === 'timeout' ? 'timeout' : 'error', errorCode: code };
    }
  }
}
