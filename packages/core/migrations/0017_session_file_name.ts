// The name of the file a session plays (okf:architecture/playback-session), as
// its addon gave it, without any path. Null for the sessions there are. Same
// rules as 0001: erasable TypeScript only, never import from src/.
import type { Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('playback_sessions').addColumn('file_name', 'text').execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('playback_sessions').dropColumn('file_name').execute();
}
