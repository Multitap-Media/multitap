/**
 * Engine releases an engine hasn't confirmed (okf:architecture/engine-retention):
 * the `engine_sessions` row stays pending and is retried with backoff until
 * the engine says the session is gone. Shared by the modules of every kind.
 */
import { sql } from 'kysely';
import type { EngineKind } from '@multitap/api';
import type { Db } from '../db/index.ts';
import type { Clock } from '../lib/clock.ts';
import type { Logger } from '../log.ts';
import type { EngineHandle } from './module.ts';
import type { EngineRegistry } from './registry.ts';

export interface EngineReleasesOptions {
  db: Db;
  registry: Pick<EngineRegistry, 'isOnline'>;
  logger: Logger;
  clock: Clock;
  /** Whose sessions these are. `rivulet` also ends those of engines that no longer exist. */
  kind: EngineKind;
  /** Resolves once the engine has no such session; rejects when it doesn't say so. */
  deleteOnEngine: (handle: EngineHandle) => Promise<void>;
  /** First retry after this long; doubles per failure. Default 60 s. */
  retryBaseMs?: number | undefined;
  /** Longest wait between retries. Default 5 min. */
  retryMaxMs?: number | undefined;
}

export class EngineReleases {
  readonly #o: EngineReleasesOptions;
  readonly #retryBaseMs: number;
  readonly #retryMaxMs: number;

  constructor(options: EngineReleasesOptions) {
    this.#o = options;
    this.#retryBaseMs = options.retryBaseMs ?? 60_000;
    this.#retryMaxMs = Math.max(this.#retryBaseMs, options.retryMaxMs ?? 5 * 60_000);
  }

  /** Retries the pending releases that are due, skipping engines the health check sees offline. */
  async retry(): Promise<{ released: number; pending: number }> {
    const { registry, logger } = this.#o;
    const due = await this.#pending()
      .select(['engine_id', 'sid'])
      .where('release_next_at', '<=', this.#o.clock())
      .orderBy('release_next_at')
      .execute();
    let released = 0;
    for (const row of due) {
      if (registry.isOnline(row.engine_id) === false) continue;
      const handle: EngineHandle = { engineId: row.engine_id, sid: row.sid };
      try {
        await this.#o.deleteOnEngine(handle);
      } catch (err) {
        const attempts = await this.markPending(handle);
        logger.debug(
          { err, engineId: row.engine_id, sid: row.sid, attempts },
          'engine release retry failed',
        );
        continue;
      }
      await this.forget(handle);
      released += 1;
      logger.info({ engineId: row.engine_id, sid: row.sid }, 'engine session released on retry');
    }
    const { pending } = await this.#pending()
      .select((eb) => eb.fn.countAll<number>().as('pending'))
      .executeTakeFirstOrThrow();
    return { released, pending };
  }

  #pending() {
    const { db, kind } = this.#o;
    const query = db.selectFrom('engine_sessions').where('release_pending_since', 'is not', null);
    return kind === 'rivulet'
      ? query.where(
          'engine_id',
          'not in',
          db.selectFrom('engines').select('id').where('kind', '!=', kind),
        )
      : query.where(
          'engine_id',
          'in',
          db.selectFrom('engines').select('id').where('kind', '=', kind),
        );
  }

  /** Records a failed release attempt and schedules the next; returns the attempts so far. */
  async markPending(handle: EngineHandle): Promise<number> {
    const { db, clock } = this.#o;
    const now = clock();
    const row = await db
      .selectFrom('engine_sessions')
      .select('release_attempts')
      .where('engine_id', '=', handle.engineId)
      .where('sid', '=', handle.sid)
      .executeTakeFirst();
    if (row === undefined) return 0;
    const attempts = row.release_attempts + 1;
    const wait = Math.min(this.#retryBaseMs * 2 ** Math.min(attempts - 1, 30), this.#retryMaxMs);
    await db
      .updateTable('engine_sessions')
      .set({
        release_pending_since: sql<number>`coalesce(release_pending_since, ${now})`,
        release_attempts: attempts,
        release_next_at: now + wait,
      })
      .where('engine_id', '=', handle.engineId)
      .where('sid', '=', handle.sid)
      .execute();
    return attempts;
  }

  /** Deletes the session's row. */
  async forget(handle: EngineHandle): Promise<void> {
    await this.#o.db
      .deleteFrom('engine_sessions')
      .where('engine_id', '=', handle.engineId)
      .where('sid', '=', handle.sid)
      .execute();
  }
}
