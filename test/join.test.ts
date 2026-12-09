/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import joinCss from "../public/assets/css/join.css?raw";
import { copy } from "../src/copy";
import { GENESIS_HEAD, verifyRows } from "../src/lib/audit";
import {
  addSubject,
  agreeForm,
  auditRows,
  count,
  escaped,
  filledTables,
  get,
  post,
  publishAll,
  publishVersion,
  signIn,
  signVersions,
} from "./helpers";

const GITHUB_ID = 4242;
const LONG_AGO = "2000-01-01T00:00:00Z";

/** Publishes every document, signs in, and returns the version ids and the cookie. */
async function ready() {
  return { ids: await publishAll(), cookie: await signIn(GITHUB_ID) };
}

async function membership() {
  return env.DB.prepare(
    "SELECT state, state_since, deadline_at, removed_reason FROM memberships",
  ).first<{ state: string; state_since: string }>();
}

/** Row counts of the tables that agreeing writes to. */
async function written() {
  return {
    subjects: await count("subjects"),
    signatures: await count("signatures"),
    memberships: await count("memberships"),
    audit: await count("audit_log"),
  };
}

const NOTHING = { subjects: 0, signatures: 0, memberships: 0, audit: 0 };

/** A person who agreed before, now in `state`, with no signature on the current versions. */
async function returning(state: string, reason: string | null) {
  await env.DB.batch([
    addSubject(GITHUB_ID),
    env.DB.prepare(
      "INSERT INTO memberships (subject_id, state, state_since, deadline_at, removed_reason) VALUES (1, ?, ?, ?, ?)",
    ).bind(state, LONG_AGO, state === "grace" ? LONG_AGO : null, reason),
  ]);
}

describe("agreeing", () => {
  it("signs every current version, starts an active membership and audits it", async () => {
    const { ids, cookie } = await ready();
    const res = await post("/join", agreeForm(ids), cookie);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/status");

    const subject = await env.DB.prepare(
      "SELECT id, pid, length(user_key) AS keyLength FROM subjects",
    ).first<{ id: number; pid: string; keyLength: number }>();
    expect(subject?.keyLength).toBe(32);
    expect(subject?.pid).toMatch(/^[0-9a-f]{64}$/);
    const { results: signed } = await env.DB.prepare(
      "SELECT subject_id, doc_version_id FROM signatures ORDER BY doc_version_id",
    ).all();
    expect(signed).toEqual(ids.map((id) => ({ subject_id: subject?.id, doc_version_id: id })));
    expect(await membership()).toMatchObject({ state: "active", deadline_at: null });

    const rows = await auditRows();
    const pid = subject?.pid;
    expect(rows.map((r) => [r.actor, r.subject, r.action, JSON.parse(r.data)])).toEqual([
      [`pid:${pid}`, pid, "agreement.signed", { doc: "coc", sha256: "sha-coc-1", version: 1 }],
      [
        `pid:${pid}`,
        pid,
        "agreement.signed",
        { doc: "ai-policy", sha256: "sha-ai-policy-1", version: 1 },
      ],
      [
        `pid:${pid}`,
        pid,
        "agreement.signed",
        { doc: "contributor-terms", sha256: "sha-contributor-terms-1", version: 1 },
      ],
      [`pid:${pid}`, pid, "member.joined", { previous: null }],
    ]);
    expect(await verifyRows(rows, GENESIS_HEAD)).toEqual({ ok: true, checked: 4 });
  });

  it("keeps one record when two posts race", async () => {
    const { ids, cookie } = await ready();
    const responses = await Promise.all([1, 2].map(() => post("/join", agreeForm(ids), cookie)));
    expect(responses.map((r) => [r.status, r.headers.get("location")])).toEqual([
      [303, "/status"],
      [303, "/status"],
    ]);
    expect(await written()).toEqual({ subjects: 1, signatures: 3, memberships: 1, audit: 4 });
  });

  it("refuses versions that changed while the person read", async () => {
    const { ids, cookie } = await ready();
    const newer = await publishVersion("coc", 2);
    const res = await post("/join", agreeForm(ids), cookie);
    expect(res.status).toBe(409);
    const body = await res.text();
    expect(body).toContain(escaped(copy.join.changed));
    expect(body).toContain(`name="version" value="${newer}"`);
    // Every current id plus one the page no longer shows is still a different page.
    expect((await post("/join", agreeForm([newer, ...ids]), cookie)).status).toBe(409);
    expect(await written()).toEqual(NOTHING);
  });

  it("asks again when the box isn't ticked", async () => {
    const { ids, cookie } = await ready();
    const res = await post("/join", agreeForm(ids, []), cookie);
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain(`<a href="#agree">${escaped(copy.join.unticked)}</a>`);
    expect(body).toMatch(/<div role="alert" tabindex="-1" autofocus="">/);
    expect(await written()).toEqual(NOTHING);
  });

  it("counts a filled honeypot and keeps nothing about the person", async () => {
    const { ids, cookie } = await ready();
    for (const _ of [1, 2]) {
      const res = await post(
        "/join",
        agreeForm(ids, [
          ["agree", "yes"],
          ["website_url", "x"],
        ]),
        cookie,
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(escaped(copy.join.refused));
    }
    const { results: hits } = await env.DB.prepare("SELECT day, hits FROM honeypot_daily").all();
    expect(hits).toEqual([{ day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), hits: 2 }]);

    expect(await filledTables()).toEqual([
      "d1_migrations",
      "document_versions",
      "honeypot_daily",
      "sessions",
      "settings",
    ]);
  });

  it("hides the honeypot from people without display: none", async () => {
    const { cookie } = await ready();
    const body = await (await get("/join", cookie)).text();
    expect(body).toMatch(
      /<div class="visually-gone" aria-hidden="true"><label for="website_url">[^<]*<\/label><input type="text" id="website_url" name="website_url" autocomplete="off" tabindex="-1"\/><\/div>/,
    );
    expect(body).not.toContain("style=");
    expect(body).toContain('<link rel="stylesheet" href="/assets/css/join.css"/>');
    const rule = joinCss.match(/\.visually-gone \{[^}]*\}/)?.[0] ?? "";
    expect(rule).toContain("position: absolute");
    expect(rule).not.toMatch(/display:\s*none|visibility:\s*hidden/);
  });

  it("labels the checkbox with links to all three documents", async () => {
    const { cookie } = await ready();
    const body = await (await get("/join", cookie)).text();
    expect(body).toContain(
      '<label for="agree">I agree to follow the <a href="https://pycal.org/code-of-conduct/">Code of Conduct</a>, <a href="https://pycal.org/ai-policy/">AI Policy</a> and <a href="/agreements/contributor-terms">contributor terms</a> of the PyCalendar organization.</label>',
    );
    expect(body).toContain(`<button type="submit">${copy.join.submit}</button>`);
  });

  it.each([
    ["left", null, true],
    ["removed", "conduct", true],
    ["resign_required", null, false],
    ["grace", null, false],
  ])("brings a person in state %s back to active", async (state, reason, joins) => {
    const { ids, cookie } = await ready();
    await returning(state, reason);
    expect((await post("/join", agreeForm(ids), cookie)).status).toBe(303);
    const m = await membership();
    expect(m).toMatchObject({ state: "active", deadline_at: null, removed_reason: null });
    expect(m?.state_since).not.toBe(LONG_AGO);
    const rows = await auditRows();
    expect(rows.map((r) => r.action).includes("member.joined")).toBe(joins);
    expect(rows.every((r) => r.actor === "pid:p1")).toBe(true);
    expect(await count("subjects")).toBe(1);
  });

  it("asks a removed person to agree again even when every version is signed", async () => {
    const { ids, cookie } = await ready();
    await returning("removed", "lapsed");
    await signVersions(ids);
    expect((await get("/join", cookie)).status).toBe(200);
    expect((await post("/join", agreeForm(ids), cookie)).status).toBe(303);
    expect((await membership())?.state).toBe("active");
    expect((await auditRows()).map((r) => r.action)).toEqual(["member.joined"]);
  });

  it("gives each person their own key and pid", async () => {
    const ids = await publishAll();
    for (const id of [1, 2]) await post("/join", agreeForm(ids), await signIn(id));
    const { results } = await env.DB.prepare("SELECT user_key, pid FROM subjects").all<{
      user_key: ArrayBuffer;
      pid: string;
    }>();
    expect(new Set(results.map((r) => new Uint8Array(r.user_key).join())).size).toBe(2);
    expect(new Set(results.map((r) => r.pid)).size).toBe(2);
  });

  it("keeps state_since when an active person signs a new version", async () => {
    const { ids, cookie } = await ready();
    await returning("active", null);
    await signVersions(ids);
    const newer = await publishVersion("coc", 2, true);
    expect((await get("/join", cookie)).status).toBe(200);
    expect((await post("/join", agreeForm([newer, ...ids.slice(1)]), cookie)).status).toBe(303);
    expect((await membership())?.state_since).toBe(LONG_AGO);
    expect((await auditRows()).map((r) => [r.action, JSON.parse(r.data).version])).toEqual([
      ["agreement.signed", 2],
    ]);
  });

  it("doesn't ask an active person to sign a minor version", async () => {
    const { ids, cookie } = await ready();
    await returning("active", null);
    await signVersions(ids);
    await publishVersion("coc", 2);
    const res = await get("/join", cookie);
    expect([res.status, res.headers.get("location")]).toEqual([303, "/status"]);
    expect(await (await get("/status", cookie)).text()).toContain(escaped(copy.status.agreed));
  });

  it("sends people who already agreed to /status and writes nothing more", async () => {
    const { ids, cookie } = await ready();
    await post("/join", agreeForm(ids), cookie);
    const before = await written();
    for (const res of [await get("/join", cookie), await post("/join", agreeForm(ids), cookie)]) {
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/status");
    }
    expect(await written()).toEqual(before);
  });

  it("isn't open while a document is unpublished", async () => {
    await publishVersion("coc");
    await publishVersion("ai-policy");
    const cookie = await signIn(GITHUB_ID);
    for (const res of [
      await get("/join", cookie),
      await post("/join", agreeForm([1, 2]), cookie),
    ]) {
      expect(res.status).toBe(503);
      expect(await res.text()).toContain(escaped(copy.join.notOpen));
    }
    expect(await written()).toEqual(NOTHING);
  });

  it("sends signed-out people to sign in and back", async () => {
    const get302 = await get("/join");
    expect([get302.status, get302.headers.get("location")]).toEqual([302, "/login?next=/join"]);
    const post303 = await post("/join", agreeForm([1]));
    expect([post303.status, post303.headers.get("location")]).toEqual([303, "/login?next=/join"]);
  });
});
