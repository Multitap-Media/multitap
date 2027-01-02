// What a session plays (okf:architecture/playback-session): `media_json` holds
// what the engine's probe said of the source (container, codec, size, frame
// rate, …; no URL or name), so it survives a restart of Multitap as the tracks
// do. Null for the sessions there are. Same rules as 0001: erasable TypeScript
// only, never import from src/.
import type { Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('playback_sessions').addColumn('media_json', 'text').execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('playback_sessions').dropColumn('media_json').execute();
}
