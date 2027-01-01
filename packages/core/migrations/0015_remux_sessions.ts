// Remux sessions (okf:architecture/remux-engine): `remux_json` holds what a
// session on an engine of kind `stremio` is made of (codecs, tracks and
// length, no URL), so it survives a restart of Multitap. Null for every other
// session. Same rules as 0001: erasable TypeScript only, never import from src/.
import type { Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('engine_sessions').addColumn('remux_json', 'text').execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('engine_sessions').dropColumn('remux_json').execute();
}
