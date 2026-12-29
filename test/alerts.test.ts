import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  itemUrl,
  ORG,
  PACKAGES_SOURCE_PATH,
  PACKAGES_SOURCE_URL,
  PATHS,
  repoUrl,
  SITE_REPOS,
} from "../src/config";
import { copy, fillParts, fillText } from "../src/copy";
import { ALERTS_PER_RUN, runAlerts } from "../src/cron/alerts";
import {
  ALERT_BACKOFF_HOURS,
  type Alert,
  alert,
  alertEvent,
  blocksHtml,
  DIGEST_COUNTS,
  isAllowed,
  itemArgs,
  KEPT_UNTIL_SENT,
} from "../src/lib/matrix";
import { SETTINGS } from "../src/lib/settings";
import { DAY_MS, HOUR_MS, MINUTE_MS, shiftIso, utcDate, utcDay } from "../src/lib/time";
import {
  AUTHOR,
  addDaily,
  asOwner,
  ISSUE_ARGS,
  OTHER_REPO,
  REPO,
  TRIES,
  watch,
} from "./gate-fixtures";
import {
  ADMIN_ID,
  auditRows,
  calledRequests,
  copyLead,
  countingD1,
  DIGEST_RUN,
  escaped,
  type FetchSpy,
  getText,
  iso,
  MATRIX,
  MATRIX_ENV,
  MATRIX_SEND,
  makeOpsDue,
  matrixSent,
  mockFetch,
  ORIGIN,
  outbox,
  post,
  QUIET_RUN,
  queueDueAlerts,
  type Route,
  rendered,
  setSetting,
  settingValue,
  signIn,
  status,
} from "./helpers";

const alertOps = () => outbox("matrix_send");

const [SITE_REPO] = SITE_REPOS;

const brokenSince = () => settingValue(SETTINGS.matrixBrokenSince);

const testAlert = () => alert("test", {});

/** The alert arguments naming REPO's pr 7. */
const PR_ARGS = itemArgs(REPO.full_name, "pr", 7);

/** A close_failed alert's arguments for REPO's pr 7, failed on its last try. */
const CLOSE_FAILED_ARGS = { ...PR_ARGS, attempts: TRIES };

/** Arguments each security check's alert may carry (plan 3.25). */
const SECURITY_ARGS: [Alert["template"], Record<string, unknown>][] = [
  ["owners_changed", { unexpected: 1, missing: 0 }],
  ["write_access_changed", { repo: REPO.full_name, before: 0, after: 1 }],
  ["invitations_changed", { owners: 1, others: 0 }],
];

/** What the room was sent, as events. */
async function sentEvents(spy: FetchSpy) {
  return Promise.all(
    calledRequests(spy).map(async (r) => ({
      url: r.url,
      auth: r.headers.get("authorization"),
      event: await r.json<Record<string, unknown>>(),
    })),
  );
}

/** The one event the room was sent. */
async function onlySent(spy: FetchSpy) {
  const sent = await sentEvents(spy);
  expect(sent).toHaveLength(1);
  return sent[0]?.event ?? {};
}

describe("what an alert may carry", () => {
  const ok: [Alert["template"], Record<string, unknown>][] = [
    ["close_failed", CLOSE_FAILED_ARGS],
    ["override", ISSUE_ARGS],
    ["installation_lost", { action: "suspend", count: 2, repos: [REPO.full_name] }],
    ["installation_unknown", { repos: ["someone/elsewhere"] }],
    ["repo_lost", { repo: REPO.full_name, action: "privatized" }],
    ...SECURITY_ARGS,
    ["write_access_changed", { repo: SITE_REPO, before: 2, after: 1 }],
    // Any repo of the org, by its shape: registration comes from the installation (plan 3.26, 4.1).
    ["override", { ...ISSUE_ARGS, repo: `${ORG}/recurring-ical-events` }],
    ["test", {}],
  ];
  it.each(ok)("lets %s carry its arguments", (template, args) => {
    expect(isAllowed(template, args)).toBe(true);
  });

  // Every template, with one repo and with several, so a placeholder the code stopped
  // filling in shows here (plan 3.33, C.3): alerts aren't pages, so the page test misses them.
  const every: Record<Alert["template"], Record<string, unknown>> = {
    close_failed: CLOSE_FAILED_ARGS,
    installation_lost: { action: "suspend", count: 2, repos: [REPO.full_name] },
    installation_added: {
      action: "created",
      count: 2,
      repos: [REPO.full_name, OTHER_REPO.full_name],
    },
    installation_unknown: { repos: ["someone/elsewhere"] },
    package_missing: { repos: [REPO.full_name, OTHER_REPO.full_name] },
    repo_lost: { repo: REPO.full_name, action: "privatized" },
    override: ISSUE_ARGS,
    digest: {
      day: "2026-12-03",
      gate: [[REPO.full_name, "issue", "closed", 2]],
      ...Object.fromEntries(DIGEST_COUNTS.map((name) => [name, 1])),
    },
    owners_changed: { unexpected: 1, missing: 1 },
    write_access_changed: { repo: SITE_REPO, before: 2, after: 1 },
    invitations_changed: { owners: 1, others: 1 },
    ban_proposed: {},
    ban_confirmed: {},
    ban_changed: { outcome: "lifted" },
    test: {},
  };
  it.each(Object.entries(every))("fills in every placeholder of %s", (template, args) => {
    const event = alertEvent(alert(template as Alert["template"], args), ORIGIN);
    expect(event.body).not.toMatch(/\{[a-z-]+\}/);
    expect(event.formatted_body).not.toMatch(/\{[a-z-]+\}/);
  });

  const refused: [string, Alert["template"], Record<string, unknown>][] = [
    ["a login", "override", { ...ISSUE_ARGS, repo: AUTHOR.login }],
    ["a GitHub id where a name goes", "override", { ...ISSUE_ARGS, repo: AUTHOR.id }],
    ["free text", "installation_lost", { action: "suspend", count: 1, repos: ["hi there"] }],
    ["a repo outside PyCalendar", "override", { ...ISSUE_ARGS, repo: "someone/elsewhere" }],
    ["a placeholder name", "override", { ...ISSUE_ARGS, repo: `#${REPO.id}` }],
    ["an extra field", "override", { ...ISSUE_ARGS, login: "x" }],
    ["a missing field", "close_failed", PR_ARGS],
    ["an unknown action", "installation_added", { action: "hacked", count: 1, repos: [] }],
    ["a repo change that keeps the gate", "repo_lost", { repo: REPO.full_name, action: "renamed" }],
    ["a login where a count goes", "owners_changed", { unexpected: AUTHOR.login, missing: 0 }],
    ["GitHub ids where a count goes", "invitations_changed", { owners: [AUTHOR.id], others: 0 }],
    [
      "a login where a repo goes",
      "write_access_changed",
      { repo: AUTHOR.login, before: 0, after: 1 },
    ],
    [
      "a repo outside PyCalendar",
      "write_access_changed",
      { repo: "someone/elsewhere", before: 0, after: 1 },
    ],
  ];
  it.each(refused)("refuses %s", (_, template, args) => {
    expect(isAllowed(template, args)).toBe(false);
    expect(() => alert(template, args)).toThrow();
  });
});

describe("how alerts read", () => {
  it("pings the room for a close that failed for good, naming the item and nobody", () => {
    const a = alert("close_failed", CLOSE_FAILED_ARGS);
    const event = alertEvent(a, ORIGIN);
    expect(event).toMatchObject({ msgtype: "m.text", "m.mentions": { room: true } });
    expect(event.body).toMatch(/^@room /);
    expect(event.body).toContain(itemUrl(REPO.full_name, "pr", 7));
    expect(event.body).toContain(`${ORIGIN}${PATHS.gate}`);
    expect(event.format).toBe("org.matrix.custom.html");
    expect(event.formatted_body).toMatch(/^<p>@room /);
    expect(event.formatted_body).toContain(
      `<a href="${itemUrl(REPO.full_name, "pr", 7)}">${REPO.full_name}#7</a>`,
    );
  });

  it("sends a quiet notice for an override, with no mentions", () => {
    const event = alertEvent(alert("override", ISSUE_ARGS), ORIGIN);
    const url = itemUrl(REPO.full_name, "issue", 7);
    expect(event).toEqual({
      msgtype: "m.notice",
      body: fillText(copy.alerts.override, { item: `${REPO.full_name}#7 (${url})` }),
      format: "org.matrix.custom.html",
      formatted_body: `<p>${rendered(copy.alerts.override, {
        item: `<a href="${url}">${REPO.full_name}#7</a>`,
      })}</p>`,
      "m.mentions": {},
    });
  });

  it("pings the room about a lost installation, linking each repo", () => {
    const event = alertEvent(
      alert("installation_lost", { action: "suspend", count: 1, repos: [REPO.full_name] }),
      ORIGIN,
    );
    expect(event.body).toMatch(/^@room /);
    expect(event.formatted_body).toMatch(/^<p>@room /);
    expect(event.formatted_body).toContain(
      `<a href="${repoUrl(REPO.full_name)}">${REPO.full_name}</a>`,
    );
  });

  it("pings the room when a repo that was closing items stops being gated", () => {
    const event = alertEvent(
      alert("repo_lost", { repo: REPO.full_name, action: "transferred" }),
      ORIGIN,
    );
    expect(event.body).toMatch(/^@room /);
    expect(event.body).toContain(copy.alerts.repoActions.transferred);
    expect(event.formatted_body).toContain(
      `<a href="${repoUrl(REPO.full_name)}">${REPO.full_name}</a>`,
    );
  });

  it("names one repo inline, and says the gate is off for it until someone turns it on", () => {
    const event = alertEvent(
      alert("installation_added", { action: "added", count: 1, repos: [REPO.full_name] }),
      ORIGIN,
    );
    const lead = fillText(copy.alerts.installationAdded.lead, {
      action: copy.alerts.actions.added,
      count: 1,
    });
    const after = fillText(copy.alerts.installationAdded.after, { link: `${ORIGIN}${PATHS.gate}` });
    expect(event.body).toBe(`${lead} ${REPO.full_name} (${repoUrl(REPO.full_name)}). ${after}`);
  });

  it("lists several repos as bullets, between the lead and the rest", () => {
    const repos = [REPO.full_name, OTHER_REPO.full_name];
    const event = alertEvent(alert("package_missing", { repos }), ORIGIN);
    const items = repos.map((r) => `<li><a href="${repoUrl(r)}">${r}</a></li>`).join("");
    expect(event.formatted_body).toBe(
      `<p>${rendered(copy.alerts.packageMissing.lead, {})}</p><ul>${items}</ul><p>${rendered(
        copy.alerts.packageMissing.after,
        {
          file: `<a href="${PACKAGES_SOURCE_URL}">${PACKAGES_SOURCE_PATH}</a>`,
          link: `<a href="${ORIGIN}${PATHS.gate}">${ORIGIN}${PATHS.gate}</a>`,
        },
      )}</p>`,
    );
    expect(event.body).toContain(`\n- ${REPO.full_name} (${repoUrl(REPO.full_name)})\n`);
  });

  it("leaves a placeholder with no value showing, so a gap is never silent", () => {
    // Texts typed as plain strings, as the build can't check a fill against these.
    expect(fillText("{a} and {b}" as string, { a: 1 })).toBe("1 and {b}");
    expect(fillParts("{a} and {constructor}" as string, { a: null })).toEqual([
      "",
      "{a}",
      " and ",
      "{constructor}",
      "",
    ]);
  });

  it("escapes every value in the HTML, in text and in links", () => {
    const html = blocksHtml([
      { tag: "p", line: [`<b>&"'`, { text: "<i>", href: `https://x.test/?a=1&b="2"` }] },
    ]);
    expect(html).toBe(
      '<p>&lt;b&gt;&amp;&quot;&#39;<a href="https://x.test/?a=1&amp;b=&quot;2&quot;">&lt;i&gt;</a></p>',
    );
  });
});

describe("sending alerts", () => {
  beforeEach(() => watch());

  it("sends due alerts with a transaction id from each, and confirms them", async () => {
    const alerts = Array.from({ length: ALERTS_PER_RUN + 1 }, testAlert);
    await queueDueAlerts(...alerts);
    const room = mockFetch({ [MATRIX_SEND]: matrixSent });
    expect(await runAlerts(MATRIX_ENV, QUIET_RUN)).toBe(ALERTS_PER_RUN);
    const sent = await sentEvents(room);
    expect(sent.map((s) => s.url.split("/").pop())).toEqual(
      alerts.slice(0, ALERTS_PER_RUN).map((a) => `join-${a.key}`),
    );
    expect(sent[0]?.auth).toBe(`Bearer ${MATRIX.MATRIX_TOKEN}`);
    expect((await alertOps()).map((o) => [o.status, o.result_ref, o.payload])).toEqual(
      alerts.map((a, i) => (i < ALERTS_PER_RUN ? ["confirmed", "$event", a] : ["queued", null, a])),
    );
  });

  it("confirms a send the room accepted without saying its event id", async () => {
    await queueDueAlerts(testAlert());
    mockFetch({ [MATRIX_SEND]: () => new Response("") });
    expect(await runAlerts(MATRIX_ENV, QUIET_RUN)).toBe(1);
    expect(await alertOps()).toMatchObject([{ status: "confirmed", result_ref: null }]);
  });

  it("waits as long as the room asks after a 429, and sends nothing more that run", async () => {
    const wait = 2 * MINUTE_MS;
    await queueDueAlerts(testAlert(), testAlert());
    const room = mockFetch({
      [MATRIX_SEND]: () => Response.json({ retry_after_ms: wait }, { status: 429 }),
    });
    const before = Date.now();
    await runAlerts(MATRIX_ENV, QUIET_RUN);
    expect(room).toHaveBeenCalledTimes(1);
    const [first, second] = await alertOps();
    expect(first).toMatchObject({ status: "queued", attempts: 1, last_error: "HTTP 429" });
    const nextAt = Date.parse(first?.next_at ?? "");
    expect(nextAt).toBeGreaterThanOrEqual(before + wait);
    expect(nextAt).toBeLessThan(before + HOUR_MS);
    expect(second).toMatchObject({ status: "queued", attempts: 0 });
  });

  it("waits longer after each server error, then gives up", async () => {
    await queueDueAlerts(testAlert());
    mockFetch({ [MATRIX_SEND]: status(502) });
    for (const [i, hours] of [...ALERT_BACKOFF_HOURS, undefined].entries()) {
      await makeOpsDue(iso(0));
      await runAlerts(MATRIX_ENV, QUIET_RUN);
      const [op] = await alertOps();
      expect(op?.attempts).toBe(i + 1);
      if (hours === undefined) expect(op?.status).toBe("failed");
      else expect(op?.status).toBe("queued");
    }
  });

  it.each(SECURITY_ARGS)(
    "never gives up on %s, retrying at the longest wait",
    async (template, args) => {
      expect(KEPT_UNTIL_SENT).toContain(template);
      await queueDueAlerts(alert(template, args));
      mockFetch({ [MATRIX_SEND]: status(502) });
      const longest = Math.max(...ALERT_BACKOFF_HOURS) * HOUR_MS;
      for (let i = 0; i <= ALERT_BACKOFF_HOURS.length + 1; i++) {
        await makeOpsDue(iso(0));
        await runAlerts(MATRIX_ENV, QUIET_RUN);
      }
      const [op] = await alertOps();
      expect(op?.status).toBe("queued");
      expect(Date.parse(op?.next_at ?? "") - Date.now()).toBeGreaterThan(longest - HOUR_MS);
    },
  );

  it("stops at a refused token, keeps the rest queued, and tries once at the digest hour", async () => {
    await queueDueAlerts(testAlert(), testAlert());
    const refused = mockFetch({ [MATRIX_SEND]: status(401) });
    expect(await runAlerts(MATRIX_ENV, QUIET_RUN)).toBe(0);
    expect(refused).toHaveBeenCalledTimes(1);
    expect(await brokenSince()).not.toBeNull();
    expect((await alertOps()).map((o) => [o.status, o.attempts])).toEqual([
      ["queued", 0],
      ["queued", 0],
    ]);
    vi.restoreAllMocks();
    // Broken: the next ordinary run sends nothing.
    await makeOpsDue(iso(0));
    const quiet = mockFetch({});
    expect(await runAlerts(MATRIX_ENV, QUIET_RUN)).toBe(0);
    expect(quiet).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    // The digest hour tries one, and a success clears the banner.
    const room = mockFetch({ [MATRIX_SEND]: matrixSent });
    expect(await runAlerts(MATRIX_ENV, DIGEST_RUN)).toBe(1);
    expect(room).toHaveBeenCalledTimes(1);
    expect(await brokenSince()).toBeNull();
  });

  it("keeps alerts queued, queues no digest and calls nothing while Matrix isn't set up", async () => {
    await queueDueAlerts(testAlert());
    const github = mockFetch({});
    for (const run of [QUIET_RUN, DIGEST_RUN]) expect(await runAlerts(env, run)).toBe(0);
    expect(github).not.toHaveBeenCalled();
    expect((await alertOps()).map((o) => [o.status, o.payload.template])).toEqual([
      ["queued", "test"],
    ]);
  });
});

describe("the daily digest", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is queued and sent only at DIGEST_HOUR, from one read", async () => {
    const room = mockFetch({ [MATRIX_SEND]: matrixSent });
    await runAlerts(MATRIX_ENV, QUIET_RUN);
    expect(await alertOps()).toEqual([]);
    const { db, counts } = countingD1(env.DB);
    expect(await runAlerts({ ...MATRIX_ENV, DB: db }, DIGEST_RUN)).toBe(1);
    // The read; the digest and the claim; the result.
    expect(counts.roundTrips).toBe(3);
    const event = await onlySent(room);
    expect(event.msgtype).toBe("m.notice");
    expect(event.body).toContain(`${copy.alerts.digest.gate} ${copy.alerts.digest.nothingNew}`);
    // Lines with nothing to count are left out.
    const { agreements, ops, honeypot } = copy.alerts.digest;
    for (const line of [agreements, ops, honeypot]) {
      expect(event.body).not.toContain(copyLead(line));
    }
  });

  it("counts yesterday's items per repo and kind, and counts bot traps", async () => {
    await watch();
    const yesterday = utcDay(shiftIso(DIGEST_RUN, -DAY_MS));
    await env.DB.batch([
      addDaily(yesterday, "pr", 3),
      env.DB.prepare("INSERT INTO honeypot_daily (day, hits) VALUES (?, 2)").bind(yesterday),
    ]);
    const room = mockFetch({ [MATRIX_SEND]: matrixSent });
    await runAlerts(MATRIX_ENV, DIGEST_RUN);
    const event = await onlySent(room);
    const title = fillText(copy.alerts.digest.title, { date: utcDate(yesterday) });
    const counts = `${copy.kinds.pr}: ${copy.gate.outcomes.observed} 3`;
    expect(event.body).toContain(title);
    expect(event.body).toContain(`${REPO.full_name} (${repoUrl(REPO.full_name)})\n\n- ${counts}`);
    expect(
      String(event.formatted_body).startsWith(`<p><strong>${escaped(title)}</strong></p>`),
    ).toBe(true);
    expect(event.formatted_body).toContain(
      `<p><a href="${repoUrl(REPO.full_name)}">${REPO.full_name}</a></p><ul><li>${counts}</li></ul>`,
    );
    expect(event.body).toContain(fillText(copy.alerts.digest.honeypot, { hits: 2 }));
    expect(event.body).not.toContain(OTHER_REPO.full_name);
  });
});

describe("a digest queued before 3.26", () => {
  it("still sends with its old project list flag, which is ignored", async () => {
    const old = {
      key: crypto.randomUUID(),
      template: "digest",
      args: {
        day: "2026-12-09",
        gate: [],
        resign_required: 0,
        grace: 0,
        lapsed: 0,
        failed: 0,
        queued: 0,
        honeypot: 0,
        projects_changed: true,
      },
    } as Alert;
    await queueDueAlerts(old);
    const room = mockFetch({ [MATRIX_SEND]: matrixSent });
    expect(await runAlerts(MATRIX_ENV, QUIET_RUN)).toBe(1);
    expect((await onlySent(room)).body).toContain(copy.alerts.digest.nothingNew);
  });
});

describe("/admin/gate and alerts", () => {
  const testNotice = `${PATHS.gate}/test-alert`;

  beforeEach(() => watch());

  it("says when Matrix isn't set up, and refuses a test notice", async () => {
    asOwner();
    const cookie = await signIn(ADMIN_ID);
    expect(await getText(PATHS.gate, cookie)).toContain(escaped(copy.alerts.unset));
    expect((await post(testNotice, [], cookie)).status).toBe(409);
  });

  it("sends a test notice at once, audited, and a success clears the banner", async () => {
    await setSetting(SETTINGS.matrixBrokenSince, iso(0)).run();
    asOwner({ [MATRIX_SEND]: matrixSent as Route });
    const cookie = await signIn(ADMIN_ID);
    const page = await getText(PATHS.gate, cookie, MATRIX);
    expect(page).toContain(escaped(copyLead(copy.alerts.broken)));
    const res = await post(testNotice, [], cookie, ORIGIN, MATRIX);
    expect(res.status).toBe(303);
    expect((await alertOps()).map((o) => [o.status, o.payload.template])).toEqual([
      ["confirmed", "test"],
    ]);
    expect((await auditRows()).map((r) => r.action)).toContain("matrix.test");
    expect(await brokenSince()).toBeNull();
  });
});
