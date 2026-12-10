/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import manifestJson from "../docs/apps/pycal-gate.json?raw";
import migration0003 from "../migrations/0003_gate_repo_status.sql?raw";
import { BOTS, KINDS, ORG, PATHS, PROJECTS } from "../src/config";
import { copy, fillText } from "../src/copy";
import { GITHUB_ACTOR, pidActor } from "../src/lib/audit";
import { rowsOf } from "../src/lib/d1";
import { storedRepos } from "../src/lib/gate";
import { API_BASE } from "../src/lib/github";
import { isolateCache, PER_PAGE } from "../src/lib/github-app";
import { DAY_MS, utcDay } from "../src/lib/time";
import { WEEK_DAYS } from "../src/routes/admin/gate";
import { MAX_BODY_BYTES } from "../src/routes/webhooks/gate";
import {
  AUTHOR,
  addDaily,
  adminPageText,
  asOwner,
  counted,
  deliver,
  deliveries,
  everyKind,
  expectUntouched,
  expectWithinBudget,
  GATE_TOKEN,
  GATE_TOKEN_URL,
  INSTALLATION,
  installationEvent,
  issueMode,
  modes,
  NOT_A_PROJECT,
  newItem,
  ORG_INSTALLATION,
  OTHER_REPO,
  permission,
  permissionAsks,
  permissionCheck,
  permissionUrl,
  REPO,
  refresh,
  repoEvent,
  repoHeading,
  setMode,
  watch,
} from "./gate-fixtures";
import {
  ADMIN_ID,
  addGateRepo,
  agree,
  auditEntries,
  auditRows,
  calledUrls,
  changeRules,
  d1With,
  escaped,
  expectPage,
  get,
  getText,
  mockFetch,
  notFound,
  outbox,
  ownerAnswers,
  pastGrace,
  pidOf,
  type Route,
  redirectOf,
  SOURCES,
  signIn,
  signInUrl,
  status,
} from "./helpers";

describe("gate webhook", () => {
  it("answers anything but a POST with 405, touching nothing", async () => {
    const github = mockFetch({});
    const { res, d1 } = await deliver("issues", {}, { method: "GET" });
    expect([res.status, res.headers.get("allow")]).toEqual([405, "POST"]);
    expectUntouched(d1, github);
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
    expectUntouched(d1, github);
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
    expectUntouched(d1, github);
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
      expectUntouched(d1, github);
    },
  );
});

describe("observing new items", () => {
  beforeEach(() => watch());

  it.each(KINDS)(
    "counts a new %s from someone who hasn't agreed and can't write as observed, within budget",
    async (kind) => {
      const github = mockFetch(permissionCheck());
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

  it.each([
    ["in the window to agree again", DAY_MS],
    ["in grace", -DAY_MS],
  ])("lets an author through %s, without asking GitHub", async (_, offset) => {
    await changeRules(AUTHOR.id, offset);
    const github = mockFetch({});
    const { d1 } = await deliver(...newItem("issue"));
    expect(await counted()).toMatchObject([{ kind: "issue", outcome: "compliant", n: 1 }]);
    expect(github).not.toHaveBeenCalled();
    expectWithinBudget(d1, github);
  });

  it("checks an author whose grace has ended like anyone who hasn't agreed", async () => {
    await changeRules(AUTHOR.id, await pastGrace());
    const github = mockFetch(permissionCheck());
    await deliver(...newItem("issue"));
    expect(await counted()).toMatchObject([{ kind: "issue", outcome: "observed", n: 1 }]);
    expect(permissionAsks(github)).not.toEqual([]);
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
    ["fails", status(503)],
    ["rate-limits the gate", status(403)],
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
    for (const [number, bot] of BOTS.default.entries()) {
      await deliver(...newItem("pr", { author: bot, number }));
    }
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
    for (const [number, association] of ["NONE", "MEMBER", "OWNER"].entries()) {
      isolateCache.tokens.clear();
      const github = mockFetch(permissionCheck());
      await deliver(...newItem("issue", { association, number }));
      seen.push(calledUrls(github));
      vi.restoreAllMocks();
    }
    expect(seen).toEqual([seen[0], seen[0], seen[0]]);
    expect(await counted()).toMatchObject([{ outcome: "observed", n: 3 }]);
  });

  it("reuses its token for the next item", async () => {
    const github = mockFetch(permissionCheck());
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
    const [entry] = await auditEntries();
    expect([entry?.actor, entry?.action, entry?.data]).toEqual([
      GITHUB_ACTOR,
      "gate.installation_changed",
      { installation_id: INSTALLATION, action: "created", repo_ids: [REPO.id] },
    ]);
    expect(github).not.toHaveBeenCalled();
    expect((await outbox("matrix_send")).map((o) => o.payload)).toMatchObject([
      {
        template: "installation_added",
        args: { action: "created", count: 1, repos: [REPO.full_name] },
      },
      { template: "installation_unknown", args: { repos: [NOT_A_PROJECT.full_name] } },
    ]);
  });

  it("adds repos added to the installation, keeping the modes of repos it had", async () => {
    await watch();
    await deliver(...repoEvent("added", [REPO, OTHER_REPO]));
    expect(await modes()).toEqual([
      ...everyKind(REPO.id, "observe"),
      ...everyKind(OTHER_REPO.id, "off"),
    ]);
  });

  it.each<[string, string, Record<string, unknown>]>([
    ["deleted", "installation", installationEvent("deleted")],
    ["suspend", "installation", installationEvent("suspend")],
    ["removed", ...repoEvent("removed", [REPO, NOT_A_PROJECT])],
  ])(
    "turns every kind off when the installation is %s, and records it",
    async (action, event, payload) => {
      await watch();
      await deliver(event, payload);
      expect(await modes()).toEqual(everyKind(REPO.id, "off"));
      const [entry] = await auditEntries();
      expect(entry?.data).toEqual({
        installation_id: INSTALLATION,
        action,
        repo_ids: [REPO.id],
      });
      expect((await outbox("matrix_send")).map((o) => o.payload)).toMatchObject([
        { template: "installation_lost", args: { action, count: 1, repos: [REPO.full_name] } },
      ]);
    },
  );

  it("leaves every kind off when a suspended installation comes back", async () => {
    await watch();
    await deliver("installation", installationEvent("suspend"));
    await deliver("installation", installationEvent("unsuspend"));
    expect(await modes()).toEqual(everyKind(REPO.id, "off"));
    expect((await auditEntries()).map((r) => r.data.action)).toEqual(["suspend", "unsuspend"]);
  });

  it("records an event that changes nothing only as a delivery", async () => {
    await watch();
    for (const action of ["unsuspend", "unsuspend"]) {
      await deliver("installation", installationEvent(action));
    }
    await deliver("installation", installationEvent("created", { repositories: [REPO] }));
    expect(await auditRows()).toEqual([]);
    expect(await deliveries()).toMatchObject({ events: 3 });
    expect(await outbox("matrix_send")).toEqual([]);
  });

  it("counts a delivery that changes something once, in the same write", async () => {
    await deliver("installation", installationEvent("created", { repositories: [REPO] }));
    expect([(await auditRows()).length, await deliveries()]).toMatchObject([1, { events: 1 }]);
  });

  it("keeps a removed repo removed, however much happens to other repos after", async () => {
    await watch();
    await deliver(...repoEvent("removed", [REPO]));
    for (const action of ["added", "removed", "added"]) {
      await deliver(...repoEvent(action, [OTHER_REPO]));
    }
    const body = await adminPageText();
    expect(body).toContain(repoHeading(REPO, "removed"));
    expect(body).toContain(repoHeading(OTHER_REPO, "installed"));
  });

  it("doesn't bring a removed repo back when its installation is suspended and unsuspended", async () => {
    await watch();
    await deliver(...repoEvent("removed", [REPO]));
    for (const action of ["suspend", "unsuspend"]) {
      await deliver("installation", installationEvent(action));
    }
    expect((await auditEntries()).map((r) => r.data.action)).toEqual(["removed"]);
  });

  it("adds a repo under a name that a renamed repo still holds", async () => {
    await watch();
    const sameName = { id: 104, full_name: REPO.full_name };
    const { res } = await deliver(...repoEvent("added", [sameName]));
    expect(res.status).toBe(204);
    const { results } = await env.DB.prepare(
      "SELECT repo_id, full_name FROM gate_repos ORDER BY repo_id",
    ).all();
    expect(results).toEqual([
      { repo_id: REPO.id, full_name: `#${REPO.id}` },
      { repo_id: sameName.id, full_name: sameName.full_name },
    ]);
  });

  it("keeps each repo's status as the newest change left it, which the 0003 backfill finds again", async () => {
    const third = { id: 104, full_name: `${ORG}/ics-query` };
    const untouched = { id: 105, full_name: `${ORG}/plann` };
    await watch();
    await addGateRepo(untouched, INSTALLATION + 1);
    await deliver(...repoEvent("added", [OTHER_REPO, third]));
    await deliver(...repoEvent("removed", [REPO]));
    await deliver("installation", installationEvent("suspend"));
    await deliver(...repoEvent("removed", [third]));
    const statuses = async () =>
      (await env.DB.prepare("SELECT repo_id, status FROM gate_repos ORDER BY repo_id").all())
        .results;
    const written = await statuses();
    expect(written).toEqual([
      { repo_id: REPO.id, status: "removed" },
      { repo_id: OTHER_REPO.id, status: "suspended" },
      { repo_id: third.id, status: "removed" },
      { repo_id: untouched.id, status: "installed" },
    ]);
    // What the audit-log query storedRepos used before 0003 found.
    const { results: before } = await env.DB.prepare(
      `SELECT r.repo_id, h.action AS last_action
       FROM gate_repos r LEFT JOIN (
         SELECT j.value AS repo_id, json_extract(a.data, '$.action') AS action, MAX(a.seq)
         FROM audit_log a, json_each(a.data, '$.repo_ids') j
         WHERE a.action = 'gate.installation_changed' GROUP BY j.value
       ) h ON h.repo_id = r.repo_id
       ORDER BY r.repo_id`,
    ).all<{ repo_id: number; last_action: string | null }>();
    const LEFT: Record<string, string> = {
      suspend: "suspended",
      deleted: "removed",
      removed: "removed",
    };
    expect(
      before.map((r) => ({ repo_id: r.repo_id, status: LEFT[r.last_action ?? ""] ?? "installed" })),
    ).toEqual(written);
    await env.DB.prepare("UPDATE gate_repos SET status = 'installed'").run();
    const backfill = migration0003.slice(migration0003.indexOf("UPDATE gate_repos")).trim();
    await env.DB.prepare(backfill.replace(/;$/, "")).run();
    expect(await statuses()).toEqual(written);
  });

  it("reads the repos' status without the audit log", async () => {
    const read: string[] = [];
    const db = d1With(env.DB, {
      prepare: (sql) => {
        read.push(sql);
        return env.DB.prepare(sql);
      },
    });
    await addGateRepo(REPO, INSTALLATION);
    await env.DB.prepare("UPDATE gate_repos SET status = 'suspended'").run();
    expect(rowsOf(await storedRepos(db).all())).toMatchObject([{ status: "suspended" }]);
    expect(read.join("\n")).not.toContain("audit_log");
  });

  it("records nothing for repos it doesn't keep", async () => {
    await deliver(...repoEvent("added", [NOT_A_PROJECT]));
    expect([await modes(), await auditRows()]).toEqual([[], []]);
  });
});

describe("/admin/gate", () => {
  it("sends signed-out people to sign in, and refuses someone who doesn't own the org", async () => {
    expect(redirectOf(await get(PATHS.gate))).toEqual([302, signInUrl(PATHS.gate)]);
    mockFetch(ownerAnswers(notFound, 1));
    const cookie = await signIn(1);
    expect((await get(PATHS.gate, cookie)).status).toBe(403);
    expect((await setMode(cookie, "observe")).status).toBe(403);
  });

  it("shows each repo with its modes, today's and the week's counts, and the deliveries", async () => {
    await watch({ pr: "off" });
    const today = utcDay(Date.now());
    const earlier = utcDay(Date.now() - 3 * DAY_MS);
    await env.DB.batch([
      addDaily(today, "issue", 2),
      addDaily(earlier, "issue", 3),
      env.DB.prepare(
        "INSERT INTO webhook_daily (day, app, events, max_bytes) VALUES (?, 'gate', 4, 9950), (?, 'gate', 1, 400)",
      ).bind(today, earlier),
    ]);
    const body = await adminPageText();
    expect(body).toContain(repoHeading(REPO, "installed"));
    expect(body).toMatch(
      new RegExp(`id="mode-${REPO.id}-issue"[^]*?<option value="observe" selected`),
    );
    expect(body).toMatch(new RegExp(`id="mode-${REPO.id}-pr"[^]*?<option value="off" selected`));
    const line = fillText(copy.gate.count, {
      outcome: copy.gate.outcomes.observed,
      today: 2,
      week: 5,
      days: WEEK_DAYS,
    });
    expect(body).toContain(escaped(line));
    const sent = fillText(copy.gate.deliveries, { days: WEEK_DAYS, events: 5, bytes: 9950 });
    expect(body).toContain(escaped(sent));
  });

  it("says when there's nothing to watch yet", async () => {
    expect(await adminPageText()).toContain(escaped(copy.gate.none));
  });

  it("sets a mode and records who changed it, and records nothing when it stays the same", async () => {
    await watch({ issue: "off" });
    asOwner();
    const cookie = await signIn(ADMIN_ID);
    expect(redirectOf(await setMode(cookie, "observe"))).toEqual([303, PATHS.gate]);
    expect(await setMode(cookie, "observe")).toMatchObject({ status: 303 });
    expect(await issueMode()).toMatchObject({ mode: "observe" });
    const pid = await pidOf(ADMIN_ID);
    expect((await auditEntries()).map((r) => [r.actor, r.action, r.data])).toEqual([
      [
        pidActor(pid),
        "gate.mode_changed",
        { repo_id: REPO.id, kind: "issue", from: "off", to: "observe" },
      ],
    ]);
  });

  it.each([
    ["an unknown mode", "sweep", "issue"],
    ["an unknown kind", "observe", "comment"],
  ])("refuses %s with 400, changing nothing", async (_, mode, kind) => {
    await watch({ issue: "off" });
    asOwner();
    await expectPage(await setMode(await signIn(ADMIN_ID), mode, kind), 400, copy.gate.modeRefused);
    expect(await issueMode()).toMatchObject({ mode: "off" });
    expect(await auditRows()).toEqual([]);
  });

  it("answers 404 for a repo it doesn't keep", async () => {
    asOwner();
    expect((await setMode(await signIn(ADMIN_ID), "observe", "issue", "999")).status).toBe(404);
  });

  /** GitHub listing PyCal Gate's installation on ORG with `listing`. */
  const installedOn = (listing: Route) =>
    asOwner({
      [ORG_INSTALLATION]: () => Response.json({ id: INSTALLATION }),
      ...GATE_TOKEN,
      [`GET ${API_BASE}/installation/repositories?per_page=${PER_PAGE}`]: listing,
    });
  const listing =
    (repositories: object[], total = repositories.length): Route =>
    () =>
      Response.json({ total_count: total, repositories });

  it("refreshes from GitHub: adds what's listed, turns off what isn't any more", async () => {
    await watch();
    installedOn(listing([OTHER_REPO, NOT_A_PROJECT]));
    const cookie = await signIn(ADMIN_ID);
    expect((await refresh(cookie)).status).toBe(303);
    expect(await modes()).toEqual([
      ...everyKind(REPO.id, "off"),
      ...everyKind(OTHER_REPO.id, "off"),
    ]);
    const body = await getText(PATHS.gate, cookie);
    expect(body).toContain(repoHeading(REPO, "removed"));
    expect(body).toContain(repoHeading(OTHER_REPO, "installed"));
    expect(body).toContain(escaped(copy.gate.installationChanged));
  });

  it("turns off a repo left under an old installation that GitHub doesn't list", async () => {
    await watch();
    await env.DB.prepare("UPDATE gate_repos SET installation_id = 1").run();
    installedOn(listing([OTHER_REPO]));
    await refresh(await signIn(ADMIN_ID));
    expect((await modes()).filter((m) => m.repo_id === REPO.id)).toEqual(everyKind(REPO.id, "off"));
  });

  it("records a suspension a refresh finds, without asking for a token", async () => {
    await watch();
    const github = asOwner({
      [ORG_INSTALLATION]: () =>
        Response.json({ id: INSTALLATION, suspended_at: "2026-12-09T10:00:00Z" }),
    });
    const cookie = await signIn(ADMIN_ID);
    expect((await refresh(cookie)).status).toBe(303);
    expect(await modes()).toEqual(everyKind(REPO.id, "off"));
    expect(await getText(PATHS.gate, cookie)).toContain(repoHeading(REPO, "suspended"));
    expect(calledUrls(github)).not.toContain(GATE_TOKEN_URL);
  });

  it("records nothing when a refresh finds nothing new", async () => {
    installedOn(listing([REPO]));
    const cookie = await signIn(ADMIN_ID);
    for (let i = 0; i < 3; i++) await refresh(cookie);
    expect((await auditEntries()).map((r) => r.data.action)).toEqual(["added"]);
  });

  it.each([
    ["can't list the repos", notFound],
    ["lists more repos than one page holds", listing([OTHER_REPO], PER_PAGE + 1)],
  ])("turns nothing off and answers 502 when GitHub %s", async (_, answer) => {
    await watch();
    installedOn(answer);
    expect((await refresh(await signIn(ADMIN_ID))).status).toBe(502);
    expect(await modes()).toEqual(everyKind(REPO.id, "observe"));
    expect(await auditRows()).toEqual([]);
  });

  it("says so when PyCal Gate isn't installed, and answers 502 when GitHub fails", async () => {
    asOwner({ [ORG_INSTALLATION]: notFound });
    const cookie = await signIn(ADMIN_ID);
    await expectPage(await refresh(cookie), 400, copy.gate.notInstalled);
    vi.restoreAllMocks();
    asOwner({ [ORG_INSTALLATION]: status(503) });
    await expectPage(await refresh(cookie), 502, copy.admin.githubFailed);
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

  it("is private, may close and lock items, and sends new items to the webhook", () => {
    expect(manifest.public).toBe(false);
    expect(manifest.default_permissions).toEqual({
      issues: "write",
      pull_requests: "write",
      discussions: "write",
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
