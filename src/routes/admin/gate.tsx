import { type Context, Hono } from "hono";
import type { Child } from "hono/jsx";
import {
  isKind,
  isSiteRepo,
  itemUrl,
  KINDS,
  type Kind,
  ORG_APPS_URL,
  PACKAGES_SOURCE_PATH,
  PACKAGES_SOURCE_URL,
  PATHS,
} from "../../config";
import { copy, fillParts, fillText } from "../../copy";
import type { Admin } from "../../lib/admin";
import { withAudit } from "../../lib/audit";
import { rowOf, rowsOf } from "../../lib/d1";
import { cancelReason, decideRetry, type EndedOp, opsReads, retryReads } from "../../lib/enforce";
import {
  decideMode,
  decideReopen,
  GATE_APP,
  ITEM_COUNTS,
  isMode,
  MODES,
  modeReads,
  OUTCOMES,
  OVERRIDDEN,
  recordInstallations,
  refreshChanges,
  reopenReads,
  type StoredRepo,
  storedRepos,
} from "../../lib/gate";
import { canAct, clockAt, gateRepos } from "../../lib/github-app";
import { alert, matrixConfig, queueAlertsNow, sendAlertsNow } from "../../lib/matrix";
import { packageStub } from "../../lib/packages";
import { writeAs } from "../../lib/subjects";
import { DAY_MS, utcDateTime, utcDay } from "../../lib/time";
import { AdminBanners, adminPage, page, problemPage } from "../../views/Layout";
import { Actions, Badge, Field, Notice, Row, Rows, Submit, Table } from "../../views/Parts";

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
         FROM gate_daily WHERE ${ITEM_COUNTS} AND day >= ? GROUP BY repo_id, kind, outcome`,
      )
      .bind(today, since),
    db
      .prepare(
        `SELECT COALESCE(SUM(events), 0) AS events, COALESCE(MAX(max_bytes), 0) AS bytes
         FROM webhook_daily WHERE app = '${GATE_APP}' AND day >= ?`,
      )
      .bind(since),
    // Items count by the day the gate first saw them, which is when they were opened.
    db
      .prepare(
        `SELECT repo_id, kind, COUNT(*) AS count FROM gate_items
         WHERE ${OVERRIDDEN} AND seen_at >= ? GROUP BY repo_id, kind`,
      )
      .bind(since),
    ...opsReads(db),
  ];
}

/** A link to an op's item on GitHub. */
function opItem(op: EndedOp) {
  return <a href={itemUrl(op.full_name, op.kind, op.number)}>{`${op.full_name}#${op.number}`}</a>;
}

/** Back to the gate page after a change. */
function backToGate(c: Context<Admin>) {
  return c.redirect(PATHS.gate, 303);
}

function refused(c: Context<Admin>, message: Child, status: 400 | 409 = 400) {
  return c.html(problemPage(copy.gate.title, PATHS.gate, message, adminPage("gate")), status);
}

/** The answer when PyCal Gate can't write yet, with where to approve it. */
function noWrite(c: Context<Admin>) {
  const t = copy.gate;
  const apps = <a href={ORG_APPS_URL}>{t.appsLink}</a>;
  return refused(c, fillParts(t.enforceRefused, { apps }), 409);
}

/**
 * What pycal.org's package data says about an installed public repo, as of the last
 * refresh (plan 3.27, 2.5), with an entry to paste when it isn't listed.
 */
function PackageLine({
  repo,
}: {
  repo: { name: string; guide: string | null; inPackages: number | null };
}) {
  if (isSiteRepo(repo.name)) return <p>{copy.gate.notPackage}</p>;
  if (repo.inPackages === null) return <p>{copy.gate.packagesUnchecked}</p>;
  if (repo.inPackages === 0) {
    return (
      <>
        <p>
          {fillParts(copy.gate.notOnSite, {
            file: <a href={PACKAGES_SOURCE_URL}>{PACKAGES_SOURCE_PATH}</a>,
          })}
        </p>
        <pre>
          <code>{packageStub(repo.name)}</code>
        </pre>
      </>
    );
  }
  return (
    <p>{repo.guide === null ? copy.gate.noGuide : <a href={repo.guide}>{copy.gate.guide}</a>}</p>
  );
}

/** The form that sets what the gate does with one kind of a repo's new items. */
function ModeForm({ repoId, kind, row }: { repoId: number; kind: Kind; row: ModeRow | undefined }) {
  const id = `mode-${repoId}-${kind}`;
  return (
    <>
      <form method="post" action={`${PATHS.gate}/mode`} class="inline-form">
        <input type="hidden" name="repo_id" value={repoId} />
        <input type="hidden" name="kind" value={kind} />
        <Field id={id} label={fillText(copy.gate.modeFor, { kind: copy.kinds[kind] })}>
          <select id={id} name="mode">
            {MODES.map((m) => (
              <option value={m} selected={m === row?.mode}>
                {copy.gate.modes[m]}
              </option>
            ))}
          </select>
        </Field>
        <Submit>{copy.gate.save}</Submit>
      </form>
      {row?.mode === "enforce" && row.enforce_since !== null && (
        <p>{fillParts(copy.gate.since, { date: utcDateTime(row.enforce_since) })}</p>
      )}
    </>
  );
}

gate.get(PATHS.gate, async (c) => {
  const now = Date.now();
  const today = utcDay(now);
  const since = utcDay(now - (WEEK_DAYS - 1) * DAY_MS);
  const [stored, modes, counts, deliveries, overrides, queue, ended] = await c.env.DB.batch(
    pageReads(c.env.DB, today, since),
  );
  const rows = rowsOf<ModeRow>(modes);
  const tally = rowsOf<CountRow>(counts);
  const sent = rowOf<{ events: number; bytes: number }>(deliveries);
  const overridden = rowsOf<OverrideRow>(overrides);
  const waiting = rowOf<{ count: number; oldest: string | null }>(queue);
  const done = rowsOf<EndedOp>(ended);
  const failed = done.filter((op) => cancelReason(op.last_error) === null);
  const cancelled = done.filter((op) => cancelReason(op.last_error) !== null);
  const lastDay = new Date(now - DAY_MS).toISOString();
  const repos = rowsOf<StoredRepo>(stored).map((r) => ({
    id: r.repo_id,
    name: r.full_name,
    status: r.status,
    hidden: r.public === 0,
    guide: r.guide_url,
    inPackages: r.in_packages,
    reopen: r.reopen_on_join === 1,
  }));
  return c.html(
    page(
      copy.gate.title,
      <>
        <AdminBanners alerts={c.var.alertsTrouble} security={c.var.securityTrouble} />
        <p>{copy.gate.intro}</p>
        {repos.some((r) => r.status !== "installed") && (
          <Notice role="status">{copy.gate.installationChanged}</Notice>
        )}
        {failed.some((op) => op.ended_at >= lastDay) && (
          <Notice role="status">{copy.gate.failedRecently}</Notice>
        )}
        {repos.length === 0 && <p>{copy.gate.none}</p>}
        {repos.length > 0 && (
          <Rows>
            {repos.map((repo) => (
              <Row name={repo.name} badge={<Badge>{copy.gate.status[repo.status]}</Badge>}>
                {repo.hidden && <p>{copy.gate.private}</p>}
                {repo.status === "installed" && !repo.hidden && <PackageLine repo={repo} />}
                <div class="split">
                  <div>
                    {KINDS.map((kind) => (
                      <ModeForm
                        repoId={repo.id}
                        kind={kind}
                        row={rows.find((r) => r.repo_id === repo.id && r.kind === kind)}
                      />
                    ))}
                    {repo.status === "installed" && !repo.hidden && (
                      <form method="post" action={`${PATHS.gate}/reopen`}>
                        <input type="hidden" name="repo_id" value={repo.id} />
                        <input type="hidden" name="on" value={repo.reopen ? "0" : "1"} />
                        <p>{repo.reopen ? copy.gate.reopenOn : copy.gate.reopenOff}</p>
                        <Submit>
                          {repo.reopen ? copy.gate.reopenTurnOff : copy.gate.reopenTurnOn}
                        </Submit>
                      </form>
                    )}
                  </div>
                  <Table
                    name={repo.name}
                    head={[copy.gate.countHead, ...KINDS.map((kind) => copy.kinds[kind])]}
                    caption={fillParts(copy.gate.countCaption, { days: WEEK_DAYS })}
                  >
                    {OUTCOMES.map((outcome) => (
                      <tr>
                        <th scope="row">{copy.gate.outcomes[outcome]}</th>
                        {KINDS.map((kind) => {
                          const n = tally.find(
                            (t) =>
                              t.repo_id === repo.id && t.kind === kind && t.outcome === outcome,
                          );
                          return (
                            <td>
                              {fillParts(copy.gate.count, {
                                today: n?.today ?? 0,
                                week: n?.week ?? 0,
                              })}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                    <tr>
                      <th scope="row">{copy.gate.overridden}</th>
                      {KINDS.map((kind) => {
                        const o = overridden.find((x) => x.repo_id === repo.id && x.kind === kind);
                        return <td>{o?.count ?? 0}</td>;
                      })}
                    </tr>
                  </Table>
                </div>
              </Row>
            ))}
          </Rows>
        )}
        <h2>{copy.gate.opsTitle}</h2>
        <p>
          {waiting.oldest === null
            ? copy.gate.noneQueued
            : fillParts(copy.gate.queued, {
                count: waiting.count,
                date: utcDateTime(waiting.oldest),
              })}
        </p>
        <h3>{copy.gate.failedTitle}</h3>
        {failed.length === 0 && <p>{copy.gate.noneFailed}</p>}
        <ul>
          {failed.map((op) => (
            <li>
              {fillParts(copy.gate.failed, {
                item: opItem(op),
                attempts: op.attempts,
                error: op.last_error,
              })}{" "}
              <form method="post" action={`${PATHS.gate}/retry`}>
                <input type="hidden" name="op_id" value={op.id} />
                <Submit>{copy.gate.retry}</Submit>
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
                {fillParts(copy.gate.cancelled, {
                  item: opItem(op),
                  reason: reason === null ? op.last_error : copy.gate.cancelReasons[reason],
                })}
              </li>
            );
          })}
        </ul>
        <p>
          {fillParts(copy.gate.deliveries, {
            days: WEEK_DAYS,
            events: sent.events,
            bytes: sent.bytes,
          })}
        </p>
        <Actions>
          <form method="post" action={`${PATHS.gate}/refresh`}>
            <Submit>{copy.gate.refresh}</Submit>
          </form>
          <form method="post" action={`${PATHS.gate}/test-alert`}>
            <Submit>{copy.alerts.testButton}</Submit>
          </form>
        </Actions>
      </>,
      adminPage("gate"),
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
    decideMode(db, req, results, (id) => canAct(c.env, id, clockAt(now))),
  );
  if (outcome === "missing") return c.notFound();
  if (outcome === "private") return refused(c, copy.gate.private);
  if (outcome === "no-write") return noWrite(c);
  return backToGate(c);
});

// Turns reopen-on-join on or off for one repo (plan 3.32, 3).
gate.post(`${PATHS.gate}/reopen`, async (c) => {
  const body = await c.req.parseBody();
  const repoId = Number(body.repo_id);
  const on = String(body.on);
  if (!Number.isSafeInteger(repoId) || (on !== "0" && on !== "1")) return c.notFound();
  const db = c.env.DB;
  const now = new Date();
  const ts = now.toISOString();
  const req = { repoId, on: on === "1", githubId: c.var.githubId, ts };
  const outcome = await withAudit(db, ts, reopenReads(db, req), (results) =>
    decideReopen(db, req, results, (id) => canAct(c.env, id, clockAt(now))),
  );
  if (outcome === "missing") return c.notFound();
  if (outcome === "private") return refused(c, copy.gate.private);
  if (outcome === "no-write") return noWrite(c);
  return backToGate(c);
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
  return queued ? backToGate(c) : c.notFound();
});

// Catches up with installation events GitHub couldn't deliver.
gate.post(`${PATHS.gate}/refresh`, async (c) => {
  const now = new Date();
  const found = await gateRepos(c.env, clockAt(now));
  if (found === null) return refused(c, copy.gate.notInstalled);
  const alerts = await recordInstallations(
    c.env.DB,
    now.toISOString(),
    { githubId: c.var.githubId },
    (stored) => refreshChanges(found, stored),
  );
  c.executionCtx.waitUntil(sendAlertsNow(c.env, alerts));
  return backToGate(c);
});

// Sends a test notice to the room straight away, audited as `matrix.test` (plan 3.23 c).
// A success also clears the banner when alerts had stopped.
gate.post(`${PATHS.gate}/test-alert`, async (c) => {
  if (matrixConfig(c.env) === null) return refused(c, copy.alerts.unset, 409);
  const db = c.env.DB;
  const ts = new Date().toISOString();
  const test = alert("test", {});
  await writeAs(db, c.var.githubId, ts, { action: "matrix.test" }, queueAlertsNow(db, [test], ts));
  await sendAlertsNow(c.env, [test]);
  return backToGate(c);
});
