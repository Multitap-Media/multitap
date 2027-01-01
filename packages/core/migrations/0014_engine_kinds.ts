// Engine kinds (okf:architecture/remux-engine): `kind` is the API an engine
// speaks; `deliveries_json` is what the operator lets it produce, null for
// everything its kind supports. Same rules as 0001: erasable TypeScript only,
// never import from src/.
import type { Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('engines')
    .addColumn('kind', 'text', (col) => col.notNull().defaultTo('rivulet'))
    .execute();
  await db.schema.alterTable('engines').addColumn('deliveries_json', 'text').execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('engines').dropColumn('deliveries_json').execute();
  await db.schema.alterTable('engines').dropColumn('kind').execute();
}
