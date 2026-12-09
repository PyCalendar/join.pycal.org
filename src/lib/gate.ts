import { BOTS, KINDS, type Kind, PROJECTS } from "../config";
import type { Env } from "../env";
import { hasAgreed, standing, standingReads } from "./agreement";
import { type AuditEntry, type Decision, withAudit } from "./audit";
import {
  type Clock,
  canWrite,
  gateInstallation,
  type InstallationState,
  type Repo,
} from "./github-app";
import { ensureSubject, pidOf, pidRead } from "./subjects";

/** The repos the gate may watch: those of ORG's projects. Outside repos come with their own slice. */
const GATEABLE = new Set(PROJECTS.filter((p) => !p.external).flatMap((p) => p.repos));

function isGateable(fullName: string): boolean {
  return GATEABLE.has(fullName);
}

/** The modes an admin can set. `enforce` waits for its own slice (plan 3.20, 6). */
export const SETTABLE_MODES = ["off", "observe"] as const;

export type SettableMode = (typeof SETTABLE_MODES)[number];

/** Every mode a repo can have for a kind. The schema CHECK repeats this list. */
export type Mode = SettableMode | "enforce";

export function isSettableMode(value: string): value is SettableMode {
  return (SETTABLE_MODES as readonly string[]).includes(value);
}

/** What observing an item can count, in the order the admin page shows them. */
export const OUTCOMES = ["compliant", "observed", "skipped_transfer"] as const;

export type Outcome = (typeof OUTCOMES)[number];

interface Account {
  id: number;
  login: string;
}

/** A new issue, pull request or discussion, as its event brings it. */
export interface NewItem {
  kind: Kind;
  repo: Repo;
  installationId: number;
  author: Account;
  /** Moved here from another repo, which needs write on both (plan 3.12, F118). */
  transferred: boolean;
}

/** The event and action that bring a new item of each kind, and the payload field that holds it. */
const NEW_ITEMS = new Map<string, { action: string; kind: Kind; field: string }>([
  ["issues", { action: "opened", kind: "issue", field: "issue" }],
  ["pull_request", { action: "opened", kind: "pr", field: "pull_request" }],
  ["discussion", { action: "created", kind: "discussion", field: "discussion" }],
]);

/** The parts of a payload the gate reads. GitHub signed it, so its shape is GitHub's. */
interface Payload {
  action?: string;
  installation: { id: number };
  repository: Repo;
  changes?: { old_issue?: unknown };
  repositories?: Repo[];
  repositories_added?: Repo[];
  repositories_removed?: Repo[];
  [field: string]: unknown;
}

/** The new item an event brings, or null for every other event and action (plan 3.19 a). */
export function newItem(event: string, payload: Payload): NewItem | null {
  const wanted = NEW_ITEMS.get(event);
  if (wanted === undefined || payload.action !== wanted.action) return null;
  const { user } = payload[wanted.field] as { user: Account };
  return {
    kind: wanted.kind,
    repo: { id: payload.repository.id, full_name: payload.repository.full_name },
    installationId: payload.installation.id,
    author: { id: user.id, login: user.login },
    transferred: payload.changes?.old_issue !== undefined,
  };
}

function allowedBot(fullName: string, id: number): boolean {
  return [...BOTS.default, ...(BOTS.perRepo[fullName] ?? [])].some((bot) => bot.id === id);
}

/**
 * Observes a new item (plan 3.19): step 0a, then 2 (allowed bot), 3 (has agreed) and
 * 4 (can write, asked live), in one D1 read batch and at most a token and one GitHub
 * read. Returns what to count, or null when the gate doesn't watch the item. Throws
 * GitHubError when GitHub can't answer step 4.
 */
export async function observe(env: Env, item: NewItem, clock: Clock): Promise<Outcome | null> {
  if (!isGateable(item.repo.full_name) || item.author.id === BOTS.self.id) return null;
  const db = env.DB;
  const [modeResult, ...person] = await db.batch([
    db
      .prepare("SELECT mode FROM gate_modes WHERE repo_id = ? AND kind = ?")
      .bind(item.repo.id, item.kind),
    ...standingReads(db, item.author.id, clock.now.toISOString()),
  ]);
  if ((modeResult?.results[0] as { mode: string } | undefined)?.mode !== "observe") return null;
  if (item.transferred) return "skipped_transfer";
  if (allowedBot(item.repo.full_name, item.author.id) || hasAgreed(standing(person))) {
    return "compliant";
  }
  const app = gateInstallation(env, item.installationId);
  return (await canWrite(app, item.repo.full_name, item.author.login, clock))
    ? "compliant"
    : "observed";
}

/** Counts an observed item for its UTC day. */
export function countItem(
  db: D1Database,
  day: string,
  item: NewItem,
  outcome: Outcome,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO gate_daily (day, repo_id, kind, subject, outcome, n) VALUES (?, ?, ?, 'item', ?, 1)
       ON CONFLICT (day, repo_id, kind, subject, outcome) DO UPDATE SET n = n + 1`,
    )
    .bind(day, item.repo.id, item.kind, outcome);
}

/** Counts a delivery past the action filter for its UTC day, keeping the largest body (plan 3.3). */
export function countDelivery(db: D1Database, day: string, bytes: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO webhook_daily (day, app, events, max_bytes) VALUES (?, 'gate', 1, ?)
       ON CONFLICT (day, app) DO UPDATE SET events = events + 1,
         max_bytes = MAX(max_bytes, excluded.max_bytes)`,
    )
    .bind(day, bytes);
}

/** What happened to an installation, as GitHub names its actions (F149). */
export type InstallAction = "created" | "added" | "deleted" | "suspend" | "unsuspend" | "removed";

/** Where each action leaves the repos it touches, as the admin page shows it. */
const INSTALL_STATUS = {
  created: "installed",
  added: "installed",
  unsuspend: "installed",
  suspend: "suspended",
  deleted: "removed",
  removed: "removed",
} as const satisfies Record<InstallAction, string>;

export type InstallStatus = (typeof INSTALL_STATUS)[InstallAction];

export interface InstallationChange {
  installationId: number;
  action: InstallAction;
  /** The repos the event names, or null when it covers the whole installation. */
  repos: Repo[] | null;
}

type RepoList = "repositories" | "repositories_added" | "repositories_removed";

/**
 * The installation events GitHub sends every App (F149), keyed "event.action", with the
 * payload field that lists their repos, or null when they cover the whole installation.
 */
const INSTALL_EVENTS = new Map<string, [InstallAction, RepoList | null]>([
  ["installation.created", ["created", "repositories"]],
  ["installation.deleted", ["deleted", null]],
  ["installation.suspend", ["suspend", null]],
  ["installation.unsuspend", ["unsuspend", null]],
  ["installation_repositories.added", ["added", "repositories_added"]],
  ["installation_repositories.removed", ["removed", "repositories_removed"]],
]);

/** The installation change an event brings, or null for every other event and action. */
export function installationChange(event: string, p: Payload): InstallationChange | null {
  const known = INSTALL_EVENTS.get(`${event}.${p.action}`);
  if (known === undefined) return null;
  const [action, list] = known;
  return {
    installationId: p.installation.id,
    action,
    repos: list === null ? null : (p[list] ?? []),
  };
}

/** A repo the gate keeps, with the installation action that last touched it. */
export interface StoredRepo {
  repo_id: number;
  full_name: string;
  installation_id: number;
  last_action: InstallAction | null;
}

/**
 * Reads every stored repo with the newest installation change that names it. SQLite
 * takes the bare `action` from the row holding MAX(seq), so the whole history counts.
 */
export function storedRepos(db: D1Database): D1PreparedStatement {
  return db.prepare(
    `SELECT r.repo_id, r.full_name, r.installation_id, h.action AS last_action
     FROM gate_repos r LEFT JOIN (
       SELECT j.value AS repo_id, json_extract(a.data, '$.action') AS action, MAX(a.seq)
       FROM audit_log a, json_each(a.data, '$.repo_ids') j
       WHERE a.action = 'gate.installation_changed' GROUP BY j.value
     ) h ON h.repo_id = r.repo_id
     ORDER BY r.full_name`,
  );
}

/** Where a stored repo stands. Every stored repo came in with an add, so no history means installed. */
export function statusOf(repo: StoredRepo): InstallStatus {
  return repo.last_action === null ? "installed" : INSTALL_STATUS[repo.last_action];
}

const ADDS = new Set<InstallAction>(["created", "added"]);
const TURNS_OFF = new Set<InstallAction>(["deleted", "suspend", "removed"]);

/**
 * The repos a change actually changes: for an add, project repos that are new, not
 * installed, or moved or renamed; otherwise stored repos it names (or its whole
 * installation) that aren't already where it leaves them. Nothing else is recorded.
 */
function touched({ action, installationId, repos }: InstallationChange, stored: StoredRepo[]) {
  const byId = new Map(stored.map((r) => [r.repo_id, r]));
  const candidates: Repo[] = ADDS.has(action)
    ? (repos ?? []).filter((r) => isGateable(r.full_name))
    : stored
        .filter((r) =>
          // A repo already removed from the installation isn't part of it any more.
          repos === null
            ? r.installation_id === installationId && statusOf(r) !== "removed"
            : repos.some((n) => n.id === r.repo_id),
        )
        .map((r) => ({ id: r.repo_id, full_name: r.full_name }));
  return candidates.filter((r) => {
    const known = byId.get(r.id);
    if (known === undefined || statusOf(known) !== INSTALL_STATUS[action]) return true;
    return (
      ADDS.has(action) &&
      (known.installation_id !== installationId || known.full_name !== r.full_name)
    );
  });
}

function installationStatements(
  db: D1Database,
  changes: InstallationChange[],
  stored: StoredRepo[],
  ts: string,
) {
  const statements: D1PreparedStatement[] = [];
  const entries: Omit<AuditEntry, "actor">[] = [];
  for (const change of changes) {
    const repos = touched(change, stored);
    if (repos.length === 0) continue;
    const ids = JSON.stringify(repos.map((r) => r.id));
    if (ADDS.has(change.action)) {
      for (const r of repos) {
        // A stored repo GitHub renamed may still hold this name; it gets a placeholder
        // that can't clash, until GitHub names it again.
        statements.push(
          db
            .prepare(
              "UPDATE gate_repos SET full_name = '#' || repo_id, updated_at = ? WHERE full_name = ? AND repo_id <> ?",
            )
            .bind(ts, r.full_name, r.id),
          db
            .prepare(
              `INSERT INTO gate_repos (repo_id, full_name, installation_id, updated_at) VALUES (?, ?, ?, ?)
               ON CONFLICT (repo_id) DO UPDATE SET full_name = excluded.full_name,
                 installation_id = excluded.installation_id, updated_at = excluded.updated_at`,
            )
            .bind(r.id, r.full_name, change.installationId, ts),
        );
      }
      // Every kind starts off; a repo added again keeps the modes it had.
      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO gate_modes (repo_id, kind, updated_at)
             SELECT r.value, k.value, ? FROM json_each(?) r, json_each(?) k`,
          )
          .bind(ts, ids, JSON.stringify(KINDS)),
      );
    }
    if (TURNS_OFF.has(change.action)) {
      statements.push(
        db
          .prepare(
            `UPDATE gate_modes SET mode = 'off', updated_at = ?
             WHERE mode <> 'off' AND repo_id IN (SELECT value FROM json_each(?))`,
          )
          .bind(ts, ids),
      );
    }
    entries.push({
      action: "gate.installation_changed",
      data: {
        installation_id: change.installationId,
        action: change.action,
        repo_ids: repos.map((r) => r.id),
      },
    });
  }
  return { statements, entries };
}

/** Who reported an installation change: GitHub's event, or an admin's refresh. */
export type Reporter = "github" | { githubId: number };

/**
 * Records installation changes in one audited write, together with `alongside`:
 * project repos added with every kind off, and repos removed or suspended turned off
 * (plan 3.19 d). `changes` is worked out from the stored repos, read in the same batch
 * as the chain head. Returns false, writing nothing, when nothing changes.
 */
export async function recordInstallations(
  db: D1Database,
  ts: string,
  by: Reporter,
  changes: (stored: StoredRepo[]) => InstallationChange[],
  alongside: D1PreparedStatement[] = [],
): Promise<boolean> {
  const reads = [storedRepos(db), ...(by === "github" ? [] : [pidRead(db, by.githubId)])];
  return withAudit(db, ts, reads, async ([storedResult, pidResult]) => {
    const stored = (storedResult?.results ?? []) as unknown as StoredRepo[];
    const { statements, entries } = installationStatements(db, changes(stored), stored, ts);
    if (entries.length === 0) return { result: false };
    const admin =
      by === "github" ? null : await ensureSubject(db, by.githubId, pidOf(pidResult), ts);
    const actor = admin === null ? "github" : `pid:${admin.pid}`;
    return {
      result: true,
      change: {
        statements: [...(admin?.statements ?? []), ...statements, ...alongside],
        entries: entries.map((e) => ({ ...e, actor })),
      },
    };
  });
}

/**
 * What a refresh from GitHub finds. A suspended installation is a suspend. Otherwise
 * the listed repos are added, and every stored repo GitHub doesn't list is removed,
 * whatever installation it was stored under: ORG has one installation, so a repo left
 * under an old one is a repo whose uninstall was missed.
 */
export function refreshChanges(
  { installationId, suspended, repos: listed }: InstallationState,
  stored: StoredRepo[],
): InstallationChange[] {
  if (suspended) return [{ installationId, action: "suspend", repos: null }];
  const ids = new Set(listed.map((r) => r.id));
  const gone = stored
    .filter((r) => !ids.has(r.repo_id))
    .map((r) => ({ id: r.repo_id, full_name: r.full_name }));
  return [
    { installationId, action: "added", repos: listed },
    { installationId, action: "removed", repos: gone },
  ];
}

export type ModeOutcome = "saved" | "missing" | "not-gateable";

export interface ModeRequest {
  repoId: number;
  kind: Kind;
  mode: SettableMode;
  githubId: number;
  ts: string;
}

/**
 * Every repo's mode for each kind, for the public pages, from one query. A repo the gate
 * has no row for is `off`.
 */
export async function publicModes(db: D1Database): Promise<(fullName: string, kind: Kind) => Mode> {
  const { results } = await db
    .prepare(
      `SELECT r.full_name, m.kind, m.mode FROM gate_modes m JOIN gate_repos r ON r.repo_id = m.repo_id`,
    )
    .all<{ full_name: string; kind: Kind; mode: Mode }>();
  const key = (fullName: string, kind: Kind) => `${fullName} ${kind}`;
  const modes = new Map(results.map((r) => [key(r.full_name, r.kind), r.mode]));
  return (fullName, kind) => modes.get(key(fullName, kind)) ?? "off";
}

/** The reads `decideMode` needs, for one batch: the repo's current mode and the admin's pid. */
export function modeReads(db: D1Database, { repoId, kind, githubId }: ModeRequest) {
  return [
    db
      .prepare(
        `SELECT r.full_name, m.mode FROM gate_modes m JOIN gate_repos r ON r.repo_id = m.repo_id
         WHERE m.repo_id = ? AND m.kind = ?`,
      )
      .bind(repoId, kind),
    pidRead(db, githubId),
  ];
}

/** Decides an admin's mode change: nothing when it's the same, otherwise the change and `gate.mode_changed`. */
export async function decideMode(
  db: D1Database,
  req: ModeRequest,
  [current, pidResult]: D1Result[],
): Promise<Decision<ModeOutcome>> {
  const row = current?.results[0] as { full_name: string; mode: string } | undefined;
  if (row === undefined) return { result: "missing" };
  if (req.mode !== "off" && !isGateable(row.full_name)) return { result: "not-gateable" };
  if (row.mode === req.mode) return { result: "saved" };
  const { pid, statements } = await ensureSubject(db, req.githubId, pidOf(pidResult), req.ts);
  statements.push(
    db
      .prepare("UPDATE gate_modes SET mode = ?, updated_at = ? WHERE repo_id = ? AND kind = ?")
      .bind(req.mode, req.ts, req.repoId, req.kind),
  );
  const entry: AuditEntry = {
    actor: `pid:${pid}`,
    action: "gate.mode_changed",
    data: { repo_id: req.repoId, kind: req.kind, from: row.mode, to: req.mode },
  };
  return { result: "saved", change: { statements, entries: [entry] } };
}
