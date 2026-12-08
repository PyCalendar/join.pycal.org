import type { DocId } from "../config";

export interface VersionPage {
  version: number;
  html: string;
  published_at: string;
}

/** The stored snapshot of one version of a document, or of its newest version. */
export function versionPage(
  db: D1Database,
  doc: DocId,
  version?: number,
): Promise<VersionPage | null> {
  const query =
    version === undefined
      ? db
          .prepare(
            "SELECT version, html, published_at FROM document_versions WHERE doc_id = ? ORDER BY version DESC LIMIT 1",
          )
          .bind(doc)
      : db
          .prepare(
            "SELECT version, html, published_at FROM document_versions WHERE doc_id = ? AND version = ?",
          )
          .bind(doc, version);
  return query.first<VersionPage>();
}
