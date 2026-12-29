import {
  agreementPath,
  isSignedDocId,
  PRIVACY_POLICY,
  REQUIRED_DOCS,
  RETIRED_DOCS,
} from "../config";
import { copy, fillText } from "../copy";
import { derivedStates } from "./agreement";
import { type AuditEntry, type PlainDecision, pidActor } from "./audit";
import { type BanRow, banState, bansRead, purgeBansStatement } from "./bans";
import { firstOf, rowsOf } from "./d1";
import { SKIPPED } from "./enforce";
import { describe, isRetired, type LogRow, sentenceText } from "./plain-data";
import { KEPT } from "./privacy";
import { addUtcYears, HOUR_MS, utcDay } from "./time";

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

/**
 * The person's GitHub id as a SQL expression with its one value. A pid finds it through the
 * person's subject, or through a kept admin link once the subject is gone (plan 3.30).
 */
function githubOf(who: Who): [string, number | string] {
  if ("githubId" in who) return ["?", who.githubId];
  return [
    `(SELECT y.github_id FROM (SELECT ? AS v) x
       JOIN (SELECT github_id, pid FROM subjects UNION ALL SELECT github_id, pid FROM admin_links) y
         ON y.pid = x.v LIMIT 1)`,
    who.pid,
  ];
}

/** The old codes kept as an admin's for the person `who` names (plan 3.30, 2.6). */
export function linksRead(db: D1Database, who: Who): D1PreparedStatement {
  const [githubWhere, githubValue] = githubOf(who);
  return db
    .prepare(
      `SELECT pid, last_admin_at, keep_until FROM admin_links
       WHERE github_id = ${githubWhere} ORDER BY last_admin_at`,
    )
    .bind(githubValue);
}

/** The throttle row a person's downloads are counted under. */
function exportKey(subjectId: number): string {
  return `export:${subjectId}`;
}

/** A person's subject, as the reads find it. */
export interface SubjectRow {
  id: number;
  github_id: number;
  pid: string;
  created_at: string;
  state: string | null;
}

/** What the reads guard against: repeated downloads, repeated views, or nothing. */
export type Guard = "export" | "view" | "none";

/**
 * How many times a day one person's log is read for the data page (plan 3.29, 2.4). Each
 * read scans the whole log, which counts against D1's daily rows read (F198).
 */
export const VIEW_LIMIT = 30;

/** The throttle row a person's views of their data are counted under, by subject. */
const VIEW_PREFIX = "view:";

/**
 * The reads for a person's data, for one batch (plan 3.28, 2.3; 3.29, 2.1): their
 * subject, whether `guard` holds them back, their agreement, signatures, sign-ins, gate
 * closes about their items, the log rows about them or by them, and repo names for the
 * log. The log scan, the costly read, runs only for someone with a subject and only when
 * `guard` lets it. With `guard` "view", the batch also counts this view.
 */
export function personalReads(
  db: D1Database,
  who: Who,
  now: string,
  guard: Guard,
  macs: string[] = [],
): D1PreparedStatement[] {
  const [where, value] = subjectWhere(who);
  const subject = `(SELECT id FROM subjects WHERE ${where})`;
  // derivedStates binds the time at ?1, so the person goes at ?2 there.
  const numbered = `(SELECT id FROM subjects WHERE ${where.replace("?", "?2")})`;
  // Sign-ins and gate closes are kept by GitHub id, so a person with no subject has them too.
  const [githubWhere, githubValue] = githubOf(who);
  const day = utcDay(now);
  const [recent, recentBinds]: [string, unknown[]] =
    guard === "export"
      ? [
          `EXISTS (SELECT 1 FROM throttle WHERE key = 'export:' || ${subject} AND window_start > ?)`,
          [value, new Date(Date.parse(now) - EXPORT_EVERY_MS).toISOString()],
        ]
      : guard === "view"
        ? [
            `(SELECT COALESCE(SUM(count), 0) FROM throttle
              WHERE key = '${VIEW_PREFIX}' || ${subject} AND window_start >= ?) >= ${VIEW_LIMIT}`,
            [value, day],
          ]
        : ["0", []];
  const reads = [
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
        `SELECT github_id, created_at, expires_at FROM sessions
         WHERE github_id = ${githubWhere} ORDER BY created_at`,
      )
      .bind(githubValue),
    db
      .prepare(
        `SELECT json_extract(payload, '$.full_name') AS repo, json_extract(payload, '$.kind') AS kind,
           json_extract(payload, '$.number') AS number, json_extract(payload, '$.login') AS login,
           status, created_at,
           CASE WHEN last_error LIKE 'cancelled:%' THEN substr(last_error, 11) END AS cancelled
         FROM github_ops WHERE kind = 'gate_action'
           AND json_extract(payload, '$.author_id') = ${githubWhere}
         ORDER BY id`,
      )
      .bind(githubValue),
    // The first two terms refer to no table, so SQLite checks them once before scanning (F206).
    // The person's codes: their current one, and any old ones kept as an admin's (plan 3.30,
    // 2.6). Only an admin's lookup reads the log for someone with old codes alone.
    db
      .prepare(
        `WITH mine(p) AS (SELECT pid FROM subjects WHERE ${where}
           UNION SELECT pid FROM admin_links WHERE github_id = ${githubWhere})
         SELECT seq, ts, actor, action, subject, data, prev_hash, hash FROM audit_log
         WHERE NOT ${recent} AND ${guard === "none" ? "EXISTS (SELECT 1 FROM mine)" : `EXISTS (SELECT 1 FROM subjects WHERE ${where})`}
           AND (subject IN (SELECT p FROM mine) OR actor IN (SELECT 'pid:' || p FROM mine))
         ORDER BY seq`,
      )
      .bind(value, githubValue, ...recentBinds, ...(guard === "none" ? [] : [value])),
    db.prepare("SELECT repo_id, full_name FROM gate_repos"),
    linksRead(db, who),
    // Suspensions and bans under the person's fingerprints (plan 3.31, 2.4).
    bansRead(db, macs),
    // Reopens the person asked for by agreeing (plan 3.32, 2.3).
    db
      .prepare(
        `SELECT json_extract(payload, '$.full_name') AS repo, json_extract(payload, '$.kind') AS kind,
           json_extract(payload, '$.number') AS number, status, created_at,
           CASE WHEN last_error LIKE '${SKIPPED}%' THEN substr(last_error, ${SKIPPED.length + 1}) END
             AS skipped
         FROM github_ops WHERE kind = 'reopen' AND subject_id = ${subject} ORDER BY id`,
      )
      .bind(value),
  ];
  if (guard !== "view") return reads;
  // Batch statements run in order, so the check above saw the count before this view.
  return [
    ...reads,
    db
      .prepare(
        `INSERT INTO throttle (key, window_start, count)
         SELECT '${VIEW_PREFIX}' || id, ?, 1 FROM subjects WHERE ${where} AND true
         ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1`,
      )
      .bind(day, value),
    db
      .prepare(`DELETE FROM throttle WHERE key LIKE '${VIEW_PREFIX}%' AND window_start < ?`)
      .bind(day),
  ];
}

/** The person the reads found, or null when they have no subject. */
export function subjectOf(results: D1Result[]): SubjectRow | null {
  return firstOf<SubjectRow>(results[0]) ?? null;
}

/** Whether the reads' guard held the person back: a recent download, or too many views. */
export function heldBack(results: D1Result[]): boolean {
  return firstOf<{ recent: number }>(results[1])?.recent === 1;
}

/** A row of the log as the reads find it, with its hashes. */
export interface AuditRowOut extends LogRow {
  prev_hash: string;
  hash: string;
}

/** Everything the reads found, ready for the page or the file. */
export interface PersonalData {
  person: SubjectRow | null;
  heldBack: boolean;
  agreement: Record<string, unknown> | null;
  signatures: (Record<string, unknown> & { doc_id: string; version: number; signed_at: string })[];
  sessions: { github_id: number; created_at: string; expires_at: string }[];
  closes: {
    repo: string;
    kind: string;
    number: number;
    login: string;
    status: string;
    created_at: string;
    cancelled: string | null;
  }[];
  audit: AuditRowOut[];
  repos: Map<number, string>;
  /** Old codes kept as an admin's after a deletion (plan 3.30, 2.6). */
  links: AdminLink[];
  /** Suspensions and bans of the person's account, proposed ones too (plan 3.31). */
  bans: BanRow[];
  /** Reopens the person asked for by agreeing (plan 3.32). */
  reopens: {
    repo: string;
    kind: string;
    number: number;
    status: string;
    created_at: string;
    skipped: string | null;
  }[];
}

/** An old code kept as an admin's after their data was deleted. */
export interface AdminLink {
  pid: string;
  last_admin_at: string;
  keep_until: string;
}

export function personalData(results: D1Result[]): PersonalData {
  const [, , agreement, signatures, sessions, closes, audit, repos, links, bans, reopens] = results;
  return {
    person: subjectOf(results),
    heldBack: heldBack(results),
    agreement: firstOf<Record<string, unknown>>(agreement) ?? null,
    signatures: rowsOf(signatures),
    sessions: rowsOf(sessions),
    closes: rowsOf(closes),
    audit: rowsOf<Omit<AuditRowOut, "data"> & { data: string }>(audit).map((r) => ({
      ...r,
      data: JSON.parse(r.data) as Record<string, unknown>,
    })),
    repos: new Map(
      rowsOf<{ repo_id: number; full_name: string }>(repos).map((r) => [r.repo_id, r.full_name]),
    ),
    links: rowsOf<AdminLink>(links),
    bans: rowsOf<BanRow>(bans),
    reopens: rowsOf(reopens),
  };
}

/** Every code that stands for the person: their current one, and old ones kept as an admin's. */
export function personPids(data: PersonalData): string[] {
  return [...(data.person ? [data.person.pid] : []), ...data.links.map((l) => l.pid)];
}

/** What the downloaded file says about itself (plan 3.29, Section 4). */
function aboutFile() {
  const f = copy.dataFile;
  const { retiredNote, ...codes } = f.codes;
  const fill = (text: string) =>
    fillText(text, { hours: KEPT.signInHours, days: KEPT.closingDays });
  return {
    fields: Object.fromEntries(Object.entries(f.fields).map(([k, v]) => [k, fill(v)])),
    codes: {
      ...codes,
      doc_id: Object.fromEntries(
        [...REQUIRED_DOCS, ...RETIRED_DOCS].map((doc) => [
          doc,
          isRetired(doc) ? `${copy.docNames[doc]}. ${retiredNote}` : `${copy.docNames[doc]}.`,
        ]),
      ),
    },
  };
}

/**
 * Everything join keeps about the person, as the downloaded file (plan 3.28, 2.3; 3.29,
 * 2.5): never their key or session hashes. It explains itself in `about`, and each log
 * row says what it means. Each signature links the exact text signed, and the log rows
 * keep their hashes, so they can be checked against the chain. Fields are only ever
 * added under the same format name.
 */
export function exportFile(data: PersonalData, generatedAt: string, origin: string) {
  const ctx = { pids: personPids(data), repos: data.repos, origin };
  return {
    format: EXPORT_FORMAT,
    generated_at: generatedAt,
    policy: PRIVACY_POLICY,
    person: data.person && {
      github_id: data.person.github_id,
      pid: data.person.pid,
      created_at: data.person.created_at,
    },
    agreement: data.agreement,
    signatures: data.signatures.map((g) => ({
      ...g,
      name: isSignedDocId(g.doc_id) ? copy.docNames[g.doc_id] : g.doc_id,
      retired: isRetired(g.doc_id),
      text: `${origin}${agreementPath(g.doc_id, g.version)}`,
    })),
    sessions: data.sessions,
    gate_closes: data.closes,
    gate_reopens: data.reopens,
    audit: data.audit.map((r) => ({ ...r, says: sentenceText(describe(r, ctx)) })),
    kept_admin_codes: data.links,
    // Never which admins decided, nor which key made the fingerprint (plan 3.31, 2.4).
    bans: data.bans.map((b) => ({
      id_mac: b.id_mac,
      basis: b.basis,
      clause: b.clause,
      level: b.ladder_level,
      case_ref: b.case_ref,
      conduct_date: b.conduct_date,
      proposed_at: b.created_at,
      confirmed_at: b.confirmed_at,
      ends: b.expires_at,
      appeal_until: b.appeal_until,
      appeal_received_at: b.appeal_received_at,
      appeal_outcome: b.appeal_outcome,
      state: banState(b, generatedAt),
    })),
    // Last, so the person's own data comes first.
    about: aboutFile(),
  };
}

/** How a download or deletion is recorded: by the person, or by an admin for them. */
export type By = "self" | "admin";

/** What was downloaded: the file programs read, or the same data as a page to read. */
export type ExportForm = "json" | "page";

/**
 * The audit entry for a download, by `actor`, of the data of the person whose code is
 * `subject`. A row without `form` means the file (plan 3.29, 2.6).
 */
export function exportEntry(
  subject: string,
  actor: string,
  by: By,
  form: ExportForm = "json",
): AuditEntry {
  const data = form === "json" ? { by } : { by, form };
  return { actor, subject, action: "subject.exported", data };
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
  link: KeptLink | null = null,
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
    db
      .prepare("DELETE FROM throttle WHERE key IN (?, ?)")
      .bind(exportKey(person.id), `${VIEW_PREFIX}${person.id}`),
    ...sessions,
    // An admin's code stays linked to their GitHub account for a while (plan 3.30, 2.3).
    ...(link === null
      ? []
      : [
          db
            .prepare(
              `INSERT INTO admin_links (pid, github_id, last_admin_at, keep_until, created_at)
               VALUES (?, ?, ?, ?, ?) ON CONFLICT (pid) DO NOTHING`,
            )
            .bind(person.pid, person.github_id, link.lastAdminAt, link.keepUntil, link.now),
        ]),
    db.prepare("DELETE FROM subjects WHERE id = ?").bind(person.id),
  ];
}

/**
 * The audit entry for deleting `person`'s data, by `actor`. It says when an admin's code
 * stays linked, so the log shows a link exists (plan 3.30, decision 10).
 */
export function eraseEntry(person: SubjectRow, actor: string, by: By, kept: boolean): AuditEntry {
  const data = { by, previous: person.state };
  return {
    actor,
    subject: person.pid,
    action: "subject.erased",
    data: kept ? { ...data, kept: true } : data,
  };
}

/** How long an admin's code stays linked once their data is deleted. */
export interface KeptLink {
  lastAdminAt: string;
  keepUntil: string;
  now: string;
}

/**
 * When the person whose subject `who` names last did something as an admin: the newest
 * log entry they wrote that isn't about themselves (plan 3.30, 2.2, F215). It scans the
 * whole log, so it only runs when data is deleted.
 */
export function adminLastRead(db: D1Database, who: Who): D1PreparedStatement {
  const [where, value] = subjectWhere(who);
  const pid = `(SELECT pid FROM subjects WHERE ${where})`;
  return db
    .prepare(
      `SELECT MAX(ts) AS last FROM audit_log
       WHERE EXISTS (SELECT 1 FROM subjects WHERE ${where})
         AND actor = 'pid:' || ${pid} AND (subject IS NULL OR subject <> ${pid})`,
    )
    .bind(value, value, value);
}

/** The link to keep for someone who last acted as an admin at `last`, or null for no link. */
export function keptLink(result: D1Result | undefined, now: string): KeptLink | null {
  const last = firstOf<{ last: string | null }>(result)?.last ?? null;
  if (last === null) return null;
  const keepUntil = addUtcYears(last, KEPT.adminLinkYears);
  return keepUntil > now ? { lastAdminAt: last, keepUntil, now } : null;
}

/** Deletes the admin links whose time is up (plan 3.30, 2.4). */
export function purgeAdminLinks(db: D1Database, now: string): Promise<D1Result> {
  return adminLinksPurge(db, now).run();
}

function adminLinksPurge(db: D1Database, now: string): D1PreparedStatement {
  return db.prepare("DELETE FROM admin_links WHERE keep_until <= ?").bind(now);
}

/**
 * The cron's purge of what's kept past a deletion: admin links whose time is up, and
 * bans that are over or were never confirmed (plan 3.31, 2.9), in one round trip.
 */
export function purgeKept(db: D1Database, now: string): Promise<D1Result[]> {
  return db.batch([adminLinksPurge(db, now), purgeBansStatement(db, now)]);
}

/**
 * What deleting the signed-in person's own data writes, from their subject and
 * `adminLastRead`: audited when they have a subject. True when an admin link was kept.
 */
export function decideOwnErase(
  db: D1Database,
  githubId: number,
  [found, last]: D1Result[],
  now: string,
): PlainDecision<boolean> {
  const person = subjectOf([found as D1Result]);
  const link = keptLink(last, now);
  const statements = eraseStatements(db, person, githubId, link);
  if (person === null) return { result: false, plain: statements };
  return {
    result: link !== null,
    change: {
      statements,
      entries: [eraseEntry(person, pidActor(person.pid), "self", link !== null)],
    },
  };
}
