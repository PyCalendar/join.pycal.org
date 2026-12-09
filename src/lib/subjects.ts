import { hmacSha256Hex } from "./crypto";

// The HMAC label that turns a person's key into their pid (schema comment on subjects.pid).
const PID_LABEL = "pid-v1";

/** Reads the pid of `githubId`, for a batch; `pidOf` takes it from the result. */
export function pidRead(db: D1Database, githubId: number): D1PreparedStatement {
  return db.prepare("SELECT pid FROM subjects WHERE github_id = ?").bind(githubId);
}

/** The pid `pidRead` found, or null when the person has no subject. */
export function pidOf(result: D1Result | undefined): string | null {
  return (result?.results[0] as { pid: string } | undefined)?.pid ?? null;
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
