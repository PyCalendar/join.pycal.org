// Plan 3.30: deleting an admin's data keeps, for a while, which GitHub account used their code.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLAIMS_BEFORE, PATHS } from "../src/config";
import { copy, fillText } from "../src/copy";
import {
  type AuditEntry,
  auditStatements,
  GENESIS_HEAD,
  readHead,
  verifyRows,
} from "../src/lib/audit";
import { purgeAdminLinks } from "../src/lib/personal-data";
import { KEPT } from "../src/lib/privacy";
import { addUtcYears, utcDateTime } from "../src/lib/time";
import { CONFIRM_ERASE } from "../src/routes/self-service";
import { asOwner } from "./gate-fixtures";
import {
  ADMIN_ID,
  agree,
  agreeForm,
  auditEntries,
  auditRows,
  EMAIL_HTML,
  escaped,
  getText,
  PERSON_ID,
  pidOf,
  post,
  redirectOf,
  rendered,
  signIn,
  tablesHolding,
} from "./helpers";

afterEach(() => vi.restoreAllMocks());

const CONFIRMED: [string, string][] = [[CONFIRM_ERASE, "yes"]];

/** Appends `entries` to the log at `ts`, as the site would. */
async function appendLog(entries: AuditEntry[], ts = new Date().toISOString()) {
  await env.DB.batch(await auditStatements(env.DB, await readHead(env.DB), entries, ts));
}

/** Records an admin action by `pid`, as a mode change on the admin pages writes it. */
function adminAction(pid: string, ts?: string) {
  return appendLog([{ actor: `pid:${pid}`, subject: null, action: "matrix.test", data: {} }], ts);
}

async function links() {
  const { results } = await env.DB.prepare("SELECT * FROM admin_links ORDER BY pid").all();
  return results;
}

describe("deleting your own data", () => {
  it("keeps nothing for someone who never used the admin pages, and tells them nothing about it", async () => {
    const { cookie } = await agree(PERSON_ID);
    // Only admins are affected, so only they hear about kept links (owner, 2026-12-21).
    expect(await getText(PATHS.erase, cookie)).not.toContain("admin pages");
    expect(redirectOf(await post(PATHS.erase, CONFIRMED, cookie))).toEqual([303, PATHS.erased]);
    expect(await tablesHolding(PERSON_ID)).toEqual([]);
    expect((await auditEntries()).at(-1)?.data).toEqual({ by: "self", previous: "active" });
  });

  it("keeps the link for an admin, says so, and leaves the log verifiable", async () => {
    const { cookie } = await agree(PERSON_ID);
    const pid = await pidOf(PERSON_ID);
    const last = "2026-12-20T10:00:00.000Z";
    await adminAction(pid, last);
    const res = await post(PATHS.erase, CONFIRMED, cookie);
    expect(redirectOf(res)).toEqual([303, `${PATHS.erased}?kept=1`]);
    expect(await tablesHolding(PERSON_ID)).toEqual(["admin_links"]);
    expect(await links()).toMatchObject([
      {
        pid,
        github_id: PERSON_ID,
        last_admin_at: last,
        keep_until: addUtcYears(last, KEPT.adminLinkYears),
      },
    ]);
    expect((await auditEntries()).at(-1)).toMatchObject({
      action: "subject.erased",
      subject: pid,
      data: { by: "self", previous: "active", kept: true },
    });
    expect((await verifyRows(await auditRows(), GENESIS_HEAD)).ok).toBe(true);
    const done = await getText(`${PATHS.erased}?kept=1`);
    expect(done).toContain(
      rendered(copy.erase.doneKept, { years: String(KEPT.adminLinkYears), email: EMAIL_HTML }),
    );
  });

  it("keeps nothing when the last admin action is too old", async () => {
    const { cookie } = await agree(PERSON_ID);
    await adminAction(await pidOf(PERSON_ID), "2020-01-01T00:00:00.000Z");
    await post(PATHS.erase, CONFIRMED, cookie);
    expect(await links()).toEqual([]);
  });

  it("doesn't count entries about the admin themselves", async () => {
    const { cookie } = await agree(PERSON_ID);
    const pid = await pidOf(PERSON_ID);
    await appendLog([
      { actor: `pid:${pid}`, subject: pid, action: "subject.exported", data: { by: "admin" } },
    ]);
    await post(PATHS.erase, CONFIRMED, cookie);
    expect(await links()).toEqual([]);
  });

  it("shows the kept code after agreeing again, on the page and in the file", async () => {
    const { ids, cookie } = await agree(PERSON_ID);
    const pid = await pidOf(PERSON_ID);
    await adminAction(pid);
    await post(PATHS.erase, CONFIRMED, cookie);
    const fresh = await signIn(PERSON_ID);
    await post(PATHS.join, agreeForm(ids), fresh);
    const page = await getText(PATHS.data, fresh);
    expect(page).toContain(escaped(copy.data.keptTitle));
    expect(page).toContain(pid);
    expect(page).toContain(escaped(copy.log.matrixTest));
    const file = (await (await post(PATHS.exportData, [], fresh)).json()) as Record<
      string,
      unknown
    >;
    expect(file.kept_admin_codes).toMatchObject([{ pid }]);
  });
});

describe("/admin/people", () => {
  async function adminCookie(ids?: number[]) {
    asOwner();
    const cookie = await signIn(ADMIN_ID);
    if (ids) expect((await post(PATHS.join, agreeForm(ids), cookie)).status).toBe(303);
    return cookie;
  }

  it("keeps an admin's link when another owner deletes their data", async () => {
    const { ids } = await agree(PERSON_ID);
    const pid = await pidOf(PERSON_ID);
    await adminAction(pid);
    const cookie = await adminCookie(ids);
    const res = await post(
      `${PATHS.people}/erase`,
      [["who", String(PERSON_ID)], ...CONFIRMED],
      cookie,
    );
    expect(res.status).toBe(200);
    const [link] = (await links()) as { keep_until: string }[];
    expect(await res.text()).toContain(
      escaped(fillText(copy.people.erasedKept, { date: utcDateTime(String(link?.keep_until)) })),
    );
    expect(await getText(`${PATHS.people}?who=${PERSON_ID}`, cookie)).toContain(
      escaped(fillText(copy.people.kept, { date: utcDateTime(String(link?.keep_until)) })),
    );
  });

  it("lets an admin claim a code deleted before links were kept, once", async () => {
    const { ids } = await agree(PERSON_ID);
    const old = await pidOf(PERSON_ID);
    const cookie = await adminCookie(ids);
    await adminAction(old, "2026-12-01T00:00:00.000Z");
    // A deletion from before 3.30: the subject went and no link was kept.
    await env.DB.batch([
      env.DB.prepare(
        "DELETE FROM signatures WHERE subject_id = (SELECT id FROM subjects WHERE pid = ?)",
      ).bind(old),
      env.DB.prepare(
        "DELETE FROM memberships WHERE subject_id = (SELECT id FROM subjects WHERE pid = ?)",
      ).bind(old),
      env.DB.prepare("DELETE FROM subjects WHERE pid = ?").bind(old),
    ]);
    await appendLog(
      [{ actor: `pid:${old}`, subject: old, action: "subject.erased", data: { by: "self" } }],
      "2026-12-10T00:00:00.000Z",
    );
    const res = await post(`${PATHS.people}/claim`, [["who", old]], cookie);
    expect(res.status).toBe(200);
    expect(await links()).toMatchObject([{ pid: old, github_id: ADMIN_ID }]);
    expect((await auditEntries()).at(-1)).toMatchObject({
      subject: old,
      action: "admin.code_claimed",
    });
    // Already linked now, so a second claim is refused.
    expect((await post(`${PATHS.people}/claim`, [["who", old]], cookie)).status).toBe(400);
  });

  it("refuses a code that still belongs to someone, has no admin entries, or was deleted too late", async () => {
    const { ids } = await agree(PERSON_ID);
    const taken = await pidOf(PERSON_ID);
    const cookie = await adminCookie(ids);
    await adminAction(taken);
    expect((await post(`${PATHS.people}/claim`, [["who", taken]], cookie)).status).toBe(400);
    const unknown = "f".repeat(64);
    expect((await post(`${PATHS.people}/claim`, [["who", unknown]], cookie)).status).toBe(400);
    const late = "e".repeat(64);
    await adminAction(late);
    await appendLog(
      [{ actor: `pid:${late}`, subject: late, action: "subject.erased", data: { by: "self" } }],
      CLAIMS_BEFORE,
    );
    expect((await post(`${PATHS.people}/claim`, [["who", late]], cookie)).status).toBe(400);
    expect(await links()).toEqual([]);
  });
});

describe("purging links", () => {
  it("deletes links whose time is up and keeps the rest", async () => {
    const now = "2027-01-01T00:00:00.000Z";
    await env.DB.batch(
      [
        ["a".repeat(64), "2026-12-31T00:00:00.000Z"],
        ["b".repeat(64), "2027-06-01T00:00:00.000Z"],
      ].map(([pid, until]) =>
        env.DB.prepare(
          `INSERT INTO admin_links (pid, github_id, last_admin_at, keep_until, created_at)
           VALUES (?, ?, '2024-01-01T00:00:00.000Z', ?, ?)`,
        ).bind(pid, ADMIN_ID, until, now),
      ),
    );
    await purgeAdminLinks(env.DB, now);
    expect(await links()).toMatchObject([{ pid: "b".repeat(64) }]);
  });
});
