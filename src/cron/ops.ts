import { isOrgRepo } from "../config";
import type { Env } from "../env";
import { agreementReads, agreementsBySubject, agreementsOf, hasAgreed } from "../lib/agreement";
import { rowsOf } from "../lib/d1";
import {
  type CancelReason,
  type Claimed,
  cancelOp,
  claimDue,
  type GateAction,
  isLastTry,
  OPS_PER_RUN,
  queueOp,
  type ReopenAction,
  type ReopenSkip,
  SKIPPED,
  sendAction,
  sendReopen,
  settleOp,
} from "../lib/enforce";
import {
  countItem,
  type ItemRef,
  itemKey,
  letThrough,
  MODES_WITH_REPOS,
  modeKey,
} from "../lib/gate";
import type { Clock } from "../lib/github-app";
import { alert, itemArgs } from "../lib/matrix";
import { utcDay } from "../lib/time";

/** A claimed op with its payload read: a close, or a reopen (plan 3.32, 2.4). */
type Op =
  | (Claimed & { kind: "gate_action"; action: GateAction })
  | (Claimed & { kind: "reopen"; action: ReopenAction });

/**
 * The checks each op must still pass before it's sent: what may have changed since it was
 * queued. Four statements whatever the mix: each repo's modes and whether it reopens, the
 * items overridden or closed, and the people by GitHub id (closes) or subject (reopens).
 */
function recheckReads(db: D1Database, ops: Op[], now: string) {
  const closes = ops.flatMap((op) => (op.kind === "gate_action" ? [op.action.author_id] : []));
  const reopens = ops.flatMap((op) =>
    op.kind === "reopen" && op.subject_id !== null ? [op.subject_id] : [],
  );
  return [
    db.prepare(
      `SELECT m.repo_id, m.kind, m.mode, r.full_name, r.reopen_on_join, r.status, r.public
       FROM ${MODES_WITH_REPOS}`,
    ),
    db
      .prepare(
        `SELECT repo_id, kind, number, outcome FROM gate_items
         WHERE outcome IN ('overridden', 'closed') AND repo_id IN (SELECT value FROM json_each(?))`,
      )
      .bind(JSON.stringify(ops.map((op) => op.action.repo_id))),
    ...agreementReads(db, closes, now, reopens),
  ];
}

interface ModeState extends ItemRef {
  mode: string;
  full_name: string;
  reopen_on_join: number;
  status: string;
  public: number;
}

/**
 * Sends the ops that are due (plan 3.22, 2.3; 3.32, 2.4): closes the webhook's send or the
 * safety pass left, and reopens people asked for by agreeing. Each is checked again first.
 * A close is dropped when its repo stopped enforcing, its author has agreed or a
 * maintainer reopened the item; one that fails for the last time queues an urgent alert,
 * built only from the item. A reopen is dropped when the repo stopped reopening, the gate
 * didn't close the item, or the person no longer agrees, which a ban always causes. Three
 * D1 round trips: the claim, the checks, and one write with every result. Returns how
 * many it sent.
 */
export async function runOps(env: Env, clock: Clock): Promise<number> {
  const db = env.DB;
  const now = clock.now.toISOString();
  const { results: claimed } = await claimDue(
    db,
    ["gate_action", "reopen"],
    now,
    OPS_PER_RUN,
  ).all<Claimed>();
  if (claimed.length === 0) return 0;
  const ops = claimed.map((op) => ({ ...op, action: JSON.parse(op.payload) })) as Op[];
  const [modes, items, ...people] = await db.batch(recheckReads(db, ops, now));
  const modeRows = rowsOf<ModeState>(modes);
  const enforced = new Set(modeRows.filter((m) => m.mode === "enforce").map(modeKey));
  const reopening = new Set(
    modeRows
      .filter((m) => m.reopen_on_join === 1 && m.status === "installed" && m.public === 1)
      .map((m) => m.repo_id),
  );
  // Reopens go to the repo's name now, not the one it had when the person agreed.
  const nameOf = new Map(modeRows.map((m) => [m.repo_id, m.full_name]));
  const itemRows = rowsOf<ItemRef & { outcome: string }>(items);
  const overridden = new Set(itemRows.filter((i) => i.outcome === "overridden").map(itemKey));
  const gateClosed = new Set(itemRows.filter((i) => i.outcome === "closed").map(itemKey));
  const agreementOf = agreementsOf(people);
  const personOf = agreementsBySubject(people);
  const dropped = (a: GateAction): CancelReason | null => {
    if (!enforced.has(modeKey(a))) return "not-enforced";
    if (overridden.has(itemKey(a))) return "overridden";
    return hasAgreed(agreementOf(a.author_id)) ? "agreed" : null;
  };
  const writes: D1PreparedStatement[] = [];
  const reopened: ItemRef[] = [];
  let sent = 0;
  for (const op of ops) {
    if (op.kind === "reopen") {
      const name = nameOf.get(op.action.repo_id) ?? op.action.full_name;
      const a = { ...op.action, full_name: name };
      const person = op.subject_id === null ? null : personOf(op.subject_id);
      const skip: ReopenSkip | null = !reopening.has(a.repo_id)
        ? "reopen-off"
        : !gateClosed.has(itemKey(a))
          ? "not-gate-closed"
          : person === null || !hasAgreed(person.agreement)
            ? "not-agreed"
            : null;
      const result =
        skip !== null || person === null
          ? { resultRef: op.result_ref, error: `${SKIPPED}${skip}`, skip: skip ?? "not-agreed" }
          : !isOrgRepo(name)
            ? // GitHub is between names for the repo: try again on a later run.
              { resultRef: op.result_ref, error: "renaming" }
            : await sendReopen(env, a, person.githubId, op.result_ref, clock);
      const ts = new Date().toISOString();
      const repo = { repo: { id: a.repo_id }, kind: a.kind };
      // A skip is final: no more tries (plan 3.32, decision 4).
      const final = result.skip !== undefined;
      writes.push(settleOp(db, { id: op.id }, op.attempts, result, ts, final ? [] : undefined));
      if (result.error === null) {
        writes.push(countItem(db, utcDay(ts), repo, "reopened_on_join"));
        reopened.push(a);
        sent++;
      } else if (final || isLastTry(op.attempts)) {
        writes.push(countItem(db, utcDay(ts), repo, "reopen_skipped"));
      }
      continue;
    }
    const reason = dropped(op.action);
    if (reason !== null) {
      writes.push(cancelOp(db, op.id, reason, now));
      continue;
    }
    const result = await sendAction(env, op.action, op.result_ref, clock);
    const ts = new Date().toISOString();
    if (result.error !== null && isLastTry(op.attempts)) {
      const { full_name, kind, number } = op.action;
      const failed = alert("close_failed", {
        ...itemArgs(full_name, kind, number),
        attempts: op.attempts + 1,
      });
      // Before the settle, and only while the op is still queued: one cancelled while it
      // was being sent didn't fail. Due from the run's start, so the run's alerts job,
      // which claims against that time, sends it.
      writes.push(queueOp(db, "matrix_send", failed, ts, now, op.id));
    }
    writes.push(settleOp(db, { id: op.id }, op.attempts, result, ts));
    if (result.error === null) sent++;
  }
  // No longer closed by the gate, so if a maintainer closes one, its author can't undo that.
  if (reopened.length > 0) writes.push(letThrough(db, reopened));
  await db.batch(writes);
  return sent;
}
