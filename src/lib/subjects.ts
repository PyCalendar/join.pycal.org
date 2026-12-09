import { hmacSha256Hex } from "./crypto";

// The HMAC label that turns a person's key into their pid (schema comment on subjects.pid).
const PID_LABEL = "pid-v1";

/**
 * A new subject for `githubId`: a random key, the pid derived from it, and the INSERT
 * to put in the caller's write batch. Deleting the row later shreds the pid with it.
 */
export async function newSubject(
  db: D1Database,
  githubId: number,
  ts: string,
): Promise<{ pid: string; statement: D1PreparedStatement }> {
  const userKey = crypto.getRandomValues(new Uint8Array(32));
  const pid = await hmacSha256Hex(userKey, PID_LABEL);
  const statement = db
    .prepare("INSERT INTO subjects (github_id, user_key, pid, created_at) VALUES (?, ?, ?, ?)")
    .bind(githubId, userKey, pid, ts);
  return { pid, statement };
}
