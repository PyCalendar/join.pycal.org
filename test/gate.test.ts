/// <reference types="vite/client" />
import { createExecutionContext, env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import manifestJson from "../docs/apps/pycal-gate.json?raw";
import { BOTS, KINDS, type Kind, ORG, PATHS, PROJECTS } from "../src/config";
import { copy } from "../src/copy";
import worker from "../src/index";
import { hmacSha256Hex } from "../src/lib/crypto";
import { API_BASE } from "../src/lib/github";
import { isolateCache } from "../src/lib/github-app";
import { DAY_MS, HOUR_MS, utcDay } from "../src/lib/time";
import { WEEK_DAYS } from "../src/routes/admin/gate";
import { MAX_BODY_BYTES } from "../src/routes/webhooks/gate";
import {
  ADMIN_ID,
  APP_TOKEN_URL,
  activeOwner,
  agree,
  appToken,
  auditRows,
  calledRequests,
  calledUrls,
  countingD1,
  type D1Counts,
  escaped,
  expectD1Budget,
  type FetchSpy,
  filled,
  get,
  graceMs,
  insertDocVersion,
  iso,
  mockFetch,
  NOW,
  notFound,
  ORIGIN,
  ownerCheck,
  pidOf,
  post,
  type Route,
  SOURCES,
  signIn,
} from "./helpers";

// Placeholder ids and logins, shaped like the sandbox captures (plan 3.19 g).
const REPO = { id: 101, full_name: `${ORG}/icalendar` };
const OTHER_REPO = { id: 102, full_name: `${ORG}/ical2jcal` };
const NOT_A_PROJECT = { id: 103, full_name: `${ORG}/join.pycal.org` };
const INSTALLATION = 501;
const AUTHOR = { id: 9001, login: "example-contributor" };

const GATE_TOKEN_URL = `${API_BASE}/app/installations/${INSTALLATION}/access_tokens`;
const permissionUrl = (login: string, repo = REPO) =>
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
  extra?: Record<string, unknown>;
}

/** The event and payload for a new item of `kind`. */
function newItem(
  kind: Kind,
  { author = AUTHOR, association = "NONE", repo = REPO, extra = {} }: ItemOptions = {},
): [string, Record<string, unknown>] {
  const [event, action, field] = NEW_ITEM[kind];
  return [
    event,
    {
      action,
      installation: { id: INSTALLATION },
      repository: repo,
      [field]: { number: 7, user: { ...author, type: "User" }, author_association: association },
      ...extra,
    },
  ];
}

function installationEvent(action: string, fields: Record<string, unknown> = {}) {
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
async function deliver(
  event: string,
  payload: unknown,
  options: DeliveryOptions = {},
): Promise<{ res: Response; d1: D1Counts }> {
  const json = JSON.stringify(payload);
  const signed = typeof options.body === "string" ? options.body : json;
  const signature =
    options.signature ??
    `sha256=${await hmacSha256Hex(new TextEncoder().encode(options.secret ?? env.GATE_WEBHOOK_SECRET), signed)}`;
  const method = options.method ?? "POST";
  const counting = countingD1(env.DB);
  const res = await worker.fetch(
    new Request(`${ORIGIN}${PATHS.gateWebhook}`, {
      method,
      body: method === "POST" ? (options.body ?? json) : null,
      headers: {
        "content-type": options.contentType ?? "application/json",
        "x-github-event": event,
        "x-github-delivery": "00000000-0000-0000-0000-000000000000",
        "x-hub-signature-256": signature,
        ...options.headers,
      },
    }),
    { ...env, ...options.bindings, DB: counting.db },
    createExecutionContext(),
  );
  return { res, d1: counting.counts };
}

/** Puts REPO in gate_repos with each kind in the given mode, observe unless said otherwise. */
async function watch(modes: Partial<Record<Kind, string>> = {}) {
  await env.DB.prepare(
    "INSERT INTO gate_repos (repo_id, full_name, installation_id, updated_at) VALUES (?, ?, ?, ?)",
  )
    .bind(REPO.id, REPO.full_name, INSTALLATION, NOW)
    .run();
  await env.DB.batch(
    KINDS.map((kind) =>
      env.DB.prepare(
        "INSERT INTO gate_modes (repo_id, kind, mode, updated_at) VALUES (?, ?, ?, ?)",
      ).bind(REPO.id, kind, modes[kind] ?? "observe", NOW),
    ),
  );
}

/** GitHub answering the gate's permission check for `login` with `answer`. */
function permissionCheck(answer: Route, login = AUTHOR.login): Record<string, Route> {
  return { [`POST ${GATE_TOKEN_URL}`]: appToken, [`GET ${permissionUrl(login)}`]: answer };
}

const permission =
  (level: string, role = level): Route =>
  () =>
    Response.json({ permission: level, role_name: role });

async function counted() {
  const { results } = await env.DB.prepare(
    "SELECT repo_id, kind, subject, outcome, n FROM gate_daily ORDER BY kind, outcome",
  ).all();
  return results;
}

async function deliveries() {
  return env.DB.prepare("SELECT events, max_bytes FROM webhook_daily WHERE app = 'gate'").first();
}

async function modes() {
  const { results } = await env.DB.prepare(
    "SELECT repo_id, kind, mode FROM gate_modes ORDER BY repo_id, kind",
  ).all();
  return results;
}

/** What modes() reads for a repo with every kind in `mode`. */
function everyKind(repoId: number, mode: string) {
  return [...KINDS].sort().map((kind) => ({ repo_id: repoId, kind, mode }));
}

/** Checks a delivery kept to plan 3.19 f: ≤ 3 D1 round trips, ≤ 50 statements, ≤ 2 reads of GitHub. */
function expectWithinBudget(d1: D1Counts, github: FetchSpy) {
  expectD1Budget(d1);
  const requests = calledRequests(github);
  expect(requests.length).toBeLessThanOrEqual(2);
  for (const req of requests) {
    expect(req.url.startsWith(`${API_BASE}/`)).toBe(true);
    expect(req.method === "GET" || req.url.endsWith("/access_tokens")).toBe(true);
  }
}

describe("gate webhook", () => {
  it("answers anything but a POST with 405, touching nothing", async () => {
    const github = mockFetch({});
    const { res, d1 } = await deliver("issues", {}, { method: "GET" });
    expect([res.status, res.headers.get("allow")]).toEqual([405, "POST"]);
    expect(d1.roundTrips).toBe(0);
    expect(github).not.toHaveBeenCalled();
  });

  it.each([
    ["says it is", { headers: { "content-length": String(MAX_BODY_BYTES + 1) }, body: "{}" }],
    [
      "streams",
      {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(MAX_BODY_BYTES + 1));
            controller.close();
          },
        }),
      },
    ],
  ])("refuses a body that %s over 1 MB with 413, touching nothing", async (_, options) => {
    const github = mockFetch({});
    const { res, d1 } = await deliver("issues", {}, options);
    expect(res.status).toBe(413);
    expect(d1.roundTrips).toBe(0);
    expect(github).not.toHaveBeenCalled();
  });

  it.each([
    ["signed with another secret", { secret: "not-the-secret" }],
    ["unsigned", { signature: "" }],
    ["signed with SHA-1", { signature: "sha1=0123456789abcdef0123456789abcdef01234567" }],
    ["signed with garbage", { signature: "sha256=zz" }],
  ])("refuses a delivery %s with 401, touching nothing", async (_, options) => {
    await watch();
    const github = mockFetch({});
    const { res, d1 } = await deliver(...newItem("issue"), options);
    expect(res.status).toBe(401);
    expect(d1.roundTrips).toBe(0);
    expect(github).not.toHaveBeenCalled();
  });

  it("refuses a form-encoded delivery as a cross-site form post, and takes the same one as JSON", async () => {
    await watch({ issue: "off" });
    const github = mockFetch({});
    const [event, payload] = newItem("issue");
    const form = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
    const asForm = await deliver(event, payload, {
      body: form,
      contentType: "application/x-www-form-urlencoded",
    });
    expect(asForm.res.status).toBe(403);
    expect(asForm.d1.roundTrips).toBe(0);
    expect((await deliver(event, payload)).res.status).toBe(204);
    expect(github).not.toHaveBeenCalled();
  });

  it("fails loudly, touching nothing, when its secret isn't set", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { res, d1 } = await deliver(...newItem("issue"), {
      bindings: { GATE_WEBHOOK_SECRET: "" },
      // What an empty key would sign it with doesn't matter: it's refused before checking.
      signature: "sha256=00",
    });
    expect(res.status).toBe(500);
    expect(d1.roundTrips).toBe(0);
  });

  it.each([
    ["ping", { zen: "Keep it logically awesome.", hook_id: 1 }],
    ["issues", { ...newItem("issue")[1], action: "reopened" }],
    ["issues", { ...newItem("issue")[1], action: "status_changed" }],
    ["issues", { ...newItem("issue")[1], action: "edited" }],
    ["pull_request", { ...newItem("pr")[1], action: "closed" }],
    ["pull_request", { ...newItem("pr")[1], action: "synchronize" }],
    ["discussion", { ...newItem("discussion")[1], action: "pinned" }],
    ["issue_comment", { ...newItem("issue")[1], action: "created" }],
    ["installation", installationEvent("new_permissions_accepted")],
    ["star", { action: "created" }],
  ])(
    "answers %s with 204 and no D1 or GitHub call, whatever the action",
    async (event, payload) => {
      await watch();
      const github = mockFetch({});
      const { res, d1 } = await deliver(event, payload);
      expect(res.status).toBe(204);
      expect(d1.roundTrips).toBe(0);
      expect(github).not.toHaveBeenCalled();
    },
  );
});

describe("observing new items", () => {
  beforeEach(() => watch());

  it.each(KINDS)(
    "counts a new %s from someone who hasn't agreed and can't write as observed, within budget",
    async (kind) => {
      const github = mockFetch(permissionCheck(permission("read")));
      const [event, payload] = newItem(kind);
      const { res, d1 } = await deliver(event, payload);
      expect(res.status).toBe(204);
      expect(await counted()).toEqual([
        { repo_id: REPO.id, kind, subject: "item", outcome: "observed", n: 1 },
      ]);
      expect(calledUrls(github)).toEqual([GATE_TOKEN_URL, permissionUrl(AUTHOR.login)]);
      expectWithinBudget(d1, github);
      expect(await deliveries()).toEqual({
        events: 1,
        max_bytes: new TextEncoder().encode(JSON.stringify(payload)).byteLength,
      });
    },
  );

  it.each(KINDS)(
    "lets a new %s through from someone who has agreed, without asking GitHub",
    async (kind) => {
      await agree(AUTHOR.id);
      const github = mockFetch({});
      const { res, d1 } = await deliver(...newItem(kind));
      expect(res.status).toBe(204);
      expect(await counted()).toEqual([
        { repo_id: REPO.id, kind, subject: "item", outcome: "compliant", n: 1 },
      ]);
      expect(github).not.toHaveBeenCalled();
      expectWithinBudget(d1, github);
    },
  );

  /** The author agreed to version 1, and a material coc version 2 is due `offset` from now. */
  async function changedRulesFor(offset: number) {
    await agree(AUTHOR.id);
    await insertDocVersion("coc", 2, { material: true, deadline: iso(Date.now() + offset) });
  }

  it.each([
    ["in the window to agree again", DAY_MS],
    ["in grace", -DAY_MS],
  ])("lets an author through %s, without asking GitHub", async (_, offset) => {
    await changedRulesFor(offset);
    const github = mockFetch({});
    const { d1 } = await deliver(...newItem("issue"));
    expect(await counted()).toMatchObject([{ kind: "issue", outcome: "compliant", n: 1 }]);
    expect(github).not.toHaveBeenCalled();
    expectWithinBudget(d1, github);
  });

  it("checks an author whose grace has ended like anyone who hasn't agreed", async () => {
    await changedRulesFor(-(await graceMs()) - HOUR_MS);
    const github = mockFetch(permissionCheck(permission("read")));
    await deliver(...newItem("issue"));
    expect(await counted()).toMatchObject([{ kind: "issue", outcome: "observed", n: 1 }]);
    expect(calledUrls(github).some((url) => url.endsWith("/permission"))).toBe(true);
  });

  it.each([
    ["admin", "admin", "compliant"],
    ["write", "maintain", "compliant"],
    ["write", "write", "compliant"],
    ["read", "triage", "observed"],
    ["read", "read", "observed"],
    ["none", "none", "observed"],
  ])("counts an author with %s (%s) on the repo as %s", async (level, role, outcome) => {
    mockFetch(permissionCheck(permission(level, role)));
    await deliver(...newItem("pr"));
    expect(await counted()).toMatchObject([{ kind: "pr", outcome, n: 1 }]);
  });

  it("counts an author GitHub doesn't know as observed", async () => {
    mockFetch(permissionCheck(notFound));
    await deliver(...newItem("issue"));
    expect(await counted()).toMatchObject([{ outcome: "observed", n: 1 }]);
  });

  it.each([
    ["fails", () => new Response(null, { status: 503 })],
    ["rate-limits the gate", () => new Response(null, { status: 403 })],
    [
      "can't be reached",
      () => {
        throw new TypeError("network down");
      },
    ],
  ])("answers 502 and counts nothing when GitHub %s", async (_, answer) => {
    mockFetch(permissionCheck(answer));
    const { res } = await deliver(...newItem("issue"));
    expect(res.status).toBe(502);
    expect(await counted()).toEqual([]);
    expect(await deliveries()).toBeNull();
  });

  it("lets allowed bots through by id, without asking GitHub", async () => {
    const github = mockFetch({});
    for (const bot of BOTS.default) await deliver(...newItem("pr", { author: bot }));
    expect(await counted()).toMatchObject([{ outcome: "compliant", n: BOTS.default.length }]);
    expect(github).not.toHaveBeenCalled();
  });

  it("asks GitHub about an account that only borrows a bot's login", async () => {
    const lookalike = { id: AUTHOR.id, login: BOTS.default[0]?.login ?? "" };
    const github = mockFetch(permissionCheck(permission("read"), lookalike.login));
    await deliver(...newItem("pr", { author: lookalike }));
    expect(await counted()).toMatchObject([{ outcome: "observed" }]);
    expect(calledUrls(github)).toContain(permissionUrl(lookalike.login));
  });

  it("adds a repo's own bots to the default list, for that repo only", async () => {
    const extra = { id: 424242, login: "example-app[bot]" };
    BOTS.perRepo[REPO.full_name] = [extra];
    try {
      mockFetch({});
      await deliver(...newItem("issue", { author: extra }));
      expect(await counted()).toMatchObject([{ outcome: "compliant" }]);
    } finally {
      delete BOTS.perRepo[REPO.full_name];
    }
  });

  it("skips its own items, counting none", async () => {
    const github = mockFetch({});
    const { res } = await deliver(...newItem("issue", { author: BOTS.self }));
    expect(res.status).toBe(204);
    expect(await counted()).toEqual([]);
    expect(github).not.toHaveBeenCalled();
  });

  it("counts a transferred issue as skipped, without asking GitHub", async () => {
    const github = mockFetch({});
    const changes = { old_issue: { number: 3 }, old_repository: { id: 999 } };
    await deliver(...newItem("issue", { extra: { changes } }));
    expect(await counted()).toMatchObject([{ outcome: "skipped_transfer", n: 1 }]);
    expect(github).not.toHaveBeenCalled();
  });

  it("counts nothing for a kind that's off or a repo that isn't a project", async () => {
    await env.DB.prepare("UPDATE gate_modes SET mode = 'off' WHERE kind = 'pr'").run();
    const github = mockFetch({});
    await deliver(...newItem("pr"));
    const stray = await deliver(...newItem("issue", { repo: NOT_A_PROJECT }));
    expect(await counted()).toEqual([]);
    expect(github).not.toHaveBeenCalled();
    // Only the delivery count: no read for a repo the gate may not watch.
    expect(stray.d1.roundTrips).toBe(1);
    expect(await deliveries()).toMatchObject({ events: 2 });
  });

  it("decides the same, with the same calls, whatever author_association says", async () => {
    const seen: unknown[] = [];
    for (const association of ["NONE", "MEMBER", "OWNER"]) {
      isolateCache.tokens.clear();
      const github = mockFetch(permissionCheck(permission("read")));
      await deliver(...newItem("issue", { association }));
      seen.push(calledUrls(github));
      vi.restoreAllMocks();
    }
    expect(seen).toEqual([seen[0], seen[0], seen[0]]);
    expect(await counted()).toMatchObject([{ outcome: "observed", n: 3 }]);
  });

  it("reuses its token for the next item", async () => {
    const github = mockFetch(permissionCheck(permission("read")));
    await deliver(...newItem("issue"));
    await deliver(...newItem("pr"));
    expect(calledUrls(github).filter((url) => url === GATE_TOKEN_URL)).toHaveLength(1);
  });
});

describe("installation events", () => {
  it("adds the project repos it's installed on with every kind off, and nothing else", async () => {
    const github = mockFetch({});
    const { res } = await deliver(
      "installation",
      installationEvent("created", { repositories: [REPO, NOT_A_PROJECT] }),
    );
    expect(res.status).toBe(204);
    expect(await modes()).toEqual(everyKind(REPO.id, "off"));
    const [entry] = await auditRows();
    expect([entry?.actor, entry?.action, JSON.parse(entry?.data ?? "")]).toEqual([
      "github",
      "gate.installation_changed",
      { installation_id: INSTALLATION, action: "created", repo_ids: [REPO.id] },
    ]);
    expect(github).not.toHaveBeenCalled();
  });

  it("adds repos added to the installation, keeping the modes of repos it had", async () => {
    await watch();
    await deliver(
      "installation_repositories",
      installationEvent("added", { repositories_added: [REPO, OTHER_REPO] }),
    );
    expect(await modes()).toEqual([
      ...everyKind(REPO.id, "observe"),
      ...everyKind(OTHER_REPO.id, "off"),
    ]);
  });

  it.each([
    ["deleted", "installation", installationEvent("deleted")],
    ["suspend", "installation", installationEvent("suspend")],
    [
      "removed",
      "installation_repositories",
      installationEvent("removed", { repositories_removed: [REPO] }),
    ],
  ])(
    "turns every kind off when the installation is %s, and records it",
    async (action, event, payload) => {
      await watch();
      await deliver(event, payload);
      expect(await modes()).toEqual(everyKind(REPO.id, "off"));
      const [entry] = await auditRows();
      expect(JSON.parse(entry?.data ?? "")).toEqual({
        installation_id: INSTALLATION,
        action,
        repo_ids: [REPO.id],
      });
    },
  );

  it("leaves every kind off when a suspended installation comes back", async () => {
    await watch();
    await deliver("installation", installationEvent("suspend"));
    await deliver("installation", installationEvent("unsuspend"));
    expect(await modes()).toEqual(everyKind(REPO.id, "off"));
    expect((await auditRows()).map((r) => JSON.parse(r.data).action)).toEqual([
      "suspend",
      "unsuspend",
    ]);
  });

  it("records an event that changes nothing only as a delivery", async () => {
    await watch();
    for (const action of ["unsuspend", "unsuspend"]) {
      await deliver("installation", installationEvent(action));
    }
    await deliver("installation", installationEvent("created", { repositories: [REPO] }));
    expect(await auditRows()).toEqual([]);
    expect(await deliveries()).toMatchObject({ events: 3 });
  });

  it("counts a delivery that changes something once, in the same write", async () => {
    await deliver("installation", installationEvent("created", { repositories: [REPO] }));
    expect([(await auditRows()).length, await deliveries()]).toMatchObject([1, { events: 1 }]);
  });

  it("keeps a removed repo removed, however much happens to other repos after", async () => {
    await watch();
    await deliver(
      "installation_repositories",
      installationEvent("removed", { repositories_removed: [REPO] }),
    );
    for (const action of ["added", "removed", "added"]) {
      await deliver(
        "installation_repositories",
        installationEvent(action, { [`repositories_${action}`]: [OTHER_REPO] }),
      );
    }
    mockFetch({ [`POST ${APP_TOKEN_URL}`]: appToken, ...ownerCheck(ADMIN_ID, activeOwner) });
    const body = await (await get(PATHS.gate, await signIn(ADMIN_ID))).text();
    expect(body).toContain(`${REPO.full_name} (${copy.gate.status.removed})`);
    expect(body).toContain(`${OTHER_REPO.full_name} (${copy.gate.status.installed})`);
  });

  it("doesn't bring a removed repo back when its installation is suspended and unsuspended", async () => {
    await watch();
    await deliver(
      "installation_repositories",
      installationEvent("removed", { repositories_removed: [REPO] }),
    );
    for (const action of ["suspend", "unsuspend"]) {
      await deliver("installation", installationEvent(action));
    }
    expect((await auditRows()).map((r) => JSON.parse(r.data).action)).toEqual(["removed"]);
  });

  it("adds a repo under a name that a renamed repo still holds", async () => {
    await watch();
    const sameName = { id: 104, full_name: REPO.full_name };
    const { res } = await deliver(
      "installation_repositories",
      installationEvent("added", { repositories_added: [sameName] }),
    );
    expect(res.status).toBe(204);
    const { results } = await env.DB.prepare(
      "SELECT repo_id, full_name FROM gate_repos ORDER BY repo_id",
    ).all();
    expect(results).toEqual([
      { repo_id: REPO.id, full_name: `#${REPO.id}` },
      { repo_id: sameName.id, full_name: sameName.full_name },
    ]);
  });

  it("records nothing for repos it doesn't keep", async () => {
    await deliver(
      "installation_repositories",
      installationEvent("added", { repositories_added: [NOT_A_PROJECT] }),
    );
    expect([await modes(), await auditRows()]).toEqual([[], []]);
  });
});

describe("/admin/gate", () => {
  /** GitHub saying ADMIN_ID owns the org, plus `routes`. */
  const asOwner = (routes: Record<string, Route> = {}) =>
    mockFetch({
      [`POST ${APP_TOKEN_URL}`]: appToken,
      ...ownerCheck(ADMIN_ID, activeOwner),
      ...routes,
    });

  function setMode(cookie: string, mode: string, kind = "issue", repoId = String(REPO.id)) {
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

  it("sends signed-out people to sign in, and refuses someone who doesn't own the org", async () => {
    const res = await get(PATHS.gate);
    expect([res.status, res.headers.get("location")]).toEqual([302, `/login?next=${PATHS.gate}`]);
    mockFetch({ [`POST ${APP_TOKEN_URL}`]: appToken, ...ownerCheck(1, notFound) });
    const cookie = await signIn(1);
    expect((await get(PATHS.gate, cookie)).status).toBe(403);
    expect((await setMode(cookie, "observe")).status).toBe(403);
  });

  it("shows each repo with its modes, today's and the week's counts, and the deliveries", async () => {
    await watch({ pr: "off" });
    const today = utcDay(Date.now());
    const earlier = utcDay(Date.now() - 3 * DAY_MS);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO gate_daily (day, repo_id, kind, subject, outcome, n) VALUES (?, ?, 'issue', 'item', 'observed', 2), (?, ?, 'issue', 'item', 'observed', 3)",
      ).bind(today, REPO.id, earlier, REPO.id),
      env.DB.prepare(
        "INSERT INTO webhook_daily (day, app, events, max_bytes) VALUES (?, 'gate', 4, 9950), (?, 'gate', 1, 400)",
      ).bind(today, earlier),
    ]);
    asOwner();
    const body = await (await get(PATHS.gate, await signIn(ADMIN_ID))).text();
    expect(body).toContain(`${REPO.full_name} (${copy.gate.status.installed})`);
    expect(body).toMatch(
      new RegExp(`id="mode-${REPO.id}-issue"[^]*?<option value="observe" selected`),
    );
    expect(body).toMatch(new RegExp(`id="mode-${REPO.id}-pr"[^]*?<option value="off" selected`));
    expect(body).not.toContain('value="enforce"');
    const line = filled(copy.gate.count, {
      outcome: copy.gate.outcomes.observed,
      today: 2,
      week: 5,
      days: WEEK_DAYS,
    });
    expect(body).toContain(escaped(line));
    const sent = filled(copy.gate.deliveries, { days: WEEK_DAYS, events: 5, bytes: 9950 });
    expect(body).toContain(escaped(sent));
  });

  it("says when there's nothing to watch yet", async () => {
    asOwner();
    expect(await (await get(PATHS.gate, await signIn(ADMIN_ID))).text()).toContain(
      escaped(copy.gate.none),
    );
  });

  it("sets a mode and records who changed it, and records nothing when it stays the same", async () => {
    await watch({ issue: "off" });
    asOwner();
    const cookie = await signIn(ADMIN_ID);
    const res = await setMode(cookie, "observe");
    expect([res.status, res.headers.get("location")]).toEqual([303, PATHS.gate]);
    expect(await setMode(cookie, "observe")).toMatchObject({ status: 303 });
    expect((await modes()).find((m) => m.kind === "issue")).toMatchObject({ mode: "observe" });
    const rows = await auditRows();
    const pid = await pidOf(ADMIN_ID);
    expect(rows.map((r) => [r.actor, r.action, JSON.parse(r.data)])).toEqual([
      [
        `pid:${pid}`,
        "gate.mode_changed",
        { repo_id: REPO.id, kind: "issue", from: "off", to: "observe" },
      ],
    ]);
  });

  it.each([
    ["enforce", "enforce", "issue"],
    ["an unknown mode", "sweep", "issue"],
    ["an unknown kind", "observe", "comment"],
  ])("refuses %s with 400, changing nothing", async (_, mode, kind) => {
    await watch({ issue: "off" });
    asOwner();
    const res = await setMode(await signIn(ADMIN_ID), mode, kind);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(escaped(copy.gate.modeRefused));
    expect((await modes()).find((m) => m.kind === "issue")).toMatchObject({ mode: "off" });
    expect(await auditRows()).toEqual([]);
  });

  it("answers 404 for a repo it doesn't keep", async () => {
    asOwner();
    expect((await setMode(await signIn(ADMIN_ID), "observe", "issue", "999")).status).toBe(404);
  });

  /** GitHub listing PyCal Gate's installation on ORG with `listing`. */
  const installedOn = (listing: Route) =>
    asOwner({
      [`GET ${API_BASE}/orgs/${ORG}/installation`]: () => Response.json({ id: INSTALLATION }),
      [`POST ${GATE_TOKEN_URL}`]: appToken,
      [`GET ${API_BASE}/installation/repositories?per_page=100`]: listing,
    });
  const listing =
    (repositories: object[], total = repositories.length): Route =>
    () =>
      Response.json({ total_count: total, repositories });

  it("refreshes from GitHub: adds what's listed, turns off what isn't any more", async () => {
    await watch();
    installedOn(listing([OTHER_REPO, NOT_A_PROJECT]));
    const cookie = await signIn(ADMIN_ID);
    expect((await post(`${PATHS.gate}/refresh`, [], cookie)).status).toBe(303);
    expect(await modes()).toEqual([
      ...everyKind(REPO.id, "off"),
      ...everyKind(OTHER_REPO.id, "off"),
    ]);
    const body = await (await get(PATHS.gate, cookie)).text();
    expect(body).toContain(`${REPO.full_name} (${copy.gate.status.removed})`);
    expect(body).toContain(`${OTHER_REPO.full_name} (${copy.gate.status.installed})`);
    expect(body).toContain(escaped(copy.gate.installationChanged));
  });

  it("turns off a repo left under an old installation that GitHub doesn't list", async () => {
    await watch();
    await env.DB.prepare("UPDATE gate_repos SET installation_id = 1").run();
    installedOn(listing([OTHER_REPO]));
    await post(`${PATHS.gate}/refresh`, [], await signIn(ADMIN_ID));
    expect((await modes()).filter((m) => m.repo_id === REPO.id)).toEqual(everyKind(REPO.id, "off"));
  });

  it("records a suspension a refresh finds, without asking for a token", async () => {
    await watch();
    const github = asOwner({
      [`GET ${API_BASE}/orgs/${ORG}/installation`]: () =>
        Response.json({ id: INSTALLATION, suspended_at: "2026-12-09T10:00:00Z" }),
    });
    const cookie = await signIn(ADMIN_ID);
    expect((await post(`${PATHS.gate}/refresh`, [], cookie)).status).toBe(303);
    expect(await modes()).toEqual(everyKind(REPO.id, "off"));
    expect(await (await get(PATHS.gate, cookie)).text()).toContain(
      `${REPO.full_name} (${copy.gate.status.suspended})`,
    );
    expect(calledUrls(github)).not.toContain(GATE_TOKEN_URL);
  });

  it("records nothing when a refresh finds nothing new", async () => {
    installedOn(listing([REPO]));
    const cookie = await signIn(ADMIN_ID);
    for (let i = 0; i < 3; i++) await post(`${PATHS.gate}/refresh`, [], cookie);
    expect((await auditRows()).map((r) => JSON.parse(r.data).action)).toEqual(["added"]);
  });

  it.each([
    ["can't list the repos", notFound],
    ["lists more repos than one page holds", listing([OTHER_REPO], 101)],
  ])("turns nothing off and answers 502 when GitHub %s", async (_, answer) => {
    await watch();
    installedOn(answer);
    const res = await post(`${PATHS.gate}/refresh`, [], await signIn(ADMIN_ID));
    expect(res.status).toBe(502);
    expect(await modes()).toEqual(everyKind(REPO.id, "observe"));
    expect(await auditRows()).toEqual([]);
  });

  it("says so when PyCal Gate isn't installed, and answers 502 when GitHub fails", async () => {
    asOwner({ [`GET ${API_BASE}/orgs/${ORG}/installation`]: notFound });
    const cookie = await signIn(ADMIN_ID);
    const missing = await post(`${PATHS.gate}/refresh`, [], cookie);
    expect([
      missing.status,
      (await missing.text()).includes(escaped(copy.gate.notInstalled)),
    ]).toEqual([400, true]);
    vi.restoreAllMocks();
    asOwner({
      [`GET ${API_BASE}/orgs/${ORG}/installation`]: () => new Response(null, { status: 503 }),
    });
    const failed = await post(`${PATHS.gate}/refresh`, [], cookie);
    expect(failed.status).toBe(502);
    expect(await failed.text()).toContain(escaped(copy.admin.githubFailed));
  });

  it("still answers other admin paths with a plain 404", async () => {
    const github = mockFetch({});
    for (const path of [`${PATHS.gate}-x`, "/admin/gates"]) {
      expect((await get(path, await signIn(ADMIN_ID))).status).toBe(404);
    }
    expect(github).not.toHaveBeenCalled();
  });
});

describe("PyCal Gate registration", () => {
  const manifest = JSON.parse(manifestJson);

  it("is private and read-only, and sends new items to the webhook", () => {
    expect(manifest.public).toBe(false);
    expect(manifest.default_permissions).toEqual({
      issues: "read",
      pull_requests: "read",
      discussions: "read",
      metadata: "read",
    });
    expect(manifest.default_events).toEqual(["issues", "pull_request", "discussion"]);
    expect(manifest.hook_attributes).toEqual({
      url: `${env.PUBLIC_ORIGIN}${PATHS.gateWebhook}`,
      active: true,
    });
  });

  it("knows every bot by a real numeric id", () => {
    for (const bot of [...BOTS.default, ...Object.values(BOTS.perRepo).flat(), BOTS.self]) {
      expect(Number.isSafeInteger(bot.id) && bot.id > 0, bot.login).toBe(true);
      expect(bot.login).toMatch(/\[bot\]$/);
    }
  });

  it("watches only the repos of PyCalendar's own projects", () => {
    expect(PROJECTS.some((p) => p.repos.includes(REPO.full_name) && !p.external)).toBe(true);
    expect(PROJECTS.some((p) => p.repos.includes(NOT_A_PROJECT.full_name))).toBe(false);
  });

  it("never reads author_association", () => {
    expect(SOURCES.length).toBeGreaterThan(0);
    for (const text of SOURCES) expect(text).not.toContain("author_association");
  });
});
