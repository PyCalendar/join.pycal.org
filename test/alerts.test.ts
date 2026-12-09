import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { itemUrl, PATHS } from "../src/config";
import { copy, fillText } from "../src/copy";
import { ALERTS_PER_RUN, DIGEST_HOUR, runAlerts } from "../src/cron/alerts";
import {
  ALERT_BACKOFF_HOURS,
  type Alert,
  alert,
  alertEvent,
  BROKEN_KEY,
  isAllowed,
} from "../src/lib/matrix";
import { DAY_MS, HOUR_MS, MINUTE_MS, utcDay } from "../src/lib/time";
import { AUTHOR, asOwner, OTHER_REPO, REPO, watch } from "./gate-fixtures";
import {
  ADMIN_ID,
  auditRows,
  calledRequests,
  countingD1,
  cronRunAt,
  escaped,
  type FetchSpy,
  fetchCounted,
  insertDocVersion,
  iso,
  MATRIX,
  MATRIX_ENV,
  MATRIX_SEND,
  makeOpsDue,
  matrixSent,
  mockFetch,
  ORIGIN,
  outbox,
  queueDueAlerts,
  type Route,
  settingValue,
  signIn,
} from "./helpers";

const QUIET = cronRunAt((DIGEST_HOUR + 1) % 24);
const DIGEST = cronRunAt(DIGEST_HOUR);

const alertOps = () => outbox("matrix_send");

const brokenSince = () => settingValue(BROKEN_KEY);

const testAlert = () => alert("test", {});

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
    ["close_failed", { repo: REPO.full_name, kind: "pr", number: 7, attempts: 6 }],
    ["override", { repo: REPO.full_name, kind: "issue", number: 7 }],
    ["installation_lost", { action: "suspend", count: 2, repos: [REPO.full_name] }],
    ["installation_unknown", { repos: ["someone/elsewhere"] }],
    ["test", {}],
  ];
  it.each(ok)("lets %s carry its arguments", (template, args) => {
    expect(isAllowed(template, args)).toBe(true);
  });

  const refused: [string, Alert["template"], Record<string, unknown>][] = [
    ["a login", "override", { repo: AUTHOR.login, kind: "issue", number: 7 }],
    ["a GitHub id where a name goes", "override", { repo: AUTHOR.id, kind: "issue", number: 7 }],
    ["free text", "installation_lost", { action: "suspend", count: 1, repos: ["hi there"] }],
    [
      "a repo outside the projects",
      "override",
      { repo: "someone/elsewhere", kind: "issue", number: 7 },
    ],
    ["an extra field", "override", { repo: REPO.full_name, kind: "issue", number: 7, login: "x" }],
    ["a missing field", "close_failed", { repo: REPO.full_name, kind: "pr", number: 7 }],
    ["an unknown action", "installation_added", { action: "hacked", count: 1, repos: [] }],
  ];
  it.each(refused)("refuses %s", (_, template, args) => {
    expect(isAllowed(template, args)).toBe(false);
    expect(() => alert(template, args)).toThrow();
  });
});

describe("how alerts read", () => {
  it("pings the room for a close that failed for good, naming the item and nobody", () => {
    const a = alert("close_failed", { repo: REPO.full_name, kind: "pr", number: 7, attempts: 6 });
    const event = alertEvent(a, ORIGIN);
    expect(event).toMatchObject({ msgtype: "m.text", "m.mentions": { room: true } });
    expect(event.body).toMatch(/^@room /);
    expect(event.body).toContain(itemUrl(REPO.full_name, "pr", 7));
    expect(event.body).toContain(`${ORIGIN}${PATHS.gate}`);
  });

  it("sends a quiet notice for an override, with no mentions", () => {
    const event = alertEvent(
      alert("override", { repo: REPO.full_name, kind: "issue", number: 7 }),
      ORIGIN,
    );
    expect(event).toEqual({
      msgtype: "m.notice",
      body: fillText(copy.alerts.override, {
        item: `${REPO.full_name}#7 (${itemUrl(REPO.full_name, "issue", 7)})`,
      }),
    });
  });
});

describe("sending alerts", () => {
  beforeEach(() => watch());

  it("sends due alerts with a transaction id from each, and confirms them", async () => {
    const alerts = Array.from({ length: ALERTS_PER_RUN + 1 }, testAlert);
    await queueDueAlerts(...alerts);
    const room = mockFetch({ [MATRIX_SEND]: matrixSent });
    expect(await runAlerts(MATRIX_ENV, QUIET)).toBe(ALERTS_PER_RUN);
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
    expect(await runAlerts(MATRIX_ENV, QUIET)).toBe(1);
    expect(await alertOps()).toMatchObject([{ status: "confirmed", result_ref: null }]);
  });

  it("waits as long as the room asks after a 429, and sends nothing more that run", async () => {
    const wait = 2 * MINUTE_MS;
    await queueDueAlerts(testAlert(), testAlert());
    const room = mockFetch({
      [MATRIX_SEND]: () => Response.json({ retry_after_ms: wait }, { status: 429 }),
    });
    const before = Date.now();
    await runAlerts(MATRIX_ENV, QUIET);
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
    mockFetch({ [MATRIX_SEND]: () => new Response(null, { status: 502 }) });
    for (const [i, hours] of [...ALERT_BACKOFF_HOURS, undefined].entries()) {
      await makeOpsDue(iso(0));
      await runAlerts(MATRIX_ENV, QUIET);
      const [op] = await alertOps();
      expect(op?.attempts).toBe(i + 1);
      if (hours === undefined) expect(op?.status).toBe("failed");
      else expect(op?.status).toBe("queued");
    }
  });

  it("stops at a refused token, keeps the rest queued, and tries once at the digest hour", async () => {
    await queueDueAlerts(testAlert(), testAlert());
    const refused = mockFetch({ [MATRIX_SEND]: () => new Response(null, { status: 401 }) });
    expect(await runAlerts(MATRIX_ENV, QUIET)).toBe(0);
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
    expect(await runAlerts(MATRIX_ENV, QUIET)).toBe(0);
    expect(quiet).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    // The digest hour tries one, and a success clears the banner.
    const room = mockFetch({ [MATRIX_SEND]: matrixSent });
    expect(await runAlerts(MATRIX_ENV, DIGEST)).toBe(1);
    expect(room).toHaveBeenCalledTimes(1);
    expect(await brokenSince()).toBeNull();
  });

  it("keeps alerts queued, queues no digest and calls nothing while Matrix isn't set up", async () => {
    await queueDueAlerts(testAlert());
    const github = mockFetch({});
    for (const run of [QUIET, DIGEST]) expect(await runAlerts(env, run)).toBe(0);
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
    await runAlerts(MATRIX_ENV, QUIET);
    expect(await alertOps()).toEqual([]);
    const { db, counts } = countingD1(env.DB);
    expect(await runAlerts({ ...MATRIX_ENV, DB: db }, DIGEST)).toBe(1);
    // The read; the digest and the claim; the result.
    expect(counts.roundTrips).toBe(3);
    const event = await onlySent(room);
    expect(event.msgtype).toBe("m.notice");
    expect(event.body).toContain(`${copy.alerts.digest.gate} ${copy.alerts.digest.nothingNew}`);
    // Lines with nothing to count are left out.
    const { agreements, ops, honeypot } = copy.alerts.digest;
    for (const line of [agreements, ops, honeypot, copy.admin.projectsChanged]) {
      expect(event.body).not.toContain(line.split("{")[0]);
    }
  });

  it("counts yesterday's items per repo and kind, says when the project list changed, and counts bot traps", async () => {
    await watch();
    const yesterday = utcDay(Date.parse(DIGEST) - DAY_MS);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO gate_daily (day, repo_id, kind, subject, outcome, n) VALUES (?, ?, 'pr', 'item', 'observed', 3)",
      ).bind(yesterday, REPO.id),
      env.DB.prepare("INSERT INTO honeypot_daily (day, hits) VALUES (?, 2)").bind(yesterday),
    ]);
    await insertDocVersion("contributor-terms", 1, { projectsSha: "stale" });
    const room = mockFetch({ [MATRIX_SEND]: matrixSent });
    await runAlerts(MATRIX_ENV, DIGEST);
    const event = await onlySent(room);
    expect(event.body).toContain(
      `${REPO.full_name}, ${copy.kinds.pr}: ${copy.gate.outcomes.observed} 3`,
    );
    expect(event.body).toContain(copy.admin.projectsChanged);
    expect(event.body).toContain(fillText(copy.alerts.digest.honeypot, { hits: 2 }));
    expect(event.body).not.toContain(OTHER_REPO.full_name);
  });
});

describe("/admin/gate and alerts", () => {
  /** An admin request to the Worker with `bindings`. */
  async function asAdmin(path: string, bindings: object, method = "GET") {
    const cookie = await signIn(ADMIN_ID);
    const { res } = await fetchCounted(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: { cookie, origin: ORIGIN },
        redirect: "manual",
      }),
      bindings,
    );
    return res;
  }

  beforeEach(() => watch());

  it("says when Matrix isn't set up, and refuses a test notice", async () => {
    asOwner();
    expect(await (await asAdmin(PATHS.gate, {})).text()).toContain(escaped(copy.alerts.unset));
    expect((await asAdmin(`${PATHS.gate}/test-alert`, {}, "POST")).status).toBe(409);
  });

  it("sends a test notice at once, audited, and a success clears the banner", async () => {
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?)")
      .bind(BROKEN_KEY, iso(0))
      .run();
    asOwner({ [MATRIX_SEND]: matrixSent as Route });
    const page = await (await asAdmin(PATHS.gate, MATRIX)).text();
    expect(page).toContain(escaped(copy.alerts.broken.split("{date}")[0] ?? ""));
    const res = await asAdmin(`${PATHS.gate}/test-alert`, MATRIX, "POST");
    expect(res.status).toBe(303);
    expect((await alertOps()).map((o) => [o.status, o.payload.template])).toEqual([
      ["confirmed", "test"],
    ]);
    expect((await auditRows()).map((r) => r.action)).toContain("matrix.test");
    expect(await brokenSince()).toBeNull();
  });
});
