/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import manifestJson from "../docs/apps/pycal-gate.json?raw";
import migration0003 from "../migrations/0003_gate_repo_status.sql?raw";
import { BOTS, KINDS, ORG, PACKAGES_URL, PATHS } from "../src/config";
import { copy, fillText } from "../src/copy";
import { GITHUB_ACTOR, pidActor } from "../src/lib/audit";
import { rowsOf } from "../src/lib/d1";
import { storedRepos } from "../src/lib/gate";
import { API_BASE } from "../src/lib/github";
import { isolateCache, PER_PAGE } from "../src/lib/github-app";
import { MAX_PACKAGES_BYTES } from "../src/lib/packages";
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
  newItem,
  ORG_INSTALLATION,
  OTHER_REPO,
  OUTSIDE_REPO,
  PACKAGES,
  PRIVATE_REPO,
  packagesJson,
  permission,
  permissionAsks,
  permissionCheck,
  permissionUrl,
  REPO,
  REPO_GUIDE,
  refresh,
  repoEvent,
  repoLine,
  savedRepo,
  saveRepo,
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
  fetchCounted,
  formRequest,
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

  it("counts nothing for a kind that's off or a repo it doesn't register, asking nobody", async () => {
    await env.DB.prepare("UPDATE gate_modes SET mode = 'off' WHERE kind = 'pr'").run();
    const github = mockFetch({});
    await deliver(...newItem("pr"));
    const stray = await deliver(...newItem("issue", { repo: PRIVATE_REPO }));
    expect(await counted()).toEqual([]);
    expect(github).not.toHaveBeenCalled();
    // Step 0a is the decision batch's mode read, then the delivery count (plan 3.26, 4.1).
    expect(stray.d1.roundTrips).toBe(2);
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
  // pycal.org answers any add that doesn't mock it itself, so no test reaches the network.
  beforeEach(() => {
    mockFetch({ [PACKAGES]: packagesJson });
  });

  it("registers the public PyCalendar repos it's installed on with every kind off, and nothing else", async () => {
    const github = mockFetch({ [PACKAGES]: packagesJson });
    const { res, d1 } = await deliver(
      "installation",
      installationEvent("created", { repositories: [REPO, PRIVATE_REPO, OUTSIDE_REPO] }),
    );
    expect(res.status).toBe(204);
    expect(await modes()).toEqual(everyKind(REPO.id, "off"));
    const [entry] = await auditEntries();
    expect([entry?.actor, entry?.action, entry?.data]).toEqual([
      GITHUB_ACTOR,
      "gate.installation_changed",
      { installation_id: INSTALLATION, action: "created", repo_ids: [REPO.id] },
    ]);
    expect(calledUrls(github)).toEqual([PACKAGES_URL]);
    expect((await outbox("matrix_send")).map((o) => o.payload)).toMatchObject([
      {
        template: "installation_added",
        args: { action: "created", count: 1, repos: [REPO.full_name] },
      },
      {
        template: "installation_unknown",
        args: { repos: [PRIVATE_REPO.full_name, OUTSIDE_REPO.full_name] },
      },
    ]);
    expect(await guides()).toEqual([{ repo_id: REPO.id, public: 1, guide_url: REPO_GUIDE }]);
    // Plan 3.26, 4.4: one read, one write, one fetch.
    expect(d1.roundTrips).toBeLessThanOrEqual(3);
  });

  it("registers a repo whose visibility isn't given as nothing, like a private one", async () => {
    mockFetch({});
    const { private: _, ...unknown } = REPO;
    await deliver(...repoEvent("added", [unknown]));
    expect(await modes()).toEqual([]);
  });

  it("ignores guides that aren't https or name no repo, and clears one pycal.org dropped", async () => {
    mockFetch({ [PACKAGES]: packagesJson });
    await deliver(...repoEvent("added", [REPO, OTHER_REPO]));
    expect(await guides()).toEqual([
      { repo_id: REPO.id, public: 1, guide_url: REPO_GUIDE },
      { repo_id: OTHER_REPO.id, public: 1, guide_url: null },
    ]);
    vi.restoreAllMocks();
    mockFetch({ [PACKAGES]: () => Response.json([{ repo: OTHER_REPO.full_name }]) });
    await deliver(...repoEvent("added", [REPO]));
    expect((await guides())[0]?.guide_url).toBeNull();
  });

  it("stores a guide written without its slashes in normal form, so the repo still registers", async () => {
    mockFetch({
      [PACKAGES]: () =>
        Response.json([{ repo: REPO.full_name, contributing: "https:example.org/guide" }]),
    });
    await deliver(...repoEvent("added", [REPO]));
    expect(await modes()).toEqual(everyKind(REPO.id, "off"));
    expect((await guides())[0]?.guide_url).toBe("https://example.org/guide");
  });

  it.each<[string, Route]>([
    ["can't be read", status(404)],
    ["isn't a list", () => Response.json({ repo: REPO.full_name })],
    ["is too large", () => new Response("[".padEnd(MAX_PACKAGES_BYTES + 1, " "))],
  ])(
    "still registers repos when pycal.org's package data %s, keeping the guides",
    async (_, answer) => {
      await addGateRepo(REPO, INSTALLATION);
      await env.DB.prepare("UPDATE gate_repos SET guide_url = ?").bind(REPO_GUIDE).run();
      mockFetch({ [PACKAGES]: answer });
      await deliver(...repoEvent("added", [REPO, OTHER_REPO]));
      expect(await modes()).toEqual([
        ...everyKind(REPO.id, "off"),
        ...everyKind(OTHER_REPO.id, "off"),
      ]);
      expect((await guides())[0]?.guide_url).toBe(REPO_GUIDE);
    },
  );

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
    ["removed", ...repoEvent("removed", [REPO, PRIVATE_REPO])],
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
    expect(body).toContain(repoLine(REPO, copy.gate.status.removed));
    expect(body).toContain(`<h2>${OTHER_REPO.full_name}</h2>`);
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
    const sameName = { id: 104, full_name: REPO.full_name, private: false };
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
    const third = { id: 104, full_name: `${ORG}/ics-query`, private: false };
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

  it("records nothing for repos it doesn't keep, and reads no guides", async () => {
    const github = mockFetch({});
    await deliver(...repoEvent("added", [PRIVATE_REPO, OUTSIDE_REPO]));
    expect([await modes(), await auditRows()]).toEqual([[], []]);
    expect(github).not.toHaveBeenCalled();
  });
});

/** Each stored repo's visibility and guide. */
async function guides() {
  const { results } = await env.DB.prepare(
    "SELECT repo_id, public, guide_url FROM gate_repos ORDER BY repo_id",
  ).all();
  return results;
}

/** A `repository` event for `repo` with `action`. */
function repositoryEvent(action: string, repo: object): [string, Record<string, unknown>] {
  return ["repository", installationEvent(action, { repository: repo })];
}

describe("repository events", () => {
  beforeEach(() => watch({ issue: "enforce" }));

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["privatized", { ...REPO, private: true }, { public: 0, status: "installed" }],
    [
      "transferred",
      { ...REPO, full_name: "someone/icalendar" },
      { public: 1, status: "removed", full_name: REPO.full_name },
    ],
    ["deleted", REPO, { public: 1, status: "removed" }],
  ])("turns every kind off and hides a repo %s", async (action, repo, row) => {
    const github = mockFetch({});
    const { res, d1 } = await deliver(...repositoryEvent(action, repo));
    expect(res.status).toBe(204);
    expect(await modes()).toEqual(everyKind(REPO.id, "off"));
    expect(await repoRow()).toMatchObject(row);
    expect((await auditEntries()).map((e) => [e.actor, e.action, e.data])).toEqual([
      [GITHUB_ACTOR, "gate.repo_changed", { repo_id: REPO.id, action }],
    ]);
    expect(github).not.toHaveBeenCalled();
    expect(d1.roundTrips).toBeLessThanOrEqual(3);
    expect(await getText(PATHS.projects)).not.toContain(REPO.full_name);
    expect((await outbox("matrix_send")).map((o) => o.payload)).toMatchObject([
      { template: "repo_lost", args: { repo: REPO.full_name, action } },
    ]);
  });

  it("alerts only for a repo that was closing items", async () => {
    await env.DB.prepare("UPDATE gate_modes SET mode = 'observe' WHERE mode = 'enforce'").run();
    await deliver(...repositoryEvent("privatized", { ...REPO, private: true }));
    expect(await modes()).toEqual(everyKind(REPO.id, "off"));
    expect(await outbox("matrix_send")).toEqual([]);
  });

  it("shows a repo made public again, with its modes still off", async () => {
    await deliver(...repositoryEvent("privatized", { ...REPO, private: true }));
    await deliver(...repositoryEvent("publicized", REPO));
    expect(await modes()).toEqual(everyKind(REPO.id, "off"));
    expect(await repoRow()).toMatchObject({ public: 1 });
    expect(await getText(PATHS.projects)).toContain(REPO.full_name);
  });

  it("registers a repo it didn't keep once it's made public", async () => {
    mockFetch({ [PACKAGES]: packagesJson });
    await deliver(...repositoryEvent("publicized", OTHER_REPO));
    expect((await modes()).filter((m) => m.repo_id === OTHER_REPO.id)).toEqual(
      everyKind(OTHER_REPO.id, "off"),
    );
  });

  it("takes a repo's new name, freeing it from a repo that held it", async () => {
    await addGateRepo(OTHER_REPO, INSTALLATION);
    await deliver(...repositoryEvent("renamed", { ...REPO, full_name: OTHER_REPO.full_name }));
    expect(await repoRow()).toMatchObject({ full_name: OTHER_REPO.full_name });
    const other = await env.DB.prepare("SELECT full_name FROM gate_repos WHERE repo_id = ?")
      .bind(OTHER_REPO.id)
      .first("full_name");
    expect(other).toBe(`#${OTHER_REPO.id}`);
    expect(await issueMode()).toMatchObject({ mode: "enforce" });
  });

  it("records an event that changes nothing, or about a repo it doesn't keep, only as a delivery", async () => {
    for (const [action, repo] of [
      ["publicized", REPO],
      ["renamed", REPO],
      ["deleted", OTHER_REPO],
      ["privatized", PRIVATE_REPO],
    ] as const) {
      await deliver(...repositoryEvent(action, repo));
    }
    await deliver(...repositoryEvent("edited", REPO));
    expect(await auditRows()).toEqual([]);
    expect(await deliveries()).toMatchObject({ events: 4 });
  });

  it("finds a repo made private while its event was missed, on a refresh", async () => {
    asOwner({
      [ORG_INSTALLATION]: () => Response.json({ id: INSTALLATION }),
      ...GATE_TOKEN,
      [`GET ${API_BASE}/installation/repositories?per_page=${PER_PAGE}`]: () =>
        Response.json({ total_count: 1, repositories: [{ ...REPO, private: true }] }),
      [PACKAGES]: packagesJson,
    });
    await refresh(await signIn(ADMIN_ID));
    expect(await modes()).toEqual(everyKind(REPO.id, "off"));
    expect(await repoRow()).toMatchObject({ public: 0, status: "installed" });
  });
});

/** REPO's row. */
function repoRow() {
  return env.DB.prepare("SELECT full_name, status, public FROM gate_repos WHERE repo_id = ?")
    .bind(REPO.id)
    .first();
}

describe("/admin/gate", () => {
  it("answers signed-out people and someone who doesn't own the org with a plain 404", async () => {
    expect((await get(PATHS.gate)).status).toBe(404);
    mockFetch(ownerAnswers(notFound, 1));
    const cookie = await signIn(1);
    expect((await get(PATHS.gate, cookie)).status).toBe(404);
    expect((await setMode(cookie, "observe")).status).toBe(404);
  });

  it("sets observe on a registered repo that no config lists", async () => {
    const recurring = { id: 107, full_name: `${ORG}/recurring-ical-events` };
    await addGateRepo(recurring, INSTALLATION);
    asOwner();
    const cookie = await signIn(ADMIN_ID);
    expect(redirectOf(await setMode(cookie, "observe", "issue", recurring.id))).toEqual(
      savedRepo(recurring.id),
    );
    expect(await issueMode()).toMatchObject({ repo_id: recurring.id, mode: "observe" });
  });

  it("refuses to gate a private repo, and shows it as private", async () => {
    await watch({ issue: "off" });
    await env.DB.prepare("UPDATE gate_repos SET public = 0").run();
    asOwner();
    const cookie = await signIn(ADMIN_ID);
    await expectPage(await setMode(cookie, "observe"), 400, copy.gate.private);
    expect(await getText(PATHS.gate, cookie)).toContain(escaped(copy.gate.private));
    expect(await auditRows()).toEqual([]);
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
    expect(body).toContain(`<h2>${REPO.full_name}</h2>`);
    expect(body).toMatch(
      new RegExp(`id="mode-${REPO.id}-issue"[^]*?<option value="observe" selected`),
    );
    expect(body).toMatch(new RegExp(`id="mode-${REPO.id}-pr"[^]*?<option value="off" selected`));
    const counts = fillText(copy.gate.count, { today: 2, week: 5 });
    expect(body).toContain(
      `<th scope="row">${escaped(copy.gate.outcomes.observed)}</th><td>${counts}</td>`,
    );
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
    expect(redirectOf(await setMode(cookie, "observe"))).toEqual(savedRepo());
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

  it("refuses an unknown mode with 400, and ignores an unknown kind, changing nothing", async () => {
    await watch({ issue: "off" });
    asOwner();
    const cookie = await signIn(ADMIN_ID);
    await expectPage(await setMode(cookie, "sweep"), 400, copy.gate.modeRefused);
    expect((await setMode(cookie, "observe", "comment")).status).toBe(303);
    expect(await issueMode()).toMatchObject({ mode: "off" });
    expect(await auditRows()).toEqual([]);
  });

  it("saves every change to a repo at once, each with its own log entry", async () => {
    await watch({ issue: "off", pr: "observe", discussion: "off" });
    asOwner();
    const cookie = await signIn(ADMIN_ID);
    const { res, d1 } = await fetchCounted(
      formRequest(
        `${PATHS.gate}/repo`,
        [
          ["repo_id", String(REPO.id)],
          ["issue", "observe"],
          ["pr", "off"],
          ["discussion", "off"],
        ],
        cookie,
      ),
    );
    expect(redirectOf(res)).toEqual(savedRepo());
    expect(d1.roundTrips).toBeLessThanOrEqual(4);
    expect((await auditEntries()).map((e) => e.data)).toEqual([
      { repo_id: REPO.id, kind: "issue", from: "off", to: "observe" },
      { repo_id: REPO.id, kind: "pr", from: "observe", to: "off" },
    ]);
  });

  it("changes nothing at all when one of the changes is refused", async () => {
    await watch({ issue: "off" });
    asOwner({
      [`GET ${API_BASE}/app/installations/${INSTALLATION}`]: () =>
        Response.json({ permissions: {} }),
    });
    const res = await saveRepo(await signIn(ADMIN_ID), [
      ["issue", "observe"],
      ["pr", "enforce"],
    ]);
    expect(res.status).toBe(409);
    expect(await issueMode()).toMatchObject({ mode: "off" });
    expect(await auditRows()).toEqual([]);
  });

  it("leaves what the admin didn't touch, so an old page can't undo another admin's change", async () => {
    await watch({ issue: "observe", pr: "off" });
    asOwner();
    // The page was made while issues were still off.
    await saveRepo(await signIn(ADMIN_ID), [
      ["was-issue", "off"],
      ["issue", "off"],
      ["was-pr", "off"],
      ["pr", "observe"],
    ]);
    expect(await issueMode()).toMatchObject({ mode: "observe" });
    expect((await auditEntries()).map((e) => e.data)).toEqual([
      { repo_id: REPO.id, kind: "pr", from: "off", to: "observe" },
    ]);
  });

  it("finds repos by name and by mode, and keeps the filter after saving", async () => {
    await watch({ issue: "observe" });
    await addGateRepo(OTHER_REPO, INSTALLATION);
    asOwner();
    const cookie = await signIn(ADMIN_ID);
    const listed = async (query: string) => {
      const body = await getText(`${PATHS.gate}?${query}`, cookie);
      return [REPO, OTHER_REPO].filter((r) => body.includes(`<h2>${r.full_name}</h2>`));
    };
    expect(await listed("")).toEqual([REPO, OTHER_REPO]);
    expect(await listed(`q=${OTHER_REPO.full_name.toUpperCase()}`)).toEqual([OTHER_REPO]);
    expect(await listed("mode=observe")).toEqual([REPO]);
    expect(await listed("q=nothing-like-it")).toEqual([]);
    const res = await saveRepo(cookie, [
      ["q", "ical"],
      ["mode", "observe"],
      ["issue", "off"],
    ]);
    expect(redirectOf(res)[1]).toBe(
      `${PATHS.gate}?q=ical&mode=observe&saved=${REPO.id}#repo-${REPO.id}`,
    );
  });

  it("answers 404 for a repo it doesn't keep", async () => {
    asOwner();
    expect((await setMode(await signIn(ADMIN_ID), "observe", "issue", 999)).status).toBe(404);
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
    installedOn(listing([OTHER_REPO, PRIVATE_REPO]));
    const cookie = await signIn(ADMIN_ID);
    expect((await refresh(cookie)).status).toBe(303);
    expect(await modes()).toEqual([
      ...everyKind(REPO.id, "off"),
      ...everyKind(OTHER_REPO.id, "off"),
    ]);
    const body = await getText(PATHS.gate, cookie);
    expect(body).toContain(repoLine(REPO, copy.gate.status.removed));
    expect(body).toContain(`<h2>${OTHER_REPO.full_name}</h2>`);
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
    expect(await getText(PATHS.gate, cookie)).toContain(repoLine(REPO, copy.gate.status.suspended));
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
    expect(manifest.default_events).toEqual(["issues", "pull_request", "discussion", "repository"]);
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

  it("takes its repos from the installation, not from a list in the code", () => {
    for (const text of SOURCES) {
      expect(text).not.toMatch(/\bPROJECTS\b/);
      expect(text).not.toContain("isGateable");
    }
  });

  it("never reads author_association", () => {
    expect(SOURCES.length).toBeGreaterThan(0);
    for (const text of SOURCES) expect(text).not.toContain("author_association");
  });
});
