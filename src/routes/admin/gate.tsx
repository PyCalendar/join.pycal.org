import { type Context, Hono } from "hono";
import { isKind, itemUrl, KINDS, PATHS } from "../../config";
import { copy } from "../../copy";
import type { Admin } from "../../lib/admin";
import { withAudit } from "../../lib/audit";
import { cancelReason, decideRetry, type EndedOp, opsReads, retryReads } from "../../lib/enforce";
import {
  decideMode,
  isMode,
  MODES,
  modeReads,
  OUTCOMES,
  recordInstallations,
  refreshChanges,
  type StoredRepo,
  statusOf,
  storedRepos,
} from "../../lib/gate";
import { canAct, gateRepos, isolateCache } from "../../lib/github-app";
import { alert, decideTestAlert, matrixConfig, sendAlertsNow } from "../../lib/matrix";
import { pidRead } from "../../lib/subjects";
import { DAY_MS, utcDateTime, utcDay } from "../../lib/time";
import { AlertsBanner, fill, Problem, page } from "../../views/Layout";

export const gate = new Hono<Admin>();

// Counts cover today and the days before it, this many in all.
export const WEEK_DAYS = 7;
interface ModeRow {
  repo_id: number;
  kind: string;
  mode: string;
  enforce_since: string | null;
}

interface CountRow {
  repo_id: number;
  kind: string;
  outcome: string;
  today: number;
  week: number;
}

interface OverrideRow {
  repo_id: number;
  kind: string;
  count: number;
}

/** Everything the page shows, in one batch. */
function pageReads(db: D1Database, today: string, since: string) {
  return [
    storedRepos(db),
    db.prepare("SELECT repo_id, kind, mode, enforce_since FROM gate_modes"),
    db
      .prepare(
        `SELECT repo_id, kind, outcome, SUM(n) AS week,
           SUM(CASE WHEN day = ? THEN n ELSE 0 END) AS today
         FROM gate_daily WHERE subject = 'item' AND day >= ? GROUP BY repo_id, kind, outcome`,
      )
      .bind(today, since),
    db
      .prepare(
        `SELECT COALESCE(SUM(events), 0) AS events, COALESCE(MAX(max_bytes), 0) AS bytes
         FROM webhook_daily WHERE app = 'gate' AND day >= ?`,
      )
      .bind(since),
    // Items count by the day the gate first saw them, which is when they were opened.
    db
      .prepare(
        `SELECT repo_id, kind, COUNT(*) AS count FROM gate_items
         WHERE outcome = 'overridden' AND seen_at >= ? GROUP BY repo_id, kind`,
      )
      .bind(since),
    ...opsReads(db),
  ];
}

/** A link to an op's item on GitHub. */
function opItem(op: EndedOp) {
  return <a href={itemUrl(op.full_name, op.kind, op.number)}>{`${op.full_name}#${op.number}`}</a>;
}

function refused(c: Context<Admin>, message: string, status: 400 | 409 = 400) {
  return c.html(
    page(
      copy.gate.title,
      <>
        <Problem message={message} />
        <p>
          <a href={PATHS.gate}>{copy.gate.title}</a>
        </p>
      </>,
    ),
    status,
  );
}

gate.get(PATHS.gate, async (c) => {
  const now = Date.now();
  const today = utcDay(now);
  const since = utcDay(now - (WEEK_DAYS - 1) * DAY_MS);
  const [stored, modes, counts, deliveries, overrides, queue, ended] = await c.env.DB.batch(
    pageReads(c.env.DB, today, since),
  );
  const rows = (modes?.results ?? []) as unknown as ModeRow[];
  const tally = (counts?.results ?? []) as unknown as CountRow[];
  const sent = deliveries?.results[0] as { events: number; bytes: number };
  const overridden = (overrides?.results ?? []) as unknown as OverrideRow[];
  const waiting = queue?.results[0] as { count: number; oldest: string | null };
  const done = (ended?.results ?? []) as unknown as EndedOp[];
  const failed = done.filter((op) => cancelReason(op.last_error) === null);
  const cancelled = done.filter((op) => cancelReason(op.last_error) !== null);
  const lastDay = new Date(now - DAY_MS).toISOString();
  const repos = ((stored?.results ?? []) as unknown as StoredRepo[]).map((r) => ({
    id: r.repo_id,
    name: r.full_name,
    status: statusOf(r),
  }));
  return c.html(
    page(
      copy.gate.title,
      <>
        <h1>{copy.gate.title}</h1>
        <AlertsBanner trouble={c.var.alertsTrouble} />
        <p>{copy.gate.intro}</p>
        {repos.some((r) => r.status !== "installed") && (
          <p role="status">{copy.gate.installationChanged}</p>
        )}
        {failed.some((op) => op.ended_at >= lastDay) && (
          <p role="status">{copy.gate.failedRecently}</p>
        )}
        {repos.length === 0 && <p>{copy.gate.none}</p>}
        {repos.map((repo) => (
          <section>
            <h2>
              {repo.name} ({copy.gate.status[repo.status]})
            </h2>
            {KINDS.map((kind) => {
              const id = `mode-${repo.id}-${kind}`;
              const row = rows.find((r) => r.repo_id === repo.id && r.kind === kind);
              const overrides =
                overridden.find((o) => o.repo_id === repo.id && o.kind === kind)?.count ?? 0;
              return (
                <>
                  <form method="post" action={`${PATHS.gate}/mode`}>
                    <input type="hidden" name="repo_id" value={repo.id} />
                    <input type="hidden" name="kind" value={kind} />
                    <label for={id}>{copy.kinds[kind]}</label>{" "}
                    <select id={id} name="mode">
                      {MODES.map((m) => (
                        <option value={m} selected={m === row?.mode}>
                          {copy.gate.modes[m]}
                        </option>
                      ))}
                    </select>{" "}
                    <button type="submit">{copy.gate.save}</button>
                  </form>
                  {row?.mode === "enforce" && row.enforce_since !== null && (
                    <p>{fill(copy.gate.since, { date: utcDateTime(row.enforce_since) })}</p>
                  )}
                  <ul>
                    {OUTCOMES.map((outcome) => {
                      const n = tally.find(
                        (t) => t.repo_id === repo.id && t.kind === kind && t.outcome === outcome,
                      );
                      return (
                        <li>
                          {fill(copy.gate.count, {
                            outcome: copy.gate.outcomes[outcome],
                            today: n?.today ?? 0,
                            week: n?.week ?? 0,
                            days: WEEK_DAYS,
                          })}
                        </li>
                      );
                    })}
                    <li>{fill(copy.gate.overridden, { days: WEEK_DAYS, count: overrides })}</li>
                  </ul>
                </>
              );
            })}
          </section>
        ))}
        <h2>{copy.gate.opsTitle}</h2>
        <p>
          {waiting.oldest === null
            ? copy.gate.noneQueued
            : fill(copy.gate.queued, { count: waiting.count, date: utcDateTime(waiting.oldest) })}
        </p>
        <h3>{copy.gate.failedTitle}</h3>
        {failed.length === 0 && <p>{copy.gate.noneFailed}</p>}
        <ul>
          {failed.map((op) => (
            <li>
              {fill(copy.gate.failed, {
                item: opItem(op),
                attempts: op.attempts,
                error: op.last_error,
              })}{" "}
              <form method="post" action={`${PATHS.gate}/retry`}>
                <input type="hidden" name="op_id" value={op.id} />
                <button type="submit">{copy.gate.retry}</button>
              </form>
            </li>
          ))}
        </ul>
        <h3>{copy.gate.cancelledTitle}</h3>
        {cancelled.length === 0 && <p>{copy.gate.noneFailed}</p>}
        <ul>
          {cancelled.map((op) => {
            const reason = cancelReason(op.last_error);
            return (
              <li>
                {fill(copy.gate.cancelled, {
                  item: opItem(op),
                  reason: reason === null ? op.last_error : copy.gate.cancelReasons[reason],
                })}
              </li>
            );
          })}
        </ul>
        <p>
          {fill(copy.gate.deliveries, { days: WEEK_DAYS, events: sent.events, bytes: sent.bytes })}
        </p>
        <form method="post" action={`${PATHS.gate}/refresh`}>
          <button type="submit">{copy.gate.refresh}</button>
        </form>
        <form method="post" action={`${PATHS.gate}/test-alert`}>
          <button type="submit">{copy.alerts.testButton}</button>
        </form>
      </>,
    ),
  );
});

// Sets one repo's mode for one kind. Enforce waits until PyCal Gate may write (plan 3.22, 2.1).
gate.post(`${PATHS.gate}/mode`, async (c) => {
  const body = await c.req.parseBody();
  const repoId = Number(body.repo_id);
  const kind = String(body.kind);
  const mode = String(body.mode);
  if (!Number.isSafeInteger(repoId) || !isKind(kind) || !isMode(mode)) {
    return refused(c, copy.gate.modeRefused);
  }
  const db = c.env.DB;
  const now = new Date();
  const ts = now.toISOString();
  const req = { repoId, kind, mode, githubId: c.var.githubId, ts };
  const outcome = await withAudit(db, ts, modeReads(db, req), (results) =>
    decideMode(db, req, results, (id) => canAct(c.env, id, { now, cache: isolateCache })),
  );
  if (outcome === "missing") return c.notFound();
  if (outcome === "not-gateable") return refused(c, copy.gate.notGateable);
  if (outcome === "no-write") return refused(c, copy.gate.enforceRefused, 409);
  return c.redirect(PATHS.gate, 303);
});

// Gives a close that failed on GitHub one more try, sent by the next hourly run.
gate.post(`${PATHS.gate}/retry`, async (c) => {
  const id = Number((await c.req.parseBody()).op_id);
  if (!Number.isSafeInteger(id)) return c.notFound();
  const db = c.env.DB;
  const ts = new Date().toISOString();
  const queued = await withAudit(db, ts, retryReads(db, id, c.var.githubId), (results) =>
    decideRetry(db, id, c.var.githubId, ts, results),
  );
  return queued ? c.redirect(PATHS.gate, 303) : c.notFound();
});

// Catches up with installation events GitHub couldn't deliver.
gate.post(`${PATHS.gate}/refresh`, async (c) => {
  const now = new Date();
  const found = await gateRepos(c.env, { now, cache: isolateCache });
  if (found === null) return refused(c, copy.gate.notInstalled);
  const alerts = await recordInstallations(
    c.env.DB,
    now.toISOString(),
    { githubId: c.var.githubId },
    (stored) => refreshChanges(found, stored),
  );
  c.executionCtx.waitUntil(sendAlertsNow(c.env, alerts));
  return c.redirect(PATHS.gate, 303);
});

// Sends a test notice to the room straight away, audited as `matrix.test` (plan 3.23 c).
// A success also clears the banner when alerts had stopped.
gate.post(`${PATHS.gate}/test-alert`, async (c) => {
  if (matrixConfig(c.env) === null) return refused(c, copy.alerts.unset, 409);
  const db = c.env.DB;
  const ts = new Date().toISOString();
  const test = alert("test", {});
  await withAudit(db, ts, [pidRead(db, c.var.githubId)], (results) =>
    decideTestAlert(db, c.var.githubId, test, ts, results),
  );
  await sendAlertsNow(c.env, [test]);
  return c.redirect(PATHS.gate, 303);
});
