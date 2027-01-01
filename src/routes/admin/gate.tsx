import { type Context, Hono } from "hono";
import type { Child } from "hono/jsx";
import {
  appReposUrl,
  isSiteRepo,
  itemUrl,
  KINDS,
  type Kind,
  ORG_APPS_URL,
  PACKAGES_SOURCE_PATH,
  PACKAGES_SOURCE_URL,
  PATHS,
} from "../../config";
import { copy, fillParts, fillText, listed } from "../../copy";
import type { Admin } from "../../lib/admin";
import { withAudit } from "../../lib/audit";
import { rowOf, rowsOf } from "../../lib/d1";
import { cancelReason, decideRetry, type EndedOp, opsReads, retryReads } from "../../lib/enforce";
import {
  decideRepo,
  GATE_APP,
  ITEM_COUNTS,
  isMode,
  MODES,
  type Mode,
  OUTCOMES,
  OVERRIDDEN,
  recordInstallations,
  refreshChanges,
  repoReads,
  type StoredRepo,
  storedRepos,
} from "../../lib/gate";
import { canAct, clockAt, gateRepos } from "../../lib/github-app";
import { sendAlertsNow } from "../../lib/matrix";
import { packageStub } from "../../lib/packages";
import { seeOther } from "../../lib/redirect";
import { DAY_MS, utcDateTime, utcDay } from "../../lib/time";
import { AdminBanners, adminPage, page, problemPage } from "../../views/Layout";
import {
  Actions,
  ButtonLink,
  Field,
  Fold,
  Hidden,
  Notice,
  Rows,
  Submit,
  Table,
  Terms,
} from "../../views/Parts";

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
        `SELECT COALESCE(SUM(events), 0) AS events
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

/** Where an owner gives PyCal Gate another repo: its settings on GitHub once it's installed. */
function addRepoUrl(stored: StoredRepo[]): string {
  const repo = stored.find((r) => r.status !== "removed");
  return repo === undefined ? ORG_APPS_URL : appReposUrl(repo.installation_id);
}

/** Back to the gate page after a change. */
function backToGate(c: Context<Admin>, to = "") {
  return seeOther(c, `${PATHS.gate}${to}`);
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
 * refresh, with an entry to paste when it isn't listed.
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

/** What one repo's line and its settings show. */
interface RepoView {
  id: number;
  name: string;
  status: StoredRepo["status"];
  hidden: boolean;
  guide: string | null;
  inPackages: number | null;
  reopen: boolean;
  modes: Partial<Record<Kind, ModeRow>>;
}

/** The repos an admin asked to see: by part of the name, and by a mode any kind is in. */
interface Filter {
  q: string;
  mode: Mode | "";
}

/** The filter in a page's address or a form's hidden fields. */
function filterOf(read: (name: string) => unknown): Filter {
  const q = read("q");
  const mode = String(read("mode") ?? "");
  return { q: typeof q === "string" ? q.trim() : "", mode: isMode(mode) ? mode : "" };
}

function isShown(repo: RepoView, { q, mode }: Filter): boolean {
  return (
    repo.name.toLowerCase().includes(q.toLowerCase()) &&
    (mode === "" || KINDS.some((kind) => repo.modes[kind]?.mode === mode))
  );
}

/** The hash and hidden field that bring an admin back to a repo after saving it. */
const repoAnchor = (id: number) => `repo-${id}`;

/** What a repo is set to, for its line while it's folded: one word when every kind is alike. */
function summaryOf(repo: RepoView): string {
  const t = copy.gate;
  if (repo.status !== "installed") return t.status[repo.status];
  if (repo.hidden) return t.hidden;
  const set = KINDS.map((kind) => [kind, repo.modes[kind]?.mode ?? "off"] as [Kind, Mode]);
  const first = set[0]?.[1] ?? "off";
  const parts = set.every(([, mode]) => mode === first)
    ? [t.modes[first]]
    : set.map(([kind, mode]) =>
        fillText(t.kindMode, { kind: copy.kinds[kind], mode: t.modes[mode] }),
      );
  if (repo.reopen) parts.push(t.reopens);
  if (repo.inPackages === 0 && !isSiteRepo(repo.name)) parts.push(t.notListed);
  return parts.join(" · ");
}

/** A menu whose value when the page was made goes with it, so only what changed is saved. */
function Choice({
  id,
  name,
  label,
  now,
  options,
}: {
  id: string;
  name: string;
  label: string;
  now: string;
  options: [value: string, text: string][];
}) {
  return (
    <Field id={id} label={label}>
      <Hidden fields={{ [`was-${name}`]: now }} />
      <select id={id} name={name}>
        {options.map(([value, text]) => (
          <option value={value} selected={value === now}>
            {text}
          </option>
        ))}
      </select>
    </Field>
  );
}

/** Everything PyCal Gate does in one repo, saved together. */
function RepoForm({ repo, filter }: { repo: RepoView; filter: Filter }) {
  const t = copy.gate;
  const modes = MODES.map((m) => [m, t.modes[m]] as [string, string]);
  return (
    <form method="post" action={`${PATHS.gate}/repo`}>
      <Hidden fields={{ repo_id: repo.id, ...filter }} />
      <div class="fields">
        {KINDS.map((kind) => (
          <Choice
            id={`mode-${repo.id}-${kind}`}
            name={kind}
            label={copy.kinds[kind]}
            now={repo.modes[kind]?.mode ?? "off"}
            options={modes}
          />
        ))}
        <Choice
          id={`reopen-${repo.id}`}
          name="reopen"
          label={t.reopenLabel}
          now={repo.reopen ? "1" : "0"}
          options={[
            ["0", t.reopenOff],
            ["1", t.reopenOn],
          ]}
        />
      </div>
      <Submit primary>{t.save}</Submit>
    </form>
  );
}

/** From when a repo closes new items: one line for the kinds that started together. */
function EnforcingSince({ repo }: { repo: RepoView }) {
  const since = new Map<string, string[]>();
  for (const kind of KINDS) {
    const row = repo.modes[kind];
    if (row?.mode !== "enforce" || row.enforce_since === null) continue;
    const date = utcDateTime(row.enforce_since);
    since.set(date, [...(since.get(date) ?? []), copy.gateComment.kinds[kind]]);
  }
  return [...since].map(([date, kinds]) => (
    <p>{fillParts(copy.gate.since, { kind: listed(kinds), date })}</p>
  ));
}

/** What happened to a repo's new items: only the outcomes that did, or that nothing did. */
function Counts({
  repo,
  tally,
  overridden,
}: {
  repo: RepoView;
  tally: CountRow[];
  overridden: OverrideRow[];
}) {
  const t = copy.gate;
  const mine = tally.filter((n) => n.repo_id === repo.id && n.week > 0);
  const reopened = overridden.filter((o) => o.repo_id === repo.id);
  if (mine.length === 0 && reopened.length === 0) {
    return <p>{fillParts(t.noItems, { days: WEEK_DAYS })}</p>;
  }
  const kinds = KINDS.filter((kind) => [...mine, ...reopened].some((n) => n.kind === kind));
  return (
    <Table
      name={repo.name}
      head={[t.countHead, ...kinds.map((kind) => copy.kinds[kind])]}
      caption={fillParts(t.countCaption, { days: WEEK_DAYS })}
    >
      {OUTCOMES.filter((o) => mine.some((n) => n.outcome === o)).map((outcome) => (
        <tr>
          <th scope="row">{t.outcomes[outcome]}</th>
          {kinds.map((kind) => {
            const n = mine.find((m) => m.kind === kind && m.outcome === outcome);
            return <td>{fillParts(t.count, { today: n?.today ?? 0, week: n?.week ?? 0 })}</td>;
          })}
        </tr>
      ))}
      {reopened.length > 0 && (
        <tr>
          <th scope="row">{t.overridden}</th>
          {kinds.map((kind) => (
            <td>{reopened.find((o) => o.kind === kind)?.count ?? 0}</td>
          ))}
        </tr>
      )}
    </Table>
  );
}

/** The closes that wait, failed or were cancelled, or that there are none. */
function Closing({
  waiting,
  ended,
}: {
  waiting: { count: number; oldest: string | null };
  ended: EndedOp[];
}) {
  const t = copy.gate;
  const failed = ended.filter((op) => cancelReason(op.last_error) === null);
  const cancelled = ended.filter((op) => cancelReason(op.last_error) !== null);
  return (
    <>
      <h2 id="closing">{t.opsTitle}</h2>
      <p>
        {waiting.oldest === null
          ? t.noneQueued
          : fillParts(t.queued, { count: waiting.count, date: utcDateTime(waiting.oldest) })}
      </p>
      {failed.length > 0 && (
        <>
          <h3>{t.failedTitle}</h3>
          <ul>
            {failed.map((op) => (
              <li>
                {fillParts(t.failed, {
                  item: opItem(op),
                  attempts: op.attempts,
                  error: op.last_error,
                })}
                <form method="post" action={`${PATHS.gate}/retry`}>
                  <Hidden fields={{ op_id: op.id }} />
                  <Submit>{t.retry}</Submit>
                </form>
              </li>
            ))}
          </ul>
        </>
      )}
      {cancelled.length > 0 && (
        <>
          <h3>{t.cancelledTitle}</h3>
          <ul>
            {cancelled.map((op) => {
              const reason = cancelReason(op.last_error);
              return (
                <li>
                  {fillParts(t.cancelled, {
                    item: opItem(op),
                    reason: reason === null ? op.last_error : t.cancelReasons[reason],
                  })}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </>
  );
}

/** Finds repos by name or mode: a plain form, since the site runs no scripts. */
function FilterForm({ filter }: { filter: Filter }) {
  const t = copy.gate;
  return (
    <form method="get" action={PATHS.gate} class="inline-form">
      <Field id="q" label={t.filterName}>
        <input type="search" id="q" name="q" value={filter.q} />
      </Field>
      <Field id="mode" label={t.filterMode}>
        <select id="mode" name="mode">
          <option value="">{t.anyMode}</option>
          {MODES.map((m) => (
            <option value={m} selected={m === filter.mode}>
              {t.modes[m]}
            </option>
          ))}
        </select>
      </Field>
      <Submit>{t.filter}</Submit>
      {(filter.q !== "" || filter.mode !== "") && (
        <ButtonLink href={PATHS.gate}>{t.showAll}</ButtonLink>
      )}
    </form>
  );
}

gate.get(PATHS.gate, async (c) => {
  const t = copy.gate;
  const now = Date.now();
  const today = utcDay(now);
  const since = utcDay(now - (WEEK_DAYS - 1) * DAY_MS);
  const [stored, modes, counts, deliveries, overrides, queue, done] = await c.env.DB.batch(
    pageReads(c.env.DB, today, since),
  );
  const rows = rowsOf<ModeRow>(modes);
  const tally = rowsOf<CountRow>(counts);
  const sent = rowOf<{ events: number }>(deliveries);
  const overridden = rowsOf<OverrideRow>(overrides);
  const ended = rowsOf<EndedOp>(done);
  const lastDay = new Date(now - DAY_MS).toISOString();
  const installed = rowsOf<StoredRepo>(stored);
  const repos: RepoView[] = installed.map((r) => ({
    id: r.repo_id,
    name: r.full_name,
    status: r.status,
    hidden: r.public === 0,
    guide: r.guide_url,
    inPackages: r.in_packages,
    reopen: r.reopen_on_join === 1,
    modes: Object.fromEntries(rows.filter((m) => m.repo_id === r.repo_id).map((m) => [m.kind, m])),
  }));
  const filter = filterOf((name) => c.req.query(name));
  const shown = repos.filter((repo) => isShown(repo, filter));
  const saved = Number(c.req.query("saved"));
  return c.html(
    page(
      t.title,
      <>
        <AdminBanners alerts={c.var.alertsTrouble} security={c.var.securityTrouble} />
        {repos.some((r) => r.status !== "installed") && (
          <Notice role="status">{t.installationChanged}</Notice>
        )}
        {ended.some((op) => cancelReason(op.last_error) === null && op.ended_at >= lastDay) && (
          <Notice role="status">
            <a href="#closing">{t.failedRecently}</a>
          </Notice>
        )}
        <Terms items={MODES.map((m) => [t.modes[m], t.modeMeans[m]])} />
        <h2>{t.reposTitle}</h2>
        <form method="post" action={`${PATHS.gate}/refresh`}>
          <p>{t.addMeans}</p>
          <Actions>
            <ButtonLink href={addRepoUrl(installed)}>{t.add}</ButtonLink>
            <Submit>{t.refresh}</Submit>
          </Actions>
        </form>
        {repos.length === 0 ? (
          <p>{t.none}</p>
        ) : (
          <>
            <FilterForm filter={filter} />
            <p>{fillParts(t.showing, { shown: shown.length, total: repos.length })}</p>
            {shown.length > 0 && (
              <Rows>
                {shown.map((repo) => {
                  const ready = repo.status === "installed" && !repo.hidden;
                  return (
                    <Fold
                      id={repoAnchor(repo.id)}
                      title={<h2>{repo.name}</h2>}
                      note={summaryOf(repo)}
                      open={repo.id === saved}
                    >
                      {repo.id === saved && <Notice role="status">{t.saved}</Notice>}
                      {repo.hidden && <p>{t.private}</p>}
                      {ready && <RepoForm repo={repo} filter={filter} />}
                      <EnforcingSince repo={repo} />
                      <Counts repo={repo} tally={tally} overridden={overridden} />
                      {ready && <PackageLine repo={repo} />}
                    </Fold>
                  );
                })}
              </Rows>
            )}
          </>
        )}
        <Closing waiting={rowOf<{ count: number; oldest: string | null }>(queue)} ended={ended} />
        <p>{fillParts(t.deliveries, { days: WEEK_DAYS, events: sent.events })}</p>
      </>,
      { ...adminPage("gate"), lead: t.intro },
    ),
  );
});

// Saves what an admin changed about one repo, all at once: its mode for each kind, and
// whether it reopens items. Enforce waits until PyCal Gate may write.
gate.post(`${PATHS.gate}/repo`, async (c) => {
  const body = await c.req.parseBody();
  const repoId = Number(body.repo_id);
  if (!Number.isSafeInteger(repoId)) return c.notFound();
  const changed = (name: string) =>
    body[name] !== undefined && body[name] !== body[`was-${name}`] ? String(body[name]) : undefined;
  const modes: Partial<Record<Kind, Mode>> = {};
  for (const kind of KINDS) {
    const mode = changed(kind);
    if (mode === undefined) continue;
    if (!isMode(mode)) return refused(c, copy.gate.modeRefused);
    modes[kind] = mode;
  }
  const reopen = changed("reopen");
  if (reopen !== undefined && reopen !== "0" && reopen !== "1") {
    return refused(c, copy.gate.modeRefused);
  }
  const db = c.env.DB;
  const now = new Date();
  const ts = now.toISOString();
  const req = {
    repoId,
    modes,
    ...(reopen !== undefined && { reopen: reopen === "1" }),
    githubId: c.var.githubId,
    ts,
  };
  const outcome = await withAudit(db, ts, repoReads(db, req), (results) =>
    decideRepo(db, req, results, (id) => canAct(c.env, id, clockAt(now))),
  );
  if (outcome === "missing") return c.notFound();
  if (outcome === "private") return refused(c, copy.gate.private);
  if (outcome === "no-write") return noWrite(c);
  const { q, mode } = filterOf((name) => body[name]);
  const back = new URLSearchParams({
    ...(q !== "" && { q }),
    ...(mode !== "" && { mode }),
    saved: String(repoId),
  });
  return backToGate(c, `?${back}#${repoAnchor(repoId)}`);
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
