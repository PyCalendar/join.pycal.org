import type { Env } from "../env";
import { purgeGate } from "../lib/enforce";
import { clockAt } from "../lib/github-app";
import { purgeAdminLinks } from "../lib/personal-data";
import { purgeSessions } from "../lib/session";
import { runAlerts } from "./alerts";
import { runChecks } from "./checks";
import { runOps } from "./ops";
import { runSafety } from "./safety";
import { runTimers } from "./timers";

/**
 * The site's one cron, set in wrangler.toml (plan 3.20, 3.4). The jobs read the clock
 * when they run, not when the run was due, so the audit log's times keep their order.
 * They run one after another, each within its share of the run's D1 statements, and
 * leave the rest for the next hour (plan 3.22 addendum A, 3.23 b). The op runner comes
 * after the safety pass, so it sends what the pass queued in the same run (plan 3.22,
 * 2.7). The security checks and then the alerts come last, so a close that just failed
 * for good, or a change the checks found, is reported at once (plan 3.25, 3.1). A failing
 * job doesn't stop the others, and the run still fails so Cloudflare records it.
 */
export async function scheduled(_controller: ScheduledController, env: Env): Promise<void> {
  const date = new Date();
  const now = date.toISOString();
  const clock = clockAt(date);
  const jobs = [
    () => purgeSessions(env.DB, now),
    () => purgeAdminLinks(env.DB, now),
    () => purgeGate(env.DB, now),
    () => runSafety(env, clock),
    () => runTimers(env.DB, now),
    () => runOps(env, clock),
    () => runChecks(env, clock),
    () => runAlerts(env, now),
  ];
  const failed: unknown[] = [];
  for (const job of jobs) {
    try {
      await job();
    } catch (err) {
      failed.push(err);
    }
  }
  if (failed.length > 0) throw new AggregateError(failed, "cron jobs failed");
}
