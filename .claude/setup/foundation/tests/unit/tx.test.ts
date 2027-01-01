import { describe, expect, it, vi } from "vitest";
import { DrizzleQueryError } from "drizzle-orm/errors";
import type { DbClient } from "@/lib/db";
import { isUniqueViolation } from "@/lib/errors";
import { runSerializable } from "@/server/tx";

vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));

const driverError = (code: string) => Object.assign(new Error("driver"), { code });
/** What Drizzle throws when a query fails: the driver's error sits in `cause`. */
const wrapped = (code: string) => new DrizzleQueryError("select 1", [], driverError(code));

/** A database whose transactions fail with these errors first, then succeed. */
function dbThatFails(...errors: unknown[]) {
  const calls = { count: 0 };
  const db = {
    transaction: async (body: (tx: unknown) => Promise<unknown>) => {
      calls.count++;
      if (errors.length > 0) throw errors.shift();
      return body({});
    },
  } as unknown as DbClient;
  return { db, calls };
}

describe("runSerializable", () => {
  it.each(["40001", "40P01"])("replays on %s, also when Drizzle wrapped it", async (code) => {
    const { db, calls } = dbThatFails(wrapped(code), driverError(code));
    await expect(runSerializable(db, async () => "done")).resolves.toBe("done");
    expect(calls.count).toBe(3);
  });

  it("throws anything else at once", async () => {
    const { db, calls } = dbThatFails(wrapped("23503"));
    await expect(runSerializable(db, async () => "done")).rejects.toBeInstanceOf(DrizzleQueryError);
    expect(calls.count).toBe(1);
  });
});

describe("isUniqueViolation", () => {
  it("knows one that Drizzle wrapped", () => {
    expect(isUniqueViolation(driverError("23505"))).toBe(true);
    expect(isUniqueViolation(wrapped("23505"))).toBe(true);
    expect(isUniqueViolation(wrapped("23503"))).toBe(false);
    expect(isUniqueViolation("23505")).toBe(false);
  });
});
