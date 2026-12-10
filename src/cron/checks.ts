import type { Env } from "../env";
import { type AuditEntry, CHECKS_ACTOR, withAuditOrPlain } from "../lib/audit";
import { queueOp } from "../lib/enforce";
import {
  type Clock,
  orgInvitations,
  orgOwners,
  repoCollaborators,
  type WatchedRepo,
} from "../lib/github-app";
import { type Alert, alert, roomFlags } from "../lib/matrix";
import {
  acceptedBaseline,
  type Checked,
  checkedOf,
  checksRead,
  expectedOwners,
  ownerDrift,
  parseBaseline,
  type RoomWatch,
  roomDrift,
  roomWatch,
  type StateHash,
  stateHasher,
  writersOf,
} from "../lib/security";
import {
  type RepoCheckKey,
  repoCheckKey,
  SETTINGS,
  type SettingKey,
  settingWrite,
} from "../lib/settings";
import { DAY_MS, HOUR_MS } from "../lib/time";

/** The job's share of the cron's D1 statements, the audit head and the read included (plan 3.25, 3.3). */
export const CHECK_STATEMENTS = 6;

/**
 * The UTC hour from which a day's run also checks invitations and the alert room: the
 * hour after the digest's, so that run stays light (plan 3.25, 3.3).
 */
export const DAILY_CHECKS_HOUR = 1;

/**
 * How long after the daily checks last ran in full they're due again: a day less the
 * hour between runs, so the run at the same hour the next day finds them due.
 */
export const DAILY_GAP_MS = DAY_MS - HOUR_MS;

/** A change to a check's row: its new value (null removes it), and what the change raises. */
interface Change {
  value: string | null;
  alert?: Alert;
  entry?: Omit<AuditEntry, "actor">;
}

/** What one check found: its row, and how it changes from the row's last value, if it does. */
interface Finding {
  key: SettingKey | RepoCheckKey;
  change(previous: string | null): Change | null;
}

/**
 * A finding whose row holds `value`, none while all is well. A change is audited, and
 * alerts unless it's back to all being well.
 */
function stateFinding(
  key: SettingKey,
  value: string | null,
  raised: Required<Omit<Change, "value">>,
): Finding {
  return {
    key,
    change: (previous) =>
      previous === value
        ? null
        : { value, entry: raised.entry, ...(value === null ? {} : { alert: raised.alert }) },
  };
}

/** ORG's owners against EXPECTED_OWNER_IDS, kept as a hash of the ids that differ. */
async function ownersFinding(
  env: Env,
  expected: Set<number>,
  hash: StateHash,
  clock: Clock,
): Promise<Finding> {
  const { unexpected, missing } = ownerDrift(await orgOwners(env, clock), expected);
  const counts = { unexpected: unexpected.length, missing: missing.length };
  const differs = counts.unexpected + counts.missing > 0;
  return stateFinding(
    SETTINGS.ownersCheck,
    differs ? await hash([unexpected.map((o) => o.id), missing]) : null,
    {
      alert: alert("owners_changed", counts),
      entry: { action: "security.owners_changed", data: counts },
    },
  );
}

/**
 * Who can write to `repo`, directly or through a team, against its accepted baseline. The
 * first look takes what it finds as the baseline, audited, with no alert. After that, a
 * change is recorded once, and alerts unless it's back to what was accepted.
 */
async function repoFinding(
  env: Env,
  repo: WatchedRepo,
  hash: StateHash,
  clock: Clock,
): Promise<Finding> {
  const found = await writersOf(await repoCollaborators(env, repo, clock), hash);
  return {
    key: repoCheckKey(repo.full_name),
    change(previous) {
      const kept = parseBaseline(previous);
      if (kept === null) {
        return {
          value: acceptedBaseline(found),
          entry: {
            action: "security.baseline_recorded",
            data: { repo: repo.full_name, writers: found.writers },
          },
        };
      }
      if (kept.seen === found.sha) return null;
      const data = { repo: repo.full_name, before: kept.writers, after: found.writers };
      return {
        value: JSON.stringify({ ...kept, seen: found.sha }),
        ...(found.sha === kept.sha ? {} : { alert: alert("write_access_changed", data) }),
        entry: { action: "security.collaborators_changed", data },
      };
    },
  };
}

/** ORG's pending invitations, kept as a hash of their ids by role; the alert has only counts. */
async function invitationsFinding(env: Env, hash: StateHash, clock: Clock): Promise<Finding> {
  const ids = await orgInvitations(env, clock);
  const counts = { owners: ids.owners.length, others: ids.others.length };
  const pending = counts.owners + counts.others > 0;
  return stateFinding(SETTINGS.invitationsCheck, pending ? await hash(ids) : null, {
    alert: alert("invitations_changed", counts),
    entry: { action: "security.invitations_changed", data: counts },
  });
}

/**
 * The alert room against plan 3.11's target. Its drift never alerts in the room it's
 * about: it shows on the admin pages, since when it began (plan 3.25, 3.1).
 */
async function roomFinding(watch: RoomWatch, now: string): Promise<Finding> {
  const flags = await roomFlags(watch.config, watch.bot, watch.people);
  return {
    key: SETTINGS.roomCheck,
    change(previous) {
      const drift = roomDrift(previous);
      if (JSON.stringify(drift?.flags ?? []) === JSON.stringify(flags)) return null;
      return {
        value: flags.length === 0 ? null : JSON.stringify({ since: drift?.since ?? now, flags }),
        entry: { action: "security.room_drift", data: { flags } },
      };
    },
  };
}

/**
 * The collaborator check's `check:turn` row: the repo it looked at last, and `retry` when
 * that read failed for the first time, so the next run tries the same repo once more.
 */
interface Turn {
  repo: string;
  retry?: true;
}

/** The repo whose turn it is after `last`: the same one when it's to be retried. */
function repoAfter(repos: WatchedRepo[], last: Turn | undefined): WatchedRepo | undefined {
  const at = repos.findIndex((r) => r.full_name === last?.repo);
  return repos[last?.retry && at >= 0 ? at : (at + 1) % repos.length];
}

/** What a run's checks found, and what it records once all of it is stored. */
interface Looked {
  found: Finding[];
  /** The collaborator check's new `check:turn` row, when it looked at a repo. */
  turn: string | undefined;
  /** Whether the daily checks were due and none of them failed. */
  daily: boolean;
}

/** Whether the daily checks are due at `now`, after last running in full at `done`. */
function dailyDue(now: Date, done: string | undefined): boolean {
  if (now.getUTCHours() < DAILY_CHECKS_HOUR) return false;
  return done === undefined || now.getTime() - Date.parse(done) >= DAILY_GAP_MS;
}

/**
 * Runs the checks due at `clock`, in the order their changes get the run's statements:
 * owners, then the repo whose turn it is, then, when they're due, invitations and the
 * room. A check whose setting is unset is skipped. One that fails is left out, with its
 * error added to `failed`. A repo whose read fails is tried again by the next run, once,
 * so a repo that stays broken doesn't hold up the rest.
 */
async function look(
  env: Env,
  clock: Clock,
  { repos, checks }: Checked,
  failed: unknown[],
): Promise<Looked> {
  const expected = expectedOwners(env);
  const hash = stateHasher(env);
  const room = roomWatch(env);
  const kept = checks[SETTINGS.repoTurn];
  const last = kept === undefined ? undefined : (JSON.parse(kept) as Turn);
  const repo = repoAfter(repos, last);
  const daily = dailyDue(clock.now, checks[SETTINGS.dailyDone]);
  const owners =
    expected instanceof Set && hash !== null
      ? [() => ownersFinding(env, expected, hash, clock)]
      : [];
  const everyDay = daily
    ? [
        ...(hash === null ? [] : [() => invitationsFinding(env, hash, clock)]),
        ...(room === null ? [] : [() => roomFinding(room, clock.now.toISOString())]),
      ]
    : [];
  const found: Finding[] = [];
  const run = async (due: (() => Promise<Finding>)[]) => {
    let ok = true;
    for (const check of due) {
      try {
        found.push(await check());
      } catch (err) {
        failed.push(err);
        ok = false;
      }
    }
    return ok;
  };
  await run(owners);
  let next: Turn | undefined;
  if (repo !== undefined && hash !== null) {
    const read = await run([() => repoFinding(env, repo, hash, clock)]);
    // A first failure keeps the turn on this repo; a second moves on.
    const retried = last?.retry === true && last.repo === repo.full_name;
    next = { repo: repo.full_name, ...(read || retried ? {} : { retry: true as const }) };
  }
  const dailyRan = await run(everyDay);
  return { found, turn: next && JSON.stringify(next), daily: daily && dailyRan };
}

/**
 * The hourly security checks (plan 3.25): the org's owners and one watched repo's
 * collaborators every run, and invitations and the alert room once a day. Each check
 * keeps its last state in a `check:*` row and records only a change: the row, its alert
 * and its audit row, in one audited write. A change past CHECK_STATEMENTS isn't stored,
 * and then neither the repo's turn nor the daily checks' time moves, so the next run
 * looks again. A failed daily check leaves their time too. GitHub and the room are read
 * once, even when `withAudit` decides again. A failing check doesn't stop the others,
 * and the job still fails so the cron records it. Returns how many changes it stored.
 */
export async function runChecks(env: Env, clock: Clock): Promise<number> {
  const db = env.DB;
  const now = clock.now.toISOString();
  const failed: unknown[] = [];
  let looked: Promise<Looked> | undefined;
  const stored = await withAuditOrPlain(db, now, [checksRead(db)], async ([read]) => {
    const checked = checkedOf(read);
    looked ??= look(env, clock, checked, failed);
    const { found, turn, daily } = await looked;
    const statements: D1PreparedStatement[] = [];
    const entries: AuditEntry[] = [];
    let changes = 0;
    let dropped = false;
    // What's left of the job's share after the audit head and the read.
    let left = CHECK_STATEMENTS - 2;
    for (const finding of found) {
      const change = finding.change(checked.checks[finding.key] ?? null);
      if (change === null) continue;
      const writes = [
        settingWrite(db, finding.key, change.value),
        ...(change.alert === undefined ? [] : [queueOp(db, "matrix_send", change.alert, now)]),
      ];
      const cost = writes.length + (change.entry === undefined ? 0 : 1);
      if (cost > left) {
        dropped = true;
        continue;
      }
      left -= cost;
      changes++;
      statements.push(...writes);
      if (change.entry !== undefined) entries.push({ ...change.entry, actor: CHECKS_ACTOR });
    }
    const marks = dropped
      ? []
      : [
          ...(turn === undefined ? [] : [settingWrite(db, SETTINGS.repoTurn, turn)]),
          ...(daily ? [settingWrite(db, SETTINGS.dailyDone, now)] : []),
        ];
    // Whatever doesn't fit waits: the next run takes the same repo, or the daily checks again.
    statements.push(...marks.slice(0, left));
    if (entries.length === 0) return { result: changes, plain: statements };
    return { result: changes, change: { statements, entries } };
  });
  if (failed.length > 0) throw new AggregateError(failed, "security checks failed");
  return stored;
}
