import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { GET } from "@/app/api/health/route";
import { pointAppAt } from "./helpers/app-env";
import { setupIntegrationDb, type IntegrationDb } from "./helpers/database";

/**
 * The health check, against a real migrated database and three broken ones.
 *
 * It is what keeps a deploy without its migrations from taking traffic, so the
 * cases that matter are the ones where everything else about the server works.
 */

let ctx!: IntegrationDb;
let restore: (() => Promise<void>) | undefined;

beforeAll(async () => {
  ctx = await setupIntegrationDb();
  restore = pointAppAt(ctx.url);
});

afterAll(async () => {
  await restore?.();
  await ctx?.teardown();
});

async function health(): Promise<{ status: number; body: unknown }> {
  const response = await GET();
  return { status: response.status, body: await response.json() };
}

describe("GET /api/health", () => {
  it("is 200 when every shipped migration is applied", async () => {
    expect(await health()).toEqual({ status: 200, body: { ok: true } });
  });

  it("is 503 when the newest migration is not", async () => {
    await ctx.db.execute(
      sql`UPDATE drizzle.__drizzle_migrations SET created_at = created_at - 1`,
    );
    expect(await health()).toEqual({ status: 503, body: { ok: false, reason: "migrations_pending" } });
    await ctx.db.execute(
      sql`UPDATE drizzle.__drizzle_migrations SET created_at = created_at + 1`,
    );
    expect((await health()).status).toBe(200);
  });

  it("is 503 on a database no migration ever ran on", async () => {
    await ctx.db.execute(sql`ALTER SCHEMA drizzle RENAME TO drizzle_away`);
    expect(await health()).toEqual({ status: 503, body: { ok: false, reason: "migrations_pending" } });
    await ctx.db.execute(sql`ALTER SCHEMA drizzle_away RENAME TO drizzle`);
  });

  it("is 503, not a crash, when the database cannot be reached", async () => {
    await restore?.();
    restore = pointAppAt("postgres://nobody@127.0.0.1:1/none");
    expect(await health()).toEqual({ status: 503, body: { ok: false, reason: "database_unreachable" } });
  });
});
