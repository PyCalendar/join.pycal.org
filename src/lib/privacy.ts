import { BACKOFF_HOURS, KEPT_DAYS } from "./enforce";
import { LIFETIME_SECONDS } from "./session";
import { DAY_MS, HOUR_MS, SECOND_MS } from "./time";

/**
 * How long PyCalendar's privacy policy says this site keeps things, worked out from the
 * values the code keeps them by. The policy is on pycal.org, so a test pins these: when it
 * fails, update the policy's "How long we keep it" for join.pycal.org, then the test.
 */
export const KEPT = {
  // A session lasts its lifetime, then waits for the hourly cron to purge it.
  signInHours: (LIFETIME_SECONDS * SECOND_MS) / HOUR_MS + 1,
  checkDays: KEPT_DAYS.items,
  // A close that keeps failing is retried over the backoff, then purged after KEPT_DAYS.ops.
  closingDays:
    KEPT_DAYS.ops + Math.ceil((BACKOFF_HOURS.reduce((a, b) => a + b, 0) * HOUR_MS) / DAY_MS),
  // Cloudflare D1's Time Travel on Workers Free, which is always on (F187): deleted data
  // stays in backups this long.
  backupDays: 7,
  // How long the link from an admin's old code to their GitHub account outlives the
  // deletion of their data, after their last admin action (plan 3.30, decision 3).
  adminLinkYears: 3,
  // How long someone has to appeal a suspension or ban, from its confirmation (plan 3.31).
  banAppealDays: 30,
} as const;
