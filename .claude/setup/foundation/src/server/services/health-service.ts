import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DbExecutor } from "@/lib/db";
import { lastAppliedMigration } from "@/server/repositories/migrations-repository";

/** Layer 2. Is this deployment fit to take traffic? */

type Journal = { entries: { when: number; tag: string }[] };

/** The migrations this build ships, from the journal db-migrate.ts applies. */
async function shippedMigrations(): Promise<Journal["entries"]> {
  const file = path.join(process.cwd(), "drizzle", "meta", "_journal.json");
  return (JSON.parse(await readFile(file, "utf8")) as Journal).entries;
}

/**
 * The tags of the migrations this build ships and this database lacks. Not
 * empty means the server was started without its deploy chain: nothing else
 * about such a deploy looks wrong until a query meets a missing column.
 */
export async function pendingMigrations(db: DbExecutor): Promise<string[]> {
  const applied = (await lastAppliedMigration(db)) ?? -Infinity;
  return (await shippedMigrations()).filter((entry) => entry.when > applied).map((entry) => entry.tag);
}
