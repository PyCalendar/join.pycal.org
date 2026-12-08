import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { escapeToBuffer } from "hono/utils/html";
import { expect } from "vitest";
import { type DocId, REQUIRED_DOCS } from "../src/config";
import type { AuditRow } from "../src/lib/audit";
import { createSession } from "../src/lib/session";

export const NOW = "2026-12-03T12:00:00Z";
export const ORIGIN = env.PUBLIC_ORIGIN;

export function settingValue(key: string) {
  return env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first("value");
}

export function count(table: string) {
  return env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>("n");
}

/** Checks that the triggers refuse both changing and deleting rows of `table`. */
export async function expectAppendOnly(table: string, column: string) {
  const run = (sql: string) => env.DB.prepare(sql).run();
  await expect(run(`UPDATE ${table} SET ${column} = 'changed'`)).rejects.toThrow(/append-only/);
  await expect(run(`DELETE FROM ${table}`)).rejects.toThrow(/append-only/);
}

/** Inserts a document version as given, for schema tests that need invalid rows too. */
export async function insertDocVersion(doc: string, version: number, projectsSha: string | null) {
  const { meta } = await env.DB.prepare(
    `INSERT INTO document_versions (doc_id, version, source_repo, source_path, source_commit,
       content_sha256, html, min_read_seconds, material, published_at, published_by_pid, projects_sha256)
     VALUES (?, ?, 'PyCalendar/pycal.org', 'x', 'abc', ?, ?, 30, 0, ?, 'pid', ?)`,
  )
    .bind(doc, version, `sha-${doc}-${version}`, `<p>${doc} v${version}</p>`, NOW, projectsSha)
    .run();
  return meta.last_row_id;
}

/** Publishes a valid version of `doc` and returns its `document_versions.id`. */
export function publishVersion(doc: DocId, version = 1) {
  return insertDocVersion(doc, version, doc === "contributor-terms" ? "projects-sha" : null);
}

/** Publishes version 1 of every required document and returns their ids in order. */
export function publishAll() {
  return Promise.all(REQUIRED_DOCS.map((doc) => publishVersion(doc)));
}

/** Gives `githubId` a session, as a finished sign-in would, and returns its cookie header. */
export async function signIn(githubId: number) {
  return `__Host-session=${await createSession(env.DB, githubId, new Date())}`;
}

/** Adds subject 1 for `githubId`, as if they had agreed before. */
export function addSubject(githubId: number, pid = "p1") {
  return env.DB.prepare(
    "INSERT INTO subjects (id, github_id, user_key, pid, created_at) VALUES (1, ?, x'00', ?, ?)",
  ).bind(githubId, pid, NOW);
}

/** Signs each of `versionIds` for subject 1. */
export function signVersions(versionIds: number[]) {
  return env.DB.batch(
    versionIds.map((id) =>
      env.DB.prepare(
        "INSERT INTO signatures (subject_id, doc_version_id, signed_at) VALUES (1, ?, ?)",
      ).bind(id, NOW),
    ),
  );
}

/** The whole audit log in chain order. */
export async function auditRows() {
  const { results } = await env.DB.prepare("SELECT * FROM audit_log ORDER BY seq").all<AuditRow>();
  return results;
}

/** Copy as it appears in rendered HTML. */
export function escaped(text: string) {
  const buffer = [""];
  escapeToBuffer(text, buffer);
  return buffer[0];
}

/** The /join form fields for the shown version ids, ticked unless `extra` says otherwise. */
export function agreeForm(ids: number[], extra: [string, string][] = [["agree", "yes"]]) {
  return [...ids.map((id): [string, string] => ["version", String(id)]), ...extra];
}

/** Sends a GET to the worker without following redirects. */
export function get(path: string, cookie = "") {
  return exports.default.fetch(`${ORIGIN}${path}`, { headers: { cookie }, redirect: "manual" });
}

/** Posts a form to the worker from `origin` (this site by default) without following redirects. */
export function post(path: string, form: [string, string][], cookie = "", origin = ORIGIN) {
  return exports.default.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    body: new URLSearchParams(form),
    headers: { cookie, origin },
    redirect: "manual",
  });
}
