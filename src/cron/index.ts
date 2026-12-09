import type { Env } from "../env";
import { purgeSessions } from "../lib/session";
import { runTimers } from "./timers";

/**
 * The site's one cron, set in wrangler.toml (plan 3.20, 3.4). The jobs read the clock
 * when they run, not when the run was due, so the audit log's times keep their order.
 * A failing job doesn't stop the others, and the run still fails so Cloudflare records it.
 */
export async function scheduled(_controller: ScheduledController, env: Env): Promise<void> {
  const now = new Date().toISOString();
  const results = await Promise.allSettled([runTimers(env.DB, now), purgeSessions(env.DB, now)]);
  const failed = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
  if (failed.length > 0) throw new AggregateError(failed, "cron jobs failed");
}
