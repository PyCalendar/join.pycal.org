/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import joinCss from "../public/assets/css/join.css?raw";
import { DOCS, PATHS, REQUIRED_DOCS } from "../src/config";
import { copy } from "../src/copy";
import { GENESIS_HEAD, pidActor, verifyRows } from "../src/lib/audit";
import { HONEYPOT } from "../src/routes/join";
import {
  agreeForm,
  auditEntries,
  auditRows,
  count,
  EMAIL_HTML,
  escaped,
  expectPage,
  filledTables,
  get,
  getText,
  LONG_AGO,
  membership,
  PERSON_ID,
  pidOf,
  post,
  publishAll,
  publishVersion,
  redirectOf,
  rendered,
  returning,
  signIn,
  signInUrl,
  signVersions,
} from "./helpers";

/** Publishes every document, signs in, and returns the version ids and the cookie. */
async function ready() {
  return { ids: await publishAll(), cookie: await signIn(PERSON_ID) };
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

describe("agreeing", () => {
  it("signs every current version, starts an active membership and audits it", async () => {
    const { ids, cookie } = await ready();
    expect(redirectOf(await post(PATHS.join, agreeForm(ids), cookie))).toEqual([303, PATHS.status]);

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
    const pid = await pidOf(PERSON_ID);
    expect((await auditEntries()).map((r) => [r.actor, r.subject, r.action, r.data])).toEqual([
      ...REQUIRED_DOCS.map((doc) => [
        pidActor(pid),
        pid,
        "agreement.signed",
        { doc, sha256: `sha-${doc}-1`, version: 1 },
      ]),
      [pidActor(pid), pid, "member.joined", { previous: null }],
    ]);
    expect(await verifyRows(rows, GENESIS_HEAD)).toEqual({ ok: true, checked: 4 });
  });

  it("keeps one record when two posts race", async () => {
    const { ids, cookie } = await ready();
    const responses = await Promise.all([1, 2].map(() => post(PATHS.join, agreeForm(ids), cookie)));
    expect(responses.map(redirectOf)).toEqual([
      [303, PATHS.status],
      [303, PATHS.status],
    ]);
    expect(await written()).toEqual({ subjects: 1, signatures: 3, memberships: 1, audit: 4 });
  });

  it("refuses versions that changed while the person read", async () => {
    const { ids, cookie } = await ready();
    const newer = await publishVersion("coc", 2);
    const res = await post(PATHS.join, agreeForm(ids), cookie);
    expect(res.status).toBe(409);
    const body = await res.text();
    expect(body).toContain(escaped(copy.join.changed));
    expect(body).toContain(`name="version" value="${newer}"`);
    // Every current id plus one the page no longer shows is still a different page.
    expect((await post(PATHS.join, agreeForm([newer, ...ids]), cookie)).status).toBe(409);
    expect(await written()).toEqual(NOTHING);
  });

  it("asks again when the box isn't ticked", async () => {
    const { ids, cookie } = await ready();
    const res = await post(PATHS.join, agreeForm(ids, []), cookie);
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
        PATHS.join,
        agreeForm(ids, [
          ["agree", "yes"],
          [HONEYPOT, "x"],
        ]),
        cookie,
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(rendered(copy.join.refused, { email: EMAIL_HTML }));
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
    const body = await getText(PATHS.join, cookie);
    expect(body).toMatch(
      new RegExp(
        `<div class="visually-gone" aria-hidden="true"><label for="${HONEYPOT}">[^<]*</label><input type="text" id="${HONEYPOT}" name="${HONEYPOT}" autocomplete="off" tabindex="-1"/></div>`,
      ),
    );
    expect(body).not.toContain("style=");
    expect(body).toContain(`<link rel="stylesheet" href="${PATHS.stylesheet}"/>`);
    const rule = joinCss.match(/\.visually-gone \{[^}]*\}/)?.[0] ?? "";
    expect(rule).toContain("position: absolute");
    expect(rule).not.toMatch(/display:\s*none|visibility:\s*hidden/);
  });

  it("labels the checkbox with links to all three documents", async () => {
    const { cookie } = await ready();
    const body = await getText(PATHS.join, cookie);
    const links = Object.fromEntries(
      REQUIRED_DOCS.map((doc) => [doc, `<a href="${DOCS[doc].link}">${copy.docNames[doc]}</a>`]),
    );
    expect(body).toContain(`<label for="agree">${rendered(copy.join.agree, links)}</label>`);
    expect(body).toContain(`<button type="submit">${copy.join.submit}</button>`);
  });

  it.each([
    ["left", null],
    ["removed", "conduct"],
  ])("brings a person in state %s back to active", async (state, reason) => {
    const { ids, cookie } = await ready();
    await returning(state, reason);
    expect((await post(PATHS.join, agreeForm(ids), cookie)).status).toBe(303);
    const m = await membership();
    expect(m).toMatchObject({ state: "active", deadline_at: null, removed_reason: null });
    expect(m?.state_since).not.toBe(LONG_AGO);
    const rows = await auditEntries();
    expect(rows.at(-1)).toMatchObject({ action: "member.joined", data: { previous: state } });
    expect(rows.every((r) => r.actor === pidActor("p1"))).toBe(true);
    expect(await count("subjects")).toBe(1);
  });

  it("asks a removed person to agree again even when every version is signed", async () => {
    const { ids, cookie } = await ready();
    await returning("removed", "lapsed");
    await signVersions(ids);
    expect((await get(PATHS.join, cookie)).status).toBe(200);
    expect((await post(PATHS.join, agreeForm(ids), cookie)).status).toBe(303);
    expect((await membership())?.state).toBe("active");
    expect((await auditRows()).map((r) => r.action)).toEqual(["member.joined"]);
  });

  it("gives each person their own key and pid", async () => {
    const ids = await publishAll();
    for (const id of [1, 2]) await post(PATHS.join, agreeForm(ids), await signIn(id));
    const { results } = await env.DB.prepare("SELECT user_key, pid FROM subjects").all<{
      user_key: ArrayBuffer;
      pid: string;
    }>();
    expect(new Set(results.map((r) => new Uint8Array(r.user_key).join())).size).toBe(2);
    expect(new Set(results.map((r) => r.pid)).size).toBe(2);
  });

  it("doesn't ask an active person to sign a minor version", async () => {
    const { ids, cookie } = await ready();
    await returning("active", null);
    await signVersions(ids);
    await publishVersion("coc", 2);
    expect(redirectOf(await get(PATHS.join, cookie))).toEqual([303, PATHS.status]);
    expect(await getText(PATHS.status, cookie)).toContain(escaped(copy.status.agreed));
  });

  it("sends people who already agreed to /status and writes nothing more", async () => {
    const { ids, cookie } = await ready();
    await post(PATHS.join, agreeForm(ids), cookie);
    const before = await written();
    for (const res of [
      await get(PATHS.join, cookie),
      await post(PATHS.join, agreeForm(ids), cookie),
    ]) {
      expect(redirectOf(res)).toEqual([303, PATHS.status]);
    }
    expect(await written()).toEqual(before);
  });

  it("isn't open while a document is unpublished", async () => {
    await publishVersion("coc");
    await publishVersion("ai-policy");
    const cookie = await signIn(PERSON_ID);
    for (const res of [
      await get(PATHS.join, cookie),
      await post(PATHS.join, agreeForm([1, 2]), cookie),
    ]) {
      await expectPage(res, 503, copy.join.notOpen);
    }
    expect(await written()).toEqual(NOTHING);
  });

  it("sends signed-out people to sign in and back", async () => {
    expect(redirectOf(await get(PATHS.join))).toEqual([302, signInUrl(PATHS.join)]);
    expect(redirectOf(await post(PATHS.join, agreeForm([1])))).toEqual([
      303,
      signInUrl(PATHS.join),
    ]);
  });
});
