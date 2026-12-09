import { type Context, Hono } from "hono";
import { isKind, KINDS, PATHS } from "../../config";
import { copy } from "../../copy";
import { withAudit } from "../../lib/audit";
import {
  decideMode,
  isSettableMode,
  modeReads,
  OUTCOMES,
  recordInstallations,
  refreshChanges,
  SETTABLE_MODES,
  type StoredRepo,
  statusOf,
  storedRepos,
} from "../../lib/gate";
import { gateRepos, isolateCache } from "../../lib/github-app";
import { DAY_MS } from "../../lib/publishing";
import type { SignedIn } from "../../lib/session";
import { fill, Problem, page } from "../../views/Layout";

export const gate = new Hono<SignedIn>();

// Counts cover today and the days before it, this many in all.
const WEEK_DAYS = 7;
interface ModeRow {
  repo_id: number;
  kind: string;
  mode: string;
}

interface CountRow {
  repo_id: number;
  kind: string;
  outcome: string;
  today: number;
  week: number;
}

function utcDay(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

/** Everything the page shows, in one batch. */
function pageReads(db: D1Database, today: string, since: string) {
  return [
    storedRepos(db),
    db.prepare("SELECT repo_id, kind, mode FROM gate_modes"),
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
  ];
}

function refused(c: Context<SignedIn>, message: string) {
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
    400,
  );
}

gate.get(PATHS.gate, async (c) => {
  const now = Date.now();
  const today = utcDay(now);
  const [stored, modes, counts, deliveries] = await c.env.DB.batch(
    pageReads(c.env.DB, today, utcDay(now - (WEEK_DAYS - 1) * DAY_MS)),
  );
  const rows = (modes?.results ?? []) as unknown as ModeRow[];
  const tally = (counts?.results ?? []) as unknown as CountRow[];
  const sent = deliveries?.results[0] as { events: number; bytes: number };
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
        <p>{copy.gate.intro}</p>
        {repos.some((r) => r.status !== "installed") && (
          <p role="status">{copy.gate.installationChanged}</p>
        )}
        {repos.length === 0 && <p>{copy.gate.none}</p>}
        {repos.map((repo) => (
          <section>
            <h2>
              {repo.name} ({copy.gate.status[repo.status]})
            </h2>
            {KINDS.map((kind) => {
              const id = `mode-${repo.id}-${kind}`;
              const mode = rows.find((r) => r.repo_id === repo.id && r.kind === kind)?.mode;
              return (
                <>
                  <form method="post" action={`${PATHS.gate}/mode`}>
                    <input type="hidden" name="repo_id" value={repo.id} />
                    <input type="hidden" name="kind" value={kind} />
                    <label for={id}>{copy.gate.kinds[kind]}</label>{" "}
                    <select id={id} name="mode">
                      {SETTABLE_MODES.map((m) => (
                        <option value={m} selected={m === mode}>
                          {copy.gate.modes[m]}
                        </option>
                      ))}
                    </select>{" "}
                    <button type="submit">{copy.gate.save}</button>
                  </form>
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
                          })}
                        </li>
                      );
                    })}
                  </ul>
                </>
              );
            })}
          </section>
        ))}
        <p>{fill(copy.gate.deliveries, { events: sent.events, bytes: sent.bytes })}</p>
        <form method="post" action={`${PATHS.gate}/refresh`}>
          <button type="submit">{copy.gate.refresh}</button>
        </form>
      </>,
    ),
  );
});

// Sets one repo's mode for one kind. `enforce` isn't offered and is refused (plan 3.19 d).
gate.post(`${PATHS.gate}/mode`, async (c) => {
  const body = await c.req.parseBody();
  const repoId = Number(body.repo_id);
  const kind = String(body.kind);
  const mode = String(body.mode);
  if (!Number.isSafeInteger(repoId) || !isKind(kind) || !isSettableMode(mode)) {
    return refused(c, copy.gate.modeRefused);
  }
  const db = c.env.DB;
  const ts = new Date().toISOString();
  const req = { repoId, kind, mode, githubId: c.var.githubId, ts };
  const outcome = await withAudit(db, ts, modeReads(db, req), (results) =>
    decideMode(db, req, results),
  );
  if (outcome === "missing") return c.notFound();
  if (outcome === "not-gateable") return refused(c, copy.gate.notGateable);
  return c.redirect(PATHS.gate, 303);
});

// Catches up with installation events GitHub couldn't deliver.
gate.post(`${PATHS.gate}/refresh`, async (c) => {
  const now = new Date();
  const found = await gateRepos(c.env, { now, cache: isolateCache });
  if (found === null) return refused(c, copy.gate.notInstalled);
  await recordInstallations(c.env.DB, now.toISOString(), { githubId: c.var.githubId }, (stored) =>
    refreshChanges(found, stored),
  );
  return c.redirect(PATHS.gate, 303);
});
