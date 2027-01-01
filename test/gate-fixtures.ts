import { env } from "cloudflare:test";
import { expect } from "vitest";
import { KINDS, type Kind, ORG, PACKAGES_URL, PATHS } from "../src/config";
import { hmacSha256Hex } from "../src/lib/crypto";
import { BACKOFF_HOURS } from "../src/lib/enforce";
import type { Mode } from "../src/lib/gate";
import { API_BASE } from "../src/lib/github";
import { itemArgs } from "../src/lib/matrix";
import {
  ADMIN_ID,
  activeOwner,
  addGateRepo,
  agree,
  agreeForm,
  appToken,
  calledRequests,
  calledUrls,
  type D1Counts,
  escaped,
  expectD1Budget,
  expectOnlyReads,
  type FetchSpy,
  fetchCounted,
  getText,
  mockFetch,
  NOW,
  ORIGIN,
  ownerAnswers,
  PERSON_ID,
  post,
  type Route,
  signIn,
  tokenUrl,
} from "./helpers";

// Placeholder ids and logins, shaped like the sandbox captures. Repos carry
// `private` as installation events and the installation's repo list do.
export const REPO = { id: 101, full_name: `${ORG}/icalendar`, private: false };
export const OTHER_REPO = { id: 102, full_name: `${ORG}/ical2jcal`, private: false };
/** A repo the gate never registers: private. */
export const PRIVATE_REPO = { id: 103, full_name: `${ORG}/private-notes`, private: true };
/** A repo the gate never registers: outside ORG. */
export const OUTSIDE_REPO = { id: 106, full_name: "someone/elsewhere", private: false };
export const INSTALLATION = 501;
export const AUTHOR = { id: 9001, login: "example-contributor" };

export const GATE_TOKEN_URL = tokenUrl(INSTALLATION);

/** REPO's contributing guide, as pycal.org's package data lists it. */
export const REPO_GUIDE = "https://icalendar.readthedocs.io/en/latest/contribute/";

/** Where pycal.org's package data is read, as a mockFetch key. */
export const PACKAGES = `GET ${PACKAGES_URL}`;

/**
 * pycal.org's package data as `/packages.json` publishes it: REPO with
 * a guide, a package without one, and entries the reader must ignore.
 */
export const packagesJson: Route = () =>
  Response.json([
    // Every field pycal.org publishes, so the entry to paste can be checked against it.
    {
      name: "icalendar",
      url: "https://icalendar.readthedocs.io/",
      repo: REPO.full_name,
      contributing: REPO_GUIDE,
      badge: "stable",
      badge_label: "Stable",
      description: "Parses and writes iCalendar files.",
      categories: ["lib"],
    },
    { name: "calendaring-config", repo: `${ORG}/calendaring-config` },
    { name: "insecure", repo: OTHER_REPO.full_name, contributing: "http://example.org/guide" },
    { name: "malformed", repo: "not a repo", contributing: "https://example.org/guide" },
    "not an entry",
  ]);

/** GitHub minting PyCal Gate's tokens. */
export const GATE_TOKEN: Record<string, Route> = { [`POST ${GATE_TOKEN_URL}`]: appToken };
export const permissionUrl = (login: string, repo = REPO) =>
  `${API_BASE}/repos/${repo.full_name}/collaborators/${encodeURIComponent(login)}/permission`;

/** How GitHub sends a new item of each kind: event, action and the payload field. */
const NEW_ITEM: Record<Kind, [string, string, string]> = {
  issue: ["issues", "opened", "issue"],
  pr: ["pull_request", "opened", "pull_request"],
  discussion: ["discussion", "created", "discussion"],
};

interface ItemOptions {
  author?: { id: number; login: string };
  association?: string;
  repo?: { id: number; full_name: string };
  number?: number;
  createdAt?: string;
  extra?: Record<string, unknown>;
}

/** The event and payload for a new item of `kind`, opened by its author now unless told otherwise. */
export function newItem(
  kind: Kind,
  {
    author = AUTHOR,
    association = "NONE",
    repo = REPO,
    number = 7,
    createdAt = new Date().toISOString(),
    extra = {},
  }: ItemOptions = {},
): [string, Record<string, unknown>] {
  const [event, action, field] = NEW_ITEM[kind];
  return [
    event,
    {
      action,
      installation: { id: INSTALLATION },
      repository: repo,
      sender: { ...author, type: "User" },
      [field]: {
        number,
        node_id: `N_${kind}_${number}`,
        created_at: createdAt,
        user: { ...author, type: "User" },
        author_association: association,
      },
      ...extra,
    },
  ];
}

export function installationEvent(action: string, fields: Record<string, unknown> = {}) {
  return { action, installation: { id: INSTALLATION }, ...fields };
}

/** The event and payload for `repos` being `action` (added or removed) on the installation. */
export function repoEvent(action: string, repos: object[]): [string, Record<string, unknown>] {
  return [
    "installation_repositories",
    installationEvent(action, { [`repositories_${action}`]: repos }),
  ];
}

interface DeliveryOptions {
  method?: string;
  secret?: string;
  signature?: string;
  contentType?: string;
  /** Sent instead of the JSON payload. */
  body?: BodyInit;
  headers?: Record<string, string>;
  bindings?: Partial<typeof env>;
}

/** Sends a delivery to the webhook as GitHub would, signed unless told otherwise, counting D1 work. */
export async function deliver(event: string, payload: unknown, options: DeliveryOptions = {}) {
  const json = JSON.stringify(payload);
  const signed = typeof options.body === "string" ? options.body : json;
  const signature =
    options.signature ??
    `sha256=${await hmacSha256Hex(new TextEncoder().encode(options.secret ?? env.GATE_WEBHOOK_SECRET), signed)}`;
  const method = options.method ?? "POST";
  return fetchCounted(
    new Request(`${ORIGIN}${PATHS.gateWebhook}`, {
      method,
      body: method === "POST" ? (options.body ?? json) : null,
      headers: {
        "content-type": options.contentType ?? "application/json",
        "x-github-event": event,
        "x-github-delivery": crypto.randomUUID(),
        "x-hub-signature-256": signature,
        ...options.headers,
      },
    }),
    options.bindings,
  );
}

/** Puts REPO in gate_repos with each kind in the given mode, observe unless said otherwise. */
export function watch(modes: Partial<Record<Kind, Mode>> = {}) {
  return addGateRepo(REPO, INSTALLATION, { observe: true, ...modes });
}

/** GitHub answering the gate's permission check for `login` with `answer`, read access unless said otherwise. */
export function permissionCheck(
  answer: Route = permission("read"),
  login = AUTHOR.login,
): Record<string, Route> {
  return { ...GATE_TOKEN, [`GET ${permissionUrl(login)}`]: answer };
}

export const permission =
  (level: string, role = level): Route =>
  () =>
    Response.json({ permission: level, role_name: role });

export async function counted() {
  const { results } = await env.DB.prepare(
    "SELECT repo_id, kind, subject, outcome, n FROM gate_daily ORDER BY kind, outcome",
  ).all();
  return results;
}

export async function deliveries() {
  return env.DB.prepare("SELECT events, max_bytes FROM webhook_daily WHERE app = 'gate'").first();
}

export async function modes() {
  const { results } = await env.DB.prepare(
    "SELECT repo_id, kind, mode FROM gate_modes ORDER BY repo_id, kind",
  ).all();
  return results;
}

/** The issue row of modes(). */
export async function issueMode() {
  return (await modes()).find((m) => m.kind === "issue");
}

/** A gate_daily row counting `n` of REPO's items of `kind` observed on `day`. */
export function addDaily(day: string, kind: Kind, n: number) {
  return env.DB.prepare(
    "INSERT INTO gate_daily (day, repo_id, kind, subject, outcome, n) VALUES (?, ?, ?, 'item', 'observed', ?)",
  ).bind(day, REPO.id, kind, n);
}

/** Records that the gate commented on REPO's item 7 of `kind`. */
export function addCommented(kind: Kind) {
  return env.DB.prepare(
    "INSERT INTO gate_commented (repo_id, kind, number, commented_at) VALUES (?, ?, 7, ?)",
  ).bind(REPO.id, kind, NOW);
}

/** How many times the outbox tries a close before failing it. */
export const TRIES = BACKOFF_HOURS.length + 1;

/** The alert arguments naming REPO's issue 7. */
export const ISSUE_ARGS = itemArgs(REPO.full_name, "issue", 7);

/** The permission checks `spy` asked GitHub. */
export function permissionAsks(spy: FetchSpy) {
  return calledUrls(spy).filter((u) => u.endsWith("/permission"));
}

/** Checks a delivery was refused before any D1 or GitHub call. */
export function expectUntouched(d1: D1Counts, github: FetchSpy) {
  expect(d1.roundTrips).toBe(0);
  expect(github).not.toHaveBeenCalled();
}

/** What modes() reads for a repo with every kind in `mode`. */
export function everyKind(repoId: number, mode: string) {
  return [...KINDS].sort().map((kind) => ({ repo_id: repoId, kind, mode }));
}

/** Checks a delivery kept to its budget: ≤ 3 D1 round trips, ≤ 50 statements, ≤ 2 reads of GitHub. */
export function expectWithinBudget(d1: D1Counts, github: FetchSpy) {
  expectD1Budget(d1);
  const requests = calledRequests(github);
  expect(requests.length).toBeLessThanOrEqual(2);
  for (const req of requests) expect(req.url.startsWith(`${API_BASE}/`)).toBe(true);
  expectOnlyReads(github);
}

/** GitHub saying ADMIN_ID owns the org, plus `routes`. */
export const asOwner = (routes: Record<string, Route> = {}) =>
  mockFetch({ ...ownerAnswers(activeOwner), ...routes });

/** PERSON_ID agrees, then the admin, an owner, to the same versions. Gives the admin's cookie. */
export async function bothAgree() {
  const { ids } = await agree(PERSON_ID);
  asOwner();
  const cookie = await signIn(ADMIN_ID);
  expect((await post(PATHS.join, agreeForm(ids), cookie)).status).toBe(303);
  return cookie;
}

/** /admin/gate as an owner sees it. */
export async function adminPageText() {
  asOwner();
  return getText(PATHS.gate, await signIn(ADMIN_ID));
}

/** How /admin/gate lists `repo`, with `note` beside its name. */
export function repoLine(repo: { full_name: string }, note: string) {
  return `<h2>${repo.full_name}</h2><span class="tile-text">${escaped(note)}</span>`;
}

/** Where PyCal Gate asks GitHub for its installation on ORG, as a mockFetch key. */
export const ORG_INSTALLATION = `GET ${API_BASE}/orgs/${ORG}/installation`;

/** An admin saving `settings` for a repo on /admin/gate: each a field of its form. */
export function saveRepo(cookie: string, settings: [string, string][], repoId: number = REPO.id) {
  return post(`${PATHS.gate}/repo`, [["repo_id", String(repoId)], ...settings], cookie);
}

/** An admin setting a repo's `kind` to `mode` on /admin/gate. */
export function setMode(cookie: string, mode: string, kind = "issue", repoId: number = REPO.id) {
  return saveRepo(cookie, [[kind, mode]], repoId);
}

/** Where saving a repo leads: back to it on /admin/gate, open. */
export function savedRepo(repoId: number = REPO.id) {
  return [303, `${PATHS.gate}?saved=${repoId}#repo-${repoId}`];
}

/** An admin asking /admin/gate to read the installation's repos from GitHub again. */
export function refresh(cookie: string) {
  return post(`${PATHS.gate}/refresh`, [], cookie);
}
