import { env } from "cloudflare:test";
import { expect } from "vitest";
import { KINDS, type Kind, ORG, PATHS } from "../src/config";
import { hmacSha256Hex } from "../src/lib/crypto";
import type { Mode } from "../src/lib/gate";
import { API_BASE } from "../src/lib/github";
import {
  ADMIN_ID,
  APP_TOKEN_URL,
  activeOwner,
  addGateRepo,
  appToken,
  calledRequests,
  type D1Counts,
  expectD1Budget,
  type FetchSpy,
  fetchCounted,
  mockFetch,
  ORIGIN,
  ownerCheck,
  post,
  type Route,
} from "./helpers";

// Placeholder ids and logins, shaped like the sandbox captures (plan 3.19 g).
export const REPO = { id: 101, full_name: `${ORG}/icalendar` };
export const OTHER_REPO = { id: 102, full_name: `${ORG}/ical2jcal` };
export const NOT_A_PROJECT = { id: 103, full_name: `${ORG}/join.pycal.org` };
export const INSTALLATION = 501;
export const AUTHOR = { id: 9001, login: "example-contributor" };

export const GATE_TOKEN_URL = `${API_BASE}/app/installations/${INSTALLATION}/access_tokens`;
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

/** GitHub answering the gate's permission check for `login` with `answer`. */
export function permissionCheck(answer: Route, login = AUTHOR.login): Record<string, Route> {
  return { [`POST ${GATE_TOKEN_URL}`]: appToken, [`GET ${permissionUrl(login)}`]: answer };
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

/** What modes() reads for a repo with every kind in `mode`. */
export function everyKind(repoId: number, mode: string) {
  return [...KINDS].sort().map((kind) => ({ repo_id: repoId, kind, mode }));
}

/** Checks a delivery kept to plan 3.19 f: ≤ 3 D1 round trips, ≤ 50 statements, ≤ 2 reads of GitHub. */
export function expectWithinBudget(d1: D1Counts, github: FetchSpy) {
  expectD1Budget(d1);
  const requests = calledRequests(github);
  expect(requests.length).toBeLessThanOrEqual(2);
  for (const req of requests) {
    expect(req.url.startsWith(`${API_BASE}/`)).toBe(true);
    expect(req.method === "GET" || req.url.endsWith("/access_tokens")).toBe(true);
  }
}

/** GitHub saying ADMIN_ID owns the org, plus `routes`. */
export const asOwner = (routes: Record<string, Route> = {}) =>
  mockFetch({
    [`POST ${APP_TOKEN_URL}`]: appToken,
    ...ownerCheck(ADMIN_ID, activeOwner),
    ...routes,
  });

/** An admin setting REPO's `kind` to `mode` on /admin/gate. */
export function setMode(cookie: string, mode: string, kind = "issue", repoId = String(REPO.id)) {
  return post(
    `${PATHS.gate}/mode`,
    [
      ["repo_id", repoId],
      ["kind", kind],
      ["mode", mode],
    ],
    cookie,
  );
}
