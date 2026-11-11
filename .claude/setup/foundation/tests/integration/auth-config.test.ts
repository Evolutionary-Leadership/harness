import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { getAuth } from "@/lib/auth";
import * as schema from "@/lib/db/schema";
import { pointAppAt } from "./helpers/app-env";
import { setupIntegrationDb, type IntegrationDb } from "./helpers/database";

/**
 * The APP's auth configuration, against a real database.
 *
 * auth.test.ts proves what Better Auth does with a configuration it builds
 * itself, which keeps those tests free to vary options. This file proves the
 * configuration the app actually ships (`getAuth()` in src/lib/auth.ts) still
 * has the four properties docs/SECURITY.md claims, so a Better Auth upgrade or
 * an edit to that file cannot quietly drop one:
 *
 *   - passwords are hashed with argon2id (the custom hasher is still wired in)
 *   - sessions are database rows
 *   - the session cookie cache is off
 *   - revoking a session takes effect on the very next request
 *
 * The file runs in its own worker, so pointing the lazy env, database and auth
 * singletons at this file's database cannot leak into another file.
 */

let ctx!: IntegrationDb;
let restore: (() => Promise<void>) | undefined;

const PASSWORD = "a-real-password-123";

beforeAll(async () => {
  ctx = await setupIntegrationDb();
  restore = pointAppAt(ctx.url);
});

afterAll(async () => {
  await restore?.();
  await ctx?.teardown();
});

beforeEach(async () => {
  await ctx.reset();
});

async function signUpAndSignIn(email: string): Promise<{ cookies: string[]; token: string }> {
  const auth = getAuth();
  await auth.api.signUpEmail({ body: { name: "Config", email, password: PASSWORD } });
  const response = await auth.api.signInEmail({ body: { email, password: PASSWORD }, asResponse: true });
  expect(response.ok).toBe(true);
  const cookies = response.headers.getSetCookie();
  const body = (await response.json()) as { token: string };
  return { cookies, token: body.token };
}

/** The cookies a browser would send back: name=value only. */
function cookieHeader(setCookies: string[]): Headers {
  return new Headers({ cookie: setCookies.map((c) => c.split(";")[0]).join("; ") });
}

describe("the app's auth configuration", () => {
  it("stores an argon2id hash for an email-and-password account", async () => {
    await getAuth().api.signUpEmail({
      body: { name: "Hashed", email: "hashed@example.invalid", password: PASSWORD },
    });

    const [row] = await ctx.db
      .select({ password: schema.account.password })
      .from(schema.account)
      .innerJoin(schema.user, eq(schema.account.userId, schema.user.id))
      .where(eq(schema.user.email, "hashed@example.invalid"));

    expect(row?.password?.startsWith("$argon2id$")).toBe(true);
  });

  it("keeps the session as a database row", async () => {
    const { token } = await signUpAndSignIn("row@example.invalid");

    const rows = await ctx.db
      .select({ token: schema.session.token })
      .from(schema.session)
      .where(eq(schema.session.token, token));
    expect(rows).toHaveLength(1);
  });

  it("has the session cookie cache off, and sets no cached-session cookie", async () => {
    expect(getAuth().options.session?.cookieCache?.enabled).toBe(false);

    const { cookies } = await signUpAndSignIn("cache@example.invalid");
    const names = cookies.map((c) => c.split("=")[0]);
    expect(names.some((name) => name?.endsWith("session_token"))).toBe(true);
    // With the cookie cache on, Better Auth also sets a signed copy of the
    // session (`session_data`) that it trusts without reading the row.
    expect(names.some((name) => name?.includes("session_data"))).toBe(false);
  });

  it("fails a revoked session on the very next request", async () => {
    const auth = getAuth();
    const { cookies, token } = await signUpAndSignIn("revoke@example.invalid");
    const headers = cookieHeader(cookies);

    const before = await auth.api.getSession({ headers });
    expect(before?.user.email).toBe("revoke@example.invalid");

    // Better Auth's own revocation, the path a "sign out this device" takes.
    await auth.api.revokeSession({ headers, body: { token } });

    expect(await auth.api.getSession({ headers })).toBeNull();
  });
});
