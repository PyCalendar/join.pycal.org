import { agreementPath, PRIVACY_POLICY } from "../config";
import { derivedStates } from "./agreement";
import { type AuditEntry, type PlainDecision, pidActor } from "./audit";
import { firstOf, rowsOf } from "./d1";
import { HOUR_MS } from "./time";

/** How often a person may download their own data (plan 3.28, 2.3). */
export const EXPORT_EVERY_MS = HOUR_MS;

/** The format a downloaded file says it's in, so a later one can be told apart. */
export const EXPORT_FORMAT = "join-export-v1";

/**
 * Whose data a request is about: the signed-in person or an admin's lookup by GitHub id,
 * or an admin's lookup by pid, to apply an erasure again after a restore (plan 3.28, 2.4.7).
 */
export type Who = { githubId: number } | { pid: string };

/** The subject `who` names, as a SQL condition on `subjects` with its value. */
function subjectWhere(who: Who): [string, number | string] {
  return "githubId" in who ? ["github_id = ?", who.githubId] : ["pid = ?", who.pid];
}

/** The throttle row a person's downloads are counted under. */
function exportKey(subjectId: number): string {
  return `export:${subjectId}`;
}

/** A person's subject, as the reads find it. */
interface SubjectRow {
  id: number;
  github_id: number;
  pid: string;
  created_at: string;
  state: string | null;
}

/**
 * The reads for a person's data, for one batch with the chain head (plan 3.28, 2.3):
 * their subject, whether they downloaded in the last EXPORT_EVERY_MS when `throttled`,
 * and the rest of what join keeps about them. The audit scan, the costly read, only runs
 * when the download isn't throttled.
 */
export function personalReads(
  db: D1Database,
  who: Who,
  now: string,
  throttled: boolean,
): D1PreparedStatement[] {
  const [where, value] = subjectWhere(who);
  const subject = `(SELECT id FROM subjects WHERE ${where})`;
  // derivedStates binds the time at ?1, so the person goes at ?2 there.
  const numbered = `(SELECT id FROM subjects WHERE ${where.replace("?", "?2")})`;
  const since = new Date(Date.parse(now) - EXPORT_EVERY_MS).toISOString();
  const recent = throttled
    ? `EXISTS (SELECT 1 FROM throttle WHERE key = 'export:' || ${subject} AND window_start > ?)`
    : "0";
  const recentBinds = throttled ? [value, since] : [];
  return [
    db
      .prepare(
        `SELECT s.id, s.github_id, s.pid, s.created_at, m.state FROM subjects s
         LEFT JOIN memberships m ON m.subject_id = s.id WHERE s.${where}`,
      )
      .bind(value),
    db.prepare(`SELECT ${recent} AS recent`).bind(...recentBinds),
    db
      .prepare(
        `${derivedStates(`subject_id = ${numbered}`)}
         SELECT state, state_since, removed_reason, derived, deadline, lapse_at FROM states`,
      )
      .bind(now, value),
    db
      .prepare(
        `SELECT d.doc_id, d.version, d.content_sha256, d.source_commit, d.published_at,
           d.material, g.signed_at, g.method
         FROM signatures g JOIN document_versions d ON d.id = g.doc_version_id
         WHERE g.subject_id = ${subject} ORDER BY g.signed_at, d.doc_id`,
      )
      .bind(value),
    db
      .prepare(
        `SELECT created_at, expires_at FROM sessions
         WHERE github_id = (SELECT github_id FROM subjects WHERE ${where})
         ORDER BY created_at`,
      )
      .bind(value),
    db
      .prepare(
        `SELECT json_extract(payload, '$.full_name') AS repo, json_extract(payload, '$.kind') AS kind,
           json_extract(payload, '$.number') AS number, json_extract(payload, '$.login') AS login,
           status
         FROM github_ops WHERE kind = 'gate_action'
           AND json_extract(payload, '$.author_id') = (SELECT github_id FROM subjects WHERE ${where})
         ORDER BY id`,
      )
      .bind(value),
    db
      .prepare(
        `SELECT seq, ts, actor, action, subject, data, prev_hash, hash FROM audit_log
         WHERE NOT ${recent} AND (subject = (SELECT pid FROM subjects WHERE ${where})
           OR actor = 'pid:' || (SELECT pid FROM subjects WHERE ${where}))
         ORDER BY seq`,
      )
      .bind(...recentBinds, value, value),
  ];
}

/** The person the reads found, or null when they have no subject. */
export function subjectOf(results: D1Result[]): SubjectRow | null {
  return firstOf<SubjectRow>(results[0]) ?? null;
}

/** Whether the reads found a download in the last EXPORT_EVERY_MS. */
export function exportedRecently(results: D1Result[]): boolean {
  return firstOf<{ recent: number }>(results[1])?.recent === 1;
}

/**
 * Everything join keeps about the person, as the downloaded file (plan 3.28, 2.3): never
 * their key or session hashes. Each signature links the exact text signed. The audit
 * rows keep their hashes, so they can be checked against the chain.
 */
export function exportFile(results: D1Result[], generatedAt: string, origin: string) {
  const [, , membership, signatures, sessions, closes, audit] = results;
  const person = subjectOf(results);
  return {
    format: EXPORT_FORMAT,
    generated_at: generatedAt,
    policy: PRIVACY_POLICY,
    person: person && {
      github_id: person.github_id,
      pid: person.pid,
      created_at: person.created_at,
    },
    agreement: firstOf(membership) ?? null,
    signatures: rowsOf<{ doc_id: string; version: number }>(signatures).map((g) => ({
      ...g,
      text: `${origin}${agreementPath(g.doc_id, g.version)}`,
    })),
    sessions: rowsOf(sessions),
    gate_closes: rowsOf(closes),
    audit: rowsOf<{ data: string }>(audit).map((r) => ({ ...r, data: JSON.parse(r.data) })),
  };
}

/** How a download or deletion is recorded: by the person, or by an admin for them. */
export type By = "self" | "admin";

/** The audit entry for a download of `person`'s data by `actor`. */
export function exportEntry(person: SubjectRow, actor: string, by: By): AuditEntry {
  return { actor, subject: person.pid, action: "subject.exported", data: { by } };
}

/**
 * Records a download (plan 3.28, 2.3): the audit row, and for the person's own download
 * the throttle row, purging other people's old ones as it goes.
 */
export function exportStatements(
  db: D1Database,
  person: SubjectRow,
  by: By,
  now: string,
): D1PreparedStatement[] {
  if (by === "admin") return [];
  const since = new Date(Date.parse(now) - EXPORT_EVERY_MS).toISOString();
  return [
    db
      .prepare(
        `INSERT INTO throttle (key, window_start, count) VALUES (?, ?, 1)
         ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1`,
      )
      .bind(exportKey(person.id), now),
    db.prepare("DELETE FROM throttle WHERE key LIKE 'export:%' AND window_start <= ?").bind(since),
  ];
}

/**
 * Deleting a person's data (plan 3.28, 2.4.3): their signatures, agreement, throttle row
 * and sessions, then their subject, which shreds their key, GitHub id and the link to
 * their pid. The audit log stays as it is. Child rows are deleted explicitly, so the
 * result doesn't depend on foreign keys cascading. Someone with no subject only has
 * the sessions of `githubId` to delete.
 */
export function eraseStatements(
  db: D1Database,
  person: SubjectRow | null,
  githubId: number | null,
): D1PreparedStatement[] {
  const signedIn = person?.github_id ?? githubId;
  const sessions =
    signedIn === null
      ? []
      : [db.prepare("DELETE FROM sessions WHERE github_id = ?").bind(signedIn)];
  if (person === null) return sessions;
  return [
    db.prepare("DELETE FROM signatures WHERE subject_id = ?").bind(person.id),
    db.prepare("DELETE FROM memberships WHERE subject_id = ?").bind(person.id),
    db.prepare("DELETE FROM github_ops WHERE subject_id = ?").bind(person.id),
    db.prepare("DELETE FROM throttle WHERE key = ?").bind(exportKey(person.id)),
    ...sessions,
    db.prepare("DELETE FROM subjects WHERE id = ?").bind(person.id),
  ];
}

/** The audit entry for deleting `person`'s data, by `actor`. */
export function eraseEntry(person: SubjectRow, actor: string, by: By): AuditEntry {
  return {
    actor,
    subject: person.pid,
    action: "subject.erased",
    data: { by, previous: person.state },
  };
}

/** What deleting the signed-in person's own data writes: audited when they have a subject. */
export function decideOwnErase(
  db: D1Database,
  githubId: number,
  results: D1Result[],
): PlainDecision<null> {
  const person = subjectOf(results);
  const statements = eraseStatements(db, person, githubId);
  if (person === null) return { result: null, plain: statements };
  return {
    result: null,
    change: { statements, entries: [eraseEntry(person, pidActor(person.pid), "self")] },
  };
}
