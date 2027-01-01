/// <reference types="vite/client" />
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { escapeToBuffer } from "hono/utils/html";
import { expect, vi } from "vitest";
import {
  CONTACT_EMAIL,
  type DocId,
  KINDS,
  type Kind,
  ORG,
  PATHS,
  REQUIRED_DOCS,
} from "../src/config";
import { fillParts, PLACEHOLDER } from "../src/copy";
import { DIGEST_HOUR } from "../src/cron/alerts";
import { DAILY_CHECKS_HOUR } from "../src/cron/checks";
import type { Env } from "../src/env";
import worker from "../src/index";
import type { AuditRow } from "../src/lib/audit";
import { macWith, pepperId } from "../src/lib/bans";
import { type OpKind, queueOp } from "../src/lib/enforce";
import type { Mode } from "../src/lib/gate";
import { API_BASE } from "../src/lib/github";
import type { Alert } from "../src/lib/matrix";
import { resignDeadline } from "../src/lib/publishing";
import { createSession, COOKIE as SESSION_COOKIE } from "../src/lib/session";
import {
  type RepoCheckKey,
  SETTINGS,
  type SettingKey,
  settingRead,
  settingWrite,
} from "../src/lib/settings";
import { pidRead, pidOf as subjectPid } from "../src/lib/subjects";
import { DAY_MS, HOUR_MS } from "../src/lib/time";
import { agreeField } from "../src/routes/join";

export const NOW = "2026-12-03T12:00:00Z";
/** A time before anything in a test happened. */
export const LONG_AGO = "2000-01-01T00:00:00.000Z";
export const ORIGIN = env.PUBLIC_ORIGIN;

/** A person who agrees to the rules in tests. */
export const PERSON_ID = 4242;
/** An owner of the org on the admin list of tests. */
export const ADMIN_ID = 7001;

export const iso = (ms: number) => new Date(ms).toISOString();

export function settingValue(key: SettingKey) {
  return settingRead(env.DB, key).first<string | null>("value");
}

/** A setting that counts days, in milliseconds. */
async function daysMs(key: SettingKey) {
  return Number(await settingValue(key)) * DAY_MS;
}

/** How long grace lasts, from the `grace_days` setting. */
export const graceMs = () => daysMs(SETTINGS.graceDays);

/** The window to agree again, from the `resign_days` setting. */
export const resignMs = () => daysMs(SETTINGS.resignDays);

/** An offset from now that puts a deadline far enough back for grace to have ended. */
export async function pastGrace() {
  return -(await graceMs()) - HOUR_MS;
}

/** Sets a setting, adding it when it isn't there, as the owner would by hand. */
export function setSetting(key: SettingKey | RepoCheckKey, value: number | string) {
  return settingWrite(env.DB, key, String(value));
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
export const CRON_MINUTE = 17;

/** Today's cron run at `hour` UTC. */
export function cronRunAt(hour: number): string {
  const d = new Date();
  d.setUTCHours(hour, CRON_MINUTE, 0, 0);
  return d.toISOString();
}

/** Today's cron run that sends the digest. */
export const DIGEST_RUN = cronRunAt(DIGEST_HOUR);

/** The first UTC hour that is neither the digest's nor the daily checks' first. */
function quietHour(): number {
  let hour = 0;
  while (hour === DIGEST_HOUR || hour === DAILY_CHECKS_HOUR) hour++;
  return hour;
}

/** Today's cron run at quietHour(), with no digest and not the daily checks' first try. */
export const QUIET_RUN = cronRunAt(quietHour());

/** Queues `alerts`, raised now and already due. */
export function queueDueAlerts(...alerts: Alert[]) {
  return env.DB.batch(
    alerts.map((a) => queueOp(env.DB, "matrix_send", a, new Date().toISOString(), LONG_AGO)),
  );
}

export type FetchSpy = ReturnType<typeof mockFetch>;

/** Where an App mints a token for `installationId`. */
export function tokenUrl(installationId: number | string) {
  return `${API_BASE}/app/installations/${installationId}/access_tokens`;
}

/** Where PyCal Join asks for installation tokens. */
export const APP_TOKEN_URL = tokenUrl(env.JOIN_INSTALLATION_ID);

/** An installation token that outlives every test, so the cache may keep it. */
export const appToken: Route = () =>
  Response.json(
    { token: "installation-token", expires_at: "2099-01-01T00:00:00Z" },
    { status: 201 },
  );

/** GitHub minting PyCal Join's tokens. */
export const JOIN_TOKEN: Record<string, Route> = { [`POST ${APP_TOKEN_URL}`]: appToken };

/** GitHub, or the room, answering with `code` and no body. */
export function status(code: number): Route {
  return () => new Response(null, { status: code });
}

/** GitHub saying there is no such thing. */
export const notFound = status(404);

/** GitHub's org membership answer for someone in `state` with `role`. */
export const orgMembership =
  (state: string, role: string): Route =>
  () =>
    Response.json({ state, role });

/** GitHub's org membership answer for an active owner. */
export const activeOwner = orgMembership("active", "admin");

/**
 * GitHub minting PyCal Join's token and answering the owner check for `githubId`: its
 * login, then its org membership with `membership`.
 */
export function ownerAnswers(membership: Route, githubId = ADMIN_ID): Record<string, Route> {
  const login = `user-${githubId}`;
  return {
    ...JOIN_TOKEN,
    [`GET ${API_BASE}/user/${githubId}`]: () => Response.json({ login }),
    [`GET ${API_BASE}/orgs/${ORG}/memberships/${login}`]: membership,
  };
}

/** Every source file of the site, as text. */
export const SOURCES = Object.values(
  import.meta.glob<string>("../src/**/*", { query: "?raw", import: "default", eager: true }),
);

/** The D1 budget per invocation, or per cron job. */
export const D1_ROUND_TRIPS = 3;
export const D1_STATEMENTS = 50;
/** The free plan's external subrequests per invocation. */
export const SUBREQUESTS = 50;

/** Checks D1 work kept to D1_ROUND_TRIPS and D1_STATEMENTS. */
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
  const proxy = d1With(db, {
    prepare: (sql) => wrap(db.prepare(sql)),
    batch: (statements) => {
      counts.roundTrips++;
      counts.statements += statements.length;
      return db.batch(statements.map((s) => originals.get(s) ?? s));
    },
  });
  return { db: proxy, counts };
}

/** `db` with `overrides` in place of its own methods, and everything else passed through. */
export function d1With(
  db: D1Database,
  overrides: {
    prepare?: (sql: string) => D1PreparedStatement;
    batch?: (statements: D1PreparedStatement[]) => Promise<unknown>;
  },
): D1Database {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare" || prop === "batch") {
        const override = overrides[prop];
        if (override !== undefined) return override;
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The requests fetched so far, in order. */
export function calledRequests(spy: FetchSpy) {
  return spy.mock.calls.map(([input, init]) => new Request(input, init));
}

/** Checks every request `spy` saw only read, apart from minting installation tokens. */
export function expectOnlyReads(spy: FetchSpy) {
  for (const req of calledRequests(spy)) {
    expect(req.method === "GET" || req.url.endsWith("/access_tokens")).toBe(true);
  }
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
  const resignDays = Number(await settingValue(SETTINGS.resignDays));
  const due =
    deadline !== undefined
      ? deadline
      : material && version > 1
        ? resignDeadline(new Date().toISOString(), resignDays)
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
  return insertDocVersion(doc, version, { material });
}

/** Publishes version 1 of every required document and returns their ids in order. */
export function publishAll() {
  return Promise.all(REQUIRED_DOCS.map((doc) => publishVersion(doc)));
}

/** The cookie header for the `__Host-` cookie `name` holding `value`. */
export function hostCookie(name: string, value: string) {
  return `__Host-${name}=${value}`;
}

/** Gives `githubId` a session, as a finished sign-in would, and returns its cookie header. */
export async function signIn(githubId: number) {
  return hostCookie(SESSION_COOKIE, await createSession(env.DB, githubId, new Date()));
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

/** A person who agreed before, now in `state`, with no signature on the current versions. */
export function returning(state: string, reason: string | null) {
  return env.DB.batch([addSubject(PERSON_ID), addMembership(1, state, reason)]);
}

/**
 * Version 1 of everything, agreed by `people` people (subjects 1 to `people`), active
 * since long ago. Returns the version ids.
 */
export async function agreedToAll(people = 1) {
  const ids = await publishAll();
  const statements = [];
  for (let n = 1; n <= people; n++) {
    statements.push(
      addSubject(PERSON_ID + n - 1, n),
      addMembership(n, "active"),
      ...signatureRows(ids, n, LONG_AGO),
    );
  }
  await env.DB.batch(statements);
  return ids;
}

/** Publishes a material coc version 2 due at `deadline`, and returns its id. */
export function materialCoc(deadline: number) {
  return insertDocVersion("coc", 2, { material: true, deadline: iso(deadline) });
}

/** Version 1 of everything agreed by `people`, then a material coc version 2 due at `deadline`. */
export async function materialChange(deadline: number, people = 1) {
  const ids = await agreedToAll(people);
  return { ids, v2: await materialCoc(deadline) };
}

/** `githubId` agreed through /join, then the rules changed, due `offsetMs` from now. */
export async function changeRules(githubId: number, offsetMs: number) {
  const agreed = await agree(githubId);
  await materialCoc(Date.now() + offsetMs);
  return agreed;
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

/** Checks that subject 1 agreed again just now. */
export async function expectRenewed() {
  const m = await membership();
  expect(m).toMatchObject({ state: "active", deadline_at: null, removed_reason: null });
  expect(m?.state_since).not.toBe(LONG_AGO);
}

/** The pid of `githubId`'s subject, which the test expects to exist. */
export async function pidOf(githubId: number): Promise<string> {
  const pid = subjectPid(await pidRead(env.DB, githubId).all());
  if (pid === null) throw new Error(`no subject for ${githubId}`);
  return pid;
}

/** A copy string as a page renders it: text escaped, each slot's HTML as given. */
export function rendered(template: string, slots: Record<string, string>) {
  const html = Object.fromEntries(Object.entries(slots).map(([k, v]) => [k, { html: v }]));
  return fillParts(template, html)
    .map((part) => (typeof part === "string" ? escaped(part) : part.html))
    .join("");
}

/** The contact address as pages link it. */
export const EMAIL_HTML = `<a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>`;

/** Version 1 of everything, and `githubId` signed in and agreed to it through /join. */
export async function agree(githubId: number) {
  const ids = await publishAll();
  const cookie = await signIn(githubId);
  expect((await post(PATHS.join, agreeForm(ids), cookie)).status).toBe(303);
  return { ids, cookie };
}

/** A ban in force on `id`, written straight to the table. */
export async function banned(id: number, level: 3 | 4 = 4) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO bans (id_mac, basis, clause, ladder_level, case_ref, conduct_date, created_at,
       expires_at, created_by_pid, confirmed_by_pid, confirmed_at, appeal_until, pepper_id)
     VALUES (?, 'coc', 'coc.restricted.1-harassment', ?, 'CASE-2026-002', '2026-12-10', ?, ?, 'a', 'b', ?, ?, ?)`,
  )
    .bind(
      await macWith(env.BAN_PEPPER, id),
      level,
      now,
      level === 3 ? iso(Date.now() + 30 * DAY_MS) : null,
      now,
      iso(Date.now() + 30 * DAY_MS),
      await pepperId(env.BAN_PEPPER),
    )
    .run();
}

/** Runs the site's cron with `bindings`, as Cloudflare would. */
export function runCron(bindings: Env = env) {
  const controller: ScheduledController = { scheduledTime: 0, cron: "", noRetry() {} };
  return worker.scheduled(controller, bindings);
}

/** The whole audit log in chain order. */
export async function auditRows() {
  const { results } = await env.DB.prepare("SELECT * FROM audit_log ORDER BY seq").all<AuditRow>();
  return results;
}

/** The whole audit log in chain order, as entries with their data parsed. */
export async function auditEntries() {
  return (await auditRows()).map(({ actor, action, subject, data }) => ({
    actor,
    action,
    subject,
    data: JSON.parse(data),
  }));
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

/** Every document's box on /join, ticked. */
export const TICKED: [string, string][] = REQUIRED_DOCS.map((doc) => [agreeField(doc), "yes"]);

/** The /join form fields for the shown version ids, every box ticked unless `extra` says otherwise. */
export function agreeForm(ids: number[], extra: [string, string][] = TICKED) {
  return [...ids.map((id): [string, string] => ["version", String(id)]), ...extra];
}

/** A GET of `path` on this site with `cookie`, not following redirects. */
export function getRequest(path: string, cookie = "") {
  return new Request(`${ORIGIN}${path}`, { headers: { cookie }, redirect: "manual" });
}

/** Sends a GET to the worker, with `bindings` over the test env, without following redirects. */
export async function get(path: string, cookie = "", bindings: Partial<typeof env> = {}) {
  return (await fetchCounted(getRequest(path, cookie), bindings)).res;
}

/** The body of the page a GET of `path` answers with. */
export async function getText(path: string, cookie = "", bindings: Partial<typeof env> = {}) {
  return (await get(path, cookie, bindings)).text();
}

/**
 * Posts a form to the worker from `origin` (this site by default), with `bindings` over
 * the test env, without following redirects.
 */
export async function post(
  path: string,
  form: [string, string][],
  cookie = "",
  origin = ORIGIN,
  bindings: Partial<typeof env> = {},
) {
  return (await fetchCounted(formRequest(path, form, cookie, origin), bindings)).res;
}

/** A form sent to the worker, as a browser on `origin` sends it. */
export function formRequest(path: string, form: [string, string][], cookie = "", origin = ORIGIN) {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    body: new URLSearchParams(form),
    headers: { cookie, origin },
    redirect: "manual",
  });
}

/** A response's status and where it redirects to. */
export function redirectOf(res: Response) {
  return [res.status, res.headers.get("location")];
}

/** Where a signed-out person is sent to sign in, coming back to `next`. */
export function signInUrl(next: string) {
  return `${PATHS.login}?next=${next}`;
}

/** Checks `res` answered with `status` and a page showing `text`. */
export async function expectPage(res: Response, status: number, text: string) {
  expect(res.status).toBe(status);
  expect(await res.text()).toContain(escaped(text));
}

/** The text of a copy template before its first placeholder. */
export function copyLead(template: string) {
  return template.split(PLACEHOLDER)[0] ?? "";
}
