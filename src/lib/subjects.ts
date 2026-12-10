import { type AuditEntry, pidActor, withAudit } from "./audit";
import { hmacSha256Hex } from "./crypto";
import { firstOf } from "./d1";

// The HMAC label that turns a person's key into their pid (schema comment on subjects.pid).
const PID_LABEL = "pid-v1";

/** Reads the pid of `githubId`, for a batch; `pidOf` takes it from the result. */
export function pidRead(db: D1Database, githubId: number): D1PreparedStatement {
  return db.prepare("SELECT pid FROM subjects WHERE github_id = ?").bind(githubId);
}

/** The pid `pidRead` found, or null when the person has no subject. */
export function pidOf(result: D1Result | undefined): string | null {
  return firstOf<{ pid: string }>(result)?.pid ?? null;
}

/**
 * The pid of `githubId`, given `pid` as read from their subject (null when they have
 * none), and the statements for the caller's write batch. A person without a subject
 * gets one: a random key, the pid derived from it, and its INSERT. Deleting the row
 * later shreds the pid with it.
 */
export async function ensureSubject(
  db: D1Database,
  githubId: number,
  pid: string | null,
  ts: string,
): Promise<{ pid: string; statements: D1PreparedStatement[] }> {
  if (pid !== null) return { pid, statements: [] };
  const userKey = crypto.getRandomValues(new Uint8Array(32));
  const created = await hmacSha256Hex(userKey, PID_LABEL);
  const statement = db
    .prepare("INSERT INTO subjects (github_id, user_key, pid, created_at) VALUES (?, ?, ?, ?)")
    .bind(githubId, userKey, created, ts);
  return { pid: created, statements: [statement] };
}

/**
 * The person `githubId` acting, from the `pidRead` result of the caller's read batch:
 * their pid, their audit actor, and the statement creating their subject if they have none.
 */
export async function actingSubject(
  db: D1Database,
  githubId: number,
  pidResult: D1Result | undefined,
  ts: string,
): Promise<{ pid: string; actor: string; statements: D1PreparedStatement[] }> {
  const { pid, statements } = await ensureSubject(db, githubId, pidOf(pidResult), ts);
  return { pid, actor: pidActor(pid), statements };
}

/**
 * Writes `statements` as `githubId` doing `entry`, an admin's change with nothing to
 * decide first, audited with them as the actor.
 */
export function writeAs(
  db: D1Database,
  githubId: number,
  ts: string,
  entry: Omit<AuditEntry, "actor">,
  statements: D1PreparedStatement[],
): Promise<null> {
  return withAudit(db, ts, [pidRead(db, githubId)], async ([pidResult]) => {
    const acting = await actingSubject(db, githubId, pidResult, ts);
    return {
      result: null,
      change: {
        statements: [...acting.statements, ...statements],
        entries: [{ ...entry, actor: acting.actor }],
      },
    };
  });
}
