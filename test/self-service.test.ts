// Plan 3.28: withdrawing an agreement, downloading your data and deleting it.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agreementPath, PATHS, PRIVACY_POLICY, REQUIRED_DOCS } from "../src/config";
import { copy, fillText } from "../src/copy";
import { GENESIS_HEAD, pidActor, verifyRows } from "../src/lib/audit";
import { API_BASE } from "../src/lib/github";
import { EXPORT_FORMAT } from "../src/lib/personal-data";
import { KEPT } from "../src/lib/privacy";
import { OWN_PAGE } from "../src/lib/session";
import { HOUR_MS, MINUTE_MS } from "../src/lib/time";
import { CONFIRM_ERASE, ERASE_FRESH_MS, EXPORT_FILENAME } from "../src/routes/self-service";
import { asOwner } from "./gate-fixtures";
import {
  ADMIN_ID,
  agree,
  agreeForm,
  auditEntries,
  auditRows,
  escaped,
  expectD1Budget,
  expectPage,
  fetchCounted,
  formRequest,
  get,
  getText,
  iso,
  membership,
  notFound,
  ORIGIN,
  PERSON_ID,
  pidOf,
  post,
  redirectOf,
  signIn,
  signInUrl,
  tablesHolding,
} from "./helpers";

afterEach(() => vi.restoreAllMocks());

/** A POST of `form` to `path` with `cookie`, with its D1 work counted. */
function counted(path: string, form: [string, string][], cookie: string) {
  return fetchCounted(formRequest(path, form, cookie));
}

/** Moves every session's sign-in time back by `ms`. */
function signedInAgo(ms: number) {
  return env.DB.prepare("UPDATE sessions SET created_at = ?")
    .bind(iso(Date.now() - ms))
    .run();
}

const CONFIRMED: [string, string][] = [[CONFIRM_ERASE, "yes"]];

describe("withdrawing", () => {
  it("stores left, keeps the signatures, and lets the person agree again", async () => {
    const { ids, cookie } = await agree(PERSON_ID);
    expect(await getText(PATHS.status, cookie)).toContain(`href="${PATHS.withdraw}"`);
    const { res, d1 } = await counted(PATHS.withdraw, [], cookie);
    expect(redirectOf(res)).toEqual([303, PATHS.status]);
    expectD1Budget(d1);
    expect(await membership()).toMatchObject({ state: "left", removed_reason: null });
    const pid = await pidOf(PERSON_ID);
    expect((await auditEntries()).at(-1)).toMatchObject({
      actor: pidActor(pid),
      subject: pid,
      action: "member.left",
      data: { previous: "active" },
    });
    const signatures = await env.DB.prepare("SELECT COUNT(*) AS n FROM signatures").first("n");
    expect(signatures).toBe(REQUIRED_DOCS.length);
    expect((await post(PATHS.join, agreeForm(ids), cookie)).status).toBe(303);
    expect(await membership()).toMatchObject({ state: "active" });
  });

  it("writes nothing for someone who hasn't agreed", async () => {
    const cookie = await signIn(PERSON_ID);
    expect(redirectOf(await post(PATHS.withdraw, [], cookie))).toEqual([303, PATHS.status]);
    expect(await auditRows()).toEqual([]);
  });

  it("refuses a withdrawal posted from another site", async () => {
    const { cookie } = await agree(PERSON_ID);
    expect((await post(PATHS.withdraw, [], cookie, "https://example.org")).status).toBe(403);
    expect(await membership()).toMatchObject({ state: "active" });
  });
});

describe("downloading your data", () => {
  it("gives everything kept about the person, without their key, and records it", async () => {
    const { cookie } = await agree(PERSON_ID);
    const { res, d1 } = await counted(PATHS.exportData, [], cookie);
    expectD1Budget(d1);
    expect(res.headers.get("content-disposition")).toBe(
      `attachment; filename="${EXPORT_FILENAME}"`,
    );
    expect(res.headers.get("cache-control")).toBe(OWN_PAGE);
    const text = await res.text();
    const file = JSON.parse(text);
    expect(file).toMatchObject({
      format: EXPORT_FORMAT,
      policy: PRIVACY_POLICY,
      person: { github_id: PERSON_ID, pid: await pidOf(PERSON_ID) },
      agreement: { state: "active", derived: "active" },
    });
    expect(file.signatures).toHaveLength(REQUIRED_DOCS.length);
    expect(file.signatures[0].text).toBe(
      `${ORIGIN}${agreementPath(file.signatures[0].doc_id, file.signatures[0].version)}`,
    );
    expect(file.sessions).toHaveLength(1);
    expect(text).not.toMatch(/user_key|sid_hash/);
    // The rows about them, ending with their agreement, each with its hash.
    expect(file.audit.at(-1)).toMatchObject({ action: "member.joined" });
    const all = await auditRows();
    for (const row of file.audit) {
      expect(all.find((r) => r.seq === row.seq)?.hash).toBe(row.hash);
    }
    expect((await auditEntries()).at(-1)).toMatchObject({
      action: "subject.exported",
      data: { by: "self" },
    });
  });

  it("lets a person download once an hour", async () => {
    const { cookie } = await agree(PERSON_ID);
    expect((await post(PATHS.exportData, [], cookie)).status).toBe(200);
    const again = await post(PATHS.exportData, [], cookie);
    expect(redirectOf(again)).toEqual([303, `${PATHS.data}?wait=1`]);
    expect(await getText(`${PATHS.data}?wait=1`, cookie)).toContain(
      escaped(copy.status.exportWait),
    );
    expect((await auditRows()).filter((r) => r.action === "subject.exported")).toHaveLength(1);
    await env.DB.prepare("UPDATE throttle SET window_start = ?")
      .bind(iso(Date.now() - HOUR_MS - MINUTE_MS))
      .run();
    expect((await post(PATHS.exportData, [], cookie)).status).toBe(200);
  });

  it("gives someone who never agreed an empty file, recording nothing", async () => {
    const res = await post(PATHS.exportData, [], await signIn(PERSON_ID));
    expect(res.status).toBe(200);
    // Their sign-in is kept by GitHub id, so it's in the file (plan 3.29, F199).
    expect(await res.json()).toMatchObject({
      person: null,
      signatures: [],
      audit: [],
      sessions: [{ github_id: PERSON_ID }],
    });
    expect(await auditRows()).toEqual([]);
  });
});

describe("deleting your data", () => {
  it("asks for a recent sign-in", async () => {
    const { cookie } = await agree(PERSON_ID);
    await signedInAgo(ERASE_FRESH_MS + MINUTE_MS);
    expect(redirectOf(await post(PATHS.erase, CONFIRMED, cookie))).toEqual([
      303,
      signInUrl(PATHS.erase),
    ]);
    expect(await membership()).toMatchObject({ state: "active" });
  });

  it("asks for the box to be ticked", async () => {
    const { cookie } = await agree(PERSON_ID);
    const page = await getText(PATHS.erase, cookie);
    expect(page).toContain(escaped(fillText(copy.erase.stays, { days: KEPT.backupDays })));
    expect((await post(PATHS.erase, [], cookie)).status).toBe(400);
    expect(await membership()).toMatchObject({ state: "active" });
  });

  it("deletes everything that names the person, keeps the log verifiable, and signs them out", async () => {
    const { ids, cookie } = await agree(PERSON_ID);
    await post(PATHS.exportData, [], cookie);
    const other = await signIn(PERSON_ID);
    const pid = await pidOf(PERSON_ID);
    const before = await auditRows();
    const { res, d1 } = await counted(PATHS.erase, CONFIRMED, cookie);
    expectD1Budget(d1);
    expect(redirectOf(res)).toEqual([303, PATHS.erased]);
    expect(res.headers.get("set-cookie")).toMatch(/Max-Age=0/);
    expect(await tablesHolding(PERSON_ID)).toEqual([]);
    const after = await auditRows();
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.at(-1)).toMatchObject({ action: "subject.erased", subject: pid });
    expect((await verifyRows(after, GENESIS_HEAD)).ok).toBe(true);
    // Signed out everywhere: the person's other session went too.
    expect(redirectOf(await post(PATHS.join, agreeForm(ids), other))).toEqual([
      303,
      signInUrl(PATHS.join),
    ]);
    expect(await pidOf(PERSON_ID).catch(() => null)).toBeNull();
    const fresh = await signIn(PERSON_ID);
    expect((await post(PATHS.join, agreeForm(ids), fresh)).status).toBe(303);
    expect(await pidOf(PERSON_ID)).not.toBe(pid);
  });

  it("shows a public page afterwards", async () => {
    expect(await getText(PATHS.erased)).toContain(escaped(copy.erase.done));
  });
});

describe("/admin/people", () => {
  /** The person agrees, then the admin, an owner, agrees to the same versions. */
  async function bothAgree() {
    const { ids } = await agree(PERSON_ID);
    asOwner();
    const cookie = await signIn(ADMIN_ID);
    expect((await post(PATHS.join, agreeForm(ids), cookie)).status).toBe(303);
    return cookie;
  }

  it("finds someone by GitHub id, and deletes their data with the admin as actor", async () => {
    const cookie = await bothAgree();
    const pid = await pidOf(PERSON_ID);
    const page = await getText(`${PATHS.people}?who=${PERSON_ID}`, cookie);
    expect(page).toContain(
      escaped(fillText(copy.people.found, { state: copy.people.states.active })),
    );
    const { res, d1 } = await counted(
      `${PATHS.people}/erase`,
      [["who", String(PERSON_ID)], ...CONFIRMED],
      cookie,
    );
    expect(res.status).toBe(200);
    // Admin posts read the session, then the admin check, then the audited write (F193).
    expect(d1.roundTrips).toBeLessThanOrEqual(4);
    expect(await tablesHolding(PERSON_ID)).toEqual([]);
    expect((await auditEntries()).at(-1)).toMatchObject({
      actor: pidActor(await pidOf(ADMIN_ID)),
      subject: pid,
      action: "subject.erased",
      data: { by: "admin", previous: "active" },
    });
    expect(await getText(`${PATHS.people}?who=${PERSON_ID}`, cookie)).toContain(
      escaped(copy.people.none),
    );
  });

  it("downloads someone's data by pid, recorded as the admin's", async () => {
    const cookie = await bothAgree();
    const pid = await pidOf(PERSON_ID);
    const res = await post(`${PATHS.people}/export`, [["who", pid]], cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ person: { github_id: PERSON_ID, pid } });
    expect((await auditEntries()).at(-1)).toMatchObject({
      subject: pid,
      action: "subject.exported",
      data: { by: "admin" },
    });
  });

  it("finds someone by their GitHub username, and says when GitHub has no such account", async () => {
    const cookie = await bothAgree();
    vi.restoreAllMocks();
    const login = "example-person";
    asOwner({
      [`GET ${API_BASE}/users/${login}`]: () =>
        Response.json({ id: PERSON_ID, login, type: "User" }),
      [`GET ${API_BASE}/users/nobody-here`]: notFound,
    });
    const page = await getText(`${PATHS.people}?who=${login}`, cookie);
    expect(page).toContain(escaped(fillText(copy.people.account, { login, id: PERSON_ID })));
    // What's posted next is the ID number, so a renamed account can't be mixed up.
    expect(page).toContain(`name="who" value="${PERSON_ID}"`);
    await expectPage(
      await get(`${PATHS.people}?who=nobody-here`, cookie),
      400,
      copy.people.invalid,
    );
  });

  it("refuses something that's neither an id nor a pid", async () => {
    const cookie = await bothAgree();
    expect(
      (await post(`${PATHS.people}/erase`, [["who", "example-login"], ...CONFIRMED], cookie))
        .status,
    ).toBe(400);
  });
});
