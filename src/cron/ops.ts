import type { Env } from "../env";
import { agreementReads, agreementsOf, hasAgreed } from "../lib/agreement";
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
  sendAction,
  settleOp,
} from "../lib/enforce";
import { type ItemRef, isGateable, itemKey, modeKey, OVERRIDDEN } from "../lib/gate";
import type { Clock } from "../lib/github-app";
import { alert, itemArgs } from "../lib/matrix";

/** The checks each op must still pass before it's sent: what may have changed since it was queued. */
function recheckReads(db: D1Database, actions: GateAction[], now: string) {
  return [
    db.prepare("SELECT repo_id, kind FROM gate_modes WHERE mode = 'enforce'"),
    db
      .prepare(
        `SELECT repo_id, kind, number FROM gate_items WHERE ${OVERRIDDEN}
         AND repo_id IN (SELECT value FROM json_each(?))`,
      )
      .bind(JSON.stringify(actions.map((a) => a.repo_id))),
    ...agreementReads(
      db,
      actions.map((a) => a.author_id),
      now,
    ),
  ];
}

/**
 * Sends the closes that are due (plan 3.22, 2.3): the webhook's that failed, and the
 * safety pass's. Each is checked again first, and dropped when its repo stopped
 * enforcing or left the projects, its author has agreed or a maintainer reopened the item. A close that fails
 * for the last time queues an urgent alert (plan 3.23 a), built only from the item, never
 * from who opened it. Three D1 round trips: the claim, the checks, and one write with
 * every result. Returns how many it sent.
 */
export async function runOps(env: Env, clock: Clock): Promise<number> {
  const db = env.DB;
  const now = clock.now.toISOString();
  const { results: claimed } = await claimDue(db, "gate_action", now, OPS_PER_RUN).all<Claimed>();
  if (claimed.length === 0) return 0;
  const ops = claimed.map((op) => ({ ...op, action: JSON.parse(op.payload) as GateAction }));
  const [modes, overrides, ...people] = await db.batch(
    recheckReads(
      db,
      ops.map((op) => op.action),
      now,
    ),
  );
  const enforced = new Set(rowsOf<ItemRef>(modes).map(modeKey));
  const overridden = new Set(rowsOf<ItemRef>(overrides).map(itemKey));
  const agreementOf = agreementsOf(people);
  const dropped = (a: GateAction): CancelReason | null => {
    // A repo that left the projects isn't gated any more (step 0a).
    if (!isGateable(a.full_name) || !enforced.has(modeKey(a))) return "not-enforced";
    if (overridden.has(itemKey(a))) return "overridden";
    return hasAgreed(agreementOf(a.author_id)) ? "agreed" : null;
  };
  const writes: D1PreparedStatement[] = [];
  let sent = 0;
  for (const op of ops) {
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
  await db.batch(writes);
  return sent;
}
