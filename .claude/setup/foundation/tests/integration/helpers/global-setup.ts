import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import type { TestProject } from "vitest/node";

/**
 * The integration tier's global setup: ONE Postgres per run.
 *
 * Runs once, in Vitest's main process, before any integration file:
 *
 *   1. Adopts the server at TEST_DATABASE_URL, or starts one Testcontainers
 *      Postgres for the whole run, of the major in `.postgres-version`.
 *   2. Migrates from scratch, once, into a template database.
 *   3. Exports the server URL and the template name to the workers, through
 *      process.env (workers fork after this runs, so they inherit it, and so
 *      does any subprocess a test spawns) and through Vitest's provide().
 *
 * Each test file then clones the template into a database of its own in
 * beforeAll (tests/integration/helpers/database.ts), which is what lets files
 * run in parallel against one server. The container, when this started one,
 * stops in the returned teardown.
 *
 * The role behind TEST_DATABASE_URL needs CREATEDB. The database named in the
 * URL itself is only ever connected to, never migrated, never truncated.
 */

/**
 * The migrated database every file clones, under a name of this run's own.
 *
 * Two runs on one server (two sessions, or a watch run beside a full one) used
 * to share one name, and each began by dropping it WITH (FORCE): the second
 * took the template away from under the first. Postgres allows any database as
 * a template for its owner.
 */
export const TEMPLATE_DATABASE = `template_app_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

/** Did the server itself not answer? postgres.js puts the code on the error or on its cause. */
function serverIsDown(error: unknown): boolean {
  const code = (e: unknown) => (e as { code?: string } | undefined)?.code;
  const codes = [code(error), code((error as { cause?: unknown } | undefined)?.cause)];
  return codes.some((c) => c === "ECONNREFUSED" || c === "ENOTFOUND" || c === "CONNECT_TIMEOUT");
}

declare module "vitest" {
  export interface ProvidedContext {
    testDatabaseUrl: string;
    testTemplateDatabase: string;
  }
}

/** The same server, a different database. */
export function withDatabase(serverUrl: string, database: string): string {
  const url = new URL(serverUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

/**
 * The Postgres major the tests run against: `.postgres-version` at the
 * repository root, the one file CI's service, scripts/test-db.sh and the docs
 * read too. 18 when the file is absent, the same default CI applies; a value
 * that is not a bare major fails here rather than pulling a wrong image.
 */
export function postgresMajor(): string {
  let raw: string;
  try {
    raw = readFileSync(new URL("../../../.postgres-version", import.meta.url), "utf8");
  } catch {
    return "18";
  }
  const major = raw.split("\n")[0]?.trim() || "18";
  if (!/^\d+$/.test(major)) {
    throw new Error(`.postgres-version holds "${major}", which is not a Postgres major version.`);
  }
  return major;
}

async function startContainer(): Promise<{ url: string; stop: () => Promise<void> }> {
  const major = postgresMajor();
  try {
    // Imported lazily so a TEST_DATABASE_URL run never loads Testcontainers
    // (which probes for a Docker socket on import).
    const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
    const container = await new PostgreSqlContainer(`postgres:${major}-alpine`).start();
    return {
      url: container.getConnectionUri(),
      // Wrapped rather than returned directly: stop() resolves to a
      // StoppedTestContainer, and the caller's contract is Promise<void>.
      stop: async () => {
        await container.stop();
      },
    };
  } catch (cause) {
    // Testcontainers' own message ("Could not find a working container runtime
    // strategy") does not say what to do about it. Say the actionable thing.
    throw new Error(
      `Integration tests need a Postgres ${major} (from .postgres-version) and found neither.\n` +
        "  - TEST_DATABASE_URL is not set, and\n" +
        "  - Testcontainers could not reach a Docker daemon.\n" +
        "Fix either one:\n" +
        "  - start Docker, or\n" +
        "  - export TEST_DATABASE_URL=$(bash scripts/test-db.sh), which starts a throwaway\n" +
        `    cluster when initdb is installed, or point it at any Postgres ${major} whose role\n` +
        "    may CREATE DATABASE.\n" +
        "See docs/TESTING.md.",
      { cause },
    );
  }
}

async function buildTemplate(serverUrl: string): Promise<void> {
  const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
  try {
    // An adopted server may run a different major than CI's service. Say so
    // loudly rather than refuse: a local run on another major still tells the
    // developer something, but its green is not CI's green.
    const [row] = await admin<{ num: string }[]>`SELECT current_setting('server_version_num') AS num`;
    const running = String(Math.floor(Number(row?.num ?? 0) / 10000));
    const expected = postgresMajor();
    if (running !== expected) {
      console.warn(
        `\nIntegration tests are running against Postgres ${running}, but .postgres-version ` +
          `(and CI) says ${expected}. Results may differ from CI.\n`,
      );
    }

    await admin.unsafe(`CREATE DATABASE "${TEMPLATE_DATABASE}"`);
  } catch (cause) {
    if (serverIsDown(cause)) {
      throw new Error(
        "Nothing answers at TEST_DATABASE_URL: the Postgres it points at is not running.\n" +
          "Start one with: unset TEST_DATABASE_URL; export TEST_DATABASE_URL=$(bash scripts/test-db.sh)\n" +
          "(the script hands back a URL that is already set, without looking whether it answers).",
        { cause },
      );
    }
    throw new Error(
      `Could not create the template database "${TEMPLATE_DATABASE}" on TEST_DATABASE_URL.\n` +
        "The role in that URL needs CREATEDB (scripts/test-db.sh starts a cluster whose role has it).",
      { cause },
    );
  } finally {
    await admin.end({ timeout: 5 });
  }

  // Every environment must be able to migrate from scratch, so the test tier
  // exercises exactly that rather than a pre-built database. max: 1 because the
  // migrator takes an advisory lock and runs statements in order.
  const migrator = postgres(withDatabase(serverUrl, TEMPLATE_DATABASE), {
    max: 1,
    onnotice: () => {},
  });
  try {
    await migrate(drizzle(migrator), { migrationsFolder: "./drizzle" });
  } finally {
    // CREATE DATABASE ... TEMPLATE refuses while anyone is connected to the
    // template, so this connection must be gone before the first file clones.
    await migrator.end({ timeout: 5 });
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const configured = process.env.TEST_DATABASE_URL;

  let serverUrl: string;
  let stopContainer: (() => Promise<void>) | null = null;

  if (configured) {
    serverUrl = configured;
  } else {
    const container = await startContainer();
    serverUrl = container.url;
    stopContainer = container.stop;
  }

  await buildTemplate(serverUrl);

  process.env.TEST_DATABASE_URL = serverUrl;
  process.env.TEST_TEMPLATE_DATABASE = TEMPLATE_DATABASE;
  project.provide("testDatabaseUrl", serverUrl);
  project.provide("testTemplateDatabase", TEMPLATE_DATABASE);

  return async () => {
    if (stopContainer) return stopContainer();
    // An adopted server outlives the run, so the run cleans up after itself.
    const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS "${TEMPLATE_DATABASE}" WITH (FORCE)`);
    } finally {
      await admin.end({ timeout: 5 });
    }
  };
}
