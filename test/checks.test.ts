import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ORG, PATHS, SITE_REPOS } from "../src/config";
import { copy, fillText } from "../src/copy";
import { CHECK_STATEMENTS, DAILY_CHECKS_HOUR, DAILY_GAP_MS, runChecks } from "../src/cron/checks";
import { CHECKS_ACTOR, pidActor } from "../src/lib/audit";
import { sha256Hex } from "../src/lib/crypto";
import { clockAt } from "../src/lib/github-app";
import { alertEvent, roomNow } from "../src/lib/matrix";
import {
  REPOS_PER_DAY,
  type RoomWatch,
  roomWatch,
  type StateHash,
  stateHasher,
  writersOf,
} from "../src/lib/security";
import { repoCheckKey, SETTINGS } from "../src/lib/settings";
import { DAY_MS, HOUR_MS } from "../src/lib/time";
import {
  ADMIN_MXID,
  BOT_MXID,
  CHECKS,
  CHECKS_ENV,
  collaborator,
  collaborators,
  HELPER,
  INVITATIONS,
  listed,
  OWNER,
  OWNERS,
  quietOrg,
  ROOM_STATE,
  roomState,
  STRANGER,
  urlOf,
} from "./check-fixtures";
import { asOwner, INSTALLATION, OTHER_REPO, REPO, watch } from "./gate-fixtures";
import {
  ADMIN_ID,
  addGateRepo,
  auditEntries,
  calledRequests,
  calledUrls,
  copyLead,
  countingD1,
  cronRunAt,
  escaped,
  expectOnlyReads,
  filledTables,
  get,
  getText,
  matrixSends,
  mockFetch,
  notFound,
  ORIGIN,
  outbox,
  ownerAnswers,
  pidOf,
  post,
  redirectOf,
  setSetting,
  settingValue,
  signIn,
  status,
} from "./helpers";

/** Today's run before the daily checks' hour, so only the hourly checks run. */
const HOURLY_RUN = cronRunAt(DAILY_CHECKS_HOUR - 1);
/** Today's first run that also checks invitations and the room. */
const DAILY_RUN = cronRunAt(DAILY_CHECKS_HOUR);
const [SITE_REPO = "", OTHER_SITE_REPO = ""] = SITE_REPOS;

/** `run` moved on by `ms`. */
function later(run: string, ms: number): string {
  return new Date(Date.parse(run) + ms).toISOString();
}

/** The hash the checks keep, under the tests' key. */
const HASH = stateHasher({ ...env, ...CHECKS }) as StateHash;

/** Runs the checks at `run` with `bindings`, counting D1 statements. */
async function check(run: string, bindings: typeof env = CHECKS_ENV) {
  const { db, counts } = countingD1(env.DB);
  const stored = await runChecks({ ...bindings, DB: db }, clockAt(run));
  return { stored, statements: counts.statements };
}

/** The check rows, by key. */
async function checkRows() {
  const { results } = await env.DB.prepare(
    "SELECT key, value FROM settings WHERE key LIKE 'check:%' ORDER BY key",
  ).all<{ key: string; value: string }>();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}

/** The alerts queued, as template and arguments. */
async function queuedAlerts() {
  return (await outbox("matrix_send")).map((o) => [o.payload.template, o.payload.args]);
}

/** What the audit log holds, as actor, action and data. */
async function auditLog() {
  return (await auditEntries()).map((e) => [e.actor, e.action, e.data]);
}

/** The audit log apart from the repos' first baselines. */
async function audited() {
  return (await auditLog()).filter(([, action]) => action !== "security.baseline_recorded");
}

/** Records each site repo's first baseline, with the org quiet, so a test's run has the job's whole share. */
async function baselinesTaken() {
  mockFetch(quietOrg());
  for (const _ of SITE_REPOS) await check(HOURLY_RUN);
}

/** The repos whose collaborators were asked for, in order. */
function askedRepos(github: ReturnType<typeof mockFetch>) {
  return calledUrls(github)
    .filter((u) => u.includes("/collaborators"))
    .map((u) => u.split("/repos/")[1]?.split("/collaborators")[0]);
}

/** Power levels that list only the admin. */
const ADMIN_ONLY = { users: { [ADMIN_MXID]: 100 } };

/** Checks SITE_REPO, which a run takes after OTHER_SITE_REPO. */
async function checkSiteRepo() {
  await setSetting(SETTINGS.repoTurn, JSON.stringify({ repo: OTHER_SITE_REPO })).run();
  return check(HOURLY_RUN);
}

/** The head and the read, before any write. */
const READS = 2;
/** The write that records which repo the run took. */
const TURN = 1;

describe("the owner check", () => {
  it("stores no change while the owners are the expected ones", async () => {
    mockFetch(quietOrg());
    await checkSiteRepo();
    expect(await checkSiteRepo()).toEqual({ stored: 0, statements: READS + TURN });
    expect(await queuedAlerts()).toEqual([]);
  });

  it("alerts once, with counts only, when an owner isn't expected, then stores nothing for the same owners", async () => {
    await baselinesTaken();
    mockFetch(quietOrg({ [OWNERS]: listed([OWNER, STRANGER]) }));
    // The change: a row, an alert, an audit row.
    expect(await check(HOURLY_RUN)).toEqual({ stored: 1, statements: READS + 3 + TURN });
    const counts = { unexpected: 1, missing: 0 };
    expect(await queuedAlerts()).toEqual([["owners_changed", counts]]);
    expect(await audited()).toEqual([[CHECKS_ACTOR, "security.owners_changed", counts]]);
    expect(await check(HOURLY_RUN)).toEqual({ stored: 0, statements: READS + TURN });
    const [op] = await outbox("matrix_send");
    const event = alertEvent(op?.payload, ORIGIN);
    expect(event.body).toMatch(/^@room /);
    expect(event.body).toContain(`${ORIGIN}${PATHS.security}`);
    for (const text of [event.body, event.formatted_body]) {
      expect(text).not.toContain(STRANGER.login);
      expect(text).not.toContain(String(STRANGER.id));
    }
  });

  it("records going back to the expected owners without an alert", async () => {
    await baselinesTaken();
    mockFetch(quietOrg({ [OWNERS]: listed([OWNER, STRANGER]) }));
    await check(HOURLY_RUN);
    mockFetch(quietOrg());
    await check(HOURLY_RUN);
    expect((await queuedAlerts()).map(([template]) => template)).toEqual(["owners_changed"]);
    expect((await audited()).map(([, action, data]) => [action, data])).toEqual([
      ["security.owners_changed", { unexpected: 1, missing: 0 }],
      ["security.owners_changed", { unexpected: 0, missing: 0 }],
    ]);
    expect(await settingValue(SETTINGS.ownersCheck)).toBeNull();
  });

  it("keeps a hash keyed by CHECKS_HASH_KEY, which nobody can match by trying ids", async () => {
    mockFetch(quietOrg({ [OWNERS]: listed([OWNER, STRANGER]) }));
    await check(HOURLY_RUN);
    const drift = [[STRANGER.id], []];
    const row = await settingValue(SETTINGS.ownersCheck);
    expect(row).toBe(await HASH(drift));
    expect(row).not.toBe(await sha256Hex(JSON.stringify(drift)));
    const otherKey = stateHasher({ ...env, ...CHECKS, CHECKS_HASH_KEY: "another-key" });
    expect(row).not.toBe(await otherKey?.(drift));
  });

  it("counts an expected owner GitHub doesn't list, such as a private one, as missing (until S25 a)", async () => {
    mockFetch(quietOrg({ [OWNERS]: listed([]) }));
    await check(HOURLY_RUN);
    expect(await queuedAlerts()).toEqual([["owners_changed", { unexpected: 0, missing: 1 }]]);
  });

  it("is skipped while EXPECTED_OWNER_IDS is unset", async () => {
    const github = mockFetch(quietOrg());
    await check(HOURLY_RUN, { ...CHECKS_ENV, EXPECTED_OWNER_IDS: "" });
    expect(calledUrls(github)).not.toContain(urlOf(OWNERS));
  });

  it.each([
    ["a login", `${OWNER.id}, ${STRANGER.login}`],
    ["a typo", `${OWNER.id}x`],
    ["the wrong separator", `${OWNER.id}; ${HELPER.id}`],
  ])(
    "is skipped, never alerting, while EXPECTED_OWNER_IDS holds %s, and the admin pages say so",
    async (_, ids) => {
      const bindings = { ...CHECKS_ENV, EXPECTED_OWNER_IDS: ids };
      const github = asOwner(quietOrg({ [OWNERS]: listed([STRANGER]) }));
      await check(HOURLY_RUN, bindings);
      expect(calledUrls(github)).not.toContain(urlOf(OWNERS));
      expect(await queuedAlerts()).toEqual([]);
      const page = await getText(PATHS.security, await signIn(ADMIN_ID), bindings);
      expect(page).toContain(
        escaped(fillText(copy.security.malformed, { names: "EXPECTED_OWNER_IDS" })),
      );
      expect(page).not.toContain(escaped(copyLead(copy.security.unset)));
    },
  );

  it("skips every check that hashes while CHECKS_HASH_KEY is unset", async () => {
    const github = mockFetch(quietOrg());
    await check(DAILY_RUN, { ...CHECKS_ENV, CHECKS_HASH_KEY: "" });
    expect(calledUrls(github)).toEqual([urlOf(ROOM_STATE)]);
    expect(Object.keys(await checkRows())).toEqual([SETTINGS.dailyDone]);
  });
});

describe("the collaborator check", () => {
  const withWriters = (people: object[]) =>
    quietOrg({ [collaborators(SITE_REPO)]: listed(people) });

  it("takes its first look as the baseline, audited, with no alert, storing only a hash and a count", async () => {
    mockFetch(withWriters([collaborator(HELPER)]));
    expect(await checkSiteRepo()).toEqual({ stored: 1, statements: READS + 2 + TURN });
    expect(await queuedAlerts()).toEqual([]);
    expect(await auditLog()).toEqual([
      [CHECKS_ACTOR, "security.baseline_recorded", { repo: SITE_REPO, writers: 1 }],
    ]);
    const row = (await checkRows())[repoCheckKey(SITE_REPO)] ?? "";
    expect(JSON.parse(row)).toMatchObject({ writers: 1 });
    expect(row).not.toContain(String(HELPER.id));
    expect(row).not.toContain(HELPER.login);
  });

  it("alerts once when someone else can write, directly or through a team, and ignores people who can only read or triage", async () => {
    mockFetch(withWriters([collaborator(HELPER)]));
    await checkSiteRepo();
    mockFetch(
      withWriters([
        collaborator(HELPER),
        collaborator(STRANGER, "maintain"),
        collaborator({ id: 9500, login: "example-reader" }, "triage"),
      ]),
    );
    expect(await checkSiteRepo()).toEqual({ stored: 1, statements: READS + 3 + TURN });
    const data = { repo: SITE_REPO, before: 1, after: 2 };
    expect(await queuedAlerts()).toEqual([["write_access_changed", data]]);
    expect(await audited()).toEqual([[CHECKS_ACTOR, "security.collaborators_changed", data]]);
    expect(await checkSiteRepo()).toEqual({ stored: 0, statements: READS + TURN });
  });

  it("records going back to the baseline without an alert", async () => {
    mockFetch(withWriters([]));
    await checkSiteRepo();
    mockFetch(withWriters([collaborator(STRANGER, "admin")]));
    await checkSiteRepo();
    mockFetch(withWriters([]));
    await checkSiteRepo();
    expect((await queuedAlerts()).map(([template]) => template)).toEqual(["write_access_changed"]);
    expect((await audited()).map(([, action, data]) => [action, data.after])).toEqual([
      ["security.collaborators_changed", 1],
      ["security.collaborators_changed", 0],
    ]);
  });

  it("takes every watched repo in turn, one per run", async () => {
    await watch();
    await addGateRepo(OTHER_REPO, INSTALLATION);
    const github = mockFetch(quietOrg());
    const watched = [OTHER_REPO.full_name, REPO.full_name, ...SITE_REPOS];
    for (let i = 0; i <= watched.length; i++) await check(HOURLY_RUN);
    expect(askedRepos(github)).toEqual([...watched, watched[0]]);
  });

  it("leaves out a repo that went private", async () => {
    await watch();
    await addGateRepo(OTHER_REPO, INSTALLATION);
    await env.DB.prepare("UPDATE gate_repos SET public = 0 WHERE repo_id = ?")
      .bind(OTHER_REPO.id)
      .run();
    const github = mockFetch(quietOrg());
    const watched = [REPO.full_name, ...SITE_REPOS];
    for (let i = 0; i < watched.length; i++) await check(HOURLY_RUN);
    expect(askedRepos(github)).toEqual(watched);
  });

  it("watches a site repo PyCal Gate registered once, with PyCal Gate's token", async () => {
    const [site = ""] = SITE_REPOS;
    await addGateRepo({ id: 108, full_name: site }, INSTALLATION);
    const github = mockFetch(quietOrg());
    for (let i = 0; i <= SITE_REPOS.length; i++) await check(HOURLY_RUN);
    expect(askedRepos(github)).toEqual([...SITE_REPOS, site]);
    const gateTokens = calledUrls(github).filter((u) =>
      u.includes(`/${INSTALLATION}/access_tokens`),
    );
    expect(gateTokens.length).toBeGreaterThan(0);
  });

  it("takes the same repo again when its change didn't fit the run", async () => {
    const routes = quietOrg();
    const github = mockFetch(routes);
    await check(HOURLY_RUN);
    await check(HOURLY_RUN);
    Object.assign(routes, {
      [OWNERS]: listed([STRANGER]),
      [collaborators(SITE_REPO)]: listed([collaborator(HELPER)]),
    });
    await check(HOURLY_RUN);
    expect((await queuedAlerts()).map(([template]) => template)).toEqual(["owners_changed"]);
    await check(HOURLY_RUN);
    expect((await queuedAlerts()).map(([template]) => template)).toEqual([
      "owners_changed",
      "write_access_changed",
    ]);
    expect(askedRepos(github)).toEqual([SITE_REPO, OTHER_SITE_REPO, SITE_REPO, SITE_REPO]);
  });

  it("tries a repo whose read failed once more, then moves on", async () => {
    const github = mockFetch(quietOrg({ [collaborators(SITE_REPO)]: status(502) }));
    for (let i = 0; i < 2; i++) {
      await expect(runChecks(CHECKS_ENV, clockAt(HOURLY_RUN))).rejects.toThrow(AggregateError);
    }
    await check(HOURLY_RUN);
    expect(askedRepos(github)).toEqual([SITE_REPO, SITE_REPO, OTHER_SITE_REPO]);
  });

  it("reads a project repo with PyCal Gate's token and a site repo with PyCal Join's, each limited to metadata", async () => {
    await watch();
    const github = mockFetch(quietOrg());
    for (let i = 0; i < SITE_REPOS.length + 1; i++) await check(HOURLY_RUN);
    const minted = await Promise.all(
      calledRequests(github)
        .filter((r) => r.url.endsWith("/access_tokens"))
        .map(async (r) => [r.url.includes(`/${INSTALLATION}/`), await r.json()]),
    );
    const metadata = (name: string) => ({
      repositories: [name],
      permissions: { metadata: "read" },
    });
    expect(minted).toEqual(
      expect.arrayContaining([
        [true, metadata("icalendar")],
        [false, metadata("pycal.org")],
        [false, metadata("join.pycal.org")],
      ]),
    );
  });
});

describe("the daily checks", () => {
  /** Whether a run read the invitations or the room. */
  const daily = (github: ReturnType<typeof mockFetch>) =>
    calledUrls(github).filter((u) => u === urlOf(INVITATIONS) || u === urlOf(ROOM_STATE));

  it("run once a day, from DAILY_CHECKS_HOUR", async () => {
    const github = mockFetch(quietOrg());
    await check(HOURLY_RUN);
    expect(daily(github)).toEqual([]);
    await check(DAILY_RUN);
    expect(daily(github)).toEqual([urlOf(INVITATIONS), urlOf(ROOM_STATE)]);
    expect(await settingValue(SETTINGS.dailyDone)).toBe(DAILY_RUN);
    await check(later(DAILY_RUN, HOUR_MS));
    expect(daily(github)).toHaveLength(2);
    await check(later(DAILY_RUN, DAY_MS));
    expect(daily(github)).toHaveLength(4);
    expect(await queuedAlerts()).toEqual([]);
  });

  it("try again the next hour after one fails", async () => {
    const routes = quietOrg({ [INVITATIONS]: status(502) });
    const github = mockFetch(routes);
    await expect(runChecks(CHECKS_ENV, clockAt(DAILY_RUN))).rejects.toThrow(AggregateError);
    expect(await settingValue(SETTINGS.dailyDone)).toBeNull();
    Object.assign(routes, { [INVITATIONS]: listed([]) });
    const next = later(DAILY_RUN, HOUR_MS);
    await check(next);
    expect(daily(github)).toHaveLength(4);
    expect(await settingValue(SETTINGS.dailyDone)).toBe(next);
    // Due again a day less an hour later: the next day's run at DAILY_CHECKS_HOUR.
    await check(later(next, DAILY_GAP_MS));
    expect(daily(github)).toHaveLength(6);
  });

  it("are within the job's share when everything changes at once, and the rest wait for the next hour", async () => {
    await baselinesTaken();
    mockFetch(
      quietOrg({
        [OWNERS]: listed([STRANGER]),
        [INVITATIONS]: listed([{ id: 1, role: "admin" }]),
        [ROOM_STATE]: roomState({ "m.room.encryption": { algorithm: "m.megolm.v1.aes-sha2" } }),
      }),
    );
    const runs = [0, 1, 2].map((h) => later(DAILY_RUN, h * HOUR_MS));
    for (const run of runs) {
      expect((await check(run)).statements).toBeLessThanOrEqual(CHECK_STATEMENTS);
      expect(await settingValue(SETTINGS.dailyDone)).toBe(run === runs[2] ? run : null);
    }
    expect((await queuedAlerts()).map(([template]) => template)).toEqual([
      "owners_changed",
      "invitations_changed",
    ]);
    expect(await settingValue(SETTINGS.roomCheck)).not.toBeNull();
  });

  it("ping the room for an owner invitation, notify for others, and only record when none are left", async () => {
    const days = [
      [
        { id: 1, role: "admin" },
        { id: 2, role: "direct_member" },
      ],
      [{ id: 2, role: "direct_member" }],
      [],
    ];
    await baselinesTaken();
    for (const [day, invitations] of days.entries()) {
      mockFetch(quietOrg({ [INVITATIONS]: listed(invitations) }));
      await check(later(DAILY_RUN, day * DAY_MS));
    }
    const ops = await outbox("matrix_send");
    expect(ops.map((o) => o.payload.args)).toEqual([
      { owners: 1, others: 1 },
      { owners: 0, others: 1 },
    ]);
    expect(ops.map((o) => alertEvent(o.payload, ORIGIN).msgtype)).toEqual(["m.text", "m.notice"]);
    expect((await audited()).map(([, action]) => action)).toEqual(
      Array(days.length).fill("security.invitations_changed"),
    );
  });

  it("notice an invitation swapped for another with the same role", async () => {
    await baselinesTaken();
    for (const [day, id] of [1, 2].entries()) {
      mockFetch(quietOrg({ [INVITATIONS]: listed([{ id, role: "direct_member" }]) }));
      await check(later(DAILY_RUN, day * DAY_MS));
    }
    expect(await queuedAlerts()).toEqual([
      ["invitations_changed", { owners: 0, others: 1 }],
      ["invitations_changed", { owners: 0, others: 1 }],
    ]);
  });

  it("record the room's drift on the admin pages, never in the room, and only once", async () => {
    const drifted = roomState(
      {
        "m.room.history_visibility": { history_visibility: "shared" },
        "m.room.power_levels": { users: { [BOT_MXID]: 10 } },
      },
      [BOT_MXID, ADMIN_MXID, "@someone:example.org"],
    );
    await baselinesTaken();
    const room = mockFetch(quietOrg({ [ROOM_STATE]: drifted }));
    await check(DAILY_RUN);
    await check(later(DAILY_RUN, DAY_MS));
    expect(matrixSends(room).filter((u) => !u.endsWith("/state"))).toEqual([]);
    expect(await queuedAlerts()).toEqual([]);
    const flags = ["history", "power", "people"] as const;
    expect(await audited()).toEqual([[CHECKS_ACTOR, "security.room_drift", { flags }]]);
    asOwner();
    const page = await getText(PATHS.gate, await signIn(ADMIN_ID));
    expect(page).toContain(escaped(copyLead(copy.security.roomDrift)));
    for (const flag of flags) expect(page).toContain(escaped(copy.security.roomFlags[flag]));
  });

  it.each([
    ["no join rules event, which means invite only", { "m.room.join_rules": null }, [], ADMIN_MXID],
    [
      "no history event, which means shared history",
      { "m.room.history_visibility": null },
      ["history"],
      ADMIN_MXID,
    ],
    [
      "no power levels, with someone else as creator",
      { "m.room.power_levels": null },
      ["power"],
      ADMIN_MXID,
    ],
    ["no power levels, with the bot as creator", { "m.room.power_levels": null }, [], BOT_MXID],
    [
      "version 11, the bot as creator but not in the power levels",
      { "m.room.create": { room_version: "11" }, "m.room.power_levels": ADMIN_ONLY },
      ["power"],
      BOT_MXID,
    ],
    [
      "version 12, the bot as creator, so unlimited",
      { "m.room.create": { room_version: "12" }, "m.room.power_levels": ADMIN_ONLY },
      [],
      BOT_MXID,
    ],
    [
      "version 12, the bot as an additional creator, so unlimited",
      {
        "m.room.create": { room_version: "12", additional_creators: [BOT_MXID] },
        "m.room.power_levels": ADMIN_ONLY,
      },
      [],
      ADMIN_MXID,
    ],
  ])("read a room with %s as the Matrix spec says", async (_, changes, flags, creator) => {
    mockFetch({ [ROOM_STATE]: roomState(changes, undefined, creator) });
    const watch = roomWatch({ ...env, ...CHECKS_ENV }) as RoomWatch;
    expect((await roomNow(watch.config, watch.bot, watch.people)).flags).toEqual(flags);
  });

  it("go on when one fails, and still fail the job", async () => {
    mockFetch(quietOrg({ [OWNERS]: status(502) }));
    await expect(runChecks(CHECKS_ENV, clockAt(HOURLY_RUN))).rejects.toThrow(AggregateError);
    expect(Object.keys(await checkRows())).toEqual([repoCheckKey(SITE_REPO), SETTINGS.repoTurn]);
  });

  it("skip the room while its settings are unset, and only ever read", async () => {
    const github = mockFetch(quietOrg());
    const roomUrl = urlOf(ROOM_STATE);
    await check(DAILY_RUN, { ...CHECKS_ENV, MATRIX_EXPECTED_MEMBERS: "" });
    expect(calledUrls(github)).not.toContain(roomUrl);
    await check(later(DAILY_RUN, DAY_MS));
    expect(calledUrls(github)).toContain(roomUrl);
    expectOnlyReads(github);
  });
});

/** /admin/security as an owner sees it. */
async function adminSecurityPage() {
  asOwner();
  return getText(PATHS.security, await signIn(ADMIN_ID));
}

describe("/admin/security", () => {
  const run = `${PATHS.security}/run`;
  const accept = `${PATHS.security}/accept`;

  it("is only for admins: anyone else gets a plain 404", async () => {
    expect((await get(PATHS.security)).status).toBe(404);
    mockFetch(ownerAnswers(notFound, 1));
    const cookie = await signIn(1);
    for (const path of [run, accept, `${PATHS.security}/room-fixed`]) {
      expect((await post(path, [], cookie)).status).toBe(404);
    }
    expect((await get(PATHS.security, cookie)).status).toBe(404);
  });

  it("says when there are more watched repos than days have hours", async () => {
    const banner = copyLead(copy.security.notDaily);
    expect(await adminSecurityPage()).not.toContain(escaped(banner));
    for (let id = 1; id <= REPOS_PER_DAY; id++) {
      await addGateRepo({ id, full_name: `${ORG}/repo-${id}` }, INSTALLATION);
    }
    const count = REPOS_PER_DAY + SITE_REPOS.length;
    expect(await adminSecurityPage()).toContain(
      escaped(fillText(copy.security.notDaily, { count })),
    );
  });

  it("says which checks aren't set up", async () => {
    asOwner();
    const page = await getText(PATHS.security, await signIn(ADMIN_ID));
    expect(page).toContain(
      escaped(fillText(copy.security.unset, { names: Object.keys(CHECKS).join(", ") })),
    );
  });

  it("runs every check live, showing who it found to the admin, through a repo GitHub can't read, and stores nothing", async () => {
    asOwner(
      quietOrg({
        [OWNERS]: listed([OWNER, STRANGER]),
        [collaborators(SITE_REPO)]: listed([collaborator(HELPER, "admin")]),
        [collaborators(OTHER_SITE_REPO)]: status(502),
      }),
    );
    const cookie = await signIn(ADMIN_ID);
    const before = await filledTables();
    const res = await post(run, [], cookie, ORIGIN, CHECKS_ENV);
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain(
      escaped(fillText(copy.security.unexpectedOwner, { login: STRANGER.login })),
    );
    expect(page).toContain(
      escaped(fillText(copy.security.writer, { login: HELPER.login, role: "admin" })),
    );
    expect(page).toContain(`<h2>${OTHER_SITE_REPO}</h2>`);
    expect(page).toContain(escaped(copy.security.githubFailed));
    expect(page).toContain(escaped(copy.security.roomOk));
    // Signing in made the session; the run itself wrote nothing.
    expect(await filledTables()).toEqual(before);
    expect(await checkRows()).toEqual({});
  });

  it("shows what it could read when GitHub fails the owners and the invitations", async () => {
    asOwner(
      quietOrg({
        [OWNERS]: status(502),
        [INVITATIONS]: status(502),
        [collaborators(SITE_REPO)]: listed([collaborator(HELPER, "admin")]),
      }),
    );
    const res = await post(run, [], await signIn(ADMIN_ID), ORIGIN, CHECKS_ENV);
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page.split(escaped(copy.security.githubFailed))).toHaveLength(3);
    expect(page).toContain(
      escaped(fillText(copy.security.writer, { login: HELPER.login, role: "admin" })),
    );
    expect(page).toContain(escaped(copy.security.roomOk));
  });

  it("says who is wrongly in the alert room, and who is missing from it", async () => {
    asOwner(quietOrg({ [ROOM_STATE]: roomState({}, [BOT_MXID, "@someone:example.org"]) }));
    const res = await post(run, [], await signIn(ADMIN_ID), ORIGIN, CHECKS_ENV);
    const page = await res.text();
    expect(page).toContain(
      escaped(fillText(copy.security.strangers, { people: "@someone:example.org" })),
    );
    expect(page).toContain(escaped(fillText(copy.security.absent, { people: ADMIN_MXID })));
    // It names them, so it needn't say how to find out who they are.
    expect(page).not.toContain(escaped(copy.security.roomFixes.people));
  });

  it("reads each repo with a token for that repo alone", async () => {
    await watch();
    await addGateRepo(OTHER_REPO, INSTALLATION);
    const github = asOwner(quietOrg());
    await post(run, [], await signIn(ADMIN_ID), ORIGIN, CHECKS_ENV);
    const scopes = await Promise.all(
      calledRequests(github)
        .filter((r) => r.url.endsWith("/access_tokens") && r.url.includes(`/${INSTALLATION}/`))
        .map(async (r) => (await r.json<{ repositories: string[] }>()).repositories),
    );
    expect(scopes).toEqual([["ical2jcal"], ["icalendar"]]);
  });

  it("accepts a repo's collaborators as expected, audited, which stops the alert", async () => {
    const people = [collaborator(HELPER)];
    mockFetch(quietOrg({ [collaborators(SITE_REPO)]: listed([]) }));
    await check(HOURLY_RUN);
    const routes = quietOrg({ [collaborators(SITE_REPO)]: listed(people) });
    asOwner(routes);
    const cookie = await signIn(ADMIN_ID);
    const { sha } = await writersOf(people, HASH);
    expect(await (await post(run, [], cookie, ORIGIN, CHECKS_ENV)).text()).toContain(
      `value="${sha}"`,
    );
    const res = await post(
      accept,
      [
        ["repo", SITE_REPO],
        ["sha", sha],
      ],
      cookie,
      ORIGIN,
      CHECKS_ENV,
    );
    expect(redirectOf(res)).toEqual([303, PATHS.security]);
    const pid = await pidOf(ADMIN_ID);
    expect(await audited()).toEqual([
      [pidActor(pid), "security.baseline_accepted", { repo: SITE_REPO, writers: 1 }],
    ]);
    mockFetch(routes);
    expect(await checkSiteRepo()).toEqual({ stored: 0, statements: READS + TURN });
    expect(await queuedAlerts()).toEqual([]);
  });

  it("refuses a baseline that changed since the admin looked, and a repo it doesn't watch", async () => {
    asOwner(quietOrg());
    const cookie = await signIn(ADMIN_ID);
    const moved = await post(
      accept,
      [
        ["repo", SITE_REPO],
        ["sha", "stale"],
      ],
      cookie,
      ORIGIN,
      CHECKS_ENV,
    );
    expect(moved.status).toBe(409);
    expect(await moved.text()).toContain(escaped(copy.security.moved));
    expect(
      (
        await post(
          accept,
          [
            ["repo", "someone/elsewhere"],
            ["sha", "x"],
          ],
          cookie,
          ORIGIN,
          CHECKS_ENV,
        )
      ).status,
    ).toBe(404);
    expect(await checkRows()).toEqual({});
  });

  it("shows the room's drift with a button that clears it, audited", async () => {
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?)")
      .bind(SETTINGS.roomCheck, JSON.stringify({ since: DAILY_RUN, flags: ["encryption"] }))
      .run();
    asOwner();
    const cookie = await signIn(ADMIN_ID);
    const page = await getText(PATHS.security, cookie);
    expect(page).toContain(escaped(copy.security.roomFixes.encryption));
    expect(page).toContain(escaped(copy.security.markFixed));
    expect(redirectOf(await post(`${PATHS.security}/room-fixed`, [], cookie))).toEqual([
      303,
      PATHS.security,
    ]);
    expect(await settingValue(SETTINGS.roomCheck)).toBeNull();
    expect((await audited()).map(([, action]) => action)).toEqual(["security.room_drift_fixed"]);
    expect(await getText(PATHS.security, cookie)).not.toContain(
      escaped(copy.security.roomFixes.encryption),
    );
  });
});
