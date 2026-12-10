import { isOrgRepo, SITE_REPOS } from "../config";
import type { Env } from "../env";
import { hmacSha256Hex } from "./crypto";
import { firstOf, rowOf } from "./d1";
import { type Account, type Collaborator, mayWrite, type WatchedRepo } from "./github-app";
import { type MatrixConfig, matrixConfig, type RoomFlag } from "./matrix";
import { CHECK_PREFIX } from "./settings";
import { DAY_MS, HOUR_MS } from "./time";

/**
 * How many watched repos are checked every day: the hourly cron takes one per run. Past
 * this, some aren't, and /admin/security says so (plan 3.26, 4.3).
 */
export const REPOS_PER_DAY = DAY_MS / HOUR_MS;

/** The setting listing the owners the owner check expects. */
const OWNER_IDS = "EXPECTED_OWNER_IDS" satisfies keyof Env;

/** A GitHub id as EXPECTED_OWNER_IDS lists it: digits only, no leading zero. */
const GITHUB_ID = /^[1-9]\d*$/;

/** The settings only the security checks read (plan 3.25, 3.2). A check whose setting is unset is skipped. */
const CHECK_SETTINGS = [
  "CHECKS_HASH_KEY",
  OWNER_IDS,
  "MATRIX_BOT_USER",
  "MATRIX_EXPECTED_MEMBERS",
] as const satisfies readonly (keyof Env)[];

/** A comma separated setting as its items, trimmed, without empty ones. */
function listSetting(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

/**
 * The owners' GitHub ids from EXPECTED_OWNER_IDS, null while it's unset, or "malformed"
 * when any entry isn't an id, such as a login or a typo. The owner check is skipped
 * unless it's a set of ids, so a bad setting never alerts the room.
 */
export function expectedOwners(env: Env): Set<number> | null | "malformed" {
  const ids = listSetting(env[OWNER_IDS]);
  if (ids.length === 0) return null;
  return ids.every((id) => GITHUB_ID.test(id)) ? new Set(ids.map(Number)) : "malformed";
}

/** What the room check reads: the room, the bot, and who should be in it. */
export interface RoomWatch {
  config: MatrixConfig;
  bot: string;
  people: string[];
}

/** The room check's settings, or null while any is unset and the check is skipped (plan 3.25, 3.2). */
export function roomWatch(env: Env): RoomWatch | null {
  const config = matrixConfig(env);
  const bot = env.MATRIX_BOT_USER;
  const people = listSetting(env.MATRIX_EXPECTED_MEMBERS);
  return config !== null && bot && people.length > 0 ? { config, bot, people } : null;
}

/** Hashes what a check found, so the check can store it without any id or login. */
export type StateHash = (value: unknown) => Promise<string>;

/**
 * The hash the checks keep in place of who they found (plan 3.25, 3.1), keyed by
 * CHECKS_HASH_KEY so nobody can try every small GitHub id against it. Null while the key
 * is unset, and the checks that hash are skipped.
 */
export function stateHasher(env: Env): StateHash | null {
  if (!env.CHECKS_HASH_KEY) return null;
  const key = new TextEncoder().encode(env.CHECKS_HASH_KEY);
  return (value) => hmacSha256Hex(key, JSON.stringify(value));
}

/** How ORG's owners differ from EXPECTED_OWNER_IDS: owners not expected, and expected ids not listed. */
export interface OwnerDrift {
  unexpected: Account[];
  missing: number[];
}

export function ownerDrift(owners: Account[], expected: Set<number>): OwnerDrift {
  const listed = new Set(owners.map((o) => o.id));
  return {
    unexpected: owners.filter((o) => !expected.has(o.id)).sort((a, b) => a.id - b.id),
    missing: [...expected].filter((id) => !listed.has(id)).sort((a, b) => a - b),
  };
}

/** A repo's collaborators who can write, by id, with the hash and count a baseline keeps. */
export interface Writers {
  people: Collaborator[];
  sha: string;
  writers: number;
}

/** Who of `listed` can write, hashed as sorted (id, role_name) pairs (plan 3.25, 3.1). */
export async function writersOf(listed: Collaborator[], hash: StateHash): Promise<Writers> {
  const people = listed.filter((c) => mayWrite(c.permissions)).sort((a, b) => a.id - b.id);
  return {
    people,
    sha: await hash(people.map((c) => [c.id, c.role_name])),
    writers: people.length,
  };
}

/** A repo's row: the accepted hash and count, and the hash the checks last saw. */
export interface Baseline {
  sha: string;
  writers: number;
  seen: string;
}

/** A repo's row from its stored value, or null when it has none yet. */
export function parseBaseline(value: string | undefined | null): Baseline | null {
  return value == null ? null : (JSON.parse(value) as Baseline);
}

/** The row that accepts `w` as what's expected, and as what the checks last saw. */
export function acceptedBaseline(w: Writers): string {
  return JSON.stringify({ sha: w.sha, writers: w.writers, seen: w.sha } satisfies Baseline);
}

/** The alert room's drift: since when, and how it differs. */
export interface RoomDrift {
  since: string;
  flags: RoomFlag[];
}

/** The room's drift from its row, or null when it has none and the room is as it should be. */
export function roomDrift(value: string | null): RoomDrift | null {
  return value === null ? null : (JSON.parse(value) as RoomDrift);
}

/** What the admin pages say about the checks: settings that are unset or malformed, and the room's drift. */
export interface SecurityTrouble {
  unset: string[];
  malformed: string[];
  drift: RoomDrift | null;
}

/** The checks' trouble, from the room row a `settingRead` found. */
export function securityTrouble(env: Env, room: D1Result | undefined): SecurityTrouble {
  return {
    unset: CHECK_SETTINGS.filter((name) => !env[name]),
    malformed: expectedOwners(env) === "malformed" ? [OWNER_IDS] : [],
    drift: roomDrift(firstOf<{ value: string | null }>(room)?.value ?? null),
  };
}

/** The installed repos and every check's row, in one statement, for a batch. */
export function checksRead(db: D1Database): D1PreparedStatement {
  return db.prepare(
    `SELECT
       (SELECT json_group_array(json_array(full_name, installation_id)) FROM (
          SELECT full_name, installation_id FROM gate_repos
          WHERE status = 'installed' AND public = 1 ORDER BY full_name)) AS repos,
       (SELECT json_group_object(key, value) FROM settings
        WHERE key LIKE '${CHECK_PREFIX}%') AS checks`,
  );
}

/**
 * What `checksRead` found: the watched repos, those PyCal Gate registered and is installed
 * on first, then SITE_REPOS it doesn't, each once (plan 3.26, 4.3); and each check's row
 * by key.
 */
export interface Checked {
  repos: WatchedRepo[];
  checks: Record<string, string>;
}

export function checkedOf(result: D1Result | undefined): Checked {
  const row = rowOf<{ repos: string; checks: string }>(result);
  // A repo waiting for GitHub to name it again can't be asked about meanwhile.
  const installed = (JSON.parse(row.repos) as [string, number][])
    .filter(([name]) => isOrgRepo(name))
    .map(([full_name, installation_id]) => ({ full_name, installation_id }));
  const registered = new Set(installed.map((r) => r.full_name));
  return {
    repos: [
      ...installed,
      ...SITE_REPOS.filter((name) => !registered.has(name)).map((full_name) => ({
        full_name,
        installation_id: null,
      })),
    ],
    checks: JSON.parse(row.checks) as Record<string, string>,
  };
}
