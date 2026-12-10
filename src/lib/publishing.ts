import { DOCS, type DocId } from "../config";
import type { AuditEntry, Decision } from "./audit";
import { firstOf } from "./d1";
import { IS_NEWEST } from "./documents";
import { SETTINGS, settingRead } from "./settings";
import type { Snapshot } from "./snapshot";
import { actingSubject, pidRead } from "./subjects";
import { DAY_MS, shiftIso } from "./time";

/** When people who agreed before have to agree to a material version published at `ts`. */
export function resignDeadline(ts: string, resignDays: number): string {
  return shiftIso(ts, resignDays * DAY_MS);
}

/** The newest stored version of a document, as the admin pages show it. */
export interface StoredVersion {
  doc_id: DocId;
  version: number;
  content_sha256: string;
  source_commit: string;
  projects_sha256: string | null;
  published_at: string;
}

const NEWEST = `SELECT doc_id, version, content_sha256, source_commit, projects_sha256, published_at
  FROM document_versions d WHERE ${IS_NEWEST}`;

/** The newest stored version of every document that has one. One query. */
export async function newestVersions(db: D1Database): Promise<StoredVersion[]> {
  return (await db.prepare(NEWEST).all<StoredVersion>()).results;
}

/** The reads `decidePublish` needs, for one batch: the newest version, the re-sign window, the admin's pid. */
export function publishReads(db: D1Database, doc: DocId, githubId: number): D1PreparedStatement[] {
  return [
    db.prepare(`${NEWEST} AND doc_id = ?`).bind(doc),
    settingRead(db, SETTINGS.resignDays),
    pidRead(db, githubId),
  ];
}

export type PublishOutcome =
  | { kind: "published"; version: number }
  | { kind: "unchanged"; version: number };

export interface PublishRequest {
  doc: DocId;
  snapshot: Snapshot;
  /** What the admin chose for a version after the first; version 1 is always material. */
  material: boolean;
  githubId: number;
  ts: string;
}

/**
 * Decides a publish from `publishReads`: nothing when the text equals the newest
 * version, otherwise the next version, the admin's subject when they have none, and
 * a `doc.published` audit entry. Material versions after the first get a re-sign
 * deadline `resign_days` after publishing.
 */
export async function decidePublish(
  db: D1Database,
  { doc, snapshot, material, githubId, ts }: PublishRequest,
  [newestResult, resignResult, adminResult]: D1Result[],
): Promise<Decision<PublishOutcome>> {
  const newest = firstOf<StoredVersion>(newestResult);
  if (newest?.content_sha256 === snapshot.sha256) {
    return { result: { kind: "unchanged", version: newest.version } };
  }
  const version = (newest?.version ?? 0) + 1;
  const isMaterial = version === 1 || material;
  const resignValue = firstOf<{ value: string | null }>(resignResult)?.value;
  if (resignValue == null) throw new Error(`setting ${SETTINGS.resignDays} is missing`);
  const resignDays = Number(resignValue);
  const deadline = isMaterial && version > 1 ? resignDeadline(ts, resignDays) : null;

  const { pid, actor, statements } = await actingSubject(db, githubId, adminResult, ts);
  const { source } = DOCS[doc];
  statements.push(
    db
      .prepare(
        `INSERT INTO document_versions (doc_id, version, source_repo, source_path, source_commit,
           content_sha256, html, min_read_seconds, material, resign_deadline, projects_sha256,
           published_at, published_by_pid)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        doc,
        version,
        source.repo,
        source.path,
        snapshot.commit,
        snapshot.sha256,
        snapshot.html,
        snapshot.minReadSeconds,
        isMaterial ? 1 : 0,
        deadline,
        snapshot.projectsSha256,
        ts,
        pid,
      ),
  );
  const entry: AuditEntry = {
    actor,
    action: "doc.published",
    data: {
      doc,
      version,
      sha256: snapshot.sha256,
      commit: snapshot.commit,
      material: isMaterial,
      ...(snapshot.projectsSha256 === null ? {} : { projects_sha256: snapshot.projectsSha256 }),
    },
  };
  return { result: { kind: "published", version }, change: { statements, entries: [entry] } };
}
