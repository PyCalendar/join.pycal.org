import { type DocId, REQUIRED_DOCS } from "../config";
import type { AuditEntry, Decision } from "./audit";
import { newSubject } from "./subjects";

/**
 * The current version of a required document: its newest one, which /join shows and
 * signs. `required_version` is its newest material version, the oldest version a
 * person may have signed and still count as agreed. Version 1 is always material.
 */
export interface CurrentVersion {
  id: number;
  doc_id: DocId;
  version: number;
  content_sha256: string;
  published_at: string;
  required_version: number;
}

/** Where a person stands with the current rules. */
export interface Standing {
  /** Current versions in REQUIRED_DOCS order, or null while any document is unpublished. */
  versions: CurrentVersion[] | null;
  /** Current versions the person hasn't signed. */
  unsigned: CurrentVersion[];
  /** Documents whose newest version the person signed is older than the required one. */
  outdated: DocId[];
  pid: string | null;
  state: string | null;
}

/** Membership states that let a person contribute. */
const ENTITLED = new Set(["active", "resign_required", "grace"]);

/** Previous states after which agreeing counts as joining again. */
const REJOINING = new Set([null, "left", "removed"]);

const SUBJECT_ID = "(SELECT id FROM subjects WHERE github_id = ?)";

/** The reads `standing` needs, for one batch. */
export function standingReads(db: D1Database, githubId: number): D1PreparedStatement[] {
  return [
    db.prepare(
      `SELECT id, doc_id, version, content_sha256, published_at,
         (SELECT MAX(version) FROM document_versions WHERE doc_id = d.doc_id AND material = 1)
           AS required_version
       FROM document_versions d
       WHERE version = (SELECT MAX(version) FROM document_versions WHERE doc_id = d.doc_id)`,
    ),
    db
      .prepare(
        `SELECT s.pid, m.state FROM subjects s LEFT JOIN memberships m ON m.subject_id = s.id
         WHERE s.github_id = ?`,
      )
      .bind(githubId),
    db
      .prepare(
        `SELECT d.id, d.doc_id, d.version FROM signatures s
         JOIN document_versions d ON d.id = s.doc_version_id WHERE s.subject_id = ${SUBJECT_ID}`,
      )
      .bind(githubId),
  ];
}

export function standing([versions, person, signed]: D1Result[]): Standing {
  const rows = (versions?.results ?? []) as unknown as CurrentVersion[];
  const ordered = REQUIRED_DOCS.map((doc) => rows.find((r) => r.doc_id === doc));
  const current = ordered.every((v) => v !== undefined) ? ordered : null;
  const signatures = (signed?.results ?? []) as { id: number; doc_id: DocId; version: number }[];
  const signedIds = new Set(signatures.map((r) => r.id));
  const newestSigned = (doc: DocId) =>
    Math.max(0, ...signatures.filter((r) => r.doc_id === doc).map((r) => r.version));
  const who = person?.results[0] as { pid: string; state: string | null } | undefined;
  return {
    versions: current,
    unsigned: (current ?? []).filter((v) => !signedIds.has(v.id)),
    outdated: (current ?? [])
      .filter((v) => newestSigned(v.doc_id) < v.required_version)
      .map((v) => v.doc_id),
    pid: who?.pid ?? null,
    state: who?.state ?? null,
  };
}

/** Reads where a person stands, in one round trip. */
export async function readStanding(db: D1Database, githubId: number): Promise<Standing> {
  return standing(await db.batch(standingReads(db, githubId)));
}

/** Whether the person may contribute: entitled, and no document's required version unsigned. */
export function hasAgreed(s: Standing): boolean {
  return s.versions !== null && s.outdated.length === 0 && ENTITLED.has(s.state ?? "");
}

export type AgreeOutcome =
  | { kind: "not-open" }
  | { kind: "agreed" }
  | { kind: "form"; versions: CurrentVersion[]; problem?: "changed" | "unticked" };

/** What the agree page shows before anything is posted. */
export function agreePage(s: Standing): AgreeOutcome {
  if (s.versions === null) return { kind: "not-open" };
  if (hasAgreed(s)) return { kind: "agreed" };
  return { kind: "form", versions: s.versions };
}

export interface AgreeForm {
  ticked: boolean;
  /** The `document_versions.id` of each document the page showed. */
  shown: string[];
}

function showedCurrent(shown: string[], versions: CurrentVersion[]): boolean {
  return shown.length === versions.length && versions.every((v) => shown.includes(String(v.id)));
}

/**
 * Decides what agreeing does for this person and builds the change: their subject
 * when they have none, a signature for each current version they haven't signed,
 * an active membership, and the audit entries describing it.
 */
export async function decideAgreement(
  db: D1Database,
  githubId: number,
  form: AgreeForm,
  s: Standing,
  ts: string,
): Promise<Decision<AgreeOutcome>> {
  const shown = agreePage(s);
  if (shown.kind !== "form") return { result: shown };
  if (!showedCurrent(form.shown, shown.versions)) {
    return { result: { ...shown, problem: "changed" } };
  }
  if (!form.ticked) return { result: { ...shown, problem: "unticked" } };

  const statements: D1PreparedStatement[] = [];
  let pid = s.pid;
  if (pid === null) {
    const subject = await newSubject(db, githubId, ts);
    pid = subject.pid;
    statements.push(subject.statement);
  }
  for (const v of s.unsigned) {
    statements.push(
      db
        .prepare(
          `INSERT INTO signatures (subject_id, doc_version_id, signed_at) VALUES (${SUBJECT_ID}, ?, ?)`,
        )
        .bind(githubId, v.id, ts),
    );
  }
  if (s.state !== "active") {
    statements.push(
      db
        .prepare(
          `INSERT INTO memberships (subject_id, state, state_since) VALUES (${SUBJECT_ID}, 'active', ?)
           ON CONFLICT (subject_id) DO UPDATE SET state = 'active', state_since = excluded.state_since,
             deadline_at = NULL, removed_reason = NULL`,
        )
        .bind(githubId, ts),
    );
  }

  const who = { actor: `pid:${pid}`, subject: pid };
  const entries: AuditEntry[] = s.unsigned.map((v) => ({
    ...who,
    action: "agreement.signed",
    data: { doc: v.doc_id, version: v.version, sha256: v.content_sha256 },
  }));
  if (REJOINING.has(s.state)) {
    entries.push({ ...who, action: "member.joined", data: { previous: s.state } });
  }
  return { result: { kind: "agreed" }, change: { statements, entries } };
}

/** Counts a filled honeypot for the UTC day. Nothing else about the request is kept. */
export function countHoneypot(db: D1Database, ts: string): Promise<D1Result> {
  return db
    .prepare(
      `INSERT INTO honeypot_daily (day, hits) VALUES (?, 1)
       ON CONFLICT (day) DO UPDATE SET hits = hits + 1`,
    )
    .bind(ts.slice(0, 10))
    .run();
}
