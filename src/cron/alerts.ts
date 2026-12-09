import type { Env } from "../env";
import { derivedStates } from "../lib/agreement";
import { type Claimed, claimDue, FAILED_ON_GITHUB, queueOp } from "../lib/enforce";
import { isGateable } from "../lib/gate";
import {
  alert,
  BROKEN_KEY,
  brokenRead,
  claimedAlerts,
  type DigestRow,
  matrixConfig,
  sendEach,
} from "../lib/matrix";
import { projectsChanged } from "../lib/projects";
import { DAY_MS, utcDay } from "../lib/time";

/** Alerts sent per run, keeping the job within its share of the cron's limits (plan 3.23 b). */
export const ALERTS_PER_RUN = 5;
/** The UTC hour whose run queues the daily digest (plan 3.23 a). */
export const DIGEST_HOUR = 5;

/** What the digest reads, with whether alerts are broken. */
interface DigestState {
  broken: string | null;
  gate: string;
  overrides: string;
  resign_required: number;
  grace: number;
  lapsed: number;
  failed: number;
  queued: number;
  honeypot: number;
  projects_sha256: string | null;
}

/**
 * Everything the digest says, in one statement (plan 3.23 b): yesterday's gate counts
 * and overrides per repo and kind, agreements waiting to be renewed, those that lapsed
 * in the last day, whether the cron has stored that yet or not, closes
 * that failed in the last day or still wait, yesterday's honeypot hits, and the project
 * list the newest contributor terms carry.
 */
function digestRead(db: D1Database, now: string): D1PreparedStatement {
  const today = utcDay(now);
  const yesterday = utcDay(Date.parse(now) - DAY_MS);
  const dayAgo = new Date(Date.parse(now) - DAY_MS).toISOString();
  return db
    .prepare(
      `${derivedStates("1")}
       SELECT
         (SELECT value FROM settings WHERE key = ?5) AS broken,
         (SELECT json_group_array(json_array(r.full_name, d.kind, d.outcome, d.n))
          FROM gate_daily d JOIN gate_repos r ON r.repo_id = d.repo_id
          WHERE d.day = ?2 AND d.subject = 'item') AS gate,
         (SELECT json_group_array(json_array(full_name, kind, 'overridden', n)) FROM (
            SELECT r.full_name, i.kind, COUNT(*) AS n
            FROM gate_items i JOIN gate_repos r ON r.repo_id = i.repo_id
            WHERE i.outcome = 'overridden' AND i.seen_at >= ?2 AND i.seen_at < ?3
            GROUP BY r.full_name, i.kind)) AS overrides,
         (SELECT COUNT(*) FROM states WHERE derived = 'resign_required') AS resign_required,
         (SELECT COUNT(*) FROM states WHERE derived = 'grace') AS grace,
         (SELECT COUNT(*) FROM states WHERE derived = 'lapsed')
           + (SELECT COUNT(*) FROM memberships WHERE state = 'removed'
              AND removed_reason = 'lapsed' AND state_since >= ?4) AS lapsed,
         (SELECT COUNT(*) FROM github_ops
          WHERE kind = 'gate_action' AND ${FAILED_ON_GITHUB} AND next_at >= ?4) AS failed,
         (SELECT COUNT(*) FROM github_ops WHERE kind = 'gate_action' AND status = 'queued') AS queued,
         (SELECT COALESCE(SUM(hits), 0) FROM honeypot_daily WHERE day = ?2) AS honeypot,
         -- Only contributor-terms versions carry the hash (the table's CHECK).
         (SELECT projects_sha256 FROM document_versions WHERE projects_sha256 IS NOT NULL
          ORDER BY version DESC LIMIT 1) AS projects_sha256`,
    )
    .bind(now, yesterday, today, dayAgo, BROKEN_KEY);
}

/** The digest alert from what `digestRead` found. Repos waiting for GitHub to name them are left out. */
async function digestAlert(s: DigestState) {
  const rows = [
    ...(JSON.parse(s.gate) as DigestRow[]),
    ...(JSON.parse(s.overrides) as DigestRow[]),
  ].filter(([repo]) => isGateable(repo));
  return alert("digest", {
    gate: rows,
    resign_required: s.resign_required,
    grace: s.grace,
    lapsed: s.lapsed,
    failed: s.failed,
    queued: s.queued,
    honeypot: s.honeypot,
    projects_changed: await projectsChanged(s.projects_sha256),
  });
}

/**
 * Sends the alerts that are due (plan 3.23 b and c), and at DIGEST_HOUR queues the
 * daily digest first, so it goes out in the same run. While alerts are broken, only the
 * digest hour's run tries, and only one. With Matrix not set up, it does nothing, so
 * alerts wait queued and no digests pile up. At most three D1 round trips: the read,
 * the digest and the claim, and the results. Returns how many it sent.
 */
export async function runAlerts(env: Env, now: string): Promise<number> {
  const config = matrixConfig(env);
  if (config === null) return 0;
  const db = env.DB;
  const digestDue = new Date(now).getUTCHours() === DIGEST_HOUR;
  const state = await (digestDue ? digestRead(db, now) : brokenRead(db)).first<DigestState>();
  const broken = state?.broken ?? null;
  const limit = broken === null ? ALERTS_PER_RUN : digestDue ? 1 : 0;
  if (limit === 0) return 0;
  const results = await db.batch([
    ...(digestDue && state !== null
      ? [queueOp(db, "matrix_send", await digestAlert(state), now)]
      : []),
    claimDue(db, "matrix_send", now, limit),
  ]);
  const claimed = (results.at(-1)?.results ?? []) as unknown as Claimed[];
  const { sent, writes } = await sendEach(
    db,
    config,
    env.PUBLIC_ORIGIN,
    claimedAlerts(claimed),
    broken !== null,
  );
  if (writes.length > 0) await db.batch(writes);
  return sent;
}
