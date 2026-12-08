import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect } from "vitest";

export const NOW = "2026-12-03T12:00:00Z";
export const ORIGIN = env.PUBLIC_ORIGIN;

export function settingValue(key: string) {
  return env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first("value");
}

/** Checks that the triggers refuse both changing and deleting rows of `table`. */
export async function expectAppendOnly(table: string, column: string) {
  const run = (sql: string) => env.DB.prepare(sql).run();
  await expect(run(`UPDATE ${table} SET ${column} = 'changed'`)).rejects.toThrow(/append-only/);
  await expect(run(`DELETE FROM ${table}`)).rejects.toThrow(/append-only/);
}

/** Sends a GET to the worker without following redirects. */
export function get(path: string, cookie = "") {
  return exports.default.fetch(`${ORIGIN}${path}`, { headers: { cookie }, redirect: "manual" });
}
