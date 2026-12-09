import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BOTS, itemUrl, type Kind, PATHS } from "../src/config";
import { copy, fillText } from "../src/copy";
import { ALERTS_PER_RUN, DIGEST_HOUR, runAlerts } from "../src/cron/alerts";
import { runOps } from "../src/cron/ops";
import { LIVE_CHECKS, runSafety, SAFETY_STATEMENTS, WEBHOOK_GRACE_MS } from "../src/cron/safety";
import { TIMERS_PER_RUN } from "../src/cron/timers";
import worker from "../src/index";
import { withAudit } from "../src/lib/audit";
import { sha256Hex } from "../src/lib/crypto";
import {
  BACKOFF_HOURS,
  cancelOp,
  GATE_ACTOR,
  gateAction,
  KEPT_DAYS,
  leaseEnd,
  OPS_PER_RUN,
  purgeGate,
  queueOp,
  SAFETY_WINDOW_DAYS,
  type Variant,
} from "../src/lib/enforce";
import { ITEM_OUTCOMES, type Item, type ItemOutcome, seeItem } from "../src/lib/gate";
import { API_BASE } from "../src/lib/github";
import { isolateCache } from "../src/lib/github-app";
import { ALERT_BACKOFF_HOURS, ALERT_MAX_AGE_MS, alert, BROKEN_KEY } from "../src/lib/matrix";
import { DAY_MS, HOUR_MS, MINUTE_MS, utcDateTime } from "../src/lib/time";
import {
  AUTHOR,
  asOwner,
  counted,
  deliver,
  deliveries,
  GATE_TOKEN_URL,
  INSTALLATION,
  installationEvent,
  modes,
  newItem,
  OTHER_REPO,
  permission,
  permissionCheck,
  permissionUrl,
  REPO,
  setMode,
  watch,
} from "./gate-fixtures";
import {
  ADMIN_ID,
  addGateRepo,
  agree,
  appToken,
  auditRows,
  calledRequests,
  calledUrls,
  countingD1,
  cronRunAt,
  D1_STATEMENTS,
  escaped,
  expectD1Budget,
  get,
  graceMs,
  insertDocVersion,
  iso,
  LONG_AGO,
  MATRIX,
  MATRIX_ENV,
  MATRIX_SEND,
  makeOpsDue,
  materialChange,
  matrixSends,
  matrixSent,
  mockFetch,
  NOW,
  ORIGIN,
  outbox,
  pidOf,
  post,
  queueDueAlerts,
  type Route,
  SUBREQUESTS,
  settingValue,
  signIn,
} from "./helpers";

// Placeholder ids and logins, as in gate-fixtures.
const MAINTAINER = { id: 9100, login: "example-maintainer" };
const COMMENT_ID = 555;
const DISCUSSION_COMMENT = "DC_1";
const GRAPHQL_URL = `${API_BASE}/graphql`;
const INSTALLATION_URL = `${API_BASE}/app/installations/${INSTALLATION}`;
const CONTROLLER: ScheduledController = { scheduledTime: 0, cron: "", noRetry() {} };

const issueUrl = (number: number) => `${API_BASE}/repos/${REPO.full_name}/issues/${number}`;

/** GitHub taking every step of closing items `numbers`: the token, comment, close and lock. */
function closes(numbers = [7], routes: Record<string, Route> = {}): Record<string, Route> {
  const steps = numbers.flatMap((n) => [
    [`POST ${issueUrl(n)}/comments`, () => Response.json({ id: COMMENT_ID }, { status: 201 })],
    [`PATCH ${issueUrl(n)}`, () => Response.json({})],
    [`PATCH ${API_BASE}/repos/${REPO.full_name}/pulls/${n}`, () => Response.json({})],
    [`PUT ${issueUrl(n)}/lock`, () => new Response(null, { status: 204 })],
  ]);
  return {
    [`POST ${GATE_TOKEN_URL}`]: appToken,
    [`POST ${GRAPHQL_URL}`]: () =>
      Response.json({ data: { c: { comment: { id: DISCUSSION_COMMENT } }, x: {}, l: {} } }),
    ...Object.fromEntries(steps),
    ...routes,
  };
}

/** The comment a closed item of `kind` gets, written out from the copy (plan 3.22, 2.5). */
function expectedComment(kind: Kind, variant: Variant) {
  const t = copy.gateComment;
  const lead = fillText(t[variant], {
    login: AUTHOR.login,
    kind: t.kinds[kind],
    link: ORIGIN,
    new: t.new[kind],
  });
  return variant === "first" ? `${lead}\n\n${t.why}` : lead;
}

/** The outbox's closes. */
const ops = () => outbox("gate_action");

async function items() {
  const { results } = await env.DB.prepare(
    "SELECT kind, number, outcome FROM gate_items ORDER BY kind, number",
  ).all();
  return results;
}

/** A gate_items row for REPO's issue `number`. */
function seenItem(number: number, outcome: ItemOutcome, seenAt = NOW) {
  return seeItem(env.DB, item("issue", number), outcome, seenAt);
}

/** A payload with only what stays once an op is done. */
const redacted = (kind: Kind, number = 7) => ({ repo_id: REPO.id, kind, number });

/** A reopen of item 7 of `kind` by `sender`. */
function reopened(kind: Kind, sender: { id: number; login: string }): [string, object] {
  const [event, payload] = newItem(kind);
  return [event, { ...payload, action: "reopened", sender }];
}

/** Item `number` of `kind` on REPO, by AUTHOR. */
function item(kind: Kind, number = 7): Item {
  return {
    kind,
    repo: REPO,
    installationId: INSTALLATION,
    number,
    nodeId: `N_${kind}_${number}`,
    createdAt: NOW,
    author: AUTHOR,
  };
}

/** Queues a close of item `number` directly, due at `nextAt`. */
function queueClose(number: number, nextAt: string, comment: Variant | null = "first") {
  return queueOp(
    env.DB,
    "gate_action",
    gateAction(item("issue", number), comment),
    NOW,
    nextAt,
  ).run();
}

/** Puts every queued close on its last try. */
function onLastTry() {
  return env.DB.prepare("UPDATE github_ops SET attempts = ? WHERE kind = 'gate_action'")
    .bind(BACKOFF_HOURS.length)
    .run();
}

/** Cancels the one queued close, as a maintainer's reopen does, while it's being sent. */
function cancelWhileSending() {
  return cancelOp(env.DB, 1, "overridden", NOW).run();
}

const clockAt = (now: string) => ({ now: new Date(now), cache: isolateCache });

describe("switching a kind to enforce", () => {
  const installation = (permissions: Record<string, string>): Record<string, Route> => ({
    [`GET ${INSTALLATION_URL}`]: () => Response.json({ permissions }),
  });
  const ALL_WRITE = { issues: "write", pull_requests: "write", discussions: "write" };

  it("refuses with 409 until PyCal Gate may write on all three kinds, changing nothing", async () => {
    await watch();
    asOwner(installation({ ...ALL_WRITE, pull_requests: "read" }));
    const res = await setMode(await signIn(ADMIN_ID), "enforce");
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(escaped(copy.gate.enforceRefused));
    expect((await modes()).find((m) => m.kind === "issue")).toMatchObject({ mode: "observe" });
    expect(await auditRows()).toEqual([]);
  });

  it("answers 502, changing nothing, when GitHub can't say", async () => {
    await watch();
    asOwner({ [`GET ${INSTALLATION_URL}`]: () => new Response(null, { status: 503 }) });
    expect((await setMode(await signIn(ADMIN_ID), "enforce")).status).toBe(502);
    expect(await auditRows()).toEqual([]);
  });

  it("enforces from the moment it's switched, every time, and shows since when", async () => {
    await watch({ issue: "enforce" });
    asOwner(installation(ALL_WRITE));
    const cookie = await signIn(ADMIN_ID);
    const before = new Date().toISOString();
    expect((await setMode(cookie, "observe")).status).toBe(303);
    expect((await setMode(cookie, "enforce")).status).toBe(303);
    const since = await env.DB.prepare(
      "SELECT enforce_since FROM gate_modes WHERE repo_id = ? AND kind = 'issue'",
    )
      .bind(REPO.id)
      .first<string>("enforce_since");
    expect(since !== null && since >= before).toBe(true);
    const pid = await pidOf(ADMIN_ID);
    expect((await auditRows()).map((r) => [r.actor, JSON.parse(r.data)])).toEqual([
      [`pid:${pid}`, { repo_id: REPO.id, kind: "issue", from: "enforce", to: "observe" }],
      [`pid:${pid}`, { repo_id: REPO.id, kind: "issue", from: "observe", to: "enforce" }],
    ]);
    const body = await (await get(PATHS.gate, cookie)).text();
    expect(body).toContain(escaped(fillText(copy.gate.since, { date: utcDateTime(since ?? "") })));
  });
});

describe("observe, recording what it saw", () => {
  beforeEach(() => watch());

  it.each([
    ["observed", "can't write", {}],
    ["skipped_transfer", "was transferred", { extra: { changes: { old_issue: { number: 3 } } } }],
  ])("records an item as %s when its author %s, and sends nothing", async (outcome, _, options) => {
    mockFetch(permissionCheck(permission("read")));
    await deliver(...newItem("issue", options));
    expect(await items()).toEqual([{ kind: "issue", number: 7, outcome }]);
    expect(await ops()).toEqual([]);
  });

  it("records an agreed author's item as compliant", async () => {
    await agree(AUTHOR.id);
    mockFetch({});
    await deliver(...newItem("pr"));
    expect(await items()).toEqual([{ kind: "pr", number: 7, outcome: "compliant" }]);
  });
});

describe("enforce, new items", () => {
  beforeEach(() => watch({ issue: "enforce", pr: "enforce", discussion: "enforce" }));

  it.each(["issue", "pr"] as const)(
    "comments on, closes and locks a new %s from someone who hasn't agreed, after the write",
    async (kind) => {
      let queuedFirst = false;
      const github = mockFetch({
        ...permissionCheck(permission("read")),
        ...closes([7], {
          [`POST ${issueUrl(7)}/comments`]: async () => {
            queuedFirst = (await ops()).length === 1;
            return Response.json({ id: COMMENT_ID }, { status: 201 });
          },
        }),
      });
      const { res, d1 } = await deliver(...newItem(kind));
      expect(res.status).toBe(204);
      expect(queuedFirst).toBe(true);
      const writes = calledRequests(github).slice(3);
      const close =
        kind === "pr"
          ? ["PATCH", `${API_BASE}/repos/${REPO.full_name}/pulls/7`, { state: "closed" }]
          : ["PATCH", issueUrl(7), { state: "closed", state_reason: "not_planned" }];
      expect(
        await Promise.all(writes.map(async (r) => [r.method, r.url, (await r.text()) || null])),
      ).toEqual([
        [
          "POST",
          `${issueUrl(7)}/comments`,
          JSON.stringify({ body: expectedComment(kind, "first") }),
        ],
        [close[0], close[1], JSON.stringify(close[2])],
        ["PUT", `${issueUrl(7)}/lock`, null],
      ]);
      expect(await ops()).toMatchObject([
        { status: "confirmed", result_ref: String(COMMENT_ID), payload: redacted(kind) },
      ]);
      expect(await counted()).toMatchObject([{ kind, outcome: "closed", n: 1 }]);
      expect(await items()).toEqual([{ kind, number: 7, outcome: "closed" }]);
      const [entry] = await auditRows();
      expect([entry?.actor, entry?.action, entry?.subject, JSON.parse(entry?.data ?? "")]).toEqual([
        GATE_ACTOR,
        "gate.close_queued",
        null,
        { repo_id: REPO.id, kind, number: 7, variant: "first" },
      ]);
      expectD1Budget(d1);
    },
  );

  it("closes a discussion in one GraphQL request, declaring $body only with the comment", async () => {
    const github = mockFetch({ ...permissionCheck(permission("read")), ...closes() });
    await deliver(...newItem("discussion"));
    const sent = await Promise.all(
      calledRequests(github)
        .filter((r) => r.url === GRAPHQL_URL)
        .map((r) => r.json<{ query: string; variables: Record<string, string> }>()),
    );
    expect(sent).toHaveLength(1);
    const [first] = sent;
    expect(first?.variables).toEqual({
      id: "N_discussion_7",
      body: expectedComment("discussion", "first"),
    });
    expect(first?.query.indexOf("c: addDiscussionComment")).toBeLessThan(
      first?.query.indexOf("x: closeDiscussion") ?? 0,
    );
    expect(first?.query.indexOf("x: closeDiscussion")).toBeLessThan(
      first?.query.indexOf("l: lockLockable") ?? 0,
    );
    expect(await ops()).toMatchObject([{ status: "confirmed", result_ref: DISCUSSION_COMMENT }]);
    // Every declared variable is used, and every used one declared.
    for (const { query } of sent) {
      const declared = new Set(query.match(/\$\w+(?=:)/g));
      const used = new Set(query.replace(/^mutation\([^)]*\)/, "").match(/\$\w+/g));
      expect(declared).toEqual(used);
    }
  });

  it("keeps a discussion comment's id when closing or locking fails in the same request", async () => {
    const github = mockFetch({
      ...permissionCheck(permission("read")),
      ...closes([7], {
        [`POST ${GRAPHQL_URL}`]: () =>
          Response.json({
            data: { c: { comment: { id: DISCUSSION_COMMENT } }, x: null, l: null },
            errors: [{ type: "FORBIDDEN" }],
          }),
      }),
    });
    await deliver(...newItem("discussion"));
    expect(await ops()).toMatchObject([
      { status: "queued", result_ref: DISCUSSION_COMMENT, last_error: "FORBIDDEN" },
    ]);
    await makeOpsDue(LONG_AGO);
    await runOps(env, new Date().toISOString(), clockAt(new Date().toISOString()));
    const [, retry] = calledRequests(github).filter((r) => r.url === GRAPHQL_URL);
    expect((await (retry as Request).json<{ query: string }>()).query).not.toContain("$body");
  });

  it.each([
    ["went through", 201],
    ["failed", 500],
  ])(
    "leaves a close cancelled while it was being sent cancelled, when sending %s",
    async (_, status) => {
      mockFetch({
        ...permissionCheck(permission("read")),
        ...closes([7], {
          [`POST ${issueUrl(7)}/comments`]: async () => {
            await cancelWhileSending();
            return Response.json({ id: COMMENT_ID }, { status });
          },
        }),
      });
      await deliver(...newItem("issue"));
      expect(await ops()).toMatchObject([{ status: "failed", last_error: "cancelled:overridden" }]);
    },
  );

  it("answers 204 and queues nothing when another writer decided the item first", async () => {
    mockFetch({
      ...permissionCheck(async () => {
        await seenItem(7, "closed").run();
        return Response.json({ permission: "read" });
      }),
    });
    const { res } = await deliver(...newItem("issue"));
    expect(res.status).toBe(204);
    expect(await ops()).toEqual([]);
    expect(await counted()).toEqual([]);
  });

  it("asks GitHub once when the audit chain makes it decide again", async () => {
    const github = mockFetch({
      ...permissionCheck(async () => {
        await withAudit(env.DB, new Date().toISOString(), [], () => ({
          result: null,
          change: { statements: [], entries: [{ actor: "test", action: "test.write" }] },
        }));
        return Response.json({ permission: "read" });
      }),
      ...closes(),
    });
    await deliver(...newItem("issue"));
    expect(calledUrls(github).filter((u) => u.endsWith("/permission"))).toHaveLength(1);
    expect(await ops()).toMatchObject([{ status: "confirmed" }]);
  });

  it("doesn't comment a second time on an item it commented on before", async () => {
    await env.DB.prepare(
      "INSERT INTO gate_commented (repo_id, kind, number, commented_at) VALUES (?, 'discussion', 7, ?)",
    )
      .bind(REPO.id, NOW)
      .run();
    const github = mockFetch({ ...permissionCheck(permission("read")), ...closes() });
    await deliver(...newItem("discussion"));
    const [request] = calledRequests(github).filter((r) => r.url === GRAPHQL_URL);
    const { query, variables } = await (request as Request).json<{
      query: string;
      variables: object;
    }>();
    expect([query.includes("$body"), variables]).toEqual([false, { id: "N_discussion_7" }]);
  });

  it("greets someone whose agreement lapsed with the shorter comment", async () => {
    await agree(AUTHOR.id);
    await insertDocVersion("coc", 2, {
      material: true,
      deadline: iso(Date.now() - (await graceMs()) - HOUR_MS),
    });
    const github = mockFetch({ ...permissionCheck(permission("read")), ...closes() });
    await deliver(...newItem("issue"));
    const comment = calledRequests(github).find((r) => r.url.endsWith("/comments"));
    expect(await comment?.json()).toEqual({ body: expectedComment("issue", "lapsed") });
    expect(expectedComment("issue", "lapsed")).not.toContain(copy.gateComment.why);
  });

  it("keeps the docs lead's paragraph exactly as written", async () => {
    expect(await sha256Hex(copy.gateComment.why)).toBe(
      "d5882bda1921cb9c74154888eace0d027318efed076c73f7d5187c29d1e54c5d",
    );
  });

  it("leaves an item created before enforcing began alone", async () => {
    const github = mockFetch({});
    await deliver(...newItem("issue", { createdAt: LONG_AGO }));
    expect([await counted(), await items(), await ops()]).toEqual([[], [], []]);
    expect(github).not.toHaveBeenCalled();
  });

  it("leaves a close GitHub refused for the cron, keeping the comment it posted", async () => {
    mockFetch({
      ...permissionCheck(permission("read")),
      ...closes([7], { [`PUT ${issueUrl(7)}/lock`]: () => new Response(null, { status: 503 }) }),
    });
    const before = Date.now();
    await deliver(...newItem("issue"));
    const [op] = await ops();
    expect(op).toMatchObject({
      status: "queued",
      attempts: 1,
      result_ref: String(COMMENT_ID),
      last_error: "HTTP 503",
    });
    expect(op?.payload.login).toBe(AUTHOR.login);
    expect(Date.parse(op?.next_at ?? "")).toBeGreaterThanOrEqual(
      before + (BACKOFF_HOURS[0] ?? 0) * HOUR_MS,
    );
  });
});

describe("each delivery is handled once", () => {
  const sameDelivery = { headers: { "x-github-delivery": "11111111-2222-3333-4444-555555555555" } };

  it("refuses an item event without a delivery id with 400, writing nothing", async () => {
    await watch();
    const github = mockFetch({});
    const { res } = await deliver(...newItem("issue"), {
      headers: { "x-github-delivery": "" },
    });
    expect(res.status).toBe(400);
    expect(github).not.toHaveBeenCalled();
    expect(await counted()).toEqual([]);
  });

  it("handles two copies arriving together once", async () => {
    await watch({ issue: "enforce" });
    mockFetch({ ...permissionCheck(permission("read")), ...closes() });
    const results = await Promise.all([
      deliver(...newItem("issue"), sameDelivery),
      deliver(...newItem("issue"), sameDelivery),
    ]);
    expect(results.map((r) => r.res.status)).toEqual([204, 204]);
    expect(await counted()).toMatchObject([{ n: 1 }]);
    expect((await ops()).length).toBe(1);
  });

  it("records a redelivered installation event once", async () => {
    const created = installationEvent("created", { repositories: [REPO] });
    for (let i = 0; i < 2; i++) {
      expect((await deliver("installation", created, sameDelivery)).res.status).toBe(204);
    }
    expect((await auditRows()).length).toBe(1);
    expect(await deliveries()).toMatchObject({ events: 1 });
  });

  it.each(["observe", "enforce"] as const)(
    "changes nothing and asks GitHub nothing for a redelivery, in %s",
    async (mode) => {
      await watch({ issue: mode });
      const github = mockFetch({ ...permissionCheck(permission("read")), ...closes() });
      await deliver(...newItem("issue"), sameDelivery);
      const calls = github.mock.calls.length;
      const again = await deliver(...newItem("issue"), sameDelivery);
      expect(again.res.status).toBe(204);
      expect(github.mock.calls.length).toBe(calls);
      expect(await counted()).toMatchObject([{ n: 1 }]);
      expect((await ops()).length).toBe(mode === "enforce" ? 1 : 0);
    },
  );
});

describe("reopened items", () => {
  const unavailable: Route = () => new Response(null, { status: 503 });

  /** Closes issue 7, leaving its op queued when `lockFails`. */
  async function closedByGate(lockFails = false) {
    await watch({ issue: "enforce" });
    const lock = lockFails ? { [`PUT ${issueUrl(7)}/lock`]: unavailable } : {};
    mockFetch({ ...permissionCheck(permission("read")), ...closes([7], lock) });
    await deliver(...newItem("issue"));
    vi.restoreAllMocks();
  }

  it("keeps an item a maintainer reopens open, and cancels its queued close", async () => {
    await closedByGate(true);
    const github = mockFetch({
      [`POST ${GATE_TOKEN_URL}`]: appToken,
      [`GET ${permissionUrl(MAINTAINER.login)}`]: permission("write"),
    });
    await deliver(...reopened("issue", MAINTAINER));
    expect(calledUrls(github)).toEqual([permissionUrl(MAINTAINER.login)]);
    expect(await items()).toEqual([{ kind: "issue", number: 7, outcome: "overridden" }]);
    expect(await ops()).toMatchObject([
      { status: "failed", last_error: "cancelled:overridden", payload: redacted("issue") },
    ]);
    expect((await auditRows()).map((r) => [r.actor, r.action])).toEqual([
      [GATE_ACTOR, "gate.close_queued"],
      [GATE_ACTOR, "gate.overridden"],
    ]);
    expect(await outbox("matrix_send")).toMatchObject([
      {
        status: "queued",
        payload: { template: "override", args: { repo: REPO.full_name, kind: "issue", number: 7 } },
      },
    ]);
  });

  it.each([
    ["takes it", matrixSent, { status: "confirmed", result_ref: "$event" }, false],
    [
      "refuses the token",
      (() => new Response(null, { status: 401 })) as Route,
      { status: "queued", attempts: 0 },
      true,
    ],
  ] as const)(
    "tells the room about an override at once, and when the room %s, records it",
    async (_, room, op, broken) => {
      await closedByGate();
      const github = mockFetch({
        [`POST ${GATE_TOKEN_URL}`]: appToken,
        [`GET ${permissionUrl(MAINTAINER.login)}`]: permission("write"),
        [MATRIX_SEND]: room,
      });
      await deliver(...reopened("issue", MAINTAINER), { bindings: MATRIX });
      expect(matrixSends(github)).toHaveLength(1);
      expect(await outbox("matrix_send")).toMatchObject([op]);
      expect((await settingValue(BROKEN_KEY)) !== null).toBe(broken);
    },
  );

  it("closes an item its author reopens again, without a second comment", async () => {
    await closedByGate();
    const github = mockFetch({ ...permissionCheck(permission("read")), ...closes() });
    await deliver(...reopened("issue", AUTHOR));
    expect(calledUrls(github).filter((u) => u.endsWith("/comments"))).toEqual([]);
    expect(calledUrls(github)).toContain(`${issueUrl(7)}/lock`);
    expect(await ops()).toMatchObject([{ status: "confirmed" }, { status: "confirmed" }]);
    expect(await counted()).toMatchObject([{ outcome: "closed", n: 2 }]);
  });

  it("closes an author's reopen once, asking GitHub once, when it's delivered twice", async () => {
    await closedByGate();
    const github = mockFetch({ ...permissionCheck(permission("read")), ...closes() });
    const reopen = reopened("issue", AUTHOR);
    const sameDelivery = { headers: { "x-github-delivery": crypto.randomUUID() } };
    await deliver(...reopen, sameDelivery);
    await deliver(...reopen, sameDelivery);
    expect(calledUrls(github).filter((u) => u.endsWith("/lock"))).toHaveLength(1);
    expect(calledUrls(github).filter((u) => u.endsWith("/permission"))).toHaveLength(1);
    expect((await ops()).length).toBe(2);
  });

  it("keeps an item open when its author has agreed by the time they reopen it", async () => {
    await closedByGate();
    await agree(AUTHOR.id);
    mockFetch(permissionCheck(permission("read")));
    await deliver(...reopened("issue", AUTHOR));
    expect(await items()).toEqual([{ kind: "issue", number: 7, outcome: "compliant" }]);
    expect((await ops()).length).toBe(1);
  });

  it.each([
    ["it never closed", async () => watch({ issue: "enforce" }), AUTHOR],
    ["it closed itself", closedByGate, BOTS.self],
  ])("only counts the delivery of a reopen of an item %s", async (_, setUp, sender) => {
    await setUp();
    const github = mockFetch({});
    const before = (await ops()).length;
    await deliver(...reopened("issue", sender));
    expect(github).not.toHaveBeenCalled();
    expect((await ops()).length).toBe(before);
  });

  it("leaves a reopen alone once the repo has left the projects", async () => {
    await closedByGate(true);
    const github = mockFetch({});
    const [event, payload] = reopened("issue", MAINTAINER);
    await deliver(event, { ...payload, repository: { ...REPO, full_name: "someone/elsewhere" } });
    expect(github).not.toHaveBeenCalled();
    expect(await items()).toEqual([{ kind: "issue", number: 7, outcome: "closed" }]);
    expect(await outbox("matrix_send")).toEqual([]);
  });

  it("ignores reopens in observe", async () => {
    await watch();
    const github = mockFetch({});
    await deliver(...reopened("issue", AUTHOR));
    expect(github).not.toHaveBeenCalled();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM webhook_daily").first("n")).toBe(0);
  });
});

describe("the op runner", () => {
  const now = new Date().toISOString();
  const due = iso(Date.parse(now) - HOUR_MS);
  beforeEach(() => watch({ issue: "enforce" }));

  it("leaves an op a webhook still holds, and sends one that's due", async () => {
    await queueClose(7, due);
    await queueClose(8, leaseEnd(now));
    const github = mockFetch(closes([7]));
    expect(await runOps(env, now, clockAt(now))).toBe(1);
    expect(calledUrls(github).every((u) => !u.includes("/issues/8"))).toBe(true);
    expect((await ops()).map((o) => o.status)).toEqual(["confirmed", "queued"]);
  });

  it("sends each op once when two runs overlap", async () => {
    await queueClose(7, due);
    await queueClose(8, due);
    const github = mockFetch(closes([7, 8]));
    await Promise.all([runOps(env, now, clockAt(now)), runOps(env, now, clockAt(now))]);
    const locks = calledUrls(github).filter((u) => u.endsWith("/lock"));
    expect(locks.sort()).toEqual([`${issueUrl(7)}/lock`, `${issueUrl(8)}/lock`]);
  });

  it.each([
    [
      "the repo stopped enforcing",
      "not-enforced",
      () => env.DB.prepare("UPDATE gate_modes SET mode = 'observe'").run(),
    ],
    ["the author agreed", "agreed", () => agree(AUTHOR.id)],
    [
      "the repo left the projects",
      "not-enforced",
      () =>
        env.DB.prepare(
          "UPDATE github_ops SET payload = json_set(payload, '$.full_name', 'someone/elsewhere')",
        ).run(),
    ],
    ["a maintainer reopened the item", "overridden", () => seenItem(7, "overridden").run()],
  ])("drops a close when %s, sending nothing", async (_, reason, change) => {
    await queueClose(7, due);
    await change();
    const github = mockFetch({});
    await runOps(env, now, clockAt(now));
    expect(github).not.toHaveBeenCalled();
    expect(await ops()).toMatchObject([
      { status: "failed", last_error: `cancelled:${reason}`, payload: redacted("issue") },
    ]);
    expect(await outbox("matrix_send")).toEqual([]);
  });

  it("never posts a comment it already posted", async () => {
    await queueClose(7, due);
    await env.DB.prepare("UPDATE github_ops SET result_ref = ?").bind(String(COMMENT_ID)).run();
    const github = mockFetch(closes());
    await runOps(env, now, clockAt(now));
    expect(calledUrls(github).filter((u) => u.endsWith("/comments"))).toEqual([]);
    expect(await ops()).toMatchObject([{ status: "confirmed", result_ref: String(COMMENT_ID) }]);
  });

  it("waits longer after each failure, then fails on the sixth try, keeping what a retry needs and alerting once", async () => {
    // Plan 3.22, 2.3 and addendum A: an op is failed after six tries.
    expect(BACKOFF_HOURS.length + 1).toBe(6);
    await queueClose(7, due, null);
    mockFetch(
      closes([7], { [`PUT ${issueUrl(7)}/lock`]: () => new Response(null, { status: 502 }) }),
    );
    for (const [i, hours] of [...BACKOFF_HOURS, undefined].entries()) {
      await makeOpsDue(due);
      await runOps(env, now, clockAt(now));
      const [op] = await ops();
      expect(op?.attempts).toBe(i + 1);
      const alerts = (await outbox("matrix_send")).map((o) => o.payload);
      if (hours === undefined) {
        expect(op).toMatchObject({ status: "failed", last_error: "HTTP 502" });
        expect(op?.payload.login).toBe(AUTHOR.login);
        // The alert names the item from its repo, kind and number, never its author.
        expect(alerts).toMatchObject([
          {
            template: "close_failed",
            args: { repo: REPO.full_name, kind: "issue", number: 7, attempts: i + 1 },
          },
        ]);
        expect(JSON.stringify(alerts)).not.toMatch(new RegExp(`${AUTHOR.login}|${AUTHOR.id}`));
      } else {
        expect(alerts).toEqual([]);
        expect(op?.status).toBe("queued");
        expect(Date.parse(op?.next_at ?? "")).toBeGreaterThanOrEqual(
          Date.parse(now) + hours * HOUR_MS,
        );
      }
    }
  });

  it("reports a close that failed for good in the same cron run", async () => {
    await queueClose(7, LONG_AGO, null);
    await onLastTry();
    const github = mockFetch(
      closes([7], {
        [`PUT ${issueUrl(7)}/lock`]: () => new Response(null, { status: 502 }),
        [MATRIX_SEND]: matrixSent,
      }),
    );
    // The cron runs both jobs with the same start time.
    await runOps(env, now, clockAt(now));
    await runAlerts(MATRIX_ENV, now);
    expect(matrixSends(github)).toHaveLength(1);
    expect(await outbox("matrix_send")).toMatchObject([
      { status: "confirmed", payload: { template: "close_failed" } },
    ]);
  });

  it("doesn't alert about a close cancelled while its last try was being sent", async () => {
    await queueClose(7, due, null);
    await onLastTry();
    mockFetch(
      closes([7], {
        [`PUT ${issueUrl(7)}/lock`]: async () => {
          await cancelWhileSending();
          return new Response(null, { status: 502 });
        },
      }),
    );
    await runOps(env, now, clockAt(now));
    expect(await ops()).toMatchObject([{ status: "failed", last_error: "cancelled:overridden" }]);
    expect(await outbox("matrix_send")).toEqual([]);
  });

  it("sends at most OPS_PER_RUN per run, within budget", async () => {
    const numbers = Array.from({ length: OPS_PER_RUN + 1 }, (_, i) => i + 1);
    for (const n of numbers) await queueClose(n, due, null);
    mockFetch(closes(numbers));
    const { db, counts } = countingD1(env.DB);
    expect(await runOps({ ...env, DB: db }, now, clockAt(now))).toBe(OPS_PER_RUN);
    expectD1Budget(counts);
  });
});

describe("the safety pass", () => {
  interface NodeOptions {
    createdAt?: string;
    author?: { id: number; login: string } | null;
    locked?: boolean;
  }
  const node = (
    number: number,
    { createdAt, author = AUTHOR, locked = false }: NodeOptions = {},
  ) => ({
    id: `I_${number}`,
    number,
    createdAt: createdAt ?? iso(Date.now() - WEBHOOK_GRACE_MS - MINUTE_MS),
    locked,
    author: author && { login: author.login, databaseId: author.id },
  });
  /** GitHub listing `nodes` as REPO's newest open issues. */
  const listing =
    (nodes: object[]): Route =>
    () =>
      Response.json({ data: { r0: { issue: { nodes } } } });
  const now = () => new Date().toISOString();
  const bot = BOTS.default[0] ?? AUTHOR;

  beforeEach(() => watch({ issue: "enforce" }));

  it("closes a new item a webhook missed, in the same run, with one GraphQL request", async () => {
    const github = mockFetch({
      ...permissionCheck(permission("read")),
      ...closes([7], { [`POST ${GRAPHQL_URL}`]: listing([node(7)]) }),
    });
    await worker.scheduled(CONTROLLER, env);
    const graphql = calledRequests(github).filter((r) => r.url === GRAPHQL_URL);
    expect(graphql).toHaveLength(1);
    const { query, variables } = await (graphql[0] as Request).json<{
      query: string;
      variables: object;
    }>();
    expect(variables).toEqual({ o0: "PyCalendar", n0: "icalendar" });
    expect([query.includes("issue: issues("), query.includes("pullRequests")]).toEqual([
      true,
      false,
    ]);
    expect(await counted()).toMatchObject([{ outcome: "missed_caught", n: 1 }]);
    expect(await items()).toEqual([{ kind: "issue", number: 7, outcome: "closed" }]);
    expect(await ops()).toMatchObject([{ status: "confirmed" }]);
  });

  it("skips items it has seen, whatever it decided about them", async () => {
    await env.DB.batch(ITEM_OUTCOMES.map((outcome, i) => seenItem(i + 1, outcome)));
    const github = mockFetch({
      [`POST ${GATE_TOKEN_URL}`]: appToken,
      [`POST ${GRAPHQL_URL}`]: listing(ITEM_OUTCOMES.map((_, i) => node(i + 1))),
    });
    expect(await runSafety(env, now(), clockAt(now()))).toBe(0);
    expect(calledUrls(github).some((u) => u.endsWith("/permission"))).toBe(false);
    expect(await ops()).toEqual([]);
  });

  it("never looks past its window, even at an item it has no record of", async () => {
    await env.DB.prepare("UPDATE gate_modes SET enforce_since = ?").bind(LONG_AGO).run();
    const old = iso(Date.now() - (SAFETY_WINDOW_DAYS + 1) * DAY_MS);
    mockFetch({
      ...permissionCheck(permission("read")),
      [`POST ${GRAPHQL_URL}`]: listing([node(7), node(8, { createdAt: old })]),
    });
    expect(await runSafety(env, now(), clockAt(now()))).toBe(1);
    expect(await items()).toEqual([{ kind: "issue", number: 7, outcome: "closed" }]);
  });

  it("leaves an item younger than WEBHOOK_GRACE_MS to its webhook", async () => {
    const github = mockFetch({
      [`POST ${GATE_TOKEN_URL}`]: appToken,
      [`POST ${GRAPHQL_URL}`]: listing([node(7, { createdAt: now() })]),
    });
    expect(await runSafety(env, now(), clockAt(now()))).toBe(0);
    expect(calledUrls(github).some((u) => u.endsWith("/permission"))).toBe(false);
  });

  it("counts a late webhook for an item it already caught as a delivery only", async () => {
    mockFetch({
      ...permissionCheck(permission("read")),
      [`POST ${GRAPHQL_URL}`]: listing([node(7)]),
    });
    await runSafety(env, now(), clockAt(now()));
    vi.restoreAllMocks();
    const github = mockFetch({});
    await deliver(...newItem("issue"));
    expect(github).not.toHaveBeenCalled();
    expect(await counted()).toMatchObject([{ outcome: "missed_caught", n: 1 }]);
    expect((await ops()).length).toBe(1);
  });

  it("asks GitHub about at most LIVE_CHECKS authors per run, within budget", async () => {
    const authors = Array.from({ length: LIVE_CHECKS + 2 }, (_, i) => ({
      ...AUTHOR,
      id: AUTHOR.id + i,
      login: `${AUTHOR.login}${i}`,
    }));
    const nodes = authors.map((author, i) => node(i + 1, { author }));
    const github = mockFetch({
      ...Object.assign({}, ...authors.map((a) => permissionCheck(permission("write"), a.login))),
      [`POST ${GRAPHQL_URL}`]: listing(nodes),
    });
    const { db, counts } = countingD1(env.DB);
    await runSafety({ ...env, DB: db }, now(), clockAt(now()));
    expect(calledUrls(github).filter((u) => u.endsWith("/permission"))).toHaveLength(LIVE_CHECKS);
    expect(await items()).toHaveLength(LIVE_CHECKS);
    expectD1Budget(counts);
  });

  it("checks every enforcing repo and kind from its own start, skipping one GitHub can't show", async () => {
    await addGateRepo(OTHER_REPO, INSTALLATION, { pr: "enforce" });
    await env.DB.batch([
      env.DB.prepare("UPDATE gate_modes SET enforce_since = ? WHERE repo_id = ?").bind(
        iso(Date.now() - DAY_MS),
        OTHER_REPO.id,
      ),
      env.DB.prepare(
        "INSERT INTO gate_repos (repo_id, full_name, installation_id, updated_at) VALUES (104, '#104', ?, ?)",
      ).bind(INSTALLATION, NOW),
      env.DB.prepare(
        "INSERT INTO gate_modes (repo_id, kind, mode, enforce_since, updated_at) VALUES (104, 'issue', 'enforce', ?, ?)",
      ).bind(NOW, NOW),
    ]);
    const github = mockFetch({
      ...permissionCheck(permission("read")),
      [`GET ${permissionUrl(AUTHOR.login, OTHER_REPO)}`]: permission("read"),
      [`POST ${GRAPHQL_URL}`]: () =>
        Response.json({
          data: {
            r0: null,
            r1: {
              pr: { nodes: [node(3), node(4, { createdAt: iso(Date.now() - 2 * DAY_MS) })] },
            },
          },
          errors: [{ type: "NOT_FOUND" }],
        }),
    });
    expect(await runSafety(env, now(), clockAt(now()))).toBe(1);
    const [request] = calledRequests(github).filter((r) => r.url === GRAPHQL_URL);
    const { variables } = await (request as Request).json<{ variables: object }>();
    expect(Object.values(variables)).not.toContain("#104");
    const { results } = await env.DB.prepare("SELECT repo_id, kind, number FROM gate_items").all();
    expect(results).toEqual([{ repo_id: OTHER_REPO.id, kind: "pr", number: 3 }]);
  });

  it("stops at its share of the run's statements, leaving the rest for the next run", async () => {
    // Items let through and items closed in turn, so the share runs out part way into a close.
    const nodes = Array.from({ length: SAFETY_STATEMENTS }, (_, i) =>
      node(i + 1, { author: i % 2 === 0 ? bot : AUTHOR }),
    );
    mockFetch({ ...permissionCheck(permission("read")), [`POST ${GRAPHQL_URL}`]: listing(nodes) });
    const { db, counts } = countingD1(env.DB);
    await runSafety({ ...env, DB: db }, now(), clockAt(now()));
    expect(counts.statements).toBeLessThanOrEqual(SAFETY_STATEMENTS);
    const seen = (await items()).length;
    expect(seen).toBeGreaterThan(0);
    expect(seen).toBeLessThan(nodes.length);
  });

  it("keeps a busy cron run at the digest hour within the invocation's statements and subrequests", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(cronRunAt(DIGEST_HOUR)));
    try {
      await materialChange(Date.now() + DAY_MS, TIMERS_PER_RUN + 1);
      // One more due close than a run sends, the first on its last try and failing for good.
      const queued = Array.from({ length: OPS_PER_RUN + 1 }, (_, i) => 100 + i);
      const [last = 0, ...rest] = queued;
      await queueClose(last, LONG_AGO);
      await onLastTry();
      for (const n of rest) await queueClose(n, LONG_AGO);
      await queueDueAlerts(...Array.from({ length: ALERTS_PER_RUN }, () => alert("test", {})));
      const missed = Array.from({ length: 30 }, (_, i) => i + 1);
      const github = mockFetch({
        ...permissionCheck(permission("read")),
        ...closes([...queued, ...missed], {
          [`POST ${GRAPHQL_URL}`]: listing(missed.map((n) => node(n))),
          [`PUT ${issueUrl(last)}/lock`]: () => new Response(null, { status: 502 }),
        }),
        [MATRIX_SEND]: matrixSent,
      });
      const { db, counts } = countingD1(env.DB);
      await worker.scheduled(CONTROLLER, { ...MATRIX_ENV, DB: db });
      expect(counts.statements).toBeLessThanOrEqual(D1_STATEMENTS);
      expect(github.mock.calls.length).toBeLessThan(SUBREQUESTS);
      const stored = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM memberships WHERE state = 'resign_required'",
      ).first<{ n: number }>();
      expect(stored?.n).toBe(TIMERS_PER_RUN);
      expect((await ops()).filter((o) => o.status === "confirmed")).toHaveLength(OPS_PER_RUN - 1);
      expect((await items()).length).toBeGreaterThan(0);
      const alerts = await outbox("matrix_send");
      expect(alerts.map((o) => o.payload.template)).toEqual(
        expect.arrayContaining(["digest", "close_failed"]),
      );
      expect(alerts.filter((o) => o.status === "confirmed")).toHaveLength(ALERTS_PER_RUN);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets allowed bots and agreed authors through without asking, and skips locked or authorless items", async () => {
    await agree(AUTHOR.id);
    const github = mockFetch({
      [`POST ${GATE_TOKEN_URL}`]: appToken,
      [`POST ${GRAPHQL_URL}`]: listing([
        node(1, { author: bot }),
        node(2),
        node(3, { author: MAINTAINER, locked: true }),
        node(4, { author: null }),
      ]),
    });
    await runSafety(env, now(), clockAt(now()));
    expect(calledUrls(github).some((u) => u.endsWith("/permission"))).toBe(false);
    expect(await items()).toEqual([
      { kind: "issue", number: 1, outcome: "compliant" },
      { kind: "issue", number: 2, outcome: "compliant" },
    ]);
  });
});

describe("purging", () => {
  it("deletes delivery ids, items, finished ops and stale alerts once they're old enough, and nothing else", async () => {
    const now = new Date().toISOString();
    const ago = (days: number) => iso(Date.parse(now) - days * DAY_MS - HOUR_MS);
    const alertAge = (ms: number) => iso(Date.parse(now) - ms);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO gate_deliveries (delivery_id, received_at) VALUES ('old', ?), ('new', ?)",
      ).bind(ago(KEPT_DAYS.deliveries), now),
      seenItem(1, "closed", ago(KEPT_DAYS.items)),
      seenItem(2, "closed", now),
      env.DB.prepare(
        `INSERT INTO github_ops (kind, payload, status, next_at, confirmed_at, created_at) VALUES
         ('gate_action', '{}', 'confirmed', ?1, ?1, ?1), ('gate_action', '{}', 'failed', ?1, NULL, ?1),
         ('gate_action', '{}', 'queued', ?1, NULL, ?1), ('gate_action', '{}', 'confirmed', ?2, ?2, ?2)`,
      ).bind(ago(KEPT_DAYS.ops), now),
      env.DB.prepare(
        `INSERT INTO github_ops (kind, payload, next_at, created_at) VALUES
         ('matrix_send', '{}', ?1, ?1), ('matrix_send', '{}', ?2, ?2)`,
      ).bind(alertAge(ALERT_MAX_AGE_MS + MINUTE_MS), alertAge(ALERT_MAX_AGE_MS - MINUTE_MS)),
    ]);
    await purgeGate(env.DB, now);
    const left = await env.DB.batch([
      env.DB.prepare("SELECT delivery_id FROM gate_deliveries"),
      env.DB.prepare("SELECT number FROM gate_items"),
      env.DB.prepare("SELECT status FROM github_ops ORDER BY id"),
    ]);
    expect(left.map((r) => r.results)).toEqual([
      [{ delivery_id: "new" }],
      [{ number: 2 }],
      [{ status: "queued" }, { status: "confirmed" }, { status: "queued" }],
    ]);
  });

  it("drops an alert only after every retry it could get", () => {
    const waits = ALERT_BACKOFF_HOURS.reduce((sum, h) => sum + h, 0) * HOUR_MS;
    expect(ALERT_MAX_AGE_MS).toBeGreaterThan(waits);
  });

  it("keeps items well past the safety pass's window", () => {
    expect(KEPT_DAYS.items).toBeGreaterThan(SAFETY_WINDOW_DAYS);
  });
});

describe("gate_items", () => {
  it("takes the outcomes the gate records and nothing else", async () => {
    // A cast, to try an outcome the type wouldn't allow.
    const insert = (outcome: string) => seenItem(outcome.length, outcome as ItemOutcome).run();
    await expect(insert("observed")).resolves.toBeDefined();
    await expect(insert("sweeped")).rejects.toThrow(/CHECK/);
  });
});

describe("/admin/gate, closes", () => {
  const ended = iso(Date.now() - HOUR_MS);

  async function endedOps() {
    await watch({ issue: "enforce" });
    await queueClose(7, ended, null);
    await queueClose(8, ended, null);
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE github_ops SET status = 'failed', attempts = 6, last_error = 'HTTP 502' WHERE id = 1",
      ),
      env.DB.prepare(
        `UPDATE github_ops SET status = 'failed', last_error = 'cancelled:agreed',
           payload = json_object('repo_id', ?, 'kind', 'issue', 'number', 8) WHERE id = 2`,
      ).bind(REPO.id),
    ]);
  }

  it("lists failed and cancelled closes, and flags recent failures", async () => {
    await endedOps();
    const next = iso(Date.now() + HOUR_MS);
    await queueClose(9, next);
    asOwner();
    const body = await (await get(PATHS.gate, await signIn(ADMIN_ID))).text();
    expect(body).toContain(escaped(copy.gate.failedRecently));
    expect(body).toContain(`href="${itemUrl(REPO.full_name, "issue", 7)}"`);
    expect(body).toContain(escaped(copy.gate.cancelReasons.agreed));
    expect(body).toContain('name="op_id" value="1"');
    expect(body).not.toContain('name="op_id" value="2"');
    expect(body).toContain(
      escaped(fillText(copy.gate.queued, { count: 1, date: utcDateTime(next) })),
    );
  });

  it("gives a failed close one more try, and refuses a cancelled one", async () => {
    await endedOps();
    asOwner();
    const cookie = await signIn(ADMIN_ID);
    const before = new Date().toISOString();
    const res = await post(`${PATHS.gate}/retry`, [["op_id", "1"]], cookie);
    expect([res.status, res.headers.get("location")]).toEqual([303, PATHS.gate]);
    expect((await post(`${PATHS.gate}/retry`, [["op_id", "2"]], cookie)).status).toBe(404);
    const [retried] = await ops();
    expect(retried?.status).toBe("queued");
    expect((retried?.next_at ?? "") >= before).toBe(true);
    const pid = await pidOf(ADMIN_ID);
    expect((await auditRows()).map((r) => [r.actor, r.action, JSON.parse(r.data)])).toEqual([
      [`pid:${pid}`, "gate.op_retried", { op_id: 1 }],
    ]);
  });
});
