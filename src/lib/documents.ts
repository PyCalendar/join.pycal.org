import type { DocId } from "../config";

export interface VersionPage {
  version: number;
  html: string;
  published_at: string;
}

/** Picks the newest version of each document from `document_versions d`. */
export const IS_NEWEST =
  "d.version = (SELECT MAX(version) FROM document_versions WHERE doc_id = d.doc_id)";

/** The stored snapshot of one version of a document, or of its newest version. */
export function versionPage(
  db: D1Database,
  doc: DocId,
  version?: number,
): Promise<VersionPage | null> {
  return db
    .prepare(
      `SELECT version, html, published_at FROM document_versions d
       WHERE doc_id = ?1 AND (d.version = ?2 OR (?2 IS NULL AND ${IS_NEWEST}))`,
    )
    .bind(doc, version ?? null)
    .first<VersionPage>();
}
