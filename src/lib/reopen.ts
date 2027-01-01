// Reopening an item the gate closed, once its author agrees.
import { isKind, type Kind, PATHS } from "../config";
import { hasAgreed, type Standing } from "./agreement";
import { type AuditEntry, type Decision, pidActor } from "./audit";
import { activeBan } from "./bans";
import { firstOf } from "./d1";
import { type ReopenAction, reopenKey } from "./enforce";

/** An item someone came to reopen. */
export interface ReopenTarget {
  repo: number;
  kind: Kind;
  number: number;
}

/**
 * The item `fields` name, from a route's parts or a form's `from_` fields, or null when
 * they're missing or malformed.
 */
export function targetOf(fields: Record<string, unknown>): ReopenTarget | null {
  const repo = String(fields.from_repo ?? fields.repo ?? "");
  const kind = String(fields.from_kind ?? fields.kind ?? "");
  const number = String(fields.from_number ?? fields.number ?? "");
  if (!/^[0-9]{1,12}$/.test(repo) || !isKind(kind) || !/^[1-9][0-9]{0,9}$/.test(number)) {
    return null;
  }
  return { repo: Number(repo), kind, number: Number(number) };
}

/** The person's newest reopen, for /status; kept until the ops purge. */
export function latestReopenRead(db: D1Database, githubId: number): D1PreparedStatement {
  return db
    .prepare(
      `SELECT o.status, o.last_error, o.payload, r.full_name
       FROM github_ops o
       LEFT JOIN gate_repos r ON r.repo_id = json_extract(o.payload, '$.repo_id')
       WHERE o.kind = 'reopen' AND o.subject_id = (SELECT id FROM subjects WHERE github_id = ?)
       ORDER BY o.id DESC LIMIT 1`,
    )
    .bind(githubId);
}

/** A reopen as /status shows it. */
export interface ReopenStatus {
  status: string;
  last_error: string | null;
  payload: string;
  full_name: string | null;
}

/** Where `/thanks` says a reopen is on its way. */
export function thanksFromPath(t: ReopenTarget): string {
  return `${PATHS.thanks}${PATHS.from}/${t.repo}/${t.kind}/${t.number}`;
}

/** The repo and what the gate decided about the item, for the agreement's read batch. */
export function reopenTargetRead(db: D1Database, t: ReopenTarget): D1PreparedStatement {
  return db
    .prepare(
      `SELECT r.installation_id, r.full_name, r.reopen_on_join, i.outcome
       FROM gate_repos r
       LEFT JOIN gate_items i ON i.repo_id = r.repo_id AND i.kind = ? AND i.number = ?
       WHERE r.repo_id = ? AND r.status = 'installed' AND r.public = 1`,
    )
    .bind(t.kind, t.number, t.repo);
}

export interface TargetRow {
  installation_id: number;
  full_name: string;
  reopen_on_join: number;
  outcome: string | null;
}

/**
 * The op that reopens `t` for the person, and its audit entry. The op names them by their
 * subject, never their GitHub id; each person queues an item once, so someone else using
 * the link can't take the author's place.
 */
function queueReopen(
  db: D1Database,
  githubId: number,
  t: ReopenTarget,
  row: TargetRow,
  actor: string,
  subject: string | null,
  ts: string,
): { statements: D1PreparedStatement[]; entries: AuditEntry[] } {
  const key = reopenKey(t.repo, t.kind, t.number);
  const action: ReopenAction = {
    key,
    installation_id: row.installation_id,
    repo_id: t.repo,
    full_name: row.full_name,
    kind: t.kind,
    number: t.number,
  };
  const queue = db
    .prepare(
      `INSERT INTO github_ops (kind, subject_id, payload, next_at, created_at)
       SELECT 'reopen', (SELECT id FROM subjects WHERE github_id = ?), ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM github_ops WHERE kind = 'reopen' AND status = 'queued'
                         AND json_extract(payload, '$.key') = ?
                         AND subject_id = (SELECT id FROM subjects WHERE github_id = ?))`,
    )
    .bind(githubId, JSON.stringify(action), ts, ts, key, githubId);
  return {
    statements: [queue],
    entries: [
      {
        actor,
        subject,
        action: "gate.reopen_queued",
        data: { repo_id: t.repo, kind: t.kind, number: t.number },
      },
    ],
  };
}

/** Whether the gate closed `t` on a repo that reopens, so a reopen of it may be queued. */
export function reopenable(row: TargetRow | undefined): row is TargetRow {
  return row !== undefined && row.reopen_on_join === 1 && row.outcome === "closed";
}

export type ReopenRequestOutcome = "queued" | "nothing" | "not-agreed" | "banned";

/**
 * Decides a "Reopen it" request from someone who has already agreed and follows a gate
 * comment's link: queues the reopen when the item can be reopened, and nothing otherwise.
 * The op runner still checks, before sending, that they opened it and it's still closed.
 */
export function decideReopenRequest(
  db: D1Database,
  githubId: number,
  t: ReopenTarget,
  s: Standing,
  target: D1Result | undefined,
  ts: string,
): Decision<ReopenRequestOutcome> {
  if (activeBan(s.bans, ts)) return { result: "banned" };
  if (!hasAgreed(s) || s.pid === null) return { result: "not-agreed" };
  const row = firstOf<TargetRow>(target);
  if (!reopenable(row)) return { result: "nothing" };
  const actor = pidActor(s.pid);
  return { result: "queued", change: queueReopen(db, githubId, t, row, actor, s.pid, ts) };
}
