import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  type AuditHead,
  type AuditRow,
  auditStatements,
  canonicalJson,
  GENESIS,
  GENESIS_HEAD,
  readHead,
  verifyRows,
  withAudit,
} from "../src/lib/audit";
import { NOW, settingValue } from "./helpers";

async function allRows(): Promise<AuditRow[]> {
  const { results } = await env.DB.prepare("SELECT * FROM audit_log ORDER BY seq").all<AuditRow>();
  return results;
}

/** Appends one system entry per action through withAudit. */
function record(...actions: string[]) {
  return withAudit(env.DB, NOW, () => ({
    statements: [],
    entries: actions.map((action) => ({ actor: "system", action })),
  }));
}

/** Builds, without running, the statements for one system entry after `head`. */
async function entryAfter(head: AuditHead, action: string) {
  const { statements } = await auditStatements(env.DB, head, [{ actor: "system", action }], NOW);
  return statements;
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
    await withAudit(env.DB, NOW, () => ({
      statements: [],
      entries: [
        { actor: "system", action: "doc.published", data: { doc: "coc", version: 1 } },
        { actor: "pid:ab", action: "agreement.signed", subject: "ab", data: { doc: "coc" } },
      ],
    }));
    const rows = await allRows();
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
    const change = env.DB.prepare("UPDATE settings SET value = '99' WHERE key = 'resign_days'");
    const stale = await entryAfter(GENESIS_HEAD, "settings.changed");
    await expect(env.DB.batch([change, ...stale])).rejects.toThrow();
    expect(await settingValue("resign_days")).toBe("30");
  });

  it("retries when another writer moved the head", async () => {
    let calls = 0;
    await withAudit(env.DB, NOW, async () => {
      calls++;
      if (calls === 1) {
        // A concurrent writer lands between our head read and our batch.
        await env.DB.batch(await entryAfter(await readHead(env.DB), "race"));
      }
      return { statements: [], entries: [{ actor: "system", action: "mine" }] };
    });
    expect(calls).toBe(2);
    const rows = await allRows();
    expect(rows.map((r) => r.action)).toEqual(["race", "mine"]);
    expect(await verifyRows(rows, GENESIS_HEAD)).toEqual({ ok: true, checked: 2 });
  });

  it("is append-only", async () => {
    await record("a");
    await expect(env.DB.prepare("UPDATE audit_log SET action = 'b'").run()).rejects.toThrow(
      /append-only/,
    );
    await expect(env.DB.prepare("DELETE FROM audit_log").run()).rejects.toThrow(/append-only/);
  });

  it("verification reports where the chain breaks and how many rows passed", async () => {
    await record("a", "b", "c");
    const rows = await allRows();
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
