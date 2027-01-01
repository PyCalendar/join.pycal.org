/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import joinCss from "../public/assets/css/join.css?raw";
import { agreementPath, PATHS, REQUIRED_DOCS } from "../src/config";
import { copy, fillText } from "../src/copy";
import { GENESIS_HEAD, pidActor, verifyRows } from "../src/lib/audit";
import { DAY_MS } from "../src/lib/time";
import { agreeField, HONEYPOT } from "../src/routes/join";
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
  insertDocVersion,
  iso,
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
  TICKED,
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
    expect(redirectOf(await post(PATHS.join, agreeForm(ids), cookie))).toEqual([303, PATHS.thanks]);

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
    expect(await verifyRows(rows, GENESIS_HEAD)).toEqual({
      ok: true,
      checked: REQUIRED_DOCS.length + 1,
    });
  });

  it("keeps one record when two posts race", async () => {
    const { ids, cookie } = await ready();
    const responses = await Promise.all([1, 2].map(() => post(PATHS.join, agreeForm(ids), cookie)));
    expect(responses.map((r) => r.headers.get("location")).sort()).toEqual(
      [PATHS.status, PATHS.thanks].sort(),
    );
    expect(await written()).toEqual({
      subjects: 1,
      signatures: REQUIRED_DOCS.length,
      memberships: 1,
      audit: REQUIRED_DOCS.length + 1,
    });
  });

  it("refuses versions that changed while the person read", async () => {
    const { ids, cookie } = await ready();
    const newer = await publishVersion("coc", 2);
    const res = await post(PATHS.join, agreeForm(ids), cookie);
    expect(res.status).toBe(409);
    const body = await res.text();
    expect(body).toContain(escaped(copy.join.changed));
    // They ticked the text they had read, not the new one.
    expect(body).not.toMatch(/type="checkbox"[^>]*checked/);
    expect(body).toContain(`name="version" value="${newer}"`);
    // Every current id plus one the page no longer shows is still a different page.
    expect((await post(PATHS.join, agreeForm([newer, ...ids]), cookie)).status).toBe(409);
    expect(await written()).toEqual(NOTHING);
  });

  it.each(REQUIRED_DOCS)("asks again, naming it, when the %s box isn't ticked", async (doc) => {
    const { ids, cookie } = await ready();
    const others = TICKED.filter(([field]) => field !== agreeField(doc));
    const res = await post(PATHS.join, agreeForm(ids, others), cookie);
    expect(res.status).toBe(400);
    const body = await res.text();
    const message = fillText(copy.join.unticked, { doc: copy.docNames[doc] });
    expect(body).toContain(`<a href="#${agreeField(doc)}">${escaped(message)}</a>`);
    expect(body).toMatch(/<div class="problem" role="alert" tabindex="-1" autofocus="">/);
    // The boxes that were ticked stay ticked.
    for (const [field] of others) expect(body).toMatch(new RegExp(`name="${field}"[^>]*checked`));
    expect(await written()).toEqual(NOTHING);
  });

  it("lists every box that wasn't ticked, and marks each one", async () => {
    const { ids, cookie } = await ready();
    const res = await post(PATHS.join, agreeForm(ids, []), cookie);
    expect(res.status).toBe(400);
    const body = await res.text();
    for (const doc of REQUIRED_DOCS) {
      const field = agreeField(doc);
      const message = escaped(fillText(copy.join.unticked, { doc: copy.docNames[doc] }));
      expect(body).toContain(`<li><a href="#${field}">${message}</a></li>`);
      expect(body).toMatch(new RegExp(`id="${field}"[^>]*aria-describedby="${field}-error"`));
    }
    expect(await written()).toEqual(NOTHING);
  });

  it("counts a filled honeypot and keeps nothing about the person", async () => {
    const { ids, cookie } = await ready();
    for (const _ of [1, 2]) {
      const res = await post(PATHS.join, agreeForm(ids, [...TICKED, [HONEYPOT, "x"]]), cookie);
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
    const rule = joinCss.match(/\.visually-gone \{[^}]*\}/)?.[0] ?? "";
    expect(rule).toContain("position: absolute");
    expect(rule).not.toMatch(/display:\s*none|visibility:\s*hidden/);
  });

  it("shows each stored text inline, followed by its own required box", async () => {
    const { cookie } = await ready();
    const res = await get(PATHS.join, cookie);
    const csp = res.headers.get("content-security-policy") ?? "";
    const body = await res.text();
    let at = 0;
    for (const doc of REQUIRED_DOCS) {
      const text = body.indexOf(`<p>${doc} v1</p>`, at);
      const field = agreeField(doc);
      const box = body.indexOf(
        `<input type="checkbox" id="${field}" name="${field}" value="yes" required=""/>`,
      );
      expect(text).toBeGreaterThan(at);
      expect(box).toBeGreaterThan(text);
      const label = fillText(copy.join.agreeDoc, { doc: copy.docNames[doc] });
      expect(body).toContain(`<label for="${field}">${escaped(label)}</label>`);
      at = box;
    }
    expect(body).toContain(
      `<button type="submit" class="btn btn-primary">${copy.join.submit}</button>`,
    );
    // No frame, no script and nothing from another site (plan 3.26, 3.1).
    expect(body).not.toMatch(/<iframe|<script|src="https?:/);
    expect(csp).not.toContain("frame-src");
    expect(csp).toContain("script-src 'none'");
  });

  it("nests the inline texts' headings, and prefixes their ids and links with the document", async () => {
    const html = '<h2 id="scope">Scope</h2><p><a href="#scope">up</a></p>';
    for (const doc of REQUIRED_DOCS) {
      await env.DB.prepare(
        `INSERT INTO document_versions (doc_id, version, source_repo, source_path, source_commit,
           content_sha256, html, min_read_seconds, material, published_at, published_by_pid)
         VALUES (?, 1, 'PyCalendar/pycal.org', 'x', 'abc', 'sha', ?, 30, 1, ?, 'pid')`,
      )
        .bind(doc, html, LONG_AGO)
        .run();
    }
    const cookie = await signIn(PERSON_ID);
    const body = await getText(PATHS.join, cookie);
    for (const doc of REQUIRED_DOCS) {
      expect(body).toContain(`<h3 id="${doc}-scope">Scope</h3><p><a href="#${doc}-scope">up</a>`);
    }
    // The agreement pages still serve the bytes as stored.
    expect(await getText(agreementPath("coc"))).toContain('<h2 id="scope">');
  });

  it("shows boxes only for the versions someone renewing hasn't signed", async () => {
    const { ids, cookie } = await ready();
    const [first, ...rest] = REQUIRED_DOCS;
    await post(PATHS.join, agreeForm(ids), cookie);
    for (const doc of rest) {
      await insertDocVersion(doc, 2, { material: true, deadline: iso(Date.now() + DAY_MS) });
    }
    const current = await Promise.all(
      REQUIRED_DOCS.map(async (doc) =>
        Number(
          await env.DB.prepare(
            "SELECT id FROM document_versions WHERE doc_id = ? ORDER BY version DESC LIMIT 1",
          )
            .bind(doc)
            .first("id"),
        ),
      ),
    );
    const body = await getText(PATHS.join, cookie);
    expect(body).not.toContain(`name="${agreeField(first ?? "coc")}"`);
    expect(body).toContain(escaped(fillText(copy.join.alreadyAgreed, { version: 1 })));
    for (const doc of rest) expect(body).toContain(`name="${agreeField(doc)}"`);
    const [only] = rest;
    const link = `<a href="#read-${only}">${copy.docNames[only ?? "coc"]}</a>`;
    expect(body).toContain(rendered(copy.join.introOne, { document: link }));
    const ticks = rest.map((doc): [string, string] => [agreeField(doc), "yes"]);
    expect(redirectOf(await post(PATHS.join, agreeForm(current, ticks), cookie))).toEqual([
      303,
      PATHS.thanks,
    ]);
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

  it.each([
    ["left", null],
    ["removed", "lapsed"],
    ["removed", "conduct"],
  ])(
    "asks someone in state %s to tick every document again, even ones they signed",
    async (state, reason) => {
      const { ids, cookie } = await ready();
      await returning(state, reason);
      await signVersions(ids);
      const body = await getText(PATHS.join, cookie);
      for (const doc of REQUIRED_DOCS) expect(body).toContain(`name="${agreeField(doc)}"`);
      const unticked = await post(PATHS.join, agreeForm(ids, []), cookie);
      expect(unticked.status).toBe(400);
      expect(await auditRows()).toEqual([]);
      expect((await post(PATHS.join, agreeForm(ids), cookie)).status).toBe(303);
      expect((await membership())?.state).toBe("active");
      expect((await auditRows()).map((r) => r.action)).toEqual([
        ...REQUIRED_DOCS.map(() => "agreement.signed"),
        "member.joined",
      ]);
      const { results } = await env.DB.prepare("SELECT signed_at FROM signatures").all();
      expect(results.every((r) => r.signed_at !== LONG_AGO)).toBe(true);
      expect(results).toHaveLength(REQUIRED_DOCS.length);
    },
  );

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
    const cookie = await signIn(PERSON_ID);
    for (const res of [
      await get(PATHS.join, cookie),
      await post(PATHS.join, agreeForm([1]), cookie),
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
