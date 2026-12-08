import { sha256Hex } from "./crypto";

export const GENESIS = "genesis-v1";

/** How often withAudit tries its batch before giving up on a moving chain head. */
const AUDIT_ATTEMPTS = 3;

export type AuditValue =
  | string
  | number
  | boolean
  | null
  | AuditValue[]
  | { [k: string]: AuditValue };

export interface AuditEntry {
  actor: string; // 'pid:<hex>' | 'system' | 'github'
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

export function rowHash(r: Omit<AuditRow, "hash">): Promise<string> {
  return sha256Hex(
    [r.prev_hash, String(r.seq), r.ts, r.actor, r.action, r.subject ?? "", r.data].join("\n"),
  );
}

/** Reads the current head of the chain (seq 0 and the genesis value when empty). */
export async function readHead(db: D1Database): Promise<AuditHead> {
  const row = await db
    .prepare("SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1")
    .first<AuditHead>();
  return row ?? { ...GENESIS_HEAD };
}

/**
 * Builds the INSERT statements for a run of audit entries following `head`.
 * They go into the same db.batch() as the state change they describe. If another
 * writer got there first, the audit_chain trigger aborts the whole batch and the
 * caller retries with a fresh head.
 */
export async function auditStatements(
  db: D1Database,
  head: AuditHead,
  entries: AuditEntry[],
  ts: string,
): Promise<{ statements: D1PreparedStatement[]; head: AuditHead }> {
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
  return { statements, head: { seq, hash } };
}

export function isChainConflict(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("audit chain violation") || msg.includes("UNIQUE constraint failed: audit_log")
  );
}

/**
 * Runs `build` (which returns the state-change statements plus audit entries)
 * in one batch, trying again with a fresh head if the audit chain moved underneath it.
 */
export async function withAudit(
  db: D1Database,
  ts: string,
  build: () =>
    | { statements: D1PreparedStatement[]; entries: AuditEntry[] }
    | Promise<{ statements: D1PreparedStatement[]; entries: AuditEntry[] }>,
): Promise<AuditHead> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < AUDIT_ATTEMPTS; attempt++) {
    const head = await readHead(db);
    const { statements, entries } = await build();
    const audit = await auditStatements(db, head, entries, ts);
    try {
      await db.batch([...statements, ...audit.statements]);
      return audit.head;
    } catch (err) {
      if (!isChainConflict(err)) throw err;
      lastErr = err;
    }
  }
  throw lastErr;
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
