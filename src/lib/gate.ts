import { BOTS, isOrgRepo, isSiteRepo, KINDS, type Kind } from "../config";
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
import { activeBan, banMacs } from "./bans";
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
  type Account,
  type Clock,
  canWrite,
  gateInstallation,
  type InstallationState,
  type ListedRepo,
  type Repo,
} from "./github-app";
import { type Alert, alert, itemArgs, queueAlertsNow } from "./matrix";
import { packageListing } from "./packages";
import { actingSubject, pidRead } from "./subjects";
import { utcDay } from "./time";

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
  // Reopening once the author agrees (plan 3.32, 2.4).
  "reopened_on_join",
  "reopen_skipped",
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
  { type: "new"; item: NewItem } | { type: "reopened"; item: Item; sender: Account };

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
  repository: ListedRepo;
  sender?: Account;
  changes?: { old_issue?: unknown };
  repositories?: ListedRepo[];
  repositories_added?: ListedRepo[];
  repositories_removed?: ListedRepo[];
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
  /** Whether the repo reopens items once their author agrees (plan 3.32, 2.1). */
  reopen_on_join?: number;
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

/**
 * Which of `items` the gate already saw and already commented on, in one read: rows of
 * repo_id, kind, number and the table they're from (plan 3.31, 2.4).
 */
export function seenAndCommented(db: D1Database, items: Item[]): D1PreparedStatement {
  const sql = (table: string) =>
    `SELECT '${table}' AS t, x.repo_id, x.kind, x.number FROM ${table} x JOIN json_each(?1) j
       ON x.repo_id = json_extract(j.value, '$[0]') AND x.kind = json_extract(j.value, '$[1]')
         AND x.number = json_extract(j.value, '$[2]')`;
  return db
    .prepare(`${sql("gate_items")} UNION ALL ${sql("gate_commented")}`)
    .bind(JSON.stringify(items.map((i) => [i.repo.id, i.kind, i.number])));
}

/** The reads every item decision starts with, for one batch; `macs` are the author's ban fingerprints. */
function decisionReads(
  db: D1Database,
  d: Delivery,
  item: Item,
  macs: string[],
): D1PreparedStatement[] {
  return [
    seenRead(db, d),
    db
      .prepare(
        `SELECT m.mode, m.enforce_since, r.reopen_on_join FROM ${MODES_WITH_REPOS}
         WHERE m.repo_id = ? AND m.kind = ?`,
      )
      .bind(item.repo.id, item.kind),
    heldIn(db, "gate_items", [item]),
    heldIn(db, "gate_commented", [item]),
    ...standingReads(db, item.author.id, d.ts, false, macs),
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

/** Records that the gate let `items` through after all, in one statement. */
export function letThrough(db: D1Database, items: ItemRef[]): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE gate_items SET outcome = 'compliant' WHERE outcome = 'closed' AND EXISTS (
         SELECT 1 FROM json_each(?) j WHERE json_extract(j.value, '$[0]') = repo_id
           AND json_extract(j.value, '$[1]') = kind AND json_extract(j.value, '$[2]') = number)`,
    )
    .bind(JSON.stringify(items.map((i) => [i.repo_id, i.kind, i.number])));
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
  banned = false,
  reopen = false,
) {
  const comment: Variant | null = commented
    ? null
    : banned
      ? "banned"
      : hasLapsed(author)
        ? "lapsed"
        : "first";
  const action = gateAction(item, comment, reopen);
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
 * Decides a new item (plan 3.19 and 3.22): step 0a (the repo is registered and the
 * kind's mode isn't off, from the decision batch's mode read, plan 3.26, 4.1), then 2
 * (allowed bot), 3 (has agreed) and 4 (can write, asked live). Observe counts what it would close; enforce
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
  // Nothing to read for the gate's own items; a redelivery fails on its GUID.
  if (item.author.id === BOTS.self.id) {
    await db.batch(record);
    return nothingToSend();
  }
  const canWriteNow = writeChecks(env, clock);
  const macs = await banMacs(env, item.author.id);
  return decideAndWrite(db, d, decisionReads(db, d, item, macs), async (results) => {
    const f = found(results);
    // An item already decided is decided once: a redelivery, or one the safety pass caught
    // first. A redelivery of anything else fails on its GUID when it's written.
    if (f.outcome !== undefined || !reaches(f.mode, item.createdAt)) return { write: record };
    const banned = activeBan(f.author.bans, d.ts) !== undefined;
    const outcome = await judge(item, f.mode, f.author, banned, canWriteNow);
    const counted = [seeItem(db, item, outcome, d.ts), countItem(db, utcDay(d.ts), item, outcome)];
    if (outcome !== "closed") return { write: [...counted, ...record] };
    const close = queueClose(
      db,
      item,
      f.commented,
      f.author,
      d.ts,
      leaseEnd(d.ts),
      banned,
      f.mode?.reopen_on_join === 1,
    );
    return closeWrite(close, [...counted, ...record]);
  });
}

/**
 * Steps 0a (transfers) to 4 for a new item `mode` reaches. Step 0c, a ban under the Code
 * of Conduct, comes before bots, agreement and write access, and closes only where the
 * kind enforces, since observe promises to close nothing (plan 3.31, decision 4).
 */
async function judge(
  item: NewItem,
  mode: ModeRow,
  author: Standing,
  banned: boolean,
  canWriteNow: WriteCheck,
): Promise<"compliant" | "observed" | "closed" | "skipped_transfer"> {
  if (item.transferred) return "skipped_transfer";
  if (banned) return mode.mode === "enforce" ? "closed" : "observed";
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
export async function handleReopened(
  env: Env,
  item: Item,
  sender: Account,
  d: Delivery,
  clock: Clock,
): Promise<Handled> {
  const db = env.DB;
  const record = deliveryStatements(db, d);
  const canWriteNow = writeChecks(env, clock);
  const macs = await banMacs(env, item.author.id);
  return decideAndWrite(db, d, decisionReads(db, d, item, macs), async (results) => {
    const f = found(results);
    // Like observe, a repo the gate doesn't enforce on (step 0a) leaves nothing to record.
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
    const banned = activeBan(f.author.bans, d.ts) !== undefined;
    if (!banned && hasAgreed(f.author)) {
      return { write: [decideAgain(db, item, "compliant"), ...record] };
    }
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
  item: { repo: Pick<Repo, "id">; kind: Kind },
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

/**
 * Whether the gate registers `r`: a public repo of ORG (plan 3.26, 4.1). A repo whose
 * visibility isn't given counts as private. Outside repos come with their own slice.
 */
function registrable(r: ListedRepo): boolean {
  return r.private === false && isOrgRepo(r.full_name);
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
  repos: ListedRepo[] | null;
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

/** The `repository` event's actions the gate acts on (plan 3.26, 4.1, F168). */
const REPO_ACTIONS = ["privatized", "publicized", "renamed", "transferred", "deleted"] as const;

export type RepoAction = (typeof REPO_ACTIONS)[number];

/** A change to one repo: from a `repository` event, or a refresh finding it private. */
export interface RepoChange {
  installationId: number;
  action: RepoAction;
  repo: ListedRepo;
}

/** The repo change a `repository` event brings, or null for every other event and action. */
export function repositoryChange(event: string, p: Payload): RepoChange | null {
  const action = REPO_ACTIONS.find((a) => a === p.action);
  if (event !== "repository" || action === undefined) return null;
  const { id, full_name, private: hidden } = p.repository;
  return {
    installationId: p.installation.id,
    action,
    repo: { id, full_name, private: hidden === true },
  };
}

/** What the gate records: a change to the installation, or to one repo. */
export type GateChange = InstallationChange | RepoChange;

function isRepoChange(c: GateChange): c is RepoChange {
  return "repo" in c;
}

/** A repo the gate keeps, with where the installation changes left it. */
export interface StoredRepo {
  repo_id: number;
  full_name: string;
  installation_id: number;
  status: InstallStatus;
  /** 1 for a public repo, 0 once GitHub says it's private (plan 3.26, 4.4). */
  public: number;
  guide_url: string | null;
  /**
   * 1 when pycal.org's package data lists it, 0 when it doesn't, null before the first
   * check and for the website repos (plan 3.27, 2.2).
   */
  in_packages: number | null;
  /** 1 when it reopens a gate-closed item once its author agrees (plan 3.32). */
  reopen_on_join: number;
  /** 1 when any kind closes items on it. */
  enforcing: number;
}

/** Reads every stored repo with its status, which install handling keeps (plan 3.25, 3.4). */
export function storedRepos(db: D1Database): D1PreparedStatement {
  return db.prepare(
    `SELECT repo_id, full_name, installation_id, status, public, guide_url, in_packages,
       reopen_on_join, EXISTS (SELECT 1 FROM gate_modes m WHERE m.repo_id = gate_repos.repo_id
         AND m.mode = 'enforce') AS enforcing
     FROM gate_repos ORDER BY full_name`,
  );
}

const ADDS = new Set<InstallAction>(["created", "added"]);
const TURNS_OFF = new Set<InstallAction>(["deleted", "suspend", "removed"]);

function isAdd(c: GateChange): c is InstallationChange {
  return !isRepoChange(c) && ADDS.has(c.action);
}

/**
 * The repos a change actually changes: for an add, public repos of ORG that are new, not
 * installed, private before, or moved or renamed; otherwise stored repos it names (or its
 * whole installation) that aren't already where it leaves them. Nothing else is recorded.
 */
function touched({ action, installationId, repos }: InstallationChange, stored: StoredRepo[]) {
  const byId = new Map(stored.map((r) => [r.repo_id, r]));
  const candidates: Repo[] = ADDS.has(action)
    ? (repos ?? []).filter(registrable)
    : stored
        .filter((r) =>
          // A repo already removed from the installation isn't part of it any more.
          repos === null
            ? r.installation_id === installationId && r.status !== "removed"
            : repos.some((n) => n.id === r.repo_id),
        )
        .map((r) => ({ id: r.repo_id, full_name: r.full_name }));
  return candidates.filter((r) => {
    const known = byId.get(r.id);
    if (known === undefined || known.status !== INSTALL_STATUS[action]) return true;
    return (
      ADDS.has(action) &&
      (known.installation_id !== installationId ||
        known.full_name !== r.full_name ||
        known.public === 0)
    );
  });
}

/**
 * The changes `changes` implies once the stored repos are known: each add, followed by
 * any stored public repo it lists as private, which GitHub made private while the event
 * saying so was missed (plan 3.26, 4.1).
 */
function withPrivatized(changes: GateChange[], stored: StoredRepo[]): GateChange[] {
  return changes.flatMap((c) => {
    if (!isAdd(c)) return [c];
    const hidden = (c.repos ?? []).filter(
      (r) => r.private === true && stored.some((s) => s.repo_id === r.id && s.public === 1),
    );
    return [
      c,
      ...hidden.map(
        (repo): RepoChange => ({ installationId: c.installationId, action: "privatized", repo }),
      ),
    ];
  });
}

/**
 * The alert for a change that touched `repos` (plan 3.23 a): urgent when the gate went
 * off for them, a notice otherwise. Repos waiting for GitHub to name them are counted only.
 */
function installationAlert(action: InstallAction, repos: Repo[]): Alert {
  return alert(TURNS_OFF.has(action) ? "installation_lost" : "installation_added", {
    action,
    count: repos.length,
    repos: repos.map((r) => r.full_name).filter(isOrgRepo),
  });
}

/** A notice for repos an installation event adds that the gate doesn't register (plan 3.26, 4.1). */
function unknownRepos(changes: GateChange[]): Alert[] {
  const names = changes
    .filter(isAdd)
    .flatMap((c) => (c.repos ?? []).filter((r) => !registrable(r)).map((r) => r.full_name));
  return names.length === 0 ? [] : [alert("installation_unknown", { repos: names })];
}

/** `repos` as JSON pairs of id and name, for statements that read them with json_each. */
function idNamePairs(repos: Repo[]): string {
  return JSON.stringify(repos.map((r) => [r.id, r.full_name]));
}

/**
 * What a repo GitHub renamed away holds instead of a name, before its id, as SQL. It
 * can't clash with a real name, and isOrgRepo refuses it.
 */
const PLACEHOLDER_SQL = "'#'";

/**
 * Frees the names `repos` take: a stored repo GitHub renamed may still hold one, and gets
 * a placeholder that can't clash, until GitHub names it again.
 */
function freeNames(db: D1Database, repos: Repo[], ts: string): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE gate_repos SET full_name = ${PLACEHOLDER_SQL} || repo_id, updated_at = ?1
       WHERE EXISTS (SELECT 1 FROM json_each(?2) j
         WHERE json_extract(j.value, '$[1]') = gate_repos.full_name
           AND json_extract(j.value, '$[0]') <> gate_repos.repo_id)`,
    )
    .bind(ts, idNamePairs(repos));
}

/** Turns every kind of `ids` off, modes first as the 0004 triggers expect (plan 3.26, 4.1). */
function modesOff(db: D1Database, ids: number[], ts: string): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE gate_modes SET mode = 'off', updated_at = ?
       WHERE mode <> 'off' AND repo_id IN (SELECT value FROM json_each(?))`,
    )
    .bind(ts, JSON.stringify(ids));
}

/** One column of one stored repo, set to `value`. */
function setRepo(
  db: D1Database,
  id: number,
  column: "public" | "status" | "full_name",
  value: number | string,
  ts: string,
): D1PreparedStatement {
  return db
    .prepare(`UPDATE gate_repos SET ${column} = ?, updated_at = ? WHERE repo_id = ?`)
    .bind(value, ts, id);
}

function installationStatements(
  db: D1Database,
  change: InstallationChange,
  repos: Repo[],
  ts: string,
): D1PreparedStatement[] {
  const ids = JSON.stringify(repos.map((r) => r.id));
  const statements: D1PreparedStatement[] = [];
  if (ADDS.has(change.action)) {
    statements.push(
      freeNames(db, repos, ts),
      db
        .prepare(
          `INSERT INTO gate_repos (repo_id, full_name, installation_id, updated_at)
           SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?1, ?2
           FROM json_each(?3) WHERE true
           ON CONFLICT (repo_id) DO UPDATE SET full_name = excluded.full_name,
             installation_id = excluded.installation_id, public = 1,
             updated_at = excluded.updated_at`,
        )
        .bind(change.installationId, ts, idNamePairs(repos)),
      // Every kind starts off; a repo added again keeps the modes it had.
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
      modesOff(
        db,
        repos.map((r) => r.id),
        ts,
      ),
    );
  }
  // Where the change leaves its repos, in the same write as its audit row (plan 3.25, 3.4).
  statements.push(
    db
      .prepare(
        "UPDATE gate_repos SET status = ?, updated_at = ? WHERE repo_id IN (SELECT value FROM json_each(?))",
      )
      .bind(INSTALL_STATUS[change.action], ts, ids),
  );
  return statements;
}

/**
 * What a repo change writes, or null when the stored repo is already where it leaves it
 * (plan 3.26, 4.1): made private, deleted or transferred out of ORG, its modes go off and
 * it's hidden; made public, it shows again with its modes still off; renamed, it takes
 * its new name. A repo the gate doesn't keep is left alone.
 */
function repoStatements(
  db: D1Database,
  { action, repo }: RepoChange,
  known: StoredRepo | undefined,
  ts: string,
): D1PreparedStatement[] | null {
  if (known === undefined) return null;
  const off = modesOff(db, [repo.id], ts);
  const rename = () =>
    known.full_name === repo.full_name
      ? null
      : [freeNames(db, [repo], ts), setRepo(db, repo.id, "full_name", repo.full_name, ts)];
  const remove = () =>
    known.status === "removed" ? null : [off, setRepo(db, repo.id, "status", "removed", ts)];
  switch (action) {
    case "privatized":
      return known.public === 0 ? null : [off, setRepo(db, repo.id, "public", 0, ts)];
    case "publicized":
      return known.public === 1 ? null : [setRepo(db, repo.id, "public", 1, ts)];
    case "renamed":
      return rename();
    case "transferred":
      return isOrgRepo(repo.full_name) ? rename() : remove();
    case "deleted":
      return remove();
  }
}

/**
 * Whether a repo change turns the gate off for the repo: made private, deleted or moved
 * out of ORG. A repo that was closing items then alerts the room (owner, 2026-12-10).
 */
function stopsGating({ action, repo }: RepoChange): boolean {
  return (
    action === "privatized" ||
    action === "deleted" ||
    (action === "transferred" && !isOrgRepo(repo.full_name))
  );
}

/** What pycal.org's package data says about one checked repo (plan 3.27, 2.2). */
interface PackageState {
  id: number;
  guide: string | null;
  /** 1 listed, 0 not listed, null for a website repo. */
  listed: number | null;
}

/** What `listing` says about each of `repos`; a website repo is never a package. */
function packageStates(listing: Map<string, string | null>, repos: Repo[]): PackageState[] {
  return repos.map((r) => {
    const key = r.full_name.toLowerCase();
    const guide = listing.get(key) ?? null;
    if (isSiteRepo(r.full_name)) return { id: r.id, guide, listed: null };
    return { id: r.id, guide, listed: listing.has(key) ? 1 : 0 };
  });
}

/** Writes each checked repo's guide and whether pycal.org lists it, in one statement. */
function packageStatement(db: D1Database, states: PackageState[]) {
  return db
    .prepare(
      `UPDATE gate_repos
       SET guide_url = (SELECT json_extract(j.value, '$[1]') FROM json_each(?1) j
             WHERE json_extract(j.value, '$[0]') = gate_repos.repo_id),
           in_packages = (SELECT json_extract(j.value, '$[2]') FROM json_each(?1) j
             WHERE json_extract(j.value, '$[0]') = gate_repos.repo_id)
       WHERE repo_id IN (SELECT json_extract(value, '$[0]') FROM json_each(?1))`,
    )
    .bind(JSON.stringify(states.map((p) => [p.id, p.guide, p.listed])));
}

/**
 * The checked repos pycal.org stopped listing, or never did, that weren't already known
 * as missing: each is reported once, and again only after it's listed and dropped.
 */
function newlyMissing(states: PackageState[], repos: Repo[], stored: StoredRepo[]): Repo[] {
  return states
    .filter((p) => p.listed === 0 && stored.find((r) => r.repo_id === p.id)?.in_packages !== 0)
    .map((p) => repos.find((r) => r.id === p.id) as Repo);
}

/** Who reported a change: GitHub's event, or an admin's refresh. */
export type Reporter = typeof GITHUB_ACTOR | { githubId: number };

/**
 * Records installation and repo changes in one audited write, together with `alongside`:
 * public repos of ORG added with every kind off, repos removed, suspended or made private
 * turned off (plan 3.19 d, 3.26, 4.1), each installation change with its alert (plan 3.23
 * a). An event that adds repos the gate doesn't register also queues a notice; a refresh
 * lists them every time, so it doesn't. When something is added, pycal.org's package data
 * is read, at most once, and each added repo's guide and listing are written; a failed
 * read leaves them as they were (plan 3.26, 4.2). An added repo it doesn't list, and
 * didn't list last time either, is reported once with an audit row (plan 3.27, 2.3). `changes` is worked out from the stored
 * repos, read in the same batch as the chain head. When nothing changes, `alongside`, the
 * listing and any notice are written on their own. Returns the alerts to send.
 */
export async function recordInstallations(
  db: D1Database,
  ts: string,
  by: Reporter,
  changes: (stored: StoredRepo[]) => GateChange[],
  alongside: D1PreparedStatement[] = [],
): Promise<Alert[]> {
  const reads = [storedRepos(db), ...(by === GITHUB_ACTOR ? [] : [pidRead(db, by.githubId)])];
  let listing: Promise<Map<string, string | null> | null> | undefined;
  return withAuditOrPlain(db, ts, reads, async ([storedResult, pidResult]) => {
    const stored = rowsOf<StoredRepo>(storedResult);
    const found = withPrivatized(changes(stored), stored);
    const statements: D1PreparedStatement[] = [];
    const entries: Omit<AuditEntry, "actor">[] = [];
    const changed: Alert[] = [];
    for (const change of found) {
      if (isRepoChange(change)) {
        const known = stored.find((r) => r.repo_id === change.repo.id);
        const written = repoStatements(db, change, known, ts);
        if (written === null) continue;
        statements.push(...written);
        if (known?.enforcing === 1 && stopsGating(change)) {
          changed.push(alert("repo_lost", { repo: known.full_name, action: change.action }));
        }
        entries.push({
          action: "gate.repo_changed",
          data: { repo_id: change.repo.id, action: change.action },
        });
        continue;
      }
      const repos = touched(change, stored);
      if (repos.length === 0) continue;
      statements.push(...installationStatements(db, change, repos, ts));
      changed.push(installationAlert(change.action, repos));
      entries.push({
        action: "gate.installation_changed",
        data: {
          installation_id: change.installationId,
          action: change.action,
          repo_ids: repos.map((r) => r.id),
        },
      });
    }
    const listed = [
      ...new Map(
        found
          .filter(isAdd)
          .flatMap((c) => (c.repos ?? []).filter(registrable))
          .map((r) => [r.id, r]),
      ).values(),
    ];
    if (listed.length > 0) listing ??= packageListing();
    const read = listed.length > 0 ? await listing : null;
    const states = read ? packageStates(read, listed) : [];
    const guided = states.length > 0 ? [packageStatement(db, states)] : [];
    const missing = newlyMissing(states, listed, stored);
    if (missing.length > 0) {
      changed.push(alert("package_missing", { repos: missing.map((r) => r.full_name) }));
      entries.push({
        action: "gate.package_missing",
        data: { repo_ids: missing.map((r) => r.id) },
      });
    }
    const alerts = [...changed, ...(by === GITHUB_ACTOR ? unknownRepos(found) : [])];
    const queued = queueAlertsNow(db, alerts, ts);
    if (entries.length === 0) {
      return { result: alerts, plain: [...alongside, ...guided, ...queued] };
    }
    const admin = by === GITHUB_ACTOR ? null : await actingSubject(db, by.githubId, pidResult, ts);
    const actor = admin?.actor ?? GITHUB_ACTOR;
    return {
      result: alerts,
      change: {
        statements: [
          ...(admin?.statements ?? []),
          ...statements,
          ...guided,
          ...queued,
          ...alongside,
        ],
        entries: entries.map((e) => ({ ...e, actor })),
      },
    };
  });
}

/**
 * The changes a `repository` event brings, once the stored repos are known: a public repo
 * of ORG the gate doesn't keep yet, such as one made public, is registered like an add,
 * unless it was deleted; anything else is the repo change itself (plan 3.26, 4.1).
 */
export function repositoryChanges(change: RepoChange, stored: StoredRepo[]): GateChange[] {
  const kept = stored.some((r) => r.repo_id === change.repo.id);
  if (kept || change.action === "deleted" || !registrable(change.repo)) return [change];
  return [{ installationId: change.installationId, action: "added", repos: [change.repo] }];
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

export type ModeOutcome = "saved" | "missing" | "private" | "no-write";

export interface ReopenRequest {
  repoId: number;
  on: boolean;
  githubId: number;
  ts: string;
}

/** Reads what turning reopening on or off needs: the repo and the admin's pid. */
export function reopenReads(db: D1Database, { repoId, githubId }: ReopenRequest) {
  return [
    db
      .prepare(
        "SELECT installation_id, status, public, reopen_on_join FROM gate_repos WHERE repo_id = ?",
      )
      .bind(repoId),
    pidRead(db, githubId),
  ];
}

/**
 * Decides an admin turning reopen-on-join on or off (plan 3.32, 3). Turning it on needs an
 * installed public repo PyCal Gate can write to; turning it off always works, and the op
 * runner then cancels any reopen still queued.
 */
export async function decideReopen(
  db: D1Database,
  req: ReopenRequest,
  [current, pidResult]: D1Result[],
  canWrite: (installationId: number) => Promise<boolean>,
): Promise<Decision<ModeOutcome>> {
  const row = firstOf<{
    installation_id: number;
    status: InstallStatus;
    public: number;
    reopen_on_join: number;
  }>(current);
  if (row === undefined) return { result: "missing" };
  const to = req.on ? 1 : 0;
  if (row.reopen_on_join === to) return { result: "saved" };
  if (req.on && (row.status !== "installed" || row.public === 0)) return { result: "private" };
  if (req.on && !(await canWrite(row.installation_id))) return { result: "no-write" };
  const { actor, statements } = await actingSubject(db, req.githubId, pidResult, req.ts);
  statements.push(
    db
      .prepare("UPDATE gate_repos SET reopen_on_join = ?, updated_at = ? WHERE repo_id = ?")
      .bind(to, req.ts, req.repoId),
  );
  const entry: AuditEntry = {
    actor,
    action: "gate.reopen_changed",
    data: { repo_id: req.repoId, from: row.reopen_on_join, to },
  };
  return { result: "saved", change: { statements, entries: [entry] } };
}

export interface ModeRequest {
  repoId: number;
  kind: Kind;
  mode: Mode;
  githubId: number;
  ts: string;
}

/** A repo the public pages list, with its mode for each kind. */
export interface ListedProject {
  repo_id: number;
  full_name: string;
  outside: number;
  /** Each kind's mode, as a JSON object. */
  modes: string;
  /** Whether it reopens items once their author agrees (plan 3.32, 2.5). */
  reopen_on_join: number;
}

/**
 * The repos the public pages list, for a batch: registered, installed and public, by
 * name (plan 3.26, 4.3). A repo waiting for GitHub to name it again isn't listed.
 */
export function listedProjects(db: D1Database): D1PreparedStatement {
  return db.prepare(
    `SELECT r.repo_id, r.full_name, r.outside, r.reopen_on_join,
       (SELECT json_group_object(m.kind, m.mode) FROM gate_modes m WHERE m.repo_id = r.repo_id)
         AS modes
     FROM gate_repos r
     WHERE r.status = 'installed' AND r.public = 1
       AND r.full_name NOT LIKE ${PLACEHOLDER_SQL} || '%'
     ORDER BY r.full_name`,
  );
}

/** The reads `decideMode` needs, for one batch: the repo's current mode and the admin's pid. */
export function modeReads(db: D1Database, { repoId, kind, githubId }: ModeRequest) {
  return [
    db
      .prepare(
        `SELECT r.installation_id, r.public, m.mode FROM ${MODES_WITH_REPOS}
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
  const row = firstOf<{ installation_id: number; public: number; mode: string }>(current);
  if (row === undefined) return { result: "missing" };
  // The 0004 triggers refuse it too; this answers with a page instead (plan 3.26, 4.4).
  if (req.mode !== "off" && row.public === 0) return { result: "private" };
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
