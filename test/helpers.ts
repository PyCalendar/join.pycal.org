import { env } from "cloudflare:test";

export const NOW = "2026-12-03T12:00:00Z";

export function settingValue(key: string) {
  return env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first("value");
}
