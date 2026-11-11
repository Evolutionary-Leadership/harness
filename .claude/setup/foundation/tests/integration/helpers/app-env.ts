import { closeDb } from "@/lib/db";
import { resetEnvCache } from "@/lib/env";

/** Every variable pointAppAt sets or clears, so restore can put each one back. */
const KEYS = ["DATABASE_URL", "BETTER_AUTH_SECRET", "BETTER_AUTH_URL", "ALLOW_SIGNUP"] as const;

/**
 * Points the app's lazy environment, database and auth singletons at one test
 * database, for tests that drive the app's own `getAuth()` rather than a
 * configuration built in the test.
 *
 * Returns a restore that closes the pool and puts every variable back exactly
 * as it was, so nothing leaks into a later test in the file or into a
 * subprocess one spawns with `process.env`. Call it in `afterAll` or a
 * `finally`, so a failed assertion cannot skip it.
 */
export function pointAppAt(url: string): () => Promise<void> {
  const saved = new Map(KEYS.map((key) => [key, process.env[key]]));
  process.env.DATABASE_URL = url;
  process.env.BETTER_AUTH_SECRET = "integration-test-secret-that-is-long-enough";
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  delete process.env.ALLOW_SIGNUP;
  resetEnvCache();

  return async () => {
    await closeDb();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetEnvCache();
  };
}
