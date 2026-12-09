import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { escapeToBuffer } from "hono/utils/html";
import { expect, vi } from "vitest";
import { type DocId, ORG, REQUIRED_DOCS } from "../src/config";
import type { AuditRow } from "../src/lib/audit";
import { API_BASE } from "../src/lib/github";
import { createSession } from "../src/lib/session";

export const NOW = "2026-12-03T12:00:00Z";
export const ORIGIN = env.PUBLIC_ORIGIN;

export function settingValue(key: string) {
  return env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first("value");
}

export function count(table: string) {
  return env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>("n");
}

async function tableNames() {
  const { results } = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
  ).all<{ name: string }>();
  return results.map((r) => r.name);
}

/** The tables that hold at least one row. */
export async function filledTables() {
  const filled: string[] = [];
  for (const name of await tableNames()) if (await count(name)) filled.push(name);
  return filled;
}

/** The tables with a row where some column equals `value`. */
export async function tablesHolding(value: number) {
  const holding: string[] = [];
  for (const name of await tableNames()) {
    const { results } = await env.DB.prepare(`SELECT * FROM ${name}`).all();
    if (results.some((row) => Object.values(row).some((v) => v === value || v === String(value))))
      holding.push(name);
  }
  return holding;
}

/** Answers one mocked request. */
export type Route = (req: Request) => Response | Promise<Response>;

/** Answers fetch from `routes`, keyed by "METHOD url"; any other request fails the test. */
export function mockFetch(routes: Record<string, Route>) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    const route = routes[`${req.method} ${req.url}`];
    if (route === undefined) throw new Error(`unexpected fetch ${req.method} ${req.url}`);
    return route(req);
  });
}

export type FetchSpy = ReturnType<typeof mockFetch>;

/** Where PyCal Join asks for installation tokens. */
export const APP_TOKEN_URL = `${API_BASE}/app/installations/${env.JOIN_INSTALLATION_ID}/access_tokens`;

/** An installation token that outlives every test, so the cache may keep it. */
export const appToken: Route = () =>
  Response.json(
    { token: "installation-token", expires_at: "2099-01-01T00:00:00Z" },
    { status: 201 },
  );

/** GitHub saying there is no such thing. */
export const notFound: Route = () => new Response(null, { status: 404 });

/** GitHub's org membership answer for an active owner. */
export const activeOwner: Route = () => Response.json({ state: "active", role: "admin" });

/** The two reads of the owner check for `githubId`: its login, then its org membership. */
export function ownerCheck(githubId: number, membership: Route): Record<string, Route> {
  const login = `user-${githubId}`;
  return {
    [`GET ${API_BASE}/user/${githubId}`]: () => Response.json({ login }),
    [`GET ${API_BASE}/orgs/${ORG}/memberships/${login}`]: membership,
  };
}

/** How much D1 work a request did: round trips, and statements across them. */
export interface D1Counts {
  roundTrips: number;
  statements: number;
}

const ROUND_TRIPS = new Set(["run", "all", "first", "raw"]);

/** `db` with every round trip counted: each batch, and each statement run on its own. */
export function countingD1(db: D1Database): { db: D1Database; counts: D1Counts } {
  const counts: D1Counts = { roundTrips: 0, statements: 0 };
  const originals = new WeakMap<object, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        if (prop === "bind") return (...args: unknown[]) => wrap(value.apply(target, args));
        if (ROUND_TRIPS.has(String(prop))) {
          return (...args: unknown[]) => {
            counts.roundTrips++;
            counts.statements++;
            return value.apply(target, args);
          };
        }
        return value.bind(target);
      },
    });
    originals.set(proxy, statement);
    return proxy;
  };
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql));
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) => {
          counts.roundTrips++;
          counts.statements += statements.length;
          return target.batch(statements.map((s) => originals.get(s) ?? s));
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: proxy, counts };
}

/** The requests fetched so far, in order. */
export function calledRequests(spy: FetchSpy) {
  return spy.mock.calls.map(([input, init]) => new Request(input, init));
}

/** The URLs fetched so far, in order. */
export function calledUrls(spy: FetchSpy) {
  return spy.mock.calls.map(([input]) => new Request(input).url);
}

/** Checks that the triggers refuse both changing and deleting rows of `table`. */
export async function expectAppendOnly(table: string, column: string) {
  const run = (sql: string) => env.DB.prepare(sql).run();
  await expect(run(`UPDATE ${table} SET ${column} = 'changed'`)).rejects.toThrow(/append-only/);
  await expect(run(`DELETE FROM ${table}`)).rejects.toThrow(/append-only/);
}

export interface VersionColumns {
  /** Version 1 is material by default; later versions are minor. */
  material?: boolean;
  /** Set by default exactly when a later version is material. */
  deadline?: string | null;
  projectsSha?: string | null;
}

/** Inserts a document version as given, for schema tests that need invalid rows too. */
export async function insertDocVersion(
  doc: string,
  version: number,
  {
    material = version === 1,
    deadline = material && version > 1 ? NOW : null,
    projectsSha = null,
  }: VersionColumns = {},
) {
  const { meta } = await env.DB.prepare(
    `INSERT INTO document_versions (doc_id, version, source_repo, source_path, source_commit,
       content_sha256, html, min_read_seconds, material, resign_deadline, published_at,
       published_by_pid, projects_sha256)
     VALUES (?, ?, 'PyCalendar/pycal.org', 'x', 'abc', ?, ?, 30, ?, ?, ?, 'pid', ?)`,
  )
    .bind(
      doc,
      version,
      `sha-${doc}-${version}`,
      `<p>${doc} v${version}</p>`,
      Number(material),
      deadline,
      NOW,
      projectsSha,
    )
    .run();
  return meta.last_row_id;
}

/** Publishes a valid version of `doc` and returns its `document_versions.id`. */
export function publishVersion(doc: DocId, version = 1, material = version === 1) {
  const projectsSha = doc === "contributor-terms" ? "projects-sha" : null;
  return insertDocVersion(doc, version, { material, projectsSha });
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
  return buffer.join("");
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
