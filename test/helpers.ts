/// <reference types="vite/client" />
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { escapeToBuffer } from "hono/utils/html";
import { expect, vi } from "vitest";
import { CONTACT_EMAIL, type DocId, KINDS, type Kind, ORG, REQUIRED_DOCS } from "../src/config";
import { PLACEHOLDER } from "../src/copy";
import worker from "../src/index";
import type { AuditRow } from "../src/lib/audit";
import { type OpKind, queueOp } from "../src/lib/enforce";
import type { Mode } from "../src/lib/gate";
import { API_BASE } from "../src/lib/github";
import type { Alert } from "../src/lib/matrix";
import { createSession } from "../src/lib/session";
import { DAY_MS } from "../src/lib/time";

export const NOW = "2026-12-03T12:00:00Z";
/** A time before anything in a test happened. */
export const LONG_AGO = "2000-01-01T00:00:00.000Z";
export const ORIGIN = env.PUBLIC_ORIGIN;

/** A person who agrees to the rules in tests. */
export const PERSON_ID = 4242;
/** An owner of the org on the admin list of tests. */
export const ADMIN_ID = 7001;

export const iso = (ms: number) => new Date(ms).toISOString();

export function settingValue(key: string) {
  return env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first("value");
}

/** How long grace lasts, from the `grace_days` setting. */
export async function graceMs() {
  return Number(await settingValue("grace_days")) * DAY_MS;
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
  const fillText: string[] = [];
  for (const name of await tableNames()) if (await count(name)) fillText.push(name);
  return fillText;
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

/**
 * Answers fetch from `routes`, keyed by "METHOD url", or by "METHOD url-prefix*" for
 * URLs that end in something random; any other request fails the test.
 */
export function mockFetch(routes: Record<string, Route>) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    const key = `${req.method} ${req.url}`;
    const route =
      routes[key] ??
      Object.entries(routes).find(([k]) => k.endsWith("*") && key.startsWith(k.slice(0, -1)))?.[1];
    if (route === undefined) throw new Error(`unexpected fetch ${req.method} ${req.url}`);
    return route(req);
  });
}

/** Matrix settings for tests that send alerts; the tests' Worker has none, so alerts are off. */
export const MATRIX = {
  MATRIX_HOMESERVER: "https://matrix.example.org",
  MATRIX_ROOM_ID: "!room:example.org",
  MATRIX_TOKEN: "test-matrix-token",
};

/** Where an alert is sent, up to its transaction id, as a mockFetch key. */
export const MATRIX_SEND = `PUT ${MATRIX.MATRIX_HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(MATRIX.MATRIX_ROOM_ID)}/send/m.room.message/*`;

/** The tests' bindings with Matrix set up, for calling a job directly. */
export const MATRIX_ENV = { ...env, ...MATRIX };

/** The alerts `spy` sent to the room. */
export function matrixSends(spy: FetchSpy) {
  return calledUrls(spy).filter((u) => u.startsWith(MATRIX.MATRIX_HOMESERVER));
}

/** Makes every op in the outbox due from `at`. */
export function makeOpsDue(at: string) {
  return env.DB.prepare("UPDATE github_ops SET next_at = ?").bind(at).run();
}

/** The room taking an alert. */
export const matrixSent: Route = () => Response.json({ event_id: "$event" });

/** The minute past each hour the cron runs, as wrangler.toml sets it. */
const CRON_MINUTE = 17;

/** Today's cron run at `hour` UTC. */
export function cronRunAt(hour: number): string {
  const d = new Date();
  d.setUTCHours(hour, CRON_MINUTE, 0, 0);
  return d.toISOString();
}

/** Queues `alerts`, raised now and already due. */
export function queueDueAlerts(...alerts: Alert[]) {
  return env.DB.batch(
    alerts.map((a) => queueOp(env.DB, "matrix_send", a, new Date().toISOString(), LONG_AGO)),
  );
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

/** Every source file of the site, as text. */
export const SOURCES = Object.values(
  import.meta.glob<string>("../src/**/*", { query: "?raw", import: "default", eager: true }),
);

/** Plan 3.8's D1 budget per invocation, or per cron job (plan 3.22, 2.9). */
export const D1_ROUND_TRIPS = 3;
export const D1_STATEMENTS = 50;
/** The free plan's external subrequests per invocation (plan F15). */
export const SUBREQUESTS = 50;

/** Checks D1 work kept to plan 3.8: at most 3 round trips and 50 statements. */
export function expectD1Budget(counts: D1Counts) {
  expect(counts.roundTrips).toBeLessThanOrEqual(D1_ROUND_TRIPS);
  expect(counts.statements).toBeLessThanOrEqual(D1_STATEMENTS);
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

/**
 * Puts `repo` in gate_repos under `installationId`, each kind in the mode `modes` gives
 * it. `observe: true` makes observe the mode for kinds not named; otherwise they're off.
 * A kind set to enforce has enforced since NOW.
 */
export async function addGateRepo(
  repo: { id: number; full_name: string },
  installationId: number,
  { observe = false, ...modes }: Partial<Record<Kind, Mode>> & { observe?: boolean } = {},
) {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO gate_repos (repo_id, full_name, installation_id, updated_at) VALUES (?, ?, ?, ?)",
    ).bind(repo.id, repo.full_name, installationId, NOW),
    ...KINDS.map((kind) =>
      env.DB.prepare(
        `INSERT INTO gate_modes (repo_id, kind, mode, enforce_since, updated_at)
         VALUES (?1, ?2, ?3, CASE WHEN ?3 = 'enforce' THEN ?4 END, ?4)`,
      ).bind(repo.id, kind, modes[kind] ?? (observe ? "observe" : "off"), NOW),
    ),
  ]);
}

/**
 * Sends `request` to the worker with its D1 work counted, and `bindings` over the test
 * env, and waits for the work it left running after its response.
 */
export async function fetchCounted(
  request: Request,
  bindings: Partial<typeof env> = {},
): Promise<{ res: Response; d1: D1Counts }> {
  const { db, counts } = countingD1(env.DB);
  const ctx = createExecutionContext();
  const res = await worker.fetch(request, { ...env, ...bindings, DB: db }, ctx);
  await waitOnExecutionContext(ctx);
  return { res, d1: counts };
}

/** Checks that the triggers refuse both changing and deleting rows of `table`. */
export async function expectAppendOnly(table: string, column: string) {
  const run = (sql: string) => env.DB.prepare(sql).run();
  await expect(run(`UPDATE ${table} SET ${column} = 'changed'`)).rejects.toThrow(/append-only/);
  await expect(run(`DELETE FROM ${table}`)).rejects.toThrow(/append-only/);
}

interface VersionColumns {
  /** Version 1 is material by default; later versions are minor. */
  material?: boolean;
  /**
   * Set by default exactly when a later version is material: `resign_days` from the
   * real clock, so the window is open whenever the test runs.
   */
  deadline?: string | null;
  projectsSha?: string | null;
}

/** Inserts a document version as given, for schema tests that need invalid rows too. */
export async function insertDocVersion(
  doc: string,
  version: number,
  { material = version === 1, deadline, projectsSha = null }: VersionColumns = {},
) {
  const resignDays = Number(await settingValue("resign_days"));
  const due =
    deadline !== undefined
      ? deadline
      : material && version > 1
        ? iso(Date.now() + resignDays * DAY_MS)
        : null;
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
      due,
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

/** Adds subject `id` (pid `p<id>`) for `githubId`, as if they had agreed before. */
export function addSubject(githubId: number, id = 1) {
  return env.DB.prepare(
    "INSERT INTO subjects (id, github_id, user_key, pid, created_at) VALUES (?, ?, x'00', ?, ?)",
  ).bind(id, githubId, `p${id}`, NOW);
}

/** The statements signing each of `versionIds` for subject `subjectId` at `signedAt`. */
export function signatureRows(versionIds: number[], subjectId = 1, signedAt = NOW) {
  return versionIds.map((id) =>
    env.DB.prepare(
      "INSERT INTO signatures (subject_id, doc_version_id, signed_at) VALUES (?, ?, ?)",
    ).bind(subjectId, id, signedAt),
  );
}

/** Signs each of `versionIds` for subject `subjectId` at `signedAt`. */
export function signVersions(versionIds: number[], subjectId = 1, signedAt = NOW) {
  return env.DB.batch(signatureRows(versionIds, subjectId, signedAt));
}

/** A membership for subject `subjectId`, in `state` since long ago. */
export function addMembership(subjectId: number, state: string, reason: string | null = null) {
  return env.DB.prepare(
    "INSERT INTO memberships (subject_id, state, state_since, removed_reason) VALUES (?, ?, ?, ?)",
  ).bind(subjectId, state, LONG_AGO, reason);
}

/** `people` people (subjects 1 to `people`) who agreed to versions `ids`, active since long ago. */
export async function agreedPeople(ids: number[], people = 1) {
  const statements = [];
  for (let n = 1; n <= people; n++) {
    statements.push(
      addSubject(PERSON_ID + n - 1, n),
      addMembership(n, "active"),
      ...signatureRows(ids, n, LONG_AGO),
    );
  }
  await env.DB.batch(statements);
}

/** Version 1 of everything agreed by `people`, then a material coc version 2 due at `deadline`. */
export async function materialChange(deadline: number, people = 1) {
  const ids = await publishAll();
  await agreedPeople(ids, people);
  const v2 = await insertDocVersion("coc", 2, { material: true, deadline: iso(deadline) });
  return { ids, v2 };
}

/** Subject `subjectId`'s membership row. */
export function membership(subjectId = 1) {
  return env.DB.prepare(
    "SELECT state, state_since, deadline_at, removed_reason FROM memberships WHERE subject_id = ?",
  )
    .bind(subjectId)
    .first<{
      state: string;
      state_since: string;
      deadline_at: string | null;
      removed_reason: string | null;
    }>();
}

/** The pid of `githubId`'s subject. */
export function pidOf(githubId: number) {
  return env.DB.prepare("SELECT pid FROM subjects WHERE github_id = ?")
    .bind(githubId)
    .first<string>("pid");
}

/** A copy string as a page renders it: text escaped, each slot's HTML as given. */
export function rendered(template: string, slots: Record<string, string>) {
  return template
    .split(PLACEHOLDER)
    .map((part, i) => (i % 2 === 1 ? (slots[part] ?? `{${part}}`) : escaped(part)))
    .join("");
}

/** The contact address as pages link it. */
export const EMAIL_HTML = `<a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>`;

/** Version 1 of everything, and `githubId` signed in and agreed to it through /join. */
export async function agree(githubId: number) {
  const ids = await publishAll();
  const cookie = await signIn(githubId);
  expect((await post("/join", agreeForm(ids), cookie)).status).toBe(303);
  return { ids, cookie };
}

/** The whole audit log in chain order. */
export async function auditRows() {
  const { results } = await env.DB.prepare("SELECT * FROM audit_log ORDER BY seq").all<AuditRow>();
  return results;
}

/** The outbox's ops of `kind` in queue order, payloads parsed. */
export async function outbox(kind: OpKind) {
  const { results } = await env.DB.prepare(
    "SELECT id, status, attempts, payload, result_ref, last_error, next_at FROM github_ops WHERE kind = ? ORDER BY id",
  )
    .bind(kind)
    .all<{
      id: number;
      status: string;
      attempts: number;
      payload: string;
      result_ref: string | null;
      last_error: string | null;
      next_at: string;
    }>();
  return results.map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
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
