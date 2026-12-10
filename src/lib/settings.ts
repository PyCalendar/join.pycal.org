/** The rows of the settings table the code reads or writes, by name. */
export const SETTINGS = {
  resignDays: "resign_days",
  graceDays: "grace_days",
  /** Says alerts stopped, and since when (plan 3.23 c). */
  matrixBrokenSince: "matrix_broken_since",
  /** The security checks' last-seen states (plan 3.25, 3.1); a missing row is the clean state. */
  ownersCheck: "check:owners",
  invitationsCheck: "check:invitations",
  /** The watched repo the collaborator check looked at last; the next run takes the one after it. */
  repoTurn: "check:turn",
  /** When the daily checks last ran in full, every change they found stored. */
  dailyDone: "check:daily",
  /** The alert room's drift: since when and what, or no row while the room is as it should be. */
  roomCheck: "check:room",
} as const;

export type SettingKey = (typeof SETTINGS)[keyof typeof SETTINGS];

/** What every security check's row starts with. */
export const CHECK_PREFIX = "check:";

/** The row holding a watched repo's collaborator baseline (plan 3.25, 3.1). */
export type RepoCheckKey = `${typeof CHECK_PREFIX}repo:${string}`;

export function repoCheckKey(fullName: string): RepoCheckKey {
  return `${CHECK_PREFIX}repo:${fullName}`;
}

/** A setting's value as an SQL subquery, NULL when it isn't set, for statements that read it with their data. */
export function settingSql(key: SettingKey): string {
  return `(SELECT value FROM settings WHERE key = '${key}')`;
}

/** Reads a setting, for a batch: one row whose `value` is null when it isn't set. */
export function settingRead(db: D1Database, key: SettingKey): D1PreparedStatement {
  return db.prepare(`SELECT ${settingSql(key)} AS value`);
}

/** Sets a setting, adding it when it isn't there, or removes it when `value` is null. */
export function settingWrite(
  db: D1Database,
  key: SettingKey | RepoCheckKey,
  value: string | null,
): D1PreparedStatement {
  if (value === null) return db.prepare("DELETE FROM settings WHERE key = ?").bind(key);
  return db
    .prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    )
    .bind(key, value);
}
