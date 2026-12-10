/** The rows of the settings table the code reads or writes, by name. */
export const SETTINGS = {
  resignDays: "resign_days",
  graceDays: "grace_days",
  /** Says alerts stopped, and since when (plan 3.23 c). */
  matrixBrokenSince: "matrix_broken_since",
} as const;

export type SettingKey = (typeof SETTINGS)[keyof typeof SETTINGS];

/** A setting's value as an SQL subquery, NULL when it isn't set, for statements that read it with their data. */
export function settingSql(key: SettingKey): string {
  return `(SELECT value FROM settings WHERE key = '${key}')`;
}

/** Reads a setting, for a batch: one row whose `value` is null when it isn't set. */
export function settingRead(db: D1Database, key: SettingKey): D1PreparedStatement {
  return db.prepare(`SELECT ${settingSql(key)} AS value`);
}
