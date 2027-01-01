import { CONTACT_EMAIL, fromPath, type Kind } from "../config";
import { copy, fillText } from "../copy";
import type { Env } from "../env";
import type { Decision } from "./audit";
import { hasRows } from "./d1";
import { type Item, itemRef, itemValues } from "./gate";
import { apiCall, GitHubError } from "./github";
import { type Clock, gateToken, itemScope } from "./github-app";
import { ALERT_MAX_AGE_MS, KEPT_UNTIL_SENT } from "./matrix";
import { actingSubject, pidRead } from "./subjects";
import { DAY_MS, HOUR_MS, MINUTE_MS, shiftIso } from "./time";

/** How long an op stays with whoever took it before the cron may take it (plan 3.22, 2.3). */
const OP_LEASE_MS = 15 * MINUTE_MS;
/** The wait before each retry, in hours. An op that fails once more after the last wait is failed. */
export const BACKOFF_HOURS = [1, 2, 4, 8, 16] as const;

/** Whether an op tried `attemptsBefore` times already fails for good if this try fails. */
export function isLastTry(attemptsBefore: number, backoffHours: readonly number[] = BACKOFF_HOURS) {
  return backoffHours[attemptsBefore] === undefined;
}

/** Ops the cron sends per run, keeping a run within the free plan's limits (plan 3.22, 2.3). */
export const OPS_PER_RUN = 4;

/**
 * How far back the hourly safety pass looks (plan 3.22, 2.7). Well inside how long items
 * are kept, so an item it already saw, such as one a maintainer reopened, never looks new.
 */
export const SAFETY_WINDOW_DAYS = 30;

/** How long each record is kept (plan 3.22, 2.8). */
export const KEPT_DAYS = { deliveries: 14, items: 90, ops: 14 } as const;

/** Which comment an item gets: for people who never agreed, or for people who lapsed. */
export type Variant = "first" | "lapsed" | "banned";

/**
 * One close for the outbox. `key` finds the op again after the write that queued it.
 * The login and author id are needed to greet and re-check the author, and are removed
 * once the op is done (plan 3.22, 2.2).
 */
export interface GateAction {
  key: string;
  installation_id: number;
  repo_id: number;
  full_name: string;
  kind: Kind;
  number: number;
  node_id: string;
  login: string;
  author_id: number;
  comment: Variant | null;
  /** Whether the comment links to reopening it once its author agrees (plan 3.32, 2.1). Missing reads as false. */
  reopen?: boolean;
}

export function gateAction(item: Item, comment: Variant | null, reopen = false): GateAction {
  return {
    key: crypto.randomUUID(),
    installation_id: item.installationId,
    ...itemRef(item),
    full_name: item.repo.full_name,
    node_id: item.nodeId,
    login: item.author.login,
    author_id: item.author.id,
    comment,
    reopen,
  };
}

/**
 * One reopen for the outbox (plan 3.32, 2.3): the item, and nothing about the person.
 * The op's `subject_id` names who asked, and deleting their data deletes the op.
 */
export interface ReopenAction {
  key: string;
  installation_id: number;
  repo_id: number;
  full_name: string;
  kind: Kind;
  number: number;
}

/** The key that finds a queued reopen of one item, so one request queues it once. */
export function reopenKey(repoId: number, kind: Kind, number: number): string {
  return `reopen:${repoId}:${kind}:${number}`;
}

/** Why a reopen was dropped instead of sent (plan 3.32, 2.4). */
export const REOPEN_SKIPS = [
  "reopen-off",
  "not-gate-closed",
  "not-agreed",
  "not-author",
  "not-closed",
  "cannot-reopen",
  "gone",
] as const;
export type ReopenSkip = (typeof REOPEN_SKIPS)[number];

/** How `last_error` marks a reopen that was dropped, before its reason. */
export const SKIPPED = "skipped:";

/** When a lease taken at `ts` ends. */
export function leaseEnd(ts: string): string {
  return shiftIso(ts, OP_LEASE_MS);
}

/** The outbox's kinds of op that are sent: closes, alerts (plan 3.23) and reopens (plan 3.32). */
export type OpKind = "gate_action" | "matrix_send" | "reopen";

/**
 * Queues an op of `kind` carrying `payload`, raised at `ts` and sent from `nextAt`. With
 * `whileQueued`, only while that op is still queued.
 */
export function queueOp(
  db: D1Database,
  kind: OpKind,
  payload: object,
  ts: string,
  nextAt = ts,
  whileQueued?: number,
): D1PreparedStatement {
  const guard =
    whileQueued === undefined
      ? ""
      : " WHERE EXISTS (SELECT 1 FROM github_ops WHERE id = ?5 AND status = 'queued')";
  return db
    .prepare(
      `INSERT INTO github_ops (kind, payload, next_at, created_at) SELECT ?1, ?2, ?3, ?4${guard}`,
    )
    .bind(
      kind,
      JSON.stringify(payload),
      nextAt,
      ts,
      ...(whileQueued === undefined ? [] : [whileQueued]),
    );
}

/** The fields that name a close's item in its payload. */
const ITEM_FIELDS = ["repo_id", "kind", "number"] as const;

/** A field of an op's payload, as SQL. */
function payloadField(name: (typeof ITEM_FIELDS)[number]): string {
  return `json_extract(payload, '$.${name}')`;
}

/**
 * A done close's payload: the repo and the item, which are public, and nothing about the
 * person. Alerts carry nothing about anyone (plan 3.23 e), so they keep theirs.
 */
const REDACTED = `CASE WHEN kind = 'gate_action' THEN json_object(
  ${ITEM_FIELDS.map((f) => `'${f}', ${payloadField(f)}`).join(", ")}) ELSE payload END`;

/** The condition for gate closes, of every status. */
export const GATE_OPS = "kind = 'gate_action'";

/** The condition for gate closes still waiting to be sent. */
export const QUEUED_CLOSES = `${GATE_OPS} AND status = 'queued'`;

const SAME_ITEM = `${QUEUED_CLOSES} AND ${ITEM_FIELDS.map((f) => `${payloadField(f)} = ?`).join(" AND ")}`;

/** Why a queued close was dropped instead of sent. */
export type CancelReason = "overridden" | "agreed" | "not-enforced";

/** How `last_error` marks a cancelled op, before its reason. */
const CANCELLED = "cancelled:";

/** The `last_error` of an op cancelled for `reason`. */
export function cancelledAs(reason: CancelReason): string {
  return `${CANCELLED}${reason}`;
}

/** The condition for an op that failed on GitHub, not one that was cancelled. */
export const FAILED_ON_GITHUB = `status = 'failed' AND last_error NOT LIKE '${CANCELLED}%'`;

/** Why an op was cancelled, or null when it failed on GitHub. */
export function cancelReason(lastError: string): CancelReason | null {
  return lastError.startsWith(CANCELLED)
    ? (lastError.slice(CANCELLED.length) as CancelReason)
    : null;
}

/**
 * Cancels the queued ops `where` picks, with `values` bound after the reason and time.
 * A cancelled op is failed with its reason, and a failed op is never due again, so
 * `next_at` keeps when it ended.
 */
function cancel(
  db: D1Database,
  where: string,
  reason: CancelReason,
  ts: string,
  ...values: (number | string)[]
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE github_ops SET status = 'failed', last_error = ?, next_at = ?, payload = ${REDACTED}
       WHERE ${where}`,
    )
    .bind(cancelledAs(reason), ts, ...values);
}

/** Cancels the closes still queued for `item`. */
export function cancelQueued(db: D1Database, item: Item, reason: CancelReason, ts: string) {
  return cancel(db, SAME_ITEM, reason, ts, ...itemValues(item));
}

/** Cancels one queued op by its id. */
export function cancelOp(db: D1Database, id: number, reason: CancelReason, ts: string) {
  return cancel(db, "id = ? AND status = 'queued'", reason, ts, id);
}

/** A finished op as the admin page lists it. A failed op's `next_at` is when it ended. */
export interface EndedOp {
  id: number;
  full_name: string;
  kind: Kind;
  number: number;
  attempts: number;
  last_error: string;
  ended_at: string;
}

/**
 * The ops panel's reads, for the admin page's batch (plan 3.22, 2.10): how many closes
 * are waiting and the soonest due, then every failed or cancelled one still kept.
 */
export function opsReads(db: D1Database): D1PreparedStatement[] {
  return [
    db.prepare(
      `SELECT COUNT(*) AS count, MIN(next_at) AS oldest FROM github_ops WHERE ${QUEUED_CLOSES}`,
    ),
    db.prepare(
      `SELECT o.id, r.full_name, ${payloadField("kind")} AS kind,
         ${payloadField("number")} AS number, o.attempts, o.last_error, o.next_at AS ended_at
       FROM github_ops o JOIN gate_repos r ON r.repo_id = ${payloadField("repo_id")}
       WHERE ${GATE_OPS} AND o.status = 'failed' ORDER BY o.next_at DESC`,
    ),
  ];
}

/** The reads `decideRetry` needs: the op, if it failed on GitHub, and the admin's pid. */
export function retryReads(db: D1Database, id: number, githubId: number) {
  return [
    db
      .prepare(`SELECT 1 FROM github_ops WHERE id = ? AND ${GATE_OPS} AND ${FAILED_ON_GITHUB}`)
      .bind(id),
    pidRead(db, githubId),
  ];
}

/**
 * Queues a failed op again, due now, for one more try, audited as `gate.op_retried`. A
 * cancelled op has no payload left to send, so only ops that failed on GitHub qualify.
 */
export async function decideRetry(
  db: D1Database,
  id: number,
  githubId: number,
  ts: string,
  [op, pidResult]: D1Result[],
): Promise<Decision<boolean>> {
  if (!hasRows(op)) return { result: false };
  const { actor, statements } = await actingSubject(db, githubId, pidResult, ts);
  statements.push(
    db
      .prepare(
        "UPDATE github_ops SET status = 'queued', next_at = ? WHERE id = ? AND status = 'failed'",
      )
      .bind(ts, id),
  );
  return {
    result: true,
    change: {
      statements,
      entries: [{ actor, action: "gate.op_retried", data: { op_id: id } }],
    },
  };
}

/** The text PyCal Gate writes on an item it closes (plan 3.22, 2.5). */
export function gateComment(action: GateAction, variant: Variant, origin: string): string {
  const t = copy.gateComment;
  // No greeting and no explanation for a ban: the moderators tell the person in private.
  if (variant === "banned") return fillText(t.banned, { email: CONTACT_EMAIL });
  // A repo that reopens links to doing so once the author agrees (plan 3.32, 2.1).
  const reopen = action.reopen === true;
  const text = reopen
    ? variant === "first"
      ? t.firstReopen
      : t.lapsedReopen
    : variant === "first"
      ? t.first
      : t.lapsed;
  const lead = fillText(text, {
    login: action.login,
    kind: t.kinds[action.kind],
    link: reopen ? `${origin}${fromPath(action.repo_id, action.kind, action.number)}` : origin,
    new: t.new[action.kind],
    item: t.items[action.kind],
  });
  return variant === "first" ? `${lead}\n\n${t.why}` : lead;
}

/**
 * What sending an op did: what it left on the other side (a comment's or an event's id),
 * if anything, why it stopped, if it did, and how long the other side asked it to wait.
 */
export interface Sent {
  resultRef: string | null;
  error: string | null;
  retryAfterMs?: number;
}

async function rest(token: string, method: string, path: string, body?: object) {
  return apiCall("gate", path, token, {
    method,
    // GitHub wants a zero length on a PUT without parameters, such as a lock. A GET can't
    // carry a body at all.
    ...(method === "GET" ? {} : { body: body === undefined ? "" : JSON.stringify(body) }),
  });
}

/**
 * The GraphQL operation that closes and locks a discussion, and its variables, built
 * together from one field list so every declared variable is used (plan 3.10, F99).
 */
function discussionClose(nodeId: string, body: string | null) {
  const fields = [
    ...(body === null
      ? []
      : ["c: addDiscussionComment(input: {discussionId: $id, body: $body}) { comment { id } }"]),
    "x: closeDiscussion(input: {discussionId: $id, reason: OUTDATED}) { discussion { id } }",
    "l: lockLockable(input: {lockableId: $id}) { lockedRecord { locked } }",
  ];
  const declared = body === null ? "$id: ID!" : "$id: ID!, $body: String!";
  return {
    query: `mutation(${declared}) { ${fields.join(" ")} }`,
    variables: body === null ? { id: nodeId } : { id: nodeId, body },
  };
}

/** What a GraphQL request answered: GitHub answers errors with HTTP 200, often with partial data. */
export interface GraphqlAnswer<T> {
  data: T | null;
  /** The first error's type, or null when there was none. */
  error: string | null;
}

/** Runs a GraphQL request, returning its data even when part of it failed. */
export async function graphql<T>(token: string, request: object): Promise<GraphqlAnswer<T>> {
  const res = await rest(token, "POST", "/graphql", request);
  const { data, errors } = await res.json<{ data?: T | null; errors?: { type?: string }[] }>();
  return { data: data ?? null, error: errors?.length ? (errors[0]?.type ?? "graphql") : null };
}

/**
 * Comments on, closes and locks the item (plan 3.22, 2.4). A comment already posted,
 * `commentRef`, is never posted again; closing and locking are repeated on a retry.
 * Returns what it did, with GitHub's failure as a short code instead of throwing.
 */
export async function sendAction(
  env: Env,
  action: GateAction,
  commentRef: string | null,
  clock: Clock,
): Promise<Sent> {
  let ref = commentRef;
  try {
    const token = await gateToken(
      env,
      action.installation_id,
      itemScope([action.full_name], "write"),
      clock,
    );
    const body =
      action.comment !== null && ref === null
        ? gateComment(action, action.comment, env.PUBLIC_ORIGIN)
        : null;
    if (action.kind === "discussion") {
      const { data, error } = await graphql<{ c?: { comment: { id: string } } | null }>(
        token,
        discussionClose(action.node_id, body),
      );
      // The comment can post while closing or locking fails; its id is kept either way.
      ref = data?.c?.comment.id ?? ref;
      if (error !== null) throw new GitHubError("gate", error);
    } else {
      const item = `/repos/${action.full_name}/issues/${action.number}`;
      if (body !== null) {
        const res = await rest(token, "POST", `${item}/comments`, { body });
        ref = String((await res.json<{ id: number }>()).id);
      }
      if (action.kind === "pr") {
        await rest(token, "PATCH", `/repos/${action.full_name}/pulls/${action.number}`, {
          state: "closed",
        });
      } else {
        await rest(token, "PATCH", item, { state: "closed", state_reason: "not_planned" });
      }
      await rest(token, "PUT", `${item}/lock`);
    }
    return { resultRef: ref, error: null };
  } catch (err) {
    if (!(err instanceof GitHubError)) throw err;
    return { resultRef: ref, error: err.reason };
  }
}

/** What sending a reopen did: GitHub's answer, or why it was dropped. */
export type Reopened = Sent & { skip?: ReopenSkip };

/** `result_ref` once the item is reopened, so a retry only unlocks it. */
const REOPENED = "reopened";

/**
 * Reopens and unlocks an item the gate closed, for the person whose GitHub id is
 * `authorId` (plan 3.32, 2.4). It reads the item first: it must be theirs, of the
 * expected kind, and still closed. A 422 from the reopen (a deleted branch, F120) and a
 * 404 or 410 are final. Returns the skip reason, or GitHub's failure as a short code.
 */
export async function sendReopen(
  env: Env,
  action: ReopenAction,
  authorId: number,
  resultRef: string | null,
  clock: Clock,
): Promise<Reopened> {
  const done = resultRef === REOPENED;
  const skip = (reason: ReopenSkip): Reopened => ({
    resultRef,
    error: `${SKIPPED}${reason}`,
    skip: reason,
  });
  try {
    const token = await gateToken(
      env,
      action.installation_id,
      itemScope([action.full_name], "write"),
      clock,
    );
    const [owner, name] = action.full_name.split("/");
    if (action.kind === "discussion") {
      const read = await graphql<{
        repository: {
          discussion: {
            id: string;
            closed: boolean;
            locked: boolean;
            author: { databaseId?: number } | null;
          } | null;
        } | null;
      }>(token, {
        query: `query($owner: String!, $name: String!, $number: Int!) {
          repository(owner: $owner, name: $name) { discussion(number: $number) {
            id closed locked author { ... on User { databaseId } } } } }`,
        variables: { owner, name, number: action.number },
      });
      // GitHub answers rate limits and outages as HTTP 200 with errors: retry those, and
      // count the discussion gone only when GitHub says so or finds no such discussion.
      if (read.error !== null && read.error !== "NOT_FOUND")
        throw new GitHubError("gate", read.error);
      const d = read.data?.repository?.discussion;
      if (d === null || d === undefined) return skip("gone");
      if (d.author?.databaseId !== authorId) return skip("not-author");
      if (!d.closed && !done) return skip("not-closed");
      // Reopened by an earlier try, so whoever closed it since wasn't the gate.
      if (d.closed && done) return skip("not-gate-closed");
      const fields = [
        ...(d.closed
          ? ["r: reopenDiscussion(input: {discussionId: $id}) { discussion { id } }"]
          : []),
        ...(d.locked
          ? ["u: unlockLockable(input: {lockableId: $id}) { unlockedRecord { locked } }"]
          : []),
      ];
      if (fields.length > 0) {
        const { data, error } = await graphql<{ r?: unknown }>(token, {
          query: `mutation($id: ID!) { ${fields.join(" ")} }`,
          variables: { id: d.id },
        });
        if (error !== null) {
          // Mutation fields run in order (F96): when the reopen went through, a retry only
          // unlocks.
          if (d.closed && data?.r != null) return { resultRef: REOPENED, error };
          throw new GitHubError("gate", error);
        }
      }
      return { resultRef: REOPENED, error: null };
    }
    const item = `/repos/${action.full_name}/issues/${action.number}`;
    const found = await (await rest(token, "GET", item)).json<{
      user: { id: number } | null;
      state: string;
      locked: boolean;
      pull_request?: unknown;
    }>();
    if ((found.pull_request !== undefined) !== (action.kind === "pr")) return skip("not-author");
    if (found.user?.id !== authorId) return skip("not-author");
    if (found.state !== "closed" && !done) return skip("not-closed");
    // Reopened by an earlier try, so whoever closed it since wasn't the gate.
    if (found.state === "closed" && done) return skip("not-gate-closed");
    let ref = resultRef;
    if (found.state === "closed") {
      try {
        if (action.kind === "pr") {
          await rest(token, "PATCH", `/repos/${action.full_name}/pulls/${action.number}`, {
            state: "open",
          });
        } else {
          await rest(token, "PATCH", item, { state: "open", state_reason: "reopened" });
        }
      } catch (err) {
        if (err instanceof GitHubError && err.status === 422) return skip("cannot-reopen");
        throw err;
      }
      ref = REOPENED;
    }
    if (found.locked) {
      try {
        await rest(token, "DELETE", `${item}/lock`);
      } catch (err) {
        if (err instanceof GitHubError) return { resultRef: ref, error: err.reason };
        throw err;
      }
    }
    return { resultRef: REOPENED, error: null };
  } catch (err) {
    if (!(err instanceof GitHubError)) throw err;
    if (err.status === 404 || err.status === 410) return skip("gone");
    return { resultRef, error: err.reason };
  }
}

/**
 * Sends a close the webhook just queued, and records the result (plan 3.22, 2.2). Runs
 * after the response, under the op's lease; anything that fails is retried by the cron.
 */
export async function sendQueued(env: Env, action: GateAction, clock: Clock): Promise<void> {
  const sent = await sendAction(env, action, null, clock);
  await settleOp(env.DB, { key: action.key }, 0, sent, new Date().toISOString()).run();
}

/** Which op a settle updates: by id, or by key right after the write that queued it. */
export type OpRef = { id: number } | { key: string };

/** The condition that picks `ref`'s op, with its value bound at `?n`. */
function opWhere(ref: OpRef, n: number): [string, number | string] {
  return "id" in ref ? [`id = ?${n}`, ref.id] : [`json_extract(payload, '$.key') = ?${n}`, ref.key];
}

/**
 * Takes up to `limit` due ops of `kind`, soonest first, and holds each until the lease
 * ends, so neither another run nor a webhook sends it meanwhile. A webhook queues its op
 * already held.
 */
export function claimDue(db: D1Database, kinds: OpKind | OpKind[], now: string, limit: number) {
  return db
    .prepare(
      `UPDATE github_ops SET next_at = ?1
       WHERE id IN (
         SELECT id FROM github_ops WHERE kind IN (SELECT value FROM json_each(?2))
           AND status = 'queued' AND next_at <= ?3
         ORDER BY next_at LIMIT ?4)
       RETURNING id, kind, subject_id, payload, attempts, result_ref`,
    )
    .bind(leaseEnd(now), JSON.stringify([kinds].flat()), now, limit);
}

/** An op the claim took, as it returns it. */
export interface Claimed {
  id: number;
  kind: OpKind;
  subject_id: number | null;
  payload: string;
  attempts: number;
  result_ref: string | null;
}

/**
 * Records what a send did. A success confirms the op, and a close keeps only its public
 * ids. A failure keeps what it left and waits per `backoffHours`, or as long as the other side
 * asked; after the last try the op is failed, keeping its payload so an admin can retry
 * it until it's purged.
 */
export function settleOp(
  db: D1Database,
  ref: OpRef,
  attemptsBefore: number,
  sent: Sent,
  ts: string,
  backoffHours: readonly number[] = BACKOFF_HOURS,
): D1PreparedStatement {
  // What every try records: ?1 is when it was sent, ?2 what it left on the other side.
  const tried = `attempts = attempts + 1, first_sent_at = COALESCE(first_sent_at, ?1),
    result_ref = COALESCE(?2, result_ref)`;
  if (sent.error === null) {
    const [where, value] = opWhere(ref, 3);
    return db
      .prepare(
        `UPDATE github_ops SET status = 'confirmed', ${tried}, last_error = NULL,
           confirmed_at = ?1, payload = ${REDACTED}
         WHERE ${where} AND status = 'queued'`,
      )
      .bind(ts, sent.resultRef, value);
  }
  const failed = isLastTry(attemptsBefore, backoffHours);
  const wait = sent.retryAfterMs ?? (backoffHours[attemptsBefore] ?? 0) * HOUR_MS;
  const nextAt = failed ? ts : shiftIso(ts, wait);
  const [where, value] = opWhere(ref, 6);
  return db
    .prepare(
      `UPDATE github_ops SET status = ?3, ${tried}, last_error = ?4, next_at = ?5
       WHERE ${where} AND status = 'queued'`,
    )
    .bind(ts, sent.resultRef, failed ? "failed" : "queued", sent.error, nextAt, value);
}

/**
 * Deletes what the gate no longer needs: old delivery GUIDs, items, and finished closes
 * and alerts (plan 3.22, 2.8), and alerts that waited unsent past ALERT_MAX_AGE_MS,
 * apart from those KEPT_UNTIL_SENT.
 */
export async function purgeGate(db: D1Database, now: string): Promise<void> {
  const before = (days: number) => shiftIso(now, -days * DAY_MS);
  await db.batch([
    db
      .prepare("DELETE FROM gate_deliveries WHERE received_at < ?")
      .bind(before(KEPT_DAYS.deliveries)),
    db.prepare("DELETE FROM gate_items WHERE seen_at < ?").bind(before(KEPT_DAYS.items)),
    db
      .prepare(
        `DELETE FROM github_ops WHERE kind IN ('gate_action', 'matrix_send', 'reopen') AND (
           (status = 'confirmed' AND confirmed_at < ?1) OR (status = 'failed' AND next_at < ?1)
           OR (kind = 'matrix_send' AND status = 'queued' AND created_at < ?2
               AND COALESCE(json_extract(payload, '$.template'), '')
                 NOT IN (SELECT value FROM json_each(?3))))`,
      )
      .bind(
        before(KEPT_DAYS.ops),
        shiftIso(now, -ALERT_MAX_AGE_MS),
        JSON.stringify(KEPT_UNTIL_SENT),
      ),
  ]);
}
