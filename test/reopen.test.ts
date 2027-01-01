import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fromPath, itemUrl, type Kind, ORG_APPS_URL, PATHS } from "../src/config";
import { copy, fillText } from "../src/copy";
import { runOps } from "../src/cron/ops";
import { pidActor } from "../src/lib/audit";
import {
  BACKOFF_HOURS,
  gateAction,
  gateComment,
  OPS_PER_RUN,
  queueOp,
  REOPEN_SKIPS,
  type ReopenSkip,
  reopenKey,
  SKIPPED,
} from "../src/lib/enforce";
import { seeItem } from "../src/lib/gate";
import { API_BASE } from "../src/lib/github";
import { clockAt } from "../src/lib/github-app";
import { thanksFromPath } from "../src/lib/reopen";
import { HOUR_MS, shiftIso } from "../src/lib/time";
import { AUTHOR, asOwner, GATE_TOKEN, INSTALLATION, REPO, watch } from "./gate-fixtures";
import {
  ADMIN_ID,
  agreeForm,
  auditEntries,
  calledRequests,
  calledUrls,
  count,
  countingD1,
  escaped,
  expectD1Budget,
  fetchCounted,
  getRequest,
  getText,
  mockFetch,
  NOW,
  ORIGIN,
  pidOf,
  post,
  publishAll,
  type Route,
  redirectOf,
  signIn,
  signInUrl,
  status,
} from "./helpers";

const issueUrl = (n: number) => `${API_BASE}/repos/${REPO.full_name}/issues/${n}`;
const fromFields = (kind: Kind, number = 7): [string, string][] => [
  ["from_repo", String(REPO.id)],
  ["from_kind", kind],
  ["from_number", String(number)],
];
const target = (kind: Kind = "issue", number = 7) => ({ repo: REPO.id, kind, number });

/** Watches REPO with every kind enforcing, reopening `on`, and item 7 closed by the gate. */
async function closedByGate(on = true, kind: Kind = "issue") {
  await watch({ issue: "enforce", pr: "enforce", discussion: "enforce" });
  await env.DB.prepare("UPDATE gate_repos SET reopen_on_join = ? WHERE repo_id = ?")
    .bind(on ? 1 : 0, REPO.id)
    .run();
  await seeItem(
    env.DB,
    {
      kind,
      repo: REPO,
      installationId: INSTALLATION,
      number: 7,
      nodeId: "N_7",
      createdAt: NOW,
      author: AUTHOR,
    },
    "closed",
    NOW,
  ).run();
}

/** AUTHOR agrees through the link for item 7 of `kind`. */
/** AUTHOR agrees through the link for item 7 of `kind`, then presses "Reopen it". */
async function agreeFrom(kind: Kind = "issue", githubId = AUTHOR.id) {
  const { results } = await env.DB.prepare("SELECT id FROM document_versions ORDER BY id").all<{
    id: number;
  }>();
  const ids = results.length > 0 ? results.map((r) => r.id) : await publishAll();
  const cookie = await signIn(githubId);
  await post(PATHS.join, [...agreeForm(ids), ...fromFields(kind)], cookie);
  return post(fromPath(REPO.id, kind, 7), [], cookie);
}

async function reopenOps() {
  const { results } = await env.DB.prepare(
    "SELECT subject_id, payload, status, last_error, result_ref FROM github_ops WHERE kind = 'reopen'",
  ).all<{
    subject_id: number;
    payload: string;
    status: string;
    last_error: string | null;
    result_ref: string | null;
  }>();
  return results;
}

/** Makes the queued reopen due now, so the next run sends it. */
function makeDue() {
  return env.DB.prepare("UPDATE github_ops SET next_at = ? WHERE kind = 'reopen'")
    .bind(shiftIso(new Date().toISOString(), -HOUR_MS))
    .run();
}

/** GitHub's answer to reading issue 7: its author, state, lock and kind. */
function issueRead(
  fields: Partial<{ user: { id: number }; state: string; locked: boolean; pull_request: object }>,
): Route {
  return () => Response.json({ user: { id: AUTHOR.id }, state: "closed", locked: true, ...fields });
}

describe("the gate's comment", () => {
  const item = {
    kind: "issue" as Kind,
    repo: REPO,
    installationId: INSTALLATION,
    number: 7,
    nodeId: "N_7",
    createdAt: NOW,
    author: AUTHOR,
  };
  const link = `${ORIGIN}${fromPath(REPO.id, "issue", 7)}`;

  it("links to reopening on the first and lapsed comments when the repo reopens", () => {
    for (const variant of ["first", "lapsed"] as const) {
      const text = gateComment(gateAction(item, variant, true), variant, ORIGIN);
      expect(text).toContain(link);
      expect(text).toContain(fillText(copy.gateComment.items.issue, {}));
    }
  });

  it("keeps the plain link when the repo doesn't reopen, or the payload predates it", () => {
    const off = gateComment(gateAction(item, "first", false), "first", ORIGIN);
    expect(off).not.toContain(PATHS.from);
    const { reopen: _, ...old } = gateAction(item, "first", true);
    expect(gateComment(old as never, "first", ORIGIN)).not.toContain(PATHS.from);
  });

  it("never links a banned account to reopening", () => {
    const text = gateComment(gateAction(item, "banned", true), "banned", ORIGIN);
    expect(text).not.toContain(PATHS.from);
  });
});

describe("the link", () => {
  const path = fromPath(REPO.id, "issue", 7);

  it("tells a signed-out visitor why they're here, then signs them in and back", async () => {
    const { res, d1 } = await fetchCounted(getRequest(path));
    expect(res.status).toBe(200);
    expect(d1.roundTrips).toBe(0);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await res.text()).toContain(`href="${signInUrl(path)}"`);
  });

  it("sends a signed-out post to sign in and back", async () => {
    expect(redirectOf(await post(path, []))).toEqual([303, signInUrl(path)]);
  });

  it("shows the agreement form with the item, to someone who hasn't agreed", async () => {
    await publishAll();
    const body = await getText(path, await signIn(AUTHOR.id));
    expect(body).toContain('name="from_repo"');
    expect(body).toContain(`value="${REPO.id}"`);
    expect(body).toContain(escaped(copy.join.submit));
  });

  it("offers someone who already agreed a button, queuing nothing on the page itself", async () => {
    await closedByGate();
    await agreeFrom();
    await env.DB.prepare("DELETE FROM github_ops").run();
    const { res } = await fetchCounted(getRequest(path, await signIn(AUTHOR.id)));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain(`action="${path}"`);
    expect(body).toContain(escaped(copy.join.reopenButton));
    expect(await count("github_ops")).toBe(0);
  });

  it("reopens a second item through its button, after agreeing through the first", async () => {
    await closedByGate();
    await seeItem(
      env.DB,
      {
        kind: "issue",
        repo: REPO,
        installationId: INSTALLATION,
        number: 8,
        nodeId: "N_8",
        createdAt: NOW,
        author: AUTHOR,
      },
      "closed",
      NOW,
    ).run();
    await agreeFrom();
    const second = fromPath(REPO.id, "issue", 8);
    const { res, d1 } = await fetchCounted(
      new Request(`${ORIGIN}${second}`, {
        method: "POST",
        headers: { cookie: await signIn(AUTHOR.id), origin: ORIGIN },
        redirect: "manual",
      }),
    );
    expect(redirectOf(res)).toEqual([303, thanksFromPath(target("issue", 8))]);
    expectD1Budget(d1);
    const numbers = (await reopenOps()).map((o) => JSON.parse(o.payload).number);
    expect(numbers).toEqual([7, 8]);
    const pid = await pidOf(AUTHOR.id);
    expect((await auditEntries()).at(-1)).toMatchObject({
      actor: pidActor(pid),
      subject: pid,
      action: "gate.reopen_queued",
      data: { repo_id: REPO.id, kind: "issue", number: 8 },
    });
  });

  it("queues nothing from the button for an item the gate didn't close", async () => {
    await closedByGate();
    await agreeFrom();
    await env.DB.prepare("DELETE FROM github_ops").run();
    const res = await post(fromPath(REPO.id, "issue", 9), [], await signIn(AUTHOR.id));
    expect(redirectOf(res)).toEqual([303, PATHS.status]);
    expect(await count("github_ops")).toBe(0);
  });

  it("sends someone who hasn't agreed from the button back to the form", async () => {
    await closedByGate();
    await publishAll();
    const res = await post(path, [], await signIn(AUTHOR.id));
    expect(redirectOf(res)).toEqual([303, path]);
    expect(await count("github_ops")).toBe(0);
  });

  it("refuses the button to a signed-out visitor and a cross-site post", async () => {
    const out = await post(path, []);
    expect(redirectOf(out)[0]).toBe(303);
    expect(await count("github_ops")).toBe(0);
    const cross = await post(path, [], await signIn(AUTHOR.id), "https://example.com");
    expect(cross.status).toBe(403);
  });

  it.each([`/from/abc/issue/7`, `/from/${REPO.id}/commit/7`, `/from/${REPO.id}/issue/0`])(
    "is a plain 404 for %s",
    async (bad) => {
      const { res } = await fetchCounted(getRequest(bad, await signIn(AUTHOR.id)));
      expect(res.status).toBe(404);
    },
  );
});

describe("agreeing through the link", () => {
  it("leads back to the item's button, queuing nothing until it's pressed", async () => {
    await closedByGate();
    const ids = await publishAll();
    const cookie = await signIn(AUTHOR.id);
    const agreed = await post(PATHS.join, [...agreeForm(ids), ...fromFields("issue")], cookie);
    const path = fromPath(REPO.id, "issue", 7);
    expect(redirectOf(agreed)).toEqual([303, path]);
    expect(await reopenOps()).toEqual([]);
    const page = await getText(path, cookie);
    expect(page).toContain(
      escaped(fillText(copy.join.reopenIntro, { item: copy.gateComment.items.issue })),
    );
    expect(page).toContain(escaped(copy.join.reopenButton));
  });

  it("queues one reopen when pressed, audits it and thanks them with the item", async () => {
    await closedByGate();
    const ids = await publishAll();
    const cookie = await signIn(AUTHOR.id);
    await post(PATHS.join, [...agreeForm(ids), ...fromFields("issue")], cookie);
    const { res, d1 } = await fetchCounted(
      new Request(`${ORIGIN}${fromPath(REPO.id, "issue", 7)}`, {
        method: "POST",
        headers: { cookie, origin: ORIGIN },
        redirect: "manual",
      }),
    );
    expect(redirectOf(res)).toEqual([303, thanksFromPath(target())]);
    expectD1Budget(d1);
    const [op] = await reopenOps();
    expect(op?.status).toBe("queued");
    const payload = JSON.parse(op?.payload ?? "{}");
    expect(payload).toEqual({
      key: reopenKey(REPO.id, "issue", 7),
      installation_id: INSTALLATION,
      repo_id: REPO.id,
      full_name: REPO.full_name,
      kind: "issue",
      number: 7,
    });
    expect(JSON.stringify(payload)).not.toContain(String(AUTHOR.id));
    expect(JSON.stringify(payload)).not.toContain(AUTHOR.login);
    const pid = await pidOf(AUTHOR.id);
    expect((await auditEntries()).find((e) => e.action === "gate.reopen_queued")).toMatchObject({
      actor: pidActor(pid),
      subject: pid,
      data: { repo_id: REPO.id, kind: "issue", number: 7 },
    });
  });

  it.each([
    ["the repo doesn't reopen", () => closedByGate(false)],
    [
      "the gate didn't close the item",
      async () => {
        await closedByGate();
        await env.DB.prepare("UPDATE gate_items SET outcome = 'overridden'").run();
      },
    ],
    [
      "the repo is private",
      async () => {
        await closedByGate();
        await env.DB.prepare("UPDATE gate_repos SET public = 0").run();
      },
    ],
  ])("offers no button and queues nothing when %s", async (_, setUp) => {
    await setUp();
    const ids = await publishAll();
    const cookie = await signIn(AUTHOR.id);
    await post(PATHS.join, [...agreeForm(ids), ...fromFields("issue")], cookie);
    const { res } = await fetchCounted(getRequest(fromPath(REPO.id, "issue", 7), cookie));
    expect(redirectOf(res)).toEqual([303, PATHS.status]);
    expect(redirectOf(await post(fromPath(REPO.id, "issue", 7), [], cookie))).toEqual([
      303,
      PATHS.status,
    ]);
    expect(await reopenOps()).toEqual([]);
  });

  it("keeps the author's reopen when someone else used their link first", async () => {
    await closedByGate();
    await agreeFrom("issue", 9600);
    await agreeFrom();
    expect(await reopenOps()).toHaveLength(2);
  });

  it("ignores tampered fields and agrees as usual", async () => {
    await closedByGate();
    const ids = await publishAll();
    const res = await post(
      PATHS.join,
      [...agreeForm(ids), ["from_repo", "x"], ["from_kind", "commit"], ["from_number", "-1"]],
      await signIn(AUTHOR.id),
    );
    expect(redirectOf(res)).toEqual([303, PATHS.thanks]);
    expect(await reopenOps()).toEqual([]);
  });
});

describe("sending a reopen", () => {
  beforeEach(() => closedByGate());

  async function queued(kind: Kind = "issue") {
    await env.DB.prepare("UPDATE gate_items SET kind = ?").bind(kind).run();
    expect(redirectOf(await agreeFrom(kind))[0]).toBe(303);
    await makeDue();
  }

  it("reopens and unlocks an issue it closed, then counts it", async () => {
    await queued();
    const github = mockFetch({
      ...GATE_TOKEN,
      [`GET ${issueUrl(7)}`]: issueRead({}),
      [`PATCH ${issueUrl(7)}`]: () => Response.json({}),
      [`DELETE ${issueUrl(7)}/lock`]: status(204),
    });
    await runOps(env, clockAt());
    const patch = calledRequests(github).find((r) => r.method === "PATCH");
    expect(await patch?.json()).toEqual({ state: "open", state_reason: "reopened" });
    expect(calledUrls(github)).toContain(`${issueUrl(7)}/lock`);
    expect((await reopenOps())[0]).toMatchObject({ status: "confirmed" });
    const n = await env.DB.prepare(
      "SELECT SUM(n) AS n FROM gate_daily WHERE outcome = 'reopened_on_join'",
    ).first<number>("n");
    expect(n).toBe(1);
  });

  it("reopens an item once, so a maintainer who closes it again has the last word", async () => {
    await queued();
    mockFetch({
      ...GATE_TOKEN,
      [`GET ${issueUrl(7)}`]: issueRead({}),
      [`PATCH ${issueUrl(7)}`]: () => Response.json({}),
      [`DELETE ${issueUrl(7)}/lock`]: status(204),
    });
    await runOps(env, clockAt());
    const again = await post(fromPath(REPO.id, "issue", 7), [], await signIn(AUTHOR.id));
    expect(redirectOf(again)).toEqual([303, PATHS.status]);
    expect(await reopenOps()).toHaveLength(1);
  });

  it("reopens a pull request through the pulls endpoint, and unlocks only what's locked", async () => {
    await queued("pr");
    const pulls = `${API_BASE}/repos/${REPO.full_name}/pulls/7`;
    const github = mockFetch({
      ...GATE_TOKEN,
      [`GET ${issueUrl(7)}`]: issueRead({ pull_request: {}, locked: false }),
      [`PATCH ${pulls}`]: () => Response.json({}),
    });
    await runOps(env, clockAt());
    expect(calledUrls(github)).toContain(pulls);
    expect(calledUrls(github).some((u) => u.endsWith("/lock"))).toBe(false);
    expect((await reopenOps())[0]).toMatchObject({ status: "confirmed" });
  });

  it("reopens and unlocks a discussion in one GraphQL request", async () => {
    await queued("discussion");
    const answers = [
      {
        data: {
          repository: {
            discussion: {
              id: "D_7",
              closed: true,
              locked: true,
              author: { databaseId: AUTHOR.id },
            },
          },
        },
      },
      { data: { r: {}, u: {} } },
    ];
    const github = mockFetch({
      ...GATE_TOKEN,
      [`POST ${API_BASE}/graphql`]: () => Response.json(answers.shift()),
    });
    await runOps(env, clockAt());
    const bodies = await Promise.all(
      calledRequests(github)
        .filter((r) => r.url === `${API_BASE}/graphql`)
        .map((r) => r.json<{ query: string }>()),
    );
    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.query).toContain("reopenDiscussion");
    expect(bodies[1]?.query).toContain("unlockLockable");
    expect((await reopenOps())[0]).toMatchObject({ status: "confirmed" });
  });

  it.each<[ReopenSkip, () => Promise<unknown>, Record<string, Route>]>([
    ["reopen-off", () => env.DB.prepare("UPDATE gate_repos SET reopen_on_join = 0").run(), {}],
    [
      "not-gate-closed",
      () => env.DB.prepare("UPDATE gate_items SET outcome = 'overridden'").run(),
      {},
    ],
    ["not-agreed", () => env.DB.prepare("UPDATE memberships SET state = 'left'").run(), {}],
    ["not-author", async () => {}, { [`GET ${issueUrl(7)}`]: issueRead({ user: { id: 1 } }) }],
    ["not-closed", async () => {}, { [`GET ${issueUrl(7)}`]: issueRead({ state: "open" }) }],
    [
      "cannot-reopen",
      async () => {},
      { [`GET ${issueUrl(7)}`]: issueRead({}), [`PATCH ${issueUrl(7)}`]: status(422) },
    ],
    ["gone", async () => {}, { [`GET ${issueUrl(7)}`]: status(404) }],
  ])("skips for good with %s, writing nothing to GitHub", async (reason, change, routes) => {
    await queued();
    await change();
    const github = mockFetch({ ...GATE_TOKEN, ...routes });
    await runOps(env, clockAt());
    expect(
      calledRequests(github).filter((r) => r.method === "DELETE" || r.url.includes("/lock")),
    ).toEqual([]);
    expect((await reopenOps())[0]).toMatchObject({
      status: "failed",
      last_error: `${SKIPPED}${reason}`,
    });
    const n = await env.DB.prepare(
      "SELECT SUM(n) AS n FROM gate_daily WHERE outcome = 'reopen_skipped'",
    ).first<number>("n");
    expect(n).toBe(1);
  });

  it("retries a server error, and after a reopen only unlocks", async () => {
    await queued();
    mockFetch({
      ...GATE_TOKEN,
      [`GET ${issueUrl(7)}`]: issueRead({}),
      [`PATCH ${issueUrl(7)}`]: () => Response.json({}),
      [`DELETE ${issueUrl(7)}/lock`]: status(502),
    });
    await runOps(env, clockAt());
    expect((await reopenOps())[0]).toMatchObject({ status: "queued", result_ref: "reopened" });
    await makeDue();
    const github = mockFetch({
      ...GATE_TOKEN,
      [`GET ${issueUrl(7)}`]: issueRead({ state: "open" }),
      [`DELETE ${issueUrl(7)}/lock`]: status(204),
    });
    await runOps(env, clockAt());
    // The spy keeps the first run's calls: one PATCH in all means the retry sent none.
    expect(calledRequests(github).filter((r) => r.method === "PATCH")).toHaveLength(1);
    expect((await reopenOps())[0]).toMatchObject({ status: "confirmed" });
  });

  it("keeps a run of reopens and closes, all failing on their last try, within its share", async () => {
    await queued();
    const first = (await reopenOps())[0];
    const payload = {
      ...JSON.parse(first?.payload ?? "{}"),
      number: 8,
      key: reopenKey(REPO.id, "issue", 8),
    };
    await env.DB.prepare(
      `INSERT INTO github_ops (kind, subject_id, payload, next_at, created_at)
       SELECT 'reopen', subject_id, ?, next_at, created_at FROM github_ops WHERE kind = 'reopen'`,
    )
      .bind(JSON.stringify(payload))
      .run();
    const stranger = { id: 9500, login: "example-stranger" };
    for (const number of [9, 10]) {
      const item = {
        kind: "issue" as Kind,
        repo: REPO,
        installationId: INSTALLATION,
        number,
        nodeId: `N_${number}`,
        createdAt: NOW,
        author: stranger,
      };
      await queueOp(env.DB, "gate_action", gateAction(item, "first"), NOW, NOW).run();
    }
    await env.DB.prepare("UPDATE github_ops SET attempts = ?, next_at = ?")
      .bind(BACKOFF_HOURS.length, shiftIso(new Date().toISOString(), -HOUR_MS))
      .run();
    await env.DB.prepare(
      "INSERT INTO gate_items (repo_id, kind, number, outcome, seen_at) VALUES (?, 'issue', 8, 'closed', ?)",
    )
      .bind(REPO.id, NOW)
      .run();
    const github = mockFetch({
      ...GATE_TOKEN,
      [`GET ${API_BASE}/*`]: status(502),
      [`POST ${API_BASE}/*`]: status(502),
    });
    const { db, counts } = countingD1(env.DB);
    await runOps({ ...env, DB: db }, clockAt());
    const { results } = await env.DB.prepare("SELECT status FROM github_ops").all();
    expect(results.filter((r) => r.status === "failed")).toHaveLength(OPS_PER_RUN);
    expect(counts.statements).toBeLessThanOrEqual(1 + 4 + 2 * OPS_PER_RUN);
    expect(github).toHaveBeenCalled();
  });

  it("retries a discussion when GitHub's GraphQL answers with an error, not calling it gone", async () => {
    await queued("discussion");
    mockFetch({
      ...GATE_TOKEN,
      [`POST ${API_BASE}/graphql`]: () =>
        Response.json({ data: null, errors: [{ type: "RATE_LIMITED" }] }),
    });
    await runOps(env, clockAt());
    expect((await reopenOps())[0]).toMatchObject({ status: "queued", last_error: "RATE_LIMITED" });
  });

  it("remembers a discussion it reopened when only the unlock failed, and unlocks next time", async () => {
    await queued("discussion");
    const read = (closed: boolean) => ({
      data: {
        repository: {
          discussion: { id: "D_7", closed, locked: true, author: { databaseId: AUTHOR.id } },
        },
      },
    });
    const answers: object[] = [
      read(true),
      { data: { r: {}, u: null }, errors: [{ type: "FORBIDDEN" }] },
    ];
    mockFetch({
      ...GATE_TOKEN,
      [`POST ${API_BASE}/graphql`]: () => Response.json(answers.shift()),
    });
    await runOps(env, clockAt());
    expect((await reopenOps())[0]).toMatchObject({ status: "queued", result_ref: "reopened" });
    await makeDue();
    answers.push(read(false), { data: { u: {} } });
    await runOps(env, clockAt());
    expect((await reopenOps())[0]).toMatchObject({ status: "confirmed" });
  });

  it("sends to the repo's current name after a rename, and waits while GitHub has none", async () => {
    await queued();
    await env.DB.prepare("UPDATE gate_repos SET full_name = ?").bind(`#${REPO.id}`).run();
    const nothing = mockFetch({});
    await runOps(env, clockAt());
    expect(nothing).not.toHaveBeenCalled();
    expect((await reopenOps())[0]).toMatchObject({ status: "queued" });
    const renamed = `${REPO.full_name}-renamed`;
    await env.DB.prepare("UPDATE gate_repos SET full_name = ?").bind(renamed).run();
    await makeDue();
    const at = `${API_BASE}/repos/${renamed}/issues/7`;
    const github = mockFetch({
      ...GATE_TOKEN,
      [`GET ${at}`]: issueRead({}),
      [`PATCH ${at}`]: () => Response.json({}),
      [`DELETE ${at}/lock`]: status(204),
    });
    await runOps(env, clockAt());
    expect(calledUrls(github)).toContain(at);
    expect((await reopenOps())[0]).toMatchObject({ status: "confirmed" });
  });

  it("is deleted with the person's data", async () => {
    await queued();
    await env.DB.prepare("DELETE FROM subjects").run();
    expect(await reopenOps()).toEqual([]);
  });

  it("covers every skip reason in the copy", () => {
    for (const reason of REOPEN_SKIPS) expect(copy.status.reopenSkipped[reason]).toBeTruthy();
  });
});

describe("what the person sees", () => {
  beforeEach(() => closedByGate());

  it("thanks them with the item on /thanks/from, without a cookie", async () => {
    const { res, d1 } = await fetchCounted(getRequest(thanksFromPath(target())));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(d1.statements).toBe(1);
    expect(await res.text()).toContain(itemUrl(REPO.full_name, "issue", 7));
  });

  it("shows no item on /thanks/from when the repo doesn't reopen", async () => {
    await env.DB.prepare("UPDATE gate_repos SET reopen_on_join = 0").run();
    const body = await getText(thanksFromPath(target()));
    expect(body).not.toContain(itemUrl(REPO.full_name, "issue", 7));
  });

  it("shows where the reopen stands on /status and /status/data", async () => {
    await agreeFrom();
    const cookie = await signIn(AUTHOR.id);
    const queuedLine = escaped(copy.status.reopenQueued.split("{item}")[1] ?? "");
    expect(await getText(PATHS.status, cookie)).toContain(queuedLine);
    const data = await getText(PATHS.data, cookie);
    expect(data).toContain(escaped(copy.data.reopensTitle));
    await env.DB.prepare(
      "UPDATE github_ops SET status = 'failed', last_error = ? WHERE kind = 'reopen'",
    )
      .bind(`${SKIPPED}cannot-reopen`)
      .run();
    const skipped = copy.status.reopenSkipped["cannot-reopen"].split("{item}")[1] ?? "";
    expect(await getText(PATHS.status, cookie)).toContain(escaped(skipped));
  });

  it("lists the repo as reopening on /projects", async () => {
    await env.DB.prepare("UPDATE gate_repos SET in_packages = 1").run();
    expect(await getText(PATHS.projects)).toContain(escaped(copy.projectsPage.reopens));
  });
});

describe("the admin toggle", () => {
  const INSTALLATION_URL = `${API_BASE}/app/installations/${INSTALLATION}`;
  const write = { issues: "write", pull_requests: "write", discussions: "write" };

  async function toggle(on: "0" | "1") {
    return post(
      `${PATHS.gate}/reopen`,
      [
        ["repo_id", String(REPO.id)],
        ["on", on],
      ],
      await signIn(ADMIN_ID),
    );
  }

  beforeEach(() => closedByGate(false));

  it("turns reopening on when PyCal Gate can write, and audits it", async () => {
    asOwner({ [`GET ${INSTALLATION_URL}`]: () => Response.json({ permissions: write }) });
    expect((await toggle("1")).status).toBe(303);
    const on = await env.DB.prepare("SELECT reopen_on_join FROM gate_repos").first<number>(
      "reopen_on_join",
    );
    expect(on).toBe(1);
    expect((await auditEntries()).at(-1)).toMatchObject({
      action: "gate.reopen_changed",
      data: { repo_id: REPO.id, from: 0, to: 1 },
    });
  });

  it("refuses with 409 when PyCal Gate can't write, changing nothing", async () => {
    asOwner({
      [`GET ${INSTALLATION_URL}`]: () =>
        Response.json({ permissions: { ...write, issues: "read" } }),
    });
    const res = await toggle("1");
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(`href="${ORG_APPS_URL}"`);
    expect(await count("audit_log")).toBe(0);
  });

  it("refuses a private repo, and writes nothing when the value doesn't change", async () => {
    asOwner();
    expect((await toggle("0")).status).toBe(303);
    expect(await count("audit_log")).toBe(0);
    await env.DB.prepare("UPDATE gate_repos SET public = 0").run();
    expect((await toggle("1")).status).toBe(400);
  });

  it("is a plain 404 for someone who isn't an owner", async () => {
    mockFetch({});
    const res = await post(
      `${PATHS.gate}/reopen`,
      [
        ["repo_id", String(REPO.id)],
        ["on", "1"],
      ],
      await signIn(AUTHOR.id),
    );
    expect(res.status).toBe(404);
  });
});
