import type { Env } from "../env";
import { agreementReads, agreementsOf, hasAgreed } from "../lib/agreement";
import {
  type CancelReason,
  cancelOp,
  type GateAction,
  leaseEnd,
  OPS_PER_RUN,
  sendAction,
  settleOp,
} from "../lib/enforce";
import { type ItemRef, itemKey, modeKey } from "../lib/gate";
import type { Clock } from "../lib/github-app";

/** An op the claim took, as it returns it. */
interface Claimed {
  id: number;
  payload: string;
  attempts: number;
  result_ref: string | null;
}

/**
 * Takes up to `?3` due closes, soonest first, and holds each until `?1`, so neither
 * another run nor a webhook sends it meanwhile. A webhook queues its op already held.
 */
const CLAIM = `UPDATE github_ops SET next_at = ?1
  WHERE id IN (
    SELECT id FROM github_ops WHERE kind = 'gate_action' AND status = 'queued' AND next_at <= ?2
    ORDER BY next_at LIMIT ?3)
  RETURNING id, payload, attempts, result_ref`;

/** The checks each op must still pass before it's sent: what may have changed since it was queued. */
function recheckReads(db: D1Database, actions: GateAction[], now: string) {
  return [
    db.prepare("SELECT repo_id, kind FROM gate_modes WHERE mode = 'enforce'"),
    db
      .prepare(
        `SELECT repo_id, kind, number FROM gate_items WHERE outcome = 'overridden'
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
 * enforcing, its author has agreed or a maintainer reopened the item. Three D1 round
 * trips: the claim, the checks, and one write with every result. Returns how many it sent.
 */
export async function runOps(env: Env, now: string, clock: Clock): Promise<number> {
  const db = env.DB;
  const { results: claimed } = await db
    .prepare(CLAIM)
    .bind(leaseEnd(now), now, OPS_PER_RUN)
    .all<Claimed>();
  if (claimed.length === 0) return 0;
  const ops = claimed.map((op) => ({ ...op, action: JSON.parse(op.payload) as GateAction }));
  const [modes, overrides, ...people] = await db.batch(
    recheckReads(
      db,
      ops.map((op) => op.action),
      now,
    ),
  );
  const enforced = new Set(((modes?.results ?? []) as unknown as ItemRef[]).map(modeKey));
  const overridden = new Set(((overrides?.results ?? []) as unknown as ItemRef[]).map(itemKey));
  const agreementOf = agreementsOf(people);
  const dropped = (a: GateAction): CancelReason | null => {
    if (!enforced.has(modeKey(a))) return "not-enforced";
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
    writes.push(settleOp(db, { id: op.id }, op.attempts, result, new Date().toISOString()));
    if (result.error === null) sent++;
  }
  await db.batch(writes);
  return sent;
}
