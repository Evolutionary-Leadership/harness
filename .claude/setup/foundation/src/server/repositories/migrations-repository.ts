import { sql } from "drizzle-orm";
import type { DbExecutor } from "@/lib/db";

/**
 * Layer 1. The only module that reads the migrator's own table.
 *
 * `drizzle.__drizzle_migrations` is written by scripts/db-migrate.ts and by
 * nothing else. `created_at` holds the `when` of the journal entry it applied,
 * which is the value the migrator itself compares to decide what is pending.
 */

/** The newest applied migration's `when`, or null when none ever ran here. */
export async function lastAppliedMigration(db: DbExecutor): Promise<number | null> {
  const [table] = await db.execute<{ name: string | null }>(
    sql`SELECT to_regclass('drizzle.__drizzle_migrations')::text AS name`,
  );
  if (!table?.name) return null;
  const [row] = await db.execute<{ last: string | null }>(
    sql`SELECT max(created_at)::text AS last FROM drizzle.__drizzle_migrations`,
  );
  return row?.last ? Number(row.last) : null;
}
