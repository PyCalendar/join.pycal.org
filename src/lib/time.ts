export const SECOND_MS = 1000;
export const MINUTE_MS = 60 * SECOND_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** The ISO timestamp `ms` milliseconds after `time` (before it, when negative). */
export function shiftIso(time: string, ms: number): string {
  return new Date(Date.parse(time) + ms).toISOString();
}

/** `iso` moved `years` calendar years on, in UTC. */
export function addUtcYears(iso: string, years: number): string {
  const d = new Date(iso);
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d.toISOString();
}

/** The UTC day, "2026-12-09", of a timestamp in milliseconds or ISO form. */
export function utcDay(time: number | string): string {
  return new Date(time).toISOString().slice(0, 10);
}

const MONTH = new Intl.DateTimeFormat("en-GB", { month: "long", timeZone: "UTC" });

/** "9 December 2026" for an ISO date or timestamp, in UTC. */
export function utcDate(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTH.format(d)} ${d.getUTCFullYear()}`;
}

/** "9 December 2026, 06:43 UTC" for an ISO timestamp (plan 3.20, 3.5). */
export function utcDateTime(iso: string): string {
  return `${utcDate(iso)}, ${new Date(iso).toISOString().slice(11, 16)} UTC`;
}
