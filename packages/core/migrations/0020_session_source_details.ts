// What a session tells of its source beyond the file (okf:architecture/playback-session):
// how its addon listed it, and why its video isn't copied. Null for the
// sessions there are. Same rules as 0001: erasable TypeScript only, never
// import from src/.
import type { Kysely } from 'kysely';

const COLUMNS = ['chosen_source_json', 'not_remuxed_json'];

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const column of COLUMNS) {
    await db.schema.alterTable('playback_sessions').addColumn(column, 'text').execute();
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const column of COLUMNS) {
    await db.schema.alterTable('playback_sessions').dropColumn(column).execute();
  }
}
