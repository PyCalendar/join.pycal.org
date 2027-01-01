// Suspensions and bans under the Code of Conduct (plan 3.31). A ban is kept under a keyed
// fingerprint of the GitHub id, never the id itself, so deleting someone's data can't
// clear it and nothing in the table names them without BAN_PEPPER.
import { BANS, isBanClause } from "../config";
import { copy, fillText } from "../copy";
import type { Env } from "../env";
import { hmacSha256Hex, sha256Hex } from "./crypto";
import { DAY_MS } from "./time";

/** A row of the bans table, as 0001 and 0007 define it. */
export interface BanRow {
  id_mac: string;
  basis: "coc" | "ai_policy";
  clause: string;
  ladder_level: 3 | 4;
  case_ref: string;
  conduct_date: string;
  created_at: string;
  expires_at: string | null;
  created_by_pid: string;
  confirmed_by_pid: string | null;
  confirmed_at: string | null;
  appeal_until: string;
  appeal_outcome: "upheld" | "reduced" | "lifted" | null;
  appeal_received_at: string | null;
  pepper_id: string;
}

/** Where a ban stands: waiting for a second admin, in force, or over but still appealable. */
export type BanState = "proposed" | "active" | "ended";

/** A pepper shorter than this isn't used: proposals refuse and the admin pages say so. */
export const MIN_PEPPER_LENGTH = 32;

/** What every fingerprint is made of, so a change of scheme can't match old rows. */
const MAC_PREFIX = "ban-v1|";

/** Whether a ban is in force at the time bound as `?`, in SQL (plan 3.31, 2.1). */
export const ACTIVE_BAN = "(confirmed_at IS NOT NULL AND (expires_at IS NULL OR expires_at > ?))";

/** The usable peppers: the current one first, then the previous one while bans move. */
function peppers(env: Env): string[] {
  return [env.BAN_PEPPER, env.BAN_PEPPER_PREVIOUS].filter(
    (p): p is string => typeof p === "string" && p.length >= MIN_PEPPER_LENGTH,
  );
}

/** Whether bans can be recorded and applied: BAN_PEPPER is set and long enough. */
export function pepperReady(env: Env): boolean {
  return typeof env.BAN_PEPPER === "string" && env.BAN_PEPPER.length >= MIN_PEPPER_LENGTH;
}

/** Which pepper made a fingerprint: a short hash of it, never the pepper. */
export async function pepperId(pepper: string): Promise<string> {
  return (await sha256Hex(`ban-pepper-id|${pepper}`)).slice(0, 16);
}

const encoder = new TextEncoder();

/** The fingerprint of `githubId` under `pepper`. */
export function macWith(pepper: string, githubId: number): Promise<string> {
  return hmacSha256Hex(encoder.encode(pepper), `${MAC_PREFIX}${githubId}`);
}

/** Every fingerprint `githubId` may be kept under: none while BAN_PEPPER is unset. */
export function banMacs(env: Env, githubId: number): Promise<string[]> {
  return Promise.all(peppers(env).map((p) => macWith(p, githubId)));
}

/** The fingerprint and pepper id a new row for `githubId` is written with, or null. */
export async function currentMac(
  env: Env,
  githubId: number,
): Promise<{ mac: string; pepperId: string } | null> {
  if (!pepperReady(env)) return null;
  return { mac: await macWith(env.BAN_PEPPER, githubId), pepperId: await pepperId(env.BAN_PEPPER) };
}

/** The rows kept under any of `macs`, for a batch. An empty list finds nothing. */
export function bansRead(db: D1Database, macs: string[]): D1PreparedStatement {
  return db
    .prepare("SELECT * FROM bans WHERE id_mac IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(macs));
}

/** Where `ban` stands at `now`. */
export function banState(ban: BanRow, now: string): BanState {
  if (ban.confirmed_at === null) return "proposed";
  return ban.expires_at === null || ban.expires_at > now ? "active" : "ended";
}

/** The ban in force among `rows` at `now`, if any. */
export function activeBan(rows: BanRow[], now: string): BanRow | undefined {
  return rows.find((b) => banState(b, now) === "active");
}

/** When a proposal made at `createdAt` lapses unless a second admin confirms it. */
export function lapsesAt(createdAt: string): string {
  return new Date(Date.parse(createdAt) + BANS.confirmDays * DAY_MS).toISOString();
}

/** `iso` moved by `days` days. */
export function plusDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * DAY_MS).toISOString();
}

/**
 * Deletes proposals nobody confirmed in time, and bans that are over once their appeal
 * window has passed with no appeal waiting (plan 3.31, 2.1 and 2.9). Both follow from
 * dates the log already holds, so neither writes an audit row.
 */
export function purgeBansStatement(db: D1Database, now: string): D1PreparedStatement {
  const lapsed = new Date(Date.parse(now) - BANS.confirmDays * DAY_MS).toISOString();
  return db
    .prepare(
      `DELETE FROM bans WHERE (confirmed_at IS NULL AND created_at <= ?1)
         OR (confirmed_at IS NOT NULL AND expires_at IS NOT NULL AND expires_at <= ?2
             AND appeal_until <= ?2 AND (appeal_received_at IS NULL OR appeal_outcome IS NOT NULL))`,
    )
    .bind(lapsed, now);
}

/** The document a rule is in, as `bans.basis` stores it. */
export function basisOf(clause: string): "coc" | "ai_policy" {
  return clause.startsWith("ai-policy.") ? "ai_policy" : "coc";
}

/** A rule's name and its document, for a sentence; the stored id for one no longer listed. */
export function ruleName(clause: string): string {
  return isBanClause(clause)
    ? fillText(copy.banBasis[basisOf(clause)], { rule: copy.banClauses[clause] })
    : clause;
}
