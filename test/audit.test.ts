import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  AUDIT_ATTEMPTS,
  type AuditEntry,
  type AuditHead,
  auditStatements,
  canonicalJson,
  GENESIS,
  GENESIS_HEAD,
  readHead,
  verifyRows,
  withAudit,
} from "../src/lib/audit";
import { SETTINGS, settingRead } from "../src/lib/settings";
import { auditRows, expectAppendOnly, NOW, setSetting, settingValue } from "./helpers";

const mine: AuditEntry = { actor: "system", action: "mine" };

/** A withAudit decision that writes only audit entries. */
function only(entries: AuditEntry[]) {
  return { result: undefined, change: { statements: [], entries } };
}

/** Appends one system entry per action through withAudit. */
function record(...actions: string[]) {
  return withAudit(env.DB, NOW, [], () =>
    only(actions.map((action) => ({ actor: "system", action }))),
  );
}

/** Builds, without running, the statements for one system entry after `head`. */
function entryAfter(head: AuditHead, action: string) {
  return auditStatements(env.DB, head, [{ actor: "system", action }], NOW);
}

describe("canonicalJson", () => {
  it("sorts keys at every level", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[1,{"x":1,"y":2}]},"b":1}',
    );
  });

  it("rejects non-finite numbers", () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow();
  });
});

describe("audit chain", () => {
  it("starts at genesis and chains entries", async () => {
    expect(await readHead(env.DB)).toEqual(GENESIS_HEAD);
    await withAudit(env.DB, NOW, [], () =>
      only([
        { actor: "system", action: "doc.published", data: { doc: "coc", version: 1 } },
        { actor: "pid:ab", action: "agreement.signed", subject: "ab", data: { doc: "coc" } },
      ]),
    );
    const rows = await auditRows();
    expect(rows.map((r) => r.seq)).toEqual([1, 2]);
    expect(rows[0]?.prev_hash).toBe(GENESIS);
    expect(rows[1]?.prev_hash).toBe(rows[0]?.hash);
    expect(await verifyRows(rows, GENESIS_HEAD)).toEqual({ ok: true, checked: 2 });
  });

  it("aborts a wrong prev_hash or a skipped seq", async () => {
    await record("a");
    const head = await readHead(env.DB);
    for (const bad of [
      { ...head, hash: "f".repeat(64) },
      { ...head, seq: head.seq + 1 },
    ]) {
      await expect(env.DB.batch(await entryAfter(bad, "b"))).rejects.toThrow(
        /audit chain violation/,
      );
    }
  });

  it("rolls back the state change when the audit insert fails", async () => {
    await record("a");
    const change = setSetting(SETTINGS.resignDays, 99);
    const stale = await entryAfter(GENESIS_HEAD, "settings.changed");
    await expect(env.DB.batch([change, ...stale])).rejects.toThrow();
    expect(await settingValue(SETTINGS.resignDays)).toBe("30");
  });

  it("retries when another writer moved the head", async () => {
    let calls = 0;
    await withAudit(env.DB, NOW, [], async () => {
      calls++;
      if (calls === 1) {
        // A concurrent writer lands between our head read and our batch.
        await env.DB.batch(await entryAfter(await readHead(env.DB), "race"));
      }
      return only([mine]);
    });
    expect(calls).toBe(2);
    const rows = await auditRows();
    expect(rows.map((r) => r.action)).toEqual(["race", "mine"]);
    expect(await verifyRows(rows, GENESIS_HEAD)).toEqual({ ok: true, checked: 2 });
  });

  it("writes audit rows before the change, so a lost race fails on the chain", async () => {
    // The change would fail on its own (the key exists), but the chain check runs first,
    // so every attempt is a retryable conflict until withAudit gives up.
    const clash = env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, '1')").bind(
      SETTINGS.resignDays,
    );
    let calls = 0;
    const attempt = withAudit(env.DB, NOW, [], async () => {
      calls++;
      await env.DB.batch(await entryAfter(await readHead(env.DB), `race-${calls}`));
      return { result: undefined, change: { statements: [clash], entries: [mine] } };
    });
    await expect(attempt).rejects.toThrow(/audit chain violation/);
    expect(calls).toBe(AUDIT_ATTEMPTS);
  });

  it("passes the caller's reads to build and writes nothing without a change", async () => {
    const read = settingRead(env.DB, SETTINGS.resignDays);
    const value = await withAudit(env.DB, NOW, [read], ([result]) => ({
      result: result?.results[0],
    }));
    expect(value).toEqual({ value: await settingValue(SETTINGS.resignDays) });
    expect(await auditRows()).toEqual([]);
  });

  it("refuses a change with no audit entry", async () => {
    const change = { statements: [env.DB.prepare("DELETE FROM sessions")], entries: [] };
    await expect(withAudit(env.DB, NOW, [], () => ({ result: undefined, change }))).rejects.toThrow(
      /at least one entry/,
    );
  });

  it("is append-only", async () => {
    await record("a");
    await expectAppendOnly("audit_log", "action");
  });

  it("verification reports where the chain breaks and how many rows passed", async () => {
    await record("a", "b", "c");
    const rows = await auditRows();
    const tampered = rows.map((r) => (r.seq === 2 ? { ...r, data: '{"x":1}' } : r));
    expect(await verifyRows(tampered, GENESIS_HEAD)).toEqual({
      ok: false,
      checked: 1,
      brokenAt: 2,
    });
    expect(await verifyRows(rows.slice(1), GENESIS_HEAD)).toEqual({
      ok: false,
      checked: 0,
      brokenAt: 2,
    });
  });
});
