// An addon can be marked as a provider of local content (okf:concept/source-ranking):
// its sources rank above everything else. The addons there are stay unmarked.
// Same rules as 0001: erasable TypeScript only, never import from src/.
import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('addons')
    .addColumn('local', 'integer', (col) =>
      col
        .notNull()
        .defaultTo(0)
        .check(sql`local in (0, 1)`),
    )
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('addons').dropColumn('local').execute();
}
