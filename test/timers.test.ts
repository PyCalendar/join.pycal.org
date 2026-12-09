import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { copy } from "../src/copy";
import { runTimers, TIMERS_PER_RUN } from "../src/cron/timers";
import worker from "../src/index";
import { countActive, dueDocs, hasAgreed, readStanding } from "../src/lib/agreement";
import { LIFETIME_SECONDS } from "../src/lib/session";
import { DAY_MS, HOUR_MS, utcDateTime } from "../src/lib/time";
import {
  addMembership,
  addSubject,
  agreeForm,
  auditRows,
  count,
  countingD1,
  escaped,
  expectD1Budget,
  filled,
  get,
  graceMs,
  insertDocVersion,
  iso,
  LONG_AGO,
  membership,
  mockFetch,
  PERSON_ID,
  post,
  publishAll,
  publishVersion,
  signatureRows,
  signIn,
  signVersions,
} from "./helpers";

/** The clock the tests that pass one in use. */
const T0 = Date.parse("2027-01-01T00:00:00.000Z");
/** The window to agree again that `resign_days` gives by default. */
const WINDOW_MS = 30 * DAY_MS;

/** `people` people (subjects 1 to `people`) who agreed to versions `ids`, active since long ago. */
async function agreedPeople(ids: number[], people = 1) {
  const statements = [];
  for (let n = 1; n <= people; n++) {
    statements.push(
      addSubject(PERSON_ID + n - 1, n),
      addMembership(n, "active"),
      ...signatureRows(ids, n, LONG_AGO),
    );
  }
  await env.DB.batch(statements);
}

/** Version 1 of everything agreed by `people`, then a material coc version 2 due at `deadline`. */
async function materialChange(deadline: number, people = 1) {
  const ids = await publishAll();
  await agreedPeople(ids, people);
  const v2 = await insertDocVersion("coc", 2, { material: true, deadline: iso(deadline) });
  return { ids, v2 };
}

function setState(subjectId: number, state: string, reason: string | null = null) {
  return env.DB.prepare(
    "UPDATE memberships SET state = ?, removed_reason = ? WHERE subject_id = ?",
  ).bind(state, reason, subjectId);
}

/** A controller like the one Cloudflare passes a cron run. The jobs read their own clock. */
const CONTROLLER: ScheduledController = { scheduledTime: 0, cron: "", noRetry() {} };

/** Sessions keyed by id, each expiring at the given time. */
function sessionsExpiring(expiries: Record<string, number>) {
  return env.DB.batch(
    Object.entries(expiries).map(([sid, expires]) =>
      env.DB.prepare(
        "INSERT INTO sessions (sid_hash, github_id, created_at, expires_at) VALUES (?, 1, ?, ?)",
      ).bind(sid, iso(expires - LIFETIME_SECONDS * 1000), iso(expires)),
    ),
  );
}

async function sessionIds() {
  const { results } = await env.DB.prepare("SELECT sid_hash FROM sessions ORDER BY sid_hash").all<{
    sid_hash: string;
  }>();
  return results.map((r) => r.sid_hash);
}

/** Each audit row as [action, data, actor, subject]. */
async function auditTuples() {
  const rows = await auditRows();
  return rows.map((r) => [r.action, JSON.parse(r.data), r.actor, r.subject]);
}

/** The audit log as [action, previous], for the steps of agreeing again. */
async function steps() {
  return (await auditTuples()).map(([action, data]) => [action, data.previous]);
}

describe("the re-sign window", () => {
  const deadline = T0 + WINDOW_MS;
  const at = (ms: number) => readStanding(env.DB, PERSON_ID, iso(ms));

  it("keeps people agreed through the window and grace, then not", async () => {
    await materialChange(deadline);
    const lapse = deadline + (await graceMs());
    const window = await at(T0 + HOUR_MS);
    expect(window.timing).toMatchObject({ derived: "resign_required", deadline: iso(deadline) });
    expect(hasAgreed(window)).toBe(true);
    const grace = await at(deadline + HOUR_MS);
    expect(grace.timing).toMatchObject({ derived: "grace", lapse_at: iso(lapse) });
    expect(hasAgreed(grace)).toBe(true);
    const lapsed = await at(lapse + HOUR_MS);
    expect(lapsed.timing?.derived).toBe("lapsed");
    expect(hasAgreed(lapsed)).toBe(false);
  });

  it("changes nothing for a minor version", async () => {
    const ids = await publishAll();
    await agreedPeople(ids);
    await insertDocVersion("coc", 2, { material: false });
    expect((await at(T0 + 3 * WINDOW_MS)).timing?.derived).toBe("active");
    expect(await runTimers(env.DB, iso(T0 + 3 * WINDOW_MS))).toBe(0);
    expect(await count("audit_log")).toBe(0);
  });

  it("takes the oldest unsigned version's deadline, and the newest version settles both", async () => {
    await materialChange(deadline);
    // Published with a shorter window, so its deadline comes before version 2's.
    const v3 = await insertDocVersion("coc", 3, {
      material: true,
      deadline: iso(T0 + 10 * DAY_MS),
    });
    const s = await at(T0 + HOUR_MS);
    expect(s.timing).toMatchObject({ derived: "resign_required", deadline: iso(deadline) });
    expect(s.timing && dueDocs(s.timing)).toEqual([{ doc: "coc", version: 3 }]);
    await signVersions([v3], 1, iso(T0));
    expect((await at(T0 + HOUR_MS)).timing?.derived).toBe("active");
  });

  it("takes the earliest deadline across documents and lists each in order", async () => {
    const ids = await publishAll();
    await agreedPeople(ids);
    const early = iso(deadline - DAY_MS);
    await insertDocVersion("ai-policy", 2, { material: true, deadline: early });
    await insertDocVersion("coc", 2, { material: true, deadline: iso(deadline) });
    const s = await at(T0 + HOUR_MS);
    expect(s.timing).toMatchObject({ derived: "resign_required", deadline: early });
    expect(s.timing && dueDocs(s.timing)).toEqual([
      { doc: "coc", version: 2 },
      { doc: "ai-policy", version: 2 },
    ]);
  });

  it("reads grace live but keeps each deadline as published", async () => {
    await materialChange(deadline);
    await env.DB.batch([
      env.DB.prepare("UPDATE settings SET value = '10' WHERE key = 'grace_days'"),
      env.DB.prepare("UPDATE settings SET value = '90' WHERE key = 'resign_days'"),
    ]);
    expect((await at(T0 + HOUR_MS)).timing).toMatchObject({
      deadline: iso(deadline),
      lapse_at: iso(deadline + 10 * DAY_MS),
    });
  });

  it("compares deadlines stored without milliseconds by time, not text", async () => {
    const ids = await publishAll();
    await agreedPeople(ids);
    await insertDocVersion("coc", 2, { material: true, deadline: "2027-01-31T00:00:00Z" });
    expect((await at(Date.parse("2027-01-31T00:00:00Z") + 500)).timing?.derived).toBe("grace");
  });

  it("keeps the newest version of each document a person signed", async () => {
    const ids = await publishAll();
    await agreedPeople(ids);
    const v2 = await publishVersion("coc", 2);
    await signVersions([v2], 1, iso(T0));
    const s = await at(T0 + HOUR_MS);
    expect(s.signed.map((v) => [v.doc_id, v.version])).toEqual([
      ["coc", 2],
      ["ai-policy", 1],
      ["contributor-terms", 1],
    ]);
    expect(s.unsigned).toEqual([]);
  });

  it("counts the people a material version would move", async () => {
    const ids = await publishAll();
    await agreedPeople(ids, 3);
    await setState(3, "left").run();
    expect(await countActive(env.DB, iso(T0))).toBe(2);
    await insertDocVersion("coc", 2, { material: true, deadline: iso(deadline) });
    expect(await countActive(env.DB, iso(T0))).toBe(0);
  });
});

describe("the timers job", () => {
  const deadline = T0 + WINDOW_MS;

  it("stores each transition once, with its audit row", async () => {
    await materialChange(deadline);
    const lapse = deadline + (await graceMs());
    const who = ["system:timers", "p1"];

    expect(await runTimers(env.DB, iso(T0 + HOUR_MS))).toBe(1);
    expect(await runTimers(env.DB, iso(T0 + 2 * HOUR_MS))).toBe(0);
    expect(await membership()).toMatchObject({
      state: "resign_required",
      deadline_at: iso(deadline),
    });

    expect(await runTimers(env.DB, iso(deadline + HOUR_MS))).toBe(1);
    expect(await membership()).toMatchObject({ state: "grace", deadline_at: iso(lapse) });

    expect(await runTimers(env.DB, iso(lapse + HOUR_MS))).toBe(1);
    expect(await membership()).toMatchObject({
      state: "removed",
      deadline_at: null,
      removed_reason: "lapsed",
      state_since: iso(lapse + HOUR_MS),
    });
    expect(await runTimers(env.DB, iso(lapse + 2 * HOUR_MS))).toBe(0);

    expect(await auditTuples()).toEqual([
      [
        "member.resign_required",
        { deadline: iso(deadline), docs: [{ doc: "coc", version: 2 }], previous: "active" },
        ...who,
      ],
      ["member.grace", { lapse_at: iso(lapse), previous: "resign_required" }, ...who],
      ["member.removed", { previous: "grace", reason: "lapsed" }, ...who],
    ]);
  });

  it("writes only the last transition after missed runs", async () => {
    await materialChange(deadline);
    expect(await runTimers(env.DB, iso(deadline + (await graceMs()) + HOUR_MS))).toBe(1);
    expect(await auditTuples()).toEqual([
      ["member.removed", { previous: "active", reason: "lapsed" }, "system:timers", "p1"],
    ]);
  });

  it("leaves people who left or were removed as they are", async () => {
    await materialChange(deadline, 3);
    await env.DB.batch([setState(2, "left"), setState(3, "removed", "conduct")]);
    expect(await runTimers(env.DB, iso(deadline + (await graceMs()) + HOUR_MS))).toBe(1);
    expect(await membership(2)).toMatchObject({ state: "left", removed_reason: null });
    expect(await membership(3)).toMatchObject({ state: "removed", removed_reason: "conduct" });
  });

  it("never moves anyone back, even on a run with an older clock", async () => {
    await materialChange(deadline);
    expect(await runTimers(env.DB, iso(deadline + HOUR_MS))).toBe(1);
    expect(await runTimers(env.DB, iso(T0 + HOUR_MS))).toBe(0);
    expect((await membership())?.state).toBe("grace");
  });

  it("pages through more transitions than one run stores", async () => {
    await materialChange(deadline, TIMERS_PER_RUN + 5);
    const now = iso(T0 + HOUR_MS);
    expect(await runTimers(env.DB, now)).toBe(TIMERS_PER_RUN);
    expect(await runTimers(env.DB, now)).toBe(5);
    expect(await runTimers(env.DB, now)).toBe(0);
  });

  it("stores a transition once when another run lands between its read and its write", async () => {
    await materialChange(deadline);
    const now = iso(T0 + HOUR_MS);
    let inner: number | undefined;
    // After this run's first read, a whole second run stores the same transition.
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            const results = await target.batch(statements);
            inner ??= await runTimers(env.DB, now);
            return results;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await runTimers(db, now)).toBe(0);
    expect(inner).toBe(1);
    expect(await count("audit_log")).toBe(1);
    expect((await membership())?.state).toBe("resign_required");
  });

  it("runs from the worker within budget, calls nothing outside, and purges expired sessions", async () => {
    await materialChange(Date.now() + WINDOW_MS, TIMERS_PER_RUN + 5);
    await sessionsExpiring({ old: Date.now() - HOUR_MS, live: Date.now() + HOUR_MS });
    const github = mockFetch({});
    const { db, counts } = countingD1(env.DB);
    await worker.scheduled(CONTROLLER, { ...env, DB: db });
    expectD1Budget(counts);
    expect(github).not.toHaveBeenCalled();
    expect(await count("audit_log")).toBe(TIMERS_PER_RUN);
    expect(await sessionIds()).toEqual(["live"]);
  });

  it("still purges sessions when the timers job fails, and fails the run", async () => {
    await materialChange(Date.now() + WINDOW_MS);
    await sessionsExpiring({ old: Date.now() - HOUR_MS, live: Date.now() + HOUR_MS });
    // The timers job reads and writes in batches; the purge is a single statement.
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") return () => Promise.reject(new Error("D1 is down"));
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(worker.scheduled(CONTROLLER, { ...env, DB: db })).rejects.toThrow(AggregateError);
    expect(await sessionIds()).toEqual(["live"]);
  });
});

describe("agreeing again", () => {
  /** A material coc version 2 due `offset` from now, and a signed-in person who agreed to v1. */
  async function changedRules(offset: number) {
    const deadline = Date.now() + offset;
    const { ids, v2 } = await materialChange(deadline);
    return { deadline, form: agreeForm([v2, ...ids.slice(1)]), cookie: await signIn(PERSON_ID) };
  }

  it("shows the deadline and the new version, then renews", async () => {
    const { deadline, form, cookie } = await changedRules(WINDOW_MS);
    const status = await (await get("/status", cookie)).text();
    expect(status).toContain(
      escaped(filled(copy.status.resign, { date: utcDateTime(iso(deadline)) })),
    );
    expect(status).toContain('href="/agreements/coc/v/2"');
    expect((await get("/join", cookie)).status).toBe(200);
    expect((await post("/join", form, cookie)).status).toBe(303);
    const m = await membership();
    expect(m).toMatchObject({ state: "active", deadline_at: null, removed_reason: null });
    expect(m?.state_since).not.toBe(LONG_AGO);
    expect(await steps()).toEqual([
      ["member.resign_required", "active"],
      ["agreement.signed", undefined],
      ["member.renewed", "resign_required"],
    ]);
  });

  it("doesn't record the window twice once the job has stored it", async () => {
    const { form, cookie } = await changedRules(WINDOW_MS);
    expect(await runTimers(env.DB, new Date().toISOString())).toBe(1);
    expect((await post("/join", form, cookie)).status).toBe(303);
    expect(await steps()).toEqual([
      ["member.resign_required", "active"],
      ["agreement.signed", undefined],
      ["member.renewed", "resign_required"],
    ]);
  });

  it("shows when grace ends, then renews from grace", async () => {
    const { deadline, form, cookie } = await changedRules(-DAY_MS);
    const lapse = iso(deadline + (await graceMs()));
    const status = await (await get("/status", cookie)).text();
    expect(status).toContain(escaped(filled(copy.status.grace, { date: utcDateTime(lapse) })));
    expect((await get("/join", cookie)).status).toBe(200);
    expect((await post("/join", form, cookie)).status).toBe(303);
    expect((await membership())?.state).toBe("active");
    expect(await steps()).toEqual([
      ["member.grace", "active"],
      ["agreement.signed", undefined],
      ["member.renewed", "grace"],
    ]);
  });

  it("records a lapse the job hasn't stored before the return", async () => {
    const { form, cookie } = await changedRules(-(await graceMs()) - HOUR_MS);
    const status = await (await get("/status", cookie)).text();
    expect(status).toContain(escaped(copy.status.lapsed));
    expect((await post("/join", form, cookie)).status).toBe(303);
    expect(
      (await auditTuples()).map(([action, data, actor]) => [action, data.previous, actor]),
    ).toEqual([
      ["member.removed", "active", "system:timers"],
      ["agreement.signed", undefined, "pid:p1"],
      ["member.joined", "removed", "pid:p1"],
    ]);
  });
});
