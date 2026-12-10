import { BEHIND, derivedStates, type Timing, transition } from "../lib/agreement";
import { withAudit } from "../lib/audit";
import { rowsOf } from "../lib/d1";

/**
 * Transitions stored per run, each an UPDATE and an audit row, keeping the job within its
 * share of the cron's D1 statements (plan 3.22 addendum A, 3.25, 3.3).
 */
export const TIMERS_PER_RUN = 3;

/** A person whose stored state is behind the derived one. */
type Due = Timing & { subject_id: number; pid: string };

const DUE = `${derivedStates("1")}
  SELECT t.subject_id, s.pid, t.state, t.removed_reason, t.derived, t.deadline, t.lapse_at, t.docs
  FROM states t JOIN subjects s ON s.id = t.subject_id
  WHERE ${BEHIND}
  ORDER BY t.subject_id LIMIT ?2`;

/**
 * Stores the timer transitions the clock has made since the last run, up to
 * TIMERS_PER_RUN, each with its audit row, and returns how many it stored. Requests
 * derive who has agreed themselves, so a late run only delays the log. Stored lapses
 * stay lapses: raising `grace_days` later reaches only people not yet stored as lapsed.
 * The audit chain serialises writers: when another write lands first, it refuses this
 * run's batch as a whole and `withAudit` reads and decides again, so an overlapping run
 * stores nothing twice. The UPDATE also checks the state it read.
 */
export function runTimers(db: D1Database, now: string): Promise<number> {
  return withAudit(db, now, [db.prepare(DUE).bind(now, TIMERS_PER_RUN)], ([found]) => {
    const due = rowsOf<Due>(found);
    const moves = due.flatMap((d) => {
      const move = transition(d.pid, d);
      return move ? [{ d, ...move }] : [];
    });
    if (moves.length === 0) return { result: 0 };
    const statements = moves.map(({ d, stored }) =>
      db
        .prepare(
          `UPDATE memberships SET state = ?1, removed_reason = ?2, deadline_at = ?3, state_since = ?4
           WHERE subject_id = ?5 AND state = ?6`,
        )
        .bind(stored.state, stored.reason, stored.deadline, now, d.subject_id, d.state),
    );
    return { result: moves.length, change: { statements, entries: moves.map((m) => m.entry) } };
  });
}
