import { getDb } from "@/lib/db";
import { logger } from "@/lib/logger";
import { pendingMigrations } from "@/server/services/health-service";

/**
 * Railway's health check (`healthcheckPath` in railway.json).
 *
 * Railway asks this once a new deployment is up, and sends it no traffic until
 * the answer is 200; the previous deployment keeps serving meanwhile. So the
 * one thing it must never do is answer 200 on a database that is behind the
 * code: that is what a deploy whose start command was lost looks like.
 *
 * Public, so it says which of the two it is and nothing more. The detail is in
 * the log.
 */
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  try {
    const pending = await pendingMigrations(getDb());
    if (pending.length === 0) return Response.json({ ok: true });
    logger.error({ pending }, "health: migrations are pending; this server started without db:migrate");
    return Response.json({ ok: false, reason: "migrations_pending" }, { status: 503 });
  } catch (error) {
    logger.error({ err: error }, "health: the database could not be asked");
    return Response.json({ ok: false, reason: "database_unreachable" }, { status: 503 });
  }
}
