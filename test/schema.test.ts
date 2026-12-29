import { applyD1Migrations, env, reset } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { REQUIRED_DOCS } from "../src/config";
import { SETTINGS } from "../src/lib/settings";
import { addCommented } from "./gate-fixtures";
import {
  addSubject,
  count,
  expectAppendOnly,
  insertDocVersion,
  NOW,
  publishVersion,
  settingValue,
  signVersions,
} from "./helpers";

describe("schema", () => {
  it("seeds the published settings", async () => {
    expect(await settingValue(SETTINGS.resignDays)).toBe("30");
    expect(await settingValue(SETTINGS.graceDays)).toBe("7");
  });

  it("enforces foreign keys, so erasing a subject removes its signatures", async () => {
    const id = await publishVersion("coc");
    await expect(signVersions([id])).rejects.toThrow(/FOREIGN KEY/);
    await addSubject(42).run();
    await signVersions([id]);
    await env.DB.prepare("DELETE FROM subjects").run();
    expect(await count("signatures")).toBe(0);
  });

  it("gives a removal reason exactly when a membership is removed", async () => {
    await addSubject(42).run();
    const setState = (state: string, reason: string | null) =>
      env.DB.prepare(
        `INSERT OR REPLACE INTO memberships (subject_id, state, state_since, removed_reason)
         VALUES (1, ?, ?, ?)`,
      )
        .bind(state, NOW, reason)
        .run();
    await expect(setState("active", "lapsed")).rejects.toThrow(/CHECK/);
    await expect(setState("removed", null)).rejects.toThrow(/CHECK/);
    await setState("removed", "conduct");
    await setState("left", null);
  });

  it("accepts exactly the required documents", async () => {
    await expect(insertDocVersion("contrib:icalendar", 1)).rejects.toThrow(/CHECK/);
    for (const doc of REQUIRED_DOCS) await publishVersion(doc);
  });

  it("requires a project list hash on contributor terms and nowhere else", async () => {
    await expect(insertDocVersion("contributor-terms", 1)).rejects.toThrow(/CHECK/);
    await expect(insertDocVersion("coc", 1, { projectsSha: "abc" })).rejects.toThrow(/CHECK/);
    await insertDocVersion("contributor-terms", 1, { projectsSha: "abc" });
  });

  it.each([
    ["a minor version 1", 1, { material: false }],
    ["a deadline on version 1", 1, { deadline: NOW }],
    ["a deadline on a minor version", 2, { material: false, deadline: NOW }],
    ["a material version 2 without a deadline", 2, { material: true, deadline: null }],
  ])("refuses %s", async (_, version, columns) => {
    await expect(insertDocVersion("coc", version, columns)).rejects.toThrow(/CHECK/);
  });

  it("gives a re-sign deadline exactly to material versions after the first", async () => {
    await publishVersion("coc", 1);
    await publishVersion("coc", 2);
    await publishVersion("coc", 3, true);
  });

  it("never changes or deletes a published document", async () => {
    await publishVersion("ai-policy");
    await expectAppendOnly("document_versions", "html");
  });

  it("drops the review queue, applications and signal settings", async () => {
    const t = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'applications'",
    ).first();
    expect(t).toBeNull();
    const { results } = await env.DB.prepare(
      `SELECT key FROM settings WHERE key LIKE 'auto_approve%' OR key LIKE 'queue%'
         OR key LIKE 'signal%' OR key IN ('min_account_age_days', 'min_reading_seconds',
         'daily_cap', 'decline_cooldown_days')`,
    ).all();
    expect(results).toEqual([]);
  });

  const consent = "https://github.com/other/b/issues/1#issuecomment-1";
  const addRepo = (id: number, name: string, outside: number, ref: string | null) =>
    env.DB.prepare(
      `INSERT INTO gate_repos (repo_id, full_name, installation_id, outside, consent_ref,
         consent_checked_at, updated_at) VALUES (?, ?, 1, ?, ?, ?, ?)`,
    )
      .bind(id, name, outside, ref, ref ? NOW : null, NOW)
      .run();
  const setMode = (
    id: number,
    kind: string,
    mode: string,
    since: string | null,
    commentGate = "off",
    consented = 0,
  ) =>
    env.DB.prepare(
      `INSERT INTO gate_modes (repo_id, kind, mode, enforce_since, comment_gate, consented, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(id, kind, mode, since, commentGate, consented, NOW)
      .run();

  it("needs consent for an outside repo and keeps consent fields together", async () => {
    await expect(addRepo(2, "other/b", 1, null)).rejects.toThrow(/CHECK/);
    await expect(
      env.DB.prepare(
        `INSERT INTO gate_repos (repo_id, full_name, installation_id, consent_ref, updated_at)
         VALUES (3, 'PyCalendar/c', 1, 'x', ?)`,
      )
        .bind(NOW)
        .run(),
    ).rejects.toThrow(/CHECK/);
    await addRepo(1, "PyCalendar/a", 0, null);
    await addRepo(2, "other/b", 1, consent);
  });

  it("sets modes per repo and kind, and refuses enforce without enforce_since", async () => {
    await addRepo(1, "PyCalendar/a", 0, null);
    await expect(setMode(1, "pr", "enforce", null)).rejects.toThrow(/CHECK/);
    await setMode(1, "pr", "enforce", NOW);
    await setMode(1, "issue", "off", null);
    await expect(setMode(1, "pr", "observe", null)).rejects.toThrow(/UNIQUE|PRIMARY/);
    await expect(setMode(1, "wiki", "off", null)).rejects.toThrow(/CHECK/);
    await expect(setMode(1, "discussion", "off", null, "remove")).rejects.toThrow(/CHECK/);
  });

  it("refuses gating a kind on an outside repo unless that kind has consent", async () => {
    await addRepo(2, "other/b", 1, consent);
    await expect(setMode(2, "pr", "observe", null)).rejects.toThrow(/consent/);
    await expect(setMode(2, "issue", "off", null, "hide")).rejects.toThrow(/consent/);
    await setMode(2, "discussion", "off", null);
    await expect(
      env.DB.prepare(
        "UPDATE gate_modes SET mode = 'observe' WHERE repo_id = 2 AND kind = 'discussion'",
      ).run(),
    ).rejects.toThrow(/consent/);
    await setMode(2, "pr", "enforce", NOW, "hide", 1);
  });

  it("keeps every kind of a private repo off, and still needs consent for an outside one", async () => {
    await addRepo(1, "PyCalendar/a", 0, null);
    await setMode(1, "issue", "observe", null);
    await env.DB.prepare("UPDATE gate_modes SET mode = 'off'").run();
    await env.DB.prepare("UPDATE gate_repos SET public = 0").run();
    await expect(setMode(1, "pr", "observe", null)).rejects.toThrow(/private/);
    await expect(
      env.DB.prepare("UPDATE gate_modes SET mode = 'observe' WHERE repo_id = 1").run(),
    ).rejects.toThrow(/private/);
    await setMode(1, "discussion", "off", null);
    await addRepo(2, "other/b", 1, consent);
    await expect(setMode(2, "pr", "observe", null)).rejects.toThrow(/consent/);
  });

  it("refuses a guide that isn't https", async () => {
    await addRepo(1, "PyCalendar/a", 0, null);
    await expect(
      env.DB.prepare("UPDATE gate_repos SET guide_url = 'http://example.org'").run(),
    ).rejects.toThrow(/CHECK/);
  });

  it("marks the repos stored before 0004 public, with no guide", async () => {
    const [before, registry] = [
      env.TEST_MIGRATIONS.filter((m) => m.name < "0004"),
      env.TEST_MIGRATIONS.filter((m) => m.name.startsWith("0004")),
    ];
    expect(registry).toHaveLength(1);
    await reset();
    await applyD1Migrations(env.DB, before);
    await addRepo(1, "PyCalendar/a", 0, null);
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    expect(await env.DB.prepare("SELECT public, guide_url FROM gate_repos").first()).toEqual({
      public: 1,
      guide_url: null,
    });
  });

  it("records whether pycal.org lists a repo, unknown until it's checked", async () => {
    await addRepo(1, "PyCalendar/a", 0, null);
    const listed = () => env.DB.prepare("SELECT in_packages FROM gate_repos").first("in_packages");
    expect(await listed()).toBeNull();
    for (const value of [0, 1, null]) {
      await env.DB.prepare("UPDATE gate_repos SET in_packages = ?").bind(value).run();
      expect(await listed()).toBe(value);
    }
    await expect(env.DB.prepare("UPDATE gate_repos SET in_packages = 2").run()).rejects.toThrow(
      /CHECK/,
    );
  });

  it("counts gate outcomes per day, repo, kind and subject", async () => {
    const bump = (outcome: string) =>
      env.DB.prepare(
        `INSERT INTO gate_daily (day, repo_id, kind, subject, outcome, n) VALUES ('2026-12-08', 1, 'pr', 'item', ?, 1)
         ON CONFLICT (day, repo_id, kind, subject, outcome) DO UPDATE SET n = n + 1`,
      )
        .bind(outcome)
        .run();
    await bump("closed");
    await bump("closed");
    await expect(bump("ignored")).rejects.toThrow(/CHECK/);
    const row = await env.DB.prepare("SELECT n FROM gate_daily WHERE outcome = 'closed'").first();
    expect(row).toEqual({ n: 2 });
  });

  it("counts honeypot hits with no id columns", async () => {
    const hit = () =>
      env.DB.prepare(
        `INSERT INTO honeypot_daily (day, hits) VALUES ('2026-12-08', 1)
         ON CONFLICT (day) DO UPDATE SET hits = hits + 1`,
      ).run();
    await hit();
    await hit();
    expect(await env.DB.prepare("SELECT * FROM honeypot_daily").first()).toEqual({
      day: "2026-12-08",
      hits: 2,
    });
  });

  it("accepts a reopen op in the outbox", async () => {
    await env.DB.prepare(
      "INSERT INTO github_ops (kind, payload, next_at, created_at) VALUES ('reopen', '{}', ?, ?)",
    )
      .bind(NOW, NOW)
      .run();
    await expect(
      env.DB.prepare(
        "INSERT INTO github_ops (kind, payload, next_at, created_at) VALUES ('invite', '{}', ?, ?)",
      )
        .bind(NOW, NOW)
        .run(),
    ).rejects.toThrow(/CHECK/);
  });

  it("lets issue #7 and discussion #7 in one repo both be recorded", async () => {
    await addCommented("issue").run();
    await addCommented("discussion").run();
    await expect(addCommented("issue").run()).rejects.toThrow(/UNIQUE/);
  });

  it("keeps a ban's confirmation, case reference and key id in shape (plan 3.31)", async () => {
    const insert = (
      caseRef: string,
      confirmedBy: string | null,
      confirmedAt: string | null,
      pepper: string | null,
    ) =>
      env.DB.prepare(
        `INSERT INTO bans (id_mac, basis, clause, ladder_level, case_ref, conduct_date, created_at,
           created_by_pid, confirmed_by_pid, confirmed_at, appeal_until, pepper_id)
         VALUES ('n', 'coc', 'coc.x', 4, ?, ?, ?, 'p1', ?, ?, ?, ?)`,
      )
        .bind(caseRef, NOW, NOW, confirmedBy, confirmedAt, NOW, pepper)
        .run();
    await expect(insert("someone's name", null, null, "k")).rejects.toThrow(/bans:/);
    await expect(insert("CASE-2026-001", "p2", null, "k")).rejects.toThrow(/bans:/);
    await expect(insert("CASE-2026-001", null, null, null)).rejects.toThrow(/bans:/);
    await insert("CASE-2026-001", null, null, "k");
  });

  it("does not allow a ban to be confirmed by the admin who proposed it", async () => {
    await expect(
      env.DB.prepare(
        `INSERT INTO bans (id_mac, basis, clause, ladder_level, case_ref, conduct_date, created_at,
           created_by_pid, confirmed_by_pid, confirmed_at, appeal_until, pepper_id)
         VALUES ('m', 'coc', 'coc.x', 4, 'CASE-2026-001', ?, ?, 'p1', 'p1', ?, ?, 'k')`,
      )
        .bind(NOW, NOW, NOW, NOW)
        .run(),
    ).rejects.toThrow(/CHECK/);
  });
});
