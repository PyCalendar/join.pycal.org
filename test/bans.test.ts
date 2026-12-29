// Plan 3.31: suspensions and bans under the Code of Conduct.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PATHS } from "../src/config";
import { copy } from "../src/copy";
import { macWith, pepperId, purgeBansStatement } from "../src/lib/bans";
import { alert } from "../src/lib/matrix";
import { DAY_MS } from "../src/lib/time";
import { CONFIRM_ERASE } from "../src/routes/self-service";
import { AUTHOR, deliver, newItem, watch } from "./gate-fixtures";
import {
  ADMIN_ID,
  activeOwner,
  agree,
  agreeForm,
  auditEntries,
  escaped,
  getText,
  iso,
  membership,
  mockFetch,
  ownerAnswers,
  PERSON_ID,
  pidOf,
  post,
  signIn,
} from "./helpers";

afterEach(() => vi.restoreAllMocks());

const SECOND_ADMIN = 7002;
const PEPPER = env.BAN_PEPPER;

/** Both test admins are org owners on GitHub. */
function owners() {
  return mockFetch({ ...ownerAnswers(activeOwner), ...ownerAnswers(activeOwner, SECOND_ADMIN) });
}

/** The person and both admins agree, and each admin gets a session. */
async function setUp() {
  const { ids } = await agree(PERSON_ID);
  owners();
  const first = await signIn(ADMIN_ID);
  const second = await signIn(SECOND_ADMIN);
  for (const cookie of [first, second]) {
    expect((await post(PATHS.join, agreeForm(ids), cookie)).status).toBe(303);
  }
  return { ids, first, second };
}

const PROPOSAL: [string, string][] = [
  ["clause", "coc.restricted.1-harassment"],
  ["level", "3"],
  ["days", "30"],
  ["conduct_date", "2026-12-10"],
  ["case_ref", "CASE-2026-001"],
];

function propose(cookie: string, form: [string, string][] = PROPOSAL, id = PERSON_ID) {
  return post(`${PATHS.bans}/propose`, [["id", String(id)], ["attest", "yes"], ...form], cookie);
}

async function rows() {
  const { results } = await env.DB.prepare("SELECT * FROM bans").all();
  return results as Record<string, unknown>[];
}

async function mac(id = PERSON_ID) {
  return macWith(PEPPER, id);
}

function confirm(cookie: string, id = PERSON_ID, theMac?: string) {
  return mac(id).then((m) =>
    post(
      `${PATHS.bans}/confirm`,
      [
        ["id", String(id)],
        ["mac", theMac ?? m],
        ["attest", "yes"],
      ],
      cookie,
    ),
  );
}

/** A ban in force on `id`, written straight to the table. */
async function banned(id: number, level: 3 | 4 = 4) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO bans (id_mac, basis, clause, ladder_level, case_ref, conduct_date, created_at,
       expires_at, created_by_pid, confirmed_by_pid, confirmed_at, appeal_until, pepper_id)
     VALUES (?, 'coc', 'coc.restricted.1-harassment', ?, 'CASE-2026-002', '2026-12-10', ?, ?, 'a', 'b', ?, ?, ?)`,
  )
    .bind(
      await mac(id),
      level,
      now,
      level === 3 ? iso(Date.now() + 30 * DAY_MS) : null,
      now,
      iso(Date.now() + 30 * DAY_MS),
      await pepperId(PEPPER),
    )
    .run();
}

describe("proposing and confirming", () => {
  it("records a proposal under a fingerprint, then a second admin's confirmation ends the agreement", async () => {
    const { first, second } = await setUp();
    expect((await propose(first)).status).toBe(303);
    const [row] = await rows();
    expect(row).toMatchObject({
      id_mac: await mac(),
      confirmed_at: null,
      pepper_id: await pepperId(PEPPER),
    });
    expect(JSON.stringify(row)).not.toContain(String(PERSON_ID));
    // Nothing changes until it's confirmed.
    expect(await membership()).toMatchObject({ state: "active" });
    expect((await auditEntries()).at(-1)).toMatchObject({
      action: "ban.proposed",
      subject: await pidOf(PERSON_ID),
    });
    expect(JSON.stringify((await auditEntries()).at(-1))).not.toContain(String(PERSON_ID));

    expect((await confirm(second)).status).toBe(303);
    expect((await rows())[0]).toMatchObject({ confirmed_by_pid: await pidOf(SECOND_ADMIN) });
    expect(await membership()).toMatchObject({ state: "removed", removed_reason: "conduct" });
    const actions = (await auditEntries()).map((e) => e.action);
    expect(actions.slice(-2)).toEqual(["ban.confirmed", "member.removed"]);
  });

  it("won't let the proposer confirm, or anyone act on their own account", async () => {
    const { first } = await setUp();
    await propose(first);
    expect((await confirm(first)).status).toBe(400);
    expect((await propose(first, PROPOSAL, ADMIN_ID)).status).toBe(403);
    expect((await rows())[0]).toMatchObject({ confirmed_at: null });
  });

  it("refuses a different account at confirmation", async () => {
    const { first, second } = await setUp();
    await propose(first);
    const other = await mac(PERSON_ID + 1);
    expect((await confirm(second, PERSON_ID + 1, await mac())).status).toBe(400);
    expect(other).not.toBe(await mac());
  });

  it.each([
    [
      "conduct before the rule started",
      [
        ["conduct_date", "2026-11-30"],
        ["clause", "coc.other.5-ai-policy"],
      ],
    ],
    ["a case reference that isn't one", [["case_ref", "about someone"]]],
    ["a suspension with no days", [["days", ""]]],
    ["a rule that isn't listed", [["clause", "coc.made-up"]]],
  ])("refuses %s", async (_, change) => {
    const { first } = await setUp();
    const form = PROPOSAL.map(([k, v]) => [
      k,
      (change as [string, string][]).find(([c]) => c === k)?.[1] ?? v,
    ]) as [string, string][];
    expect((await propose(first, form)).status).toBe(400);
    expect(await rows()).toEqual([]);
  });

  it("refuses without the box ticked", async () => {
    const { first } = await setUp();
    const res = await post(
      `${PATHS.bans}/propose`,
      [["id", String(PERSON_ID)], ...PROPOSAL],
      first,
    );
    expect(res.status).toBe(400);
  });

  it("purges a proposal nobody confirmed in time", async () => {
    const { first } = await setUp();
    await propose(first);
    await purgeBansStatement(env.DB, iso(Date.now() + 8 * DAY_MS)).run();
    expect(await rows()).toEqual([]);
  });

  it("lifts a ban on appeal by deleting it, without restoring the agreement", async () => {
    const { first, second } = await setUp();
    await propose(first);
    await confirm(second);
    const m = await mac();
    const appeal = (form: [string, string][]) =>
      post(`${PATHS.bans}/appeal`, [["mac", m], ...form], first);
    // No appeal yet, so there's nothing to decide.
    expect(
      (
        await appeal([
          ["step", "decided"],
          ["outcome", "lifted"],
        ])
      ).status,
    ).toBe(400);
    expect((await appeal([["step", "received"]])).status).toBe(303);
    // The proposer is involved, so deciding needs the fallback box.
    expect(
      (
        await appeal([
          ["step", "decided"],
          ["outcome", "lifted"],
        ])
      ).status,
    ).toBe(400);
    const res = await appeal([
      ["step", "decided"],
      ["outcome", "lifted"],
      ["fallback", "yes"],
    ]);
    expect(res.status).toBe(303);
    expect(await rows()).toEqual([]);
    expect(await membership()).toMatchObject({ state: "removed", removed_reason: "conduct" });
  });

  it("takes one appeal of a permanent ban per calendar quarter", async () => {
    const { first, second } = await setUp();
    await propose(
      first,
      PROPOSAL.map(([k, v]) => [k, k === "level" ? "4" : k === "days" ? "" : v]),
    );
    await confirm(second);
    const m = await mac();
    const appeal = (form: [string, string][]) =>
      post(`${PATHS.bans}/appeal`, [["mac", m], ...form], first);
    expect((await appeal([["step", "received"]])).status).toBe(303);
    expect(
      (
        await appeal([
          ["step", "decided"],
          ["outcome", "upheld"],
          ["fallback", "yes"],
        ])
      ).status,
    ).toBe(303);
    // Decided, but still this quarter: a second appeal waits for the next one.
    expect((await appeal([["step", "received"]])).status).toBe(400);
    // Move the first appeal back a quarter.
    await env.DB.prepare("UPDATE bans SET appeal_received_at = ?")
      .bind(iso(Date.now() - 100 * DAY_MS))
      .run();
    expect((await appeal([["step", "received"]])).status).toBe(303);
  });
});

describe("what a ban does", () => {
  it("closes a banned author's new item with the ban comment, without asking GitHub about them", async () => {
    await watch({ issue: "enforce" });
    await banned(AUTHOR.id);
    mockFetch({});
    await deliver(...newItem("issue"));
    const op = await env.DB.prepare(
      "SELECT json_extract(payload, '$.comment') AS c FROM github_ops",
    ).first<{ c: string }>();
    expect(op?.c).toBe("banned");
  });

  it("only counts a banned author's item where the kind observes", async () => {
    await watch({ issue: "observe" });
    await banned(AUTHOR.id);
    mockFetch({});
    await deliver(...newItem("issue"));
    expect(await env.DB.prepare("SELECT outcome FROM gate_items").first("outcome")).toBe(
      "observed",
    );
  });

  it("refuses /join, even after the person deletes their data", async () => {
    const { ids, cookie } = await agree(PERSON_ID);
    await banned(PERSON_ID);
    expect((await post(PATHS.join, agreeForm(ids), cookie)).status).toBe(403);
    await post(PATHS.erase, [[CONFIRM_ERASE, "yes"]], cookie);
    expect((await rows()).length).toBe(1);
    const fresh = await signIn(PERSON_ID);
    const res = await post(PATHS.join, agreeForm(ids), fresh);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(escaped(copy.join.banned.split("{email}")[0] ?? ""));
  });

  it("shows the person their ban, and puts it in their file without who decided", async () => {
    const { cookie } = await agree(PERSON_ID);
    await banned(PERSON_ID, 3);
    const page = await getText(PATHS.status, cookie);
    expect(page).toContain(escaped(copy.status.banTitle));
    expect(page).toContain("CASE-2026-002");
    const file = (await (await post(PATHS.exportData, [], cookie)).json()) as Record<
      string,
      unknown
    >;
    const [ban] = file.bans as Record<string, unknown>[];
    expect(ban).toMatchObject({ case_ref: "CASE-2026-002", state: "active", level: 3 });
    expect(ban).not.toHaveProperty("created_by_pid");
    expect(ban).not.toHaveProperty("pepper_id");
  });
});

describe("alerts", () => {
  it("carries no account, case or rule", () => {
    expect(() => alert("ban_proposed", { case_ref: "CASE-2026-001" })).toThrow();
    expect(() => alert("ban_changed", { outcome: "upheld" })).toThrow();
    expect(alert("ban_changed", { outcome: "lifted" }).template).toBe("ban_changed");
  });
});
