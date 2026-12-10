import { BOTS, KINDS, type Kind, PROJECTS } from "../config";
import type { Env } from "../env";
import {
  type Agreement,
  hasAgreed,
  hasLapsed,
  type Standing,
  standing,
  standingReads,
} from "./agreement";
import {
  type AuditEntry,
  type Decision,
  GATE_ACTOR,
  GITHUB_ACTOR,
  withAuditOrPlain,
} from "./audit";
import { firstOf, hasRows, rowsOf } from "./d1";
import {
  cancelQueued,
  type GateAction,
  gateAction,
  leaseEnd,
  queueOp,
  type Variant,
} from "./enforce";
import {
  type Clock,
  canWrite,
  gateInstallation,
  type InstallationState,
  type Repo,
} from "./github-app";
import { type Alert, alert, itemArgs, queueAlertsNow } from "./matrix";
import { actingSubject, pidRead } from "./subjects";
import { utcDay } from "./time";

/** The repos the gate may watch: those of ORG's projects. Outside repos come with their own slice. */
const GATEABLE = new Set(PROJECTS.filter((p) => !p.external).flatMap((p) => p.repos));

export function isGateable(fullName: string): boolean {
  return GATEABLE.has(fullName);
}

/** The modes an admin can set for a repo's kind. The schema CHECK repeats this list. */
export const MODES = ["off", "observe", "enforce"] as const;

export type Mode = (typeof MODES)[number];

export function isMode(value: string): value is Mode {
  return (MODES as readonly string[]).includes(value);
}

/** What the gate counts for new items, in the order the admin page shows them. */
export const OUTCOMES = [
  "compliant",
  "observed",
  "closed",
  "missed_caught",
  "skipped_transfer",
] as const;

export type Outcome = (typeof OUTCOMES)[number];

/** What the gate decided about an item it saw. The gate_items CHECK repeats this list. */
export const ITEM_OUTCOMES = [
  "compliant",
  "observed",
  "closed",
  "overridden",
  "skipped_transfer",
] as const;

export type ItemOutcome = (typeof ITEM_OUTCOMES)[number];

export interface Account {
  id: number;
  login: string;
}

/** An issue, pull request or discussion, as its event brings it. */
export interface Item {
  kind: Kind;
  repo: Repo;
  installationId: number;
  number: number;
  /** The GraphQL id, which discussions are closed and locked by. */
  nodeId: string;
  createdAt: string;
  author: Account;
}

/** A new item. A transferred one needs write on both repos (plan 3.12, F118). */
export interface NewItem extends Item {
  transferred: boolean;
}

/** What an item event brings: a new item, or a closed one someone reopened (plan 3.22, 2.6). */
export type ItemEvent =
  | { type: "new"; item: NewItem }
  | { type: "reopened"; item: Item; sender: Account };

/** The event for each kind, the payload field that holds the item, and the action that makes one. */
const ITEM_EVENTS = new Map<string, { kind: Kind; field: string; created: string }>([
  ["issues", { kind: "issue", field: "issue", created: "opened" }],
  ["pull_request", { kind: "pr", field: "pull_request", created: "opened" }],
  ["discussion", { kind: "discussion", field: "discussion", created: "created" }],
]);

/** The parts of a payload the gate reads. GitHub signed it, so its shape is GitHub's. */
interface Payload {
  action?: string;
  installation: { id: number };
  repository: Repo;
  sender?: Account;
  changes?: { old_issue?: unknown };
  repositories?: Repo[];
  repositories_added?: Repo[];
  repositories_removed?: Repo[];
  [field: string]: unknown;
}

/** The item event a delivery brings, or null for every other event and action (plan 3.19 a). */
export function itemEvent(event: string, payload: Payload): ItemEvent | null {
  const wanted = ITEM_EVENTS.get(event);
  if (wanted === undefined) return null;
  const reopened = payload.action === "reopened";
  if (!reopened && payload.action !== wanted.created) return null;
  const raw = payload[wanted.field] as {
    number: number;
    node_id: string;
    created_at: string;
    user: Account;
  };
  const item: Item = {
    kind: wanted.kind,
    repo: { id: payload.repository.id, full_name: payload.repository.full_name },
    installationId: payload.installation.id,
    number: raw.number,
    nodeId: raw.node_id,
    createdAt: raw.created_at,
    author: { id: raw.user.id, login: raw.user.login },
  };
  if (reopened) {
    const sender = payload.sender as Account;
    return { type: "reopened", item, sender: { id: sender.id, login: sender.login } };
  }
  return { type: "new", item: { ...item, transferred: payload.changes?.old_issue !== undefined } };
}

export function allowedBot(fullName: string, id: number): boolean {
  return [...BOTS.default, ...(BOTS.perRepo[fullName] ?? [])].some((bot) => bot.id === id);
}

/** An item by its repo, kind and number, as tables and payloads store it. */
export interface ItemRef {
  repo_id: number;
  kind: Kind;
  number: number;
}

/** gate_daily's counts of items, as opposed to comments. */
export const ITEM_COUNTS = "subject = 'item'";

/** gate_items rows a maintainer reopened. */
export const OVERRIDDEN = "outcome = 'overridden'";

/** webhook_daily's name for PyCal Gate's deliveries. */
export const GATE_APP = "gate";

/** Each repo's modes `m` with the repo `r` they belong to, for a FROM clause. */
export const MODES_WITH_REPOS = "gate_modes m JOIN gate_repos r ON r.repo_id = m.repo_id";

/** A repo's kind as a set key. */
export function modeKey(r: Pick<ItemRef, "repo_id" | "kind">): string {
  return `${r.repo_id} ${r.kind}`;
}

/** An item as a set key. */
export function itemKey(r: ItemRef): string {
  return `${modeKey(r)} ${r.number}`;
}

/** Which item `item` is, as the values a statement binds in that order. */
export function itemValues(item: Item): [number, Kind, number] {
  return [item.repo.id, item.kind, item.number];
}

/** Which item `item` is, as the tables and the audit log name it. */
export function itemRef(item: Item): ItemRef {
  return { repo_id: item.repo.id, kind: item.kind, number: item.number };
}

/** The repo's mode for an item's kind, and since when it enforces. */
interface ModeRow {
  mode: Mode;
  enforce_since: string | null;
}

/** Whether a repo's mode reaches an item: enforce only reaches items created since it began. */
function reaches(row: ModeRow | undefined, createdAt: string): row is ModeRow {
  if (row === undefined || row.mode === "off") return false;
  return row.mode !== "enforce" || Date.parse(createdAt) >= Date.parse(row.enforce_since ?? "");
}

/** A delivery past the action filter: its GUID, its UTC day and its size. */
export interface Delivery {
  id: string;
  ts: string;
  bytes: number;
}

/** Records a delivery: its GUID, so it's handled once, and the day's count. */
export function deliveryStatements(db: D1Database, d: Delivery): D1PreparedStatement[] {
  return [
    db
      .prepare("INSERT INTO gate_deliveries (delivery_id, received_at) VALUES (?, ?)")
      .bind(d.id, d.ts),
    countDelivery(db, utcDay(d.ts), d.bytes),
  ];
}

/**
 * Whether a write failed because something else handled the same thing first: another
 * copy of the delivery, or the safety pass deciding the same item. The reads skip what
 * was already handled, so only two writers at once end up here.
 */
export function isAlreadyHandled(err: unknown): boolean {
  return (
    err instanceof Error &&
    ["gate_deliveries", "gate_items"].some((t) =>
      err.message.includes(`UNIQUE constraint failed: ${t}`),
    )
  );
}

/** Whether a delivery was already handled. */
function seenRead(db: D1Database, d: Delivery): D1PreparedStatement {
  return db.prepare("SELECT 1 FROM gate_deliveries WHERE delivery_id = ?").bind(d.id);
}

/** The rows `table` holds for `items`, keyed by repo, kind and number, for a batch. */
export function heldIn(
  db: D1Database,
  table: "gate_items" | "gate_commented",
  items: Item[],
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT t.* FROM ${table} t JOIN json_each(?) j
       ON t.repo_id = json_extract(j.value, '$[0]') AND t.kind = json_extract(j.value, '$[1]')
         AND t.number = json_extract(j.value, '$[2]')`,
    )
    .bind(JSON.stringify(items.map((i) => [i.repo.id, i.kind, i.number])));
}

/** The reads every item decision starts with, for one batch. */
function decisionReads(db: D1Database, d: Delivery, item: Item): D1PreparedStatement[] {
  return [
    seenRead(db, d),
    db
      .prepare("SELECT mode, enforce_since FROM gate_modes WHERE repo_id = ? AND kind = ?")
      .bind(item.repo.id, item.kind),
    heldIn(db, "gate_items", [item]),
    heldIn(db, "gate_commented", [item]),
    ...standingReads(db, item.author.id, d.ts),
  ];
}

/** What an item's reads found. */
interface Found {
  seen: boolean;
  mode: ModeRow | undefined;
  outcome: ItemOutcome | undefined;
  commented: boolean;
  author: Standing;
}

function found([seen, mode, outcome, commented, ...person]: D1Result[]): Found {
  return {
    seen: hasRows(seen),
    mode: firstOf<ModeRow>(mode),
    outcome: firstOf<{ outcome: ItemOutcome }>(outcome)?.outcome,
    commented: hasRows(commented),
    author: standing(person),
  };
}

/**
 * Records what the gate decided about an item it sees for the first time. A second
 * writer that decided the same item at once fails here, so only one decision counts.
 */
export function seeItem(db: D1Database, item: Item, outcome: ItemOutcome, ts: string) {
  return db
    .prepare(
      "INSERT INTO gate_items (repo_id, kind, number, outcome, seen_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(...itemValues(item), outcome, ts);
}

/** Records a new decision about an item the gate already saw. */
function decideAgain(db: D1Database, item: Item, outcome: ItemOutcome) {
  return db
    .prepare("UPDATE gate_items SET outcome = ? WHERE repo_id = ? AND kind = ? AND number = ?")
    .bind(outcome, ...itemValues(item));
}

/**
 * A live "can this login write to this repo?" check that asks GitHub once per login and
 * repo for whoever holds it: `withAudit` decides again after a chain conflict, and a
 * second decision mustn't ask GitHub again. It asks GitHub at most `limit` times and
 * answers undefined for a login it would have to ask about beyond that.
 */
export function writeChecks(env: Env, clock: Clock, limit = Number.POSITIVE_INFINITY) {
  const asked = new Map<string, Promise<boolean>>();
  return (
    installationId: number,
    fullName: string,
    login: string,
  ): Promise<boolean> | undefined => {
    const key = `${installationId} ${fullName} ${login}`;
    let answer = asked.get(key);
    if (answer === undefined && asked.size < limit) {
      answer = canWrite(gateInstallation(env, installationId), fullName, login, clock);
      asked.set(key, answer);
    }
    return answer;
  };
}

export type WriteCheck = ReturnType<typeof writeChecks>;

/**
 * Queues closing and locking `item`, with a comment unless it already `commented`, and
 * returns the statements, the audit entry and the op to send (plan 3.22, 2.2). The
 * comment greets people who lapsed differently from people who never agreed. The caller
 * records the item's outcome, since only it knows whether the gate saw the item before.
 */
export function queueClose(
  db: D1Database,
  item: Item,
  commented: boolean,
  author: Agreement,
  ts: string,
  nextAt: string,
) {
  const comment: Variant | null = commented ? null : hasLapsed(author) ? "lapsed" : "first";
  const action = gateAction(item, comment);
  const statements = [
    queueOp(db, "gate_action", action, ts, nextAt),
    ...(comment === null
      ? []
      : [
          db
            .prepare(
              "INSERT OR IGNORE INTO gate_commented (repo_id, kind, number, commented_at) VALUES (?, ?, ?, ?)",
            )
            .bind(...itemValues(item), ts),
        ]),
  ];
  const entry: AuditEntry = {
    actor: GATE_ACTOR,
    action: "gate.close_queued",
    data: { ...itemRef(item), variant: comment },
  };
  return { statements, entry, action };
}

/** What handling an item event leaves to do after the write: the close and the alerts to send now. */
export interface Handled {
  action: GateAction | null;
  alerts: Alert[];
}

/** A decision that leaves nothing to send. */
function nothingToSend(): Handled {
  return { action: null, alerts: [] };
}

/**
 * Decides a new item (plan 3.19 and 3.22): step 0a, then 2 (allowed bot), 3 (has
 * agreed) and 4 (can write, asked live). Observe counts what it would close; enforce
 * queues closing it, in one audited write. Everything is written with the delivery's
 * GUID, so a redelivery changes nothing. Throws GitHubError when GitHub can't answer
 * step 4, writing nothing, so GitHub can deliver it again.
 */
export async function handleNew(
  env: Env,
  item: NewItem,
  d: Delivery,
  clock: Clock,
): Promise<Handled> {
  const db = env.DB;
  const record = deliveryStatements(db, d);
  // Nothing to read for an item the gate never watches; a redelivery fails on its GUID.
  if (!isGateable(item.repo.full_name) || item.author.id === BOTS.self.id) {
    await db.batch(record);
    return nothingToSend();
  }
  const canWriteNow = writeChecks(env, clock);
  return decideAndWrite(db, d, decisionReads(db, d, item), async (results) => {
    const f = found(results);
    // An item already decided is decided once: a redelivery, or one the safety pass caught
    // first. A redelivery of anything else fails on its GUID when it's written.
    if (f.outcome !== undefined || !reaches(f.mode, item.createdAt)) return { write: record };
    const outcome = await judge(item, f.mode, f.author, canWriteNow);
    const counted = [seeItem(db, item, outcome, d.ts), countItem(db, utcDay(d.ts), item, outcome)];
    if (outcome !== "closed") return { write: [...counted, ...record] };
    return closeWrite(queueClose(db, item, f.commented, f.author, d.ts, leaseEnd(d.ts)), [
      ...counted,
      ...record,
    ]);
  });
}

/** Steps 0a (transfers) to 4 for a new item `mode` reaches. */
async function judge(
  item: NewItem,
  mode: ModeRow,
  author: Standing,
  canWriteNow: WriteCheck,
): Promise<"compliant" | "observed" | "closed" | "skipped_transfer"> {
  if (item.transferred) return "skipped_transfer";
  if (allowedBot(item.repo.full_name, item.author.id) || hasAgreed(author)) return "compliant";
  if (await canWriteNow(item.installationId, item.repo.full_name, item.author.login)) {
    return "compliant";
  }
  return mode.mode === "enforce" ? "closed" : "observed";
}

/**
 * Decides a reopened item the gate closed (plan 3.22, 2.6). Only enforce looks at
 * reopens. A sender who can write overrides the gate: the item stays open, any close
 * still queued is cancelled, and the room gets a notice (plan 3.23 a). An author who has
 * agreed by now keeps it open. Anyone else gets it closed and locked again, without a
 * second comment.
 */
export function handleReopened(
  env: Env,
  item: Item,
  sender: Account,
  d: Delivery,
  clock: Clock,
): Promise<Handled> {
  // Like observe, a repo the gate doesn't watch (step 0a) leaves nothing to record.
  if (!isGateable(item.repo.full_name)) return Promise.resolve(nothingToSend());
  const db = env.DB;
  const record = deliveryStatements(db, d);
  const canWriteNow = writeChecks(env, clock);
  return decideAndWrite(db, d, decisionReads(db, d, item), async (results) => {
    const f = found(results);
    if (f.seen || f.mode?.mode !== "enforce") return { write: [] };
    if (f.outcome !== "closed" || sender.id === BOTS.self.id) return { write: record };
    if (await canWriteNow(item.installationId, item.repo.full_name, sender.login)) {
      return {
        audited: {
          statements: [
            decideAgain(db, item, "overridden"),
            cancelQueued(db, item, "overridden", d.ts),
            ...record,
          ],
          entry: {
            actor: GATE_ACTOR,
            action: "gate.overridden",
            data: { ...itemRef(item) },
          },
          alerts: [alert("override", itemArgs(item.repo.full_name, item.kind, item.number))],
        },
      };
    }
    if (hasAgreed(f.author)) return { write: [decideAgain(db, item, "compliant"), ...record] };
    return closeWrite(queueClose(db, item, true, f.author, d.ts, leaseEnd(d.ts)), [
      countItem(db, utcDay(d.ts), item, "closed"),
      ...record,
    ]);
  });
}

/**
 * What a decision writes: plain statements, or an audited change with the op and the
 * alerts it queues, if any.
 */
type Write =
  | { write: D1PreparedStatement[] }
  | {
      audited: { statements: D1PreparedStatement[]; entry: AuditEntry; alerts?: Alert[] };
      action?: GateAction;
    };

/**
 * Reads `reads` with the audit head, decides, and writes: an audited change in the
 * batch `withAudit` writes, with its alerts queued, anything else in one batch of its
 * own. Returns the op and the alerts to send.
 */
async function decideAndWrite(
  db: D1Database,
  d: Delivery,
  reads: D1PreparedStatement[],
  decide: (results: D1Result[]) => Promise<Write>,
): Promise<Handled> {
  return withAuditOrPlain(db, d.ts, reads, async (results) => {
    const w = await decide(results);
    if (!("audited" in w)) return { result: nothingToSend(), plain: w.write };
    const alerts = w.audited.alerts ?? [];
    return {
      result: { action: w.action ?? null, alerts },
      change: {
        statements: [...w.audited.statements, ...queueAlertsNow(db, alerts, d.ts)],
        entries: [w.audited.entry],
      },
    };
  });
}

/** Writes a queued close with `alongside`, audited, and sends it after. */
function closeWrite(close: ReturnType<typeof queueClose>, alongside: D1PreparedStatement[]): Write {
  return {
    audited: { statements: [...close.statements, ...alongside], entry: close.entry },
    action: close.action,
  };
}

/** Counts an item for its UTC day. */
export function countItem(
  db: D1Database,
  day: string,
  item: Item,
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
function countDelivery(db: D1Database, day: string, bytes: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO webhook_daily (day, app, events, max_bytes) VALUES (?, '${GATE_APP}', 1, ?)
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

/**
 * The alert for a change that touched `repos` (plan 3.23 a): urgent when the gate went
 * off for them, a notice otherwise. Only project repos are named; others are counted.
 */
function installationAlert(action: InstallAction, repos: Repo[]): Alert {
  return alert(TURNS_OFF.has(action) ? "installation_lost" : "installation_added", {
    action,
    count: repos.length,
    repos: repos.map((r) => r.full_name).filter(isGateable),
  });
}

/** A notice for repos an installation event adds that aren't projects, so the gate ignores them. */
function unknownRepos(changes: InstallationChange[]): Alert[] {
  const names = changes
    .filter((c) => ADDS.has(c.action))
    .flatMap((c) => (c.repos ?? []).map((r) => r.full_name))
    .filter((n) => !isGateable(n));
  return names.length === 0 ? [] : [alert("installation_unknown", { repos: names })];
}

function installationStatements(
  db: D1Database,
  changes: InstallationChange[],
  stored: StoredRepo[],
  ts: string,
) {
  const statements: D1PreparedStatement[] = [];
  const entries: Omit<AuditEntry, "actor">[] = [];
  const alerts: Alert[] = [];
  for (const change of changes) {
    const repos = touched(change, stored);
    if (repos.length === 0) continue;
    alerts.push(installationAlert(change.action, repos));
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
  return { statements, entries, alerts };
}

/** Who reported an installation change: GitHub's event, or an admin's refresh. */
export type Reporter = typeof GITHUB_ACTOR | { githubId: number };

/**
 * Records installation changes in one audited write, together with `alongside`:
 * project repos added with every kind off, and repos removed or suspended turned off
 * (plan 3.19 d), each with its alert (plan 3.23 a). An event that adds repos which
 * aren't projects also queues a notice; a refresh lists them every time, so it doesn't.
 * `changes` is worked out from the stored repos, read in the same batch as the chain
 * head. When nothing changes, `alongside` and any notice are written on their own.
 * Returns the alerts to send.
 */
export async function recordInstallations(
  db: D1Database,
  ts: string,
  by: Reporter,
  changes: (stored: StoredRepo[]) => InstallationChange[],
  alongside: D1PreparedStatement[] = [],
): Promise<Alert[]> {
  const reads = [storedRepos(db), ...(by === GITHUB_ACTOR ? [] : [pidRead(db, by.githubId)])];
  return withAuditOrPlain(db, ts, reads, async ([storedResult, pidResult]) => {
    const stored = rowsOf<StoredRepo>(storedResult);
    const found = changes(stored);
    const recorded = installationStatements(db, found, stored, ts);
    const alerts = [...recorded.alerts, ...(by === GITHUB_ACTOR ? unknownRepos(found) : [])];
    const queued = queueAlertsNow(db, alerts, ts);
    if (recorded.entries.length === 0) return { result: alerts, plain: [...alongside, ...queued] };
    const admin = by === GITHUB_ACTOR ? null : await actingSubject(db, by.githubId, pidResult, ts);
    const actor = admin?.actor ?? GITHUB_ACTOR;
    return {
      result: alerts,
      change: {
        statements: [...(admin?.statements ?? []), ...recorded.statements, ...queued, ...alongside],
        entries: recorded.entries.map((e) => ({ ...e, actor })),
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

export type ModeOutcome = "saved" | "missing" | "not-gateable" | "no-write";

export interface ModeRequest {
  repoId: number;
  kind: Kind;
  mode: Mode;
  githubId: number;
  ts: string;
}

/**
 * Every repo's mode for each kind, for the public pages, from one query. A repo the gate
 * has no row for is `off`.
 */
export async function publicModes(db: D1Database): Promise<(fullName: string, kind: Kind) => Mode> {
  const { results } = await db
    .prepare(`SELECT r.full_name, m.kind, m.mode FROM ${MODES_WITH_REPOS}`)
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
        `SELECT r.full_name, r.installation_id, m.mode FROM ${MODES_WITH_REPOS}
         WHERE m.repo_id = ? AND m.kind = ?`,
      )
      .bind(repoId, kind),
    pidRead(db, githubId),
  ];
}

/**
 * Decides an admin's mode change: nothing when it's the same, otherwise the change and
 * `gate.mode_changed`. Switching to enforce needs `canEnforce` to confirm the
 * installation may write (plan 3.22, 2.1), and starts enforcing from now.
 */
export async function decideMode(
  db: D1Database,
  req: ModeRequest,
  [current, pidResult]: D1Result[],
  canEnforce: (installationId: number) => Promise<boolean>,
): Promise<Decision<ModeOutcome>> {
  const row = firstOf<{ full_name: string; installation_id: number; mode: string }>(current);
  if (row === undefined) return { result: "missing" };
  if (req.mode !== "off" && !isGateable(row.full_name)) return { result: "not-gateable" };
  if (row.mode === req.mode) return { result: "saved" };
  if (req.mode === "enforce" && !(await canEnforce(row.installation_id))) {
    return { result: "no-write" };
  }
  const { actor, statements } = await actingSubject(db, req.githubId, pidResult, req.ts);
  statements.push(
    db
      .prepare(
        `UPDATE gate_modes SET mode = ?1, updated_at = ?2,
           enforce_since = CASE WHEN ?1 = 'enforce' THEN ?2 ELSE enforce_since END
         WHERE repo_id = ?3 AND kind = ?4`,
      )
      .bind(req.mode, req.ts, req.repoId, req.kind),
  );
  const entry: AuditEntry = {
    actor,
    action: "gate.mode_changed",
    data: { repo_id: req.repoId, kind: req.kind, from: row.mode, to: req.mode },
  };
  return { result: "saved", change: { statements, entries: [entry] } };
}
