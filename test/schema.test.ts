import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { NOW, settingValue } from "./helpers";

function insertDoc(docId: string, version: number, projectsSha: string | null) {
  return env.DB.prepare(
    `INSERT INTO document_versions (doc_id, version, source_repo, source_path, source_commit,
       content_sha256, html, min_read_seconds, material, published_at, published_by_pid, projects_sha256)
     VALUES (?, ?, 'PyCalendar/pycal.org', 'x', 'abc', 'h', '<p>x</p>', 30, 0, ?, 'pid', ?)`,
  )
    .bind(docId, version, NOW, projectsSha)
    .run();
}

function addSubject() {
  return env.DB.prepare(
    "INSERT INTO subjects (id, github_id, user_key, pid, created_at) VALUES (1, 42, x'00', 'p', ?)",
  )
    .bind(NOW)
    .run();
}

describe("schema", () => {
  it("seeds the published settings", async () => {
    expect(await settingValue("resign_days")).toBe("30");
  });

  it("enforces foreign keys, so erasing a subject removes its signatures", async () => {
    const sign = () =>
      env.DB.prepare(
        "INSERT INTO signatures (subject_id, doc_version_id, signed_at) VALUES (1, 1, ?)",
      )
        .bind(NOW)
        .run();
    await insertDoc("coc", 1, null);
    await expect(sign()).rejects.toThrow(/FOREIGN KEY/);
    await addSubject();
    await sign();
    await env.DB.prepare("DELETE FROM subjects").run();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM signatures").first("n")).toBe(0);
  });

  it("gives a removal reason exactly when a membership is removed", async () => {
    await addSubject();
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

  it("only accepts the three signed documents", async () => {
    await expect(insertDoc("contrib:icalendar", 1, null)).rejects.toThrow(/CHECK/);
    await insertDoc("coc", 1, null);
  });

  it("requires a project list hash on membership terms and nowhere else", async () => {
    await expect(insertDoc("membership-terms", 1, null)).rejects.toThrow(/CHECK/);
    await expect(insertDoc("coc", 2, "abc")).rejects.toThrow(/CHECK/);
    await insertDoc("membership-terms", 1, "abc");
  });

  it("never changes or deletes a published document", async () => {
    await insertDoc("ai-policy", 1, null);
    await expect(env.DB.prepare("UPDATE document_versions SET html = 'y'").run()).rejects.toThrow(
      /append-only/,
    );
    await expect(env.DB.prepare("DELETE FROM document_versions").run()).rejects.toThrow(
      /append-only/,
    );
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
    const ins = (kind: string) =>
      env.DB.prepare(
        "INSERT INTO gate_commented (repo_id, kind, number, commented_at) VALUES (1, ?, 7, ?)",
      )
        .bind(kind, NOW)
        .run();
    await ins("issue");
    await ins("discussion");
    await expect(ins("issue")).rejects.toThrow(/UNIQUE/);
  });

  it("does not allow a ban to be confirmed by the admin who proposed it", async () => {
    await expect(
      env.DB.prepare(
        `INSERT INTO bans (id_mac, basis, clause, ladder_level, case_ref, conduct_date, created_at,
           created_by_pid, confirmed_by_pid, appeal_until)
         VALUES ('m', 'coc', 'coc.x', 4, 'CASE-1', ?, ?, 'p1', 'p1', ?)`,
      )
        .bind(NOW, NOW, NOW)
        .run(),
    ).rejects.toThrow(/CHECK/);
  });
});
