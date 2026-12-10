import { sha256Hex } from "./crypto";
import { firstOf } from "./d1";

export const GENESIS = "genesis-v1";

/** How often withAudit tries its batch before giving up on a moving chain head. */
export const AUDIT_ATTEMPTS = 3;

export type AuditValue =
  | string
  | number
  | boolean
  | null
  | AuditValue[]
  | { [k: string]: AuditValue };

/** Who did what in the log, besides people, who are `pidActor(pid)`. */
export const TIMERS_ACTOR = "system:timers";
export const GATE_ACTOR = "system:gate";
export const CHECKS_ACTOR = "system:checks";
export const GITHUB_ACTOR = "github";

/** The audit actor for the person with `pid`. */
export function pidActor(pid: string): string {
  return `pid:${pid}`;
}

export interface AuditEntry {
  actor: string; // pidActor(pid), TIMERS_ACTOR, GATE_ACTOR, CHECKS_ACTOR or GITHUB_ACTOR
  action: string;
  subject?: string | null; // pid
  data?: Record<string, AuditValue>;
}

export interface AuditHead {
  seq: number;
  hash: string;
}

/** The head of an empty log. */
export const GENESIS_HEAD: Readonly<AuditHead> = Object.freeze({ seq: 0, hash: GENESIS });

export interface AuditRow {
  seq: number;
  ts: string;
  actor: string;
  action: string;
  subject: string | null;
  data: string;
  prev_hash: string;
  hash: string;
}

/** JSON with object keys sorted at every level, so the same data always hashes the same. */
export function canonicalJson(value: AuditValue): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new Error("audit data must not contain non-finite numbers");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k] as AuditValue)}`).join(",")}}`;
}

function rowHash(r: Omit<AuditRow, "hash">): Promise<string> {
  return sha256Hex(
    [r.prev_hash, String(r.seq), r.ts, r.actor, r.action, r.subject ?? "", r.data].join("\n"),
  );
}

const HEAD_SQL = "SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1";

function headOf(result: D1Result): AuditHead {
  return firstOf<AuditHead>(result) ?? { ...GENESIS_HEAD };
}

/** Reads the current head of the chain (seq 0 and the genesis value when empty). */
export async function readHead(db: D1Database): Promise<AuditHead> {
  return headOf(await db.prepare(HEAD_SQL).all());
}

/**
 * Builds the INSERT statements for a run of audit entries following `head`.
 * They go into the same db.batch() as the state change they describe, ahead of it.
 * If another writer got there first, the audit_chain trigger aborts the whole batch
 * and the caller retries with a fresh head.
 */
export async function auditStatements(
  db: D1Database,
  head: AuditHead,
  entries: AuditEntry[],
  ts: string,
): Promise<D1PreparedStatement[]> {
  const statements: D1PreparedStatement[] = [];
  let { seq, hash } = head;
  for (const e of entries) {
    const row = {
      seq: seq + 1,
      ts,
      actor: e.actor,
      action: e.action,
      subject: e.subject ?? null,
      data: canonicalJson(e.data ?? {}),
      prev_hash: hash,
    };
    const h = await rowHash(row);
    statements.push(
      db
        .prepare(
          "INSERT INTO audit_log (seq, ts, actor, action, subject, data, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(row.seq, row.ts, row.actor, row.action, row.subject, row.data, row.prev_hash, h),
    );
    seq = row.seq;
    hash = h;
  }
  return statements;
}

function isChainConflict(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("audit chain violation") || msg.includes("UNIQUE constraint failed: audit_log")
  );
}

/** State-change statements and the audit entries that describe them. */
interface AuditedChange {
  statements: D1PreparedStatement[];
  entries: AuditEntry[];
}

/** What `build` decided: the result for the caller, and the change to write, if any. */
export interface Decision<T> {
  result: T;
  change?: AuditedChange;
}

/**
 * Reads the chain head together with `reads` in one batch, lets `build` decide from
 * the read results, and writes its change in a second batch with the audit rows first.
 * A concurrent writer that got there first makes the chain trigger abort the whole
 * batch, before any state change runs, so every audited change is serialized by the
 * chain. On that conflict it reads and decides again, up to AUDIT_ATTEMPTS times.
 */
export async function withAudit<T>(
  db: D1Database,
  ts: string,
  reads: D1PreparedStatement[],
  build: (results: D1Result[]) => Decision<T> | Promise<Decision<T>>,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < AUDIT_ATTEMPTS; attempt++) {
    const [headResult, ...results] = await db.batch([db.prepare(HEAD_SQL), ...reads]);
    const { result, change } = await build(results);
    if (!change) return result;
    // Without an audit row the batch would not be serialized by the chain head.
    if (change.entries.length === 0) throw new Error("an audited change needs at least one entry");
    const audit = await auditStatements(db, headOf(headResult as D1Result), change.entries, ts);
    try {
      await db.batch([...audit, ...change.statements]);
      return result;
    } catch (err) {
      if (!isChainConflict(err)) throw err;
      lastErr = err;
    }
  }
  throw lastErr;
}

/** A decision for `withAuditOrPlain`: an audited change, or statements needing no audit row. */
export type PlainDecision<T> =
  | (Decision<T> & { plain?: never })
  | { result: T; change?: undefined; plain?: D1PreparedStatement[] };

/**
 * `withAudit` for decisions that may also write statements needing no audit row: those
 * go in a batch of their own when there's no audited change.
 */
export async function withAuditOrPlain<T>(
  db: D1Database,
  ts: string,
  reads: D1PreparedStatement[],
  build: (results: D1Result[]) => Promise<PlainDecision<T>>,
): Promise<T> {
  const { result, plain } = await withAudit(db, ts, reads, async (results) => {
    const { result, change, plain = [] } = await build(results);
    return change ? { result: { result, plain: [] }, change } : { result: { result, plain } };
  });
  if (plain.length > 0) await db.batch(plain);
  return result;
}

export interface VerifyResult {
  ok: boolean;
  checked: number;
  brokenAt?: number;
}

/** Verifies rows in seq order, starting from a known head (an anchor, or genesis). */
export async function verifyRows(rows: AuditRow[], from: AuditHead): Promise<VerifyResult> {
  let prev = from.hash;
  for (const [i, r] of rows.entries()) {
    if (r.seq !== from.seq + i + 1 || r.prev_hash !== prev || (await rowHash(r)) !== r.hash) {
      return { ok: false, checked: i, brokenAt: r.seq };
    }
    prev = r.hash;
  }
  return { ok: true, checked: rows.length };
}
