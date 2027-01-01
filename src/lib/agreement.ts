import type { Context } from "hono";
import { type DocId, REQUIRED_DOCS } from "../config";
import { type AuditEntry, type Decision, pidActor, TIMERS_ACTOR } from "./audit";
import { activeBan, type BanRow, banMacs, bansRead } from "./bans";
import { firstOf, rowsOf } from "./d1";
import { IS_NEWEST } from "./documents";
import type { SignedIn } from "./session";
import { SETTINGS, settingSql } from "./settings";
import { ensureSubject } from "./subjects";
import { utcDay } from "./time";

/** The current version of a required document: its newest one, which /join shows and signs. */
export interface CurrentVersion {
  id: number;
  doc_id: DocId;
  version: number;
  content_sha256: string;
  published_at: string;
  /** The stored snapshot, read only for /join, which shows it inline (plan 3.26, 3.2). */
  html?: string;
  /** How long the text takes to read, read along with it. */
  min_read_seconds?: number;
}

/**
 * A membership state worked out from the stored one and the clock (plan 3.20): an
 * entitled person with an unsigned material version is in the re-sign window until its
 * deadline, then in grace for `grace_days`, then lapsed. `lapsed` is never stored: the
 * timers job stores it as `removed` with reason `lapsed`.
 */
type DerivedState = "active" | "resign_required" | "grace" | "lapsed" | "removed" | "left";

/** A document version a person must agree to again. */
type DueDoc = { doc: DocId; version: number };

interface TimingColumns {
  state: string;
  /** When the stored state was set. */
  state_since: string | null;
  /** Why a `removed` person was removed: `lapsed` is the only reason so far. */
  removed_reason: string | null;
  /**
   * The deadline of the oldest material version of each document they haven't signed,
   * the earliest across documents.
   */
  deadline: string | null;
  /** When grace ends: `deadline` plus `grace_days`. */
  lapse_at: string | null;
  /** The newest material version of each outdated document, as JSON from SQL. */
  docs: string | null;
}

/**
 * A person's stored state next to the one the clock gives, with its deadlines. The
 * window has a deadline and grace has an end, so those states always carry them.
 */
export type Timing = TimingColumns &
  (
    | { derived: "resign_required"; deadline: string }
    | { derived: "grace"; deadline: string; lapse_at: string }
    | { derived: Exclude<DerivedState, "resign_required" | "grace"> }
  );

/** The newest version of a document a person signed, and when. */
interface SignedVersion {
  doc_id: DocId;
  version: number;
  signed_at: string;
}

/** Where a person stands with the current rules. */
export interface Standing {
  /** Current versions in REQUIRED_DOCS order, or null while any document is unpublished. */
  versions: CurrentVersion[] | null;
  /** Current versions the person hasn't signed. */
  unsigned: CurrentVersion[];
  /** The newest version of each document the person signed, in REQUIRED_DOCS order. */
  signed: SignedVersion[];
  pid: string | null;
  /** The stored state and the derived one, or null for a person with no membership. */
  timing: Timing | null;
  /** Suspensions and bans kept under the person's fingerprints, proposed ones too (plan 3.31). */
  bans: BanRow[];
}

/** Derived states that let a person contribute. */
const ENTITLED = ["active", "resign_required", "grace"] as const satisfies DerivedState[];

/**
 * The stages an entitled person moves through, in order. The timers job only ever moves
 * someone forward, so a run with an older clock can't undo a later one.
 */
const STAGES = [...ENTITLED, "lapsed"] as const satisfies DerivedState[];

/** Derived states in which agreeing renews an agreement rather than starting one. */
const RENEWING = new Set<DerivedState>(["resign_required", "grace"]);

/** The subject of the GitHub id bound at `param`. */
function subjectOf(param = "?"): string {
  return `(SELECT id FROM subjects WHERE github_id = ${param})`;
}

/** Normalises a stored time to the `toISOString` form, so times compare as text. */
function isoTime(...args: string[]): string {
  return `strftime('%Y-%m-%dT%H:%M:%fZ', ${args.join(", ")})`;
}

/** A SQL list of the given states, for `IN`. */
function sqlList(states: readonly string[]): string {
  return states.map((s) => `'${s}'`).join(", ");
}

/** A state's position in STAGES, or NULL for a state outside them. */
function stageOf(column: string): string {
  return `CASE ${column} ${STAGES.map((s, i) => `WHEN '${s}' THEN ${i}`).join(" ")} END`;
}

/**
 * A `WITH` clause ending in `states`: each membership in `scope` with its derived
 * state at `?1` (plan 3.20, 3.1). The single place the timer rule lives: request-time
 * reads and the timers job both select from it. `scope` filters on `subject_id`.
 * Each document's deadline is that of the oldest material version the person hasn't
 * signed, and the earliest across documents applies. Only REQUIRED_DOCS count, so a
 * retired document's signatures change nothing (plan 3.26, 3.3). Times compare as text, so every
 * one is normalised to the `toISOString` form that callers pass as `?1`.
 */
export function derivedStates(scope: string): string {
  // newest: the newest version of each document each person signed.
  return `WITH newest AS (
      SELECT s.subject_id, d.doc_id, MAX(d.version) AS version
      FROM (SELECT subject_id, doc_version_id FROM signatures WHERE ${scope}) s
      JOIN document_versions d ON d.id = s.doc_version_id
      WHERE d.doc_id IN (${sqlList(REQUIRED_DOCS)})
      GROUP BY s.subject_id, d.doc_id
    ),
    outdated AS (
      SELECT * FROM (
        SELECT n.subject_id, n.doc_id,
          (SELECT MAX(version) FROM document_versions WHERE doc_id = n.doc_id AND material = 1)
            AS version,
          (SELECT ${isoTime("resign_deadline")}
           FROM document_versions WHERE doc_id = n.doc_id AND material = 1 AND version > n.version
           ORDER BY version LIMIT 1) AS deadline
        FROM newest n
      ) WHERE deadline IS NOT NULL
    ),
    due AS (
      SELECT subject_id, MIN(deadline) AS deadline,
        json_group_array(json_object('doc', doc_id, 'version', version)) AS docs
      FROM outdated GROUP BY subject_id
    ),
    timed AS (
      SELECT m.subject_id, m.state, m.state_since, m.removed_reason, due.deadline, due.docs,
        ${isoTime("due.deadline", `'+' || ${settingSql(SETTINGS.graceDays)} || ' days'`)}
          AS lapse_at
      FROM (SELECT subject_id, state, state_since, removed_reason FROM memberships WHERE ${scope}) m
      LEFT JOIN due ON due.subject_id = m.subject_id
    ),
    states AS (
      SELECT subject_id, state, state_since, removed_reason, deadline, lapse_at, docs, CASE
        WHEN state NOT IN (${sqlList(ENTITLED)}) THEN state
        WHEN deadline IS NULL THEN 'active'
        WHEN ?1 < deadline THEN 'resign_required'
        WHEN ?1 < lapse_at THEN 'grace'
        ELSE 'lapsed' END AS derived
      FROM timed
    ) `;
}

/** The timer rule for the person whose GitHub id is bound at `?2`. */
const PERSON = derivedStates(`subject_id = ${subjectOf("?2")}`);

/** The newest version of each document, for a batch, with its text when `withText`. */
function versionsRead(db: D1Database, withText = false): D1PreparedStatement {
  return db.prepare(
    `SELECT id, doc_id, version, content_sha256, published_at${withText ? ", html, min_read_seconds" : ""}
     FROM document_versions d WHERE ${IS_NEWEST}`,
  );
}

/** The current versions in REQUIRED_DOCS order, or null while any document is unpublished. */
function currentVersions(result: D1Result | undefined): CurrentVersion[] | null {
  const rows = rowsOf<CurrentVersion>(result);
  const ordered = REQUIRED_DOCS.map((doc) => rows.find((r) => r.doc_id === doc));
  return ordered.every((v) => v !== undefined) ? ordered : null;
}

/**
 * The reads `standing` needs at `now`, for one batch; `withText` adds the versions' text.
 * `macs` are the person's ban fingerprints, from `banMacs` (plan 3.31, 2.4).
 */
export function standingReads(
  db: D1Database,
  githubId: number,
  now: string,
  withText = false,
  macs: string[] = [],
): D1PreparedStatement[] {
  return [
    versionsRead(db, withText),
    db
      .prepare(
        `${PERSON} SELECT s.pid, t.state, t.state_since, t.removed_reason, t.derived, t.deadline, t.lapse_at, t.docs
         FROM subjects s LEFT JOIN states t ON t.subject_id = s.id WHERE s.github_id = ?2`,
      )
      .bind(now, githubId),
    db
      .prepare(
        `${PERSON} SELECT d.id, d.doc_id, d.version, s.signed_at FROM newest n
         JOIN document_versions d ON d.doc_id = n.doc_id AND d.version = n.version
         JOIN signatures s ON s.doc_version_id = d.id AND s.subject_id = n.subject_id`,
      )
      .bind(now, githubId),
    bansRead(db, macs),
  ];
}

export function standing([versions, person, signed, bans]: D1Result[]): Standing {
  const current = currentVersions(versions);
  const newest = rowsOf<SignedVersion & { id: number }>(signed);
  // A current version is the newest of its document, so it's signed exactly when it's
  // the newest one signed.
  const signedIds = new Set(newest.map((r) => r.id));
  const who = firstOf<{ pid: string } & Partial<Timing>>(person);
  return {
    versions: current,
    unsigned: (current ?? []).filter((v) => !signedIds.has(v.id)),
    signed: REQUIRED_DOCS.flatMap((doc) =>
      newest
        .filter((r) => r.doc_id === doc)
        .map(({ doc_id, version, signed_at }) => ({ doc_id, version, signed_at })),
    ),
    pid: who?.pid ?? null,
    timing: who?.state && who.derived ? (who as Timing) : null,
    bans: rowsOf<BanRow>(bans),
  };
}

/** Reads where a person stands at `now`, in one round trip, without their bans. */
export async function readStanding(
  db: D1Database,
  githubId: number,
  now: string,
  withText = false,
): Promise<Standing> {
  return standing(await db.batch(standingReads(db, githubId, now, withText)));
}

/** The signed-in person's standing now, with the current versions' text when `withText`. */
export async function standingNow(c: Context<SignedIn>, withText = false): Promise<Standing> {
  const macs = await banMacs(c.env, c.var.githubId);
  const now = new Date().toISOString();
  return standing(
    await c.env.DB.batch(standingReads(c.env.DB, c.var.githubId, now, withText, macs)),
  );
}

/** What deciding whether someone has agreed, or lapsed, needs. */
export type Agreement = Pick<Standing, "versions" | "timing">;

/** The people whose GitHub ids are bound at `?2`, as a JSON array. */
/** The people whose GitHub ids are bound at `?2` or whose subject ids are bound at `?3`, as JSON arrays. */
const PEOPLE = derivedStates(
  `(subject_id IN (SELECT id FROM subjects WHERE github_id IN (SELECT value FROM json_each(?2)))
    OR subject_id IN (SELECT value FROM json_each(?3)))`,
);

/**
 * The reads `agreementsOf` needs at `now`, for one batch: for jobs that judge several
 * authors at once (plan 3.22, 2.3 and 2.7).
 */
export function agreementReads(
  db: D1Database,
  githubIds: number[],
  now: string,
  subjectIds: number[] = [],
): D1PreparedStatement[] {
  return [
    versionsRead(db),
    db
      .prepare(
        `${PEOPLE} SELECT s.github_id, s.id AS subject_id, t.state, t.state_since, t.removed_reason, t.derived, t.deadline, t.lapse_at, t.docs
         FROM states t JOIN subjects s ON s.id = t.subject_id`,
      )
      .bind(now, JSON.stringify(githubIds), JSON.stringify(subjectIds)),
  ];
}

/**
 * Each person's agreement and GitHub id by subject id, from `agreementReads`: for ops
 * that name the person by their subject (plan 3.32, 2.4).
 */
export function agreementsBySubject([versions, people]: D1Result[]): (
  subjectId: number,
) => { githubId: number; agreement: Agreement } | null {
  const current = currentVersions(versions);
  const rows = rowsOf<Timing & { github_id: number; subject_id: number }>(people);
  const bySubject = new Map(
    rows.map(({ github_id, subject_id, ...t }) => [subject_id, { github_id, t }]),
  );
  return (subjectId) => {
    const row = bySubject.get(subjectId);
    return row === undefined
      ? null
      : { githubId: row.github_id, agreement: { versions: current, timing: row.t as Timing } };
  };
}

/** Each person's agreement by GitHub id, from `agreementReads`. */
export function agreementsOf([versions, people]: D1Result[]): (githubId: number) => Agreement {
  const current = currentVersions(versions);
  const rows = rowsOf<Timing & { github_id: number; subject_id: number }>(people);
  const byId = new Map(rows.map(({ github_id, subject_id: _, ...t }) => [github_id, t as Timing]));
  return (githubId) => ({ versions: current, timing: byId.get(githubId) ?? null });
}

/** Whether the person may contribute: in the re-sign window and grace too (plan 3.20). */
export function hasAgreed(s: Agreement): boolean {
  const derived = s.timing?.derived;
  return (
    s.versions !== null &&
    derived !== undefined &&
    (ENTITLED as readonly string[]).includes(derived)
  );
}

/** Whether the person agreed once and the rules have since moved on without them (plan 3.22, 2.5). */
export function hasLapsed(s: Agreement): boolean {
  const t = s.timing;
  return t?.derived === "lapsed" || (t?.state === "removed" && t.removed_reason === "lapsed");
}

/** How many people have agreed with nothing to agree to again: whom a material version moves. */
export async function countActive(db: D1Database, now: string): Promise<number> {
  const sql = `${derivedStates("1")} SELECT COUNT(*) AS n FROM states WHERE derived = 'active'`;
  return (await db.prepare(sql).bind(now).first<number>("n")) ?? 0;
}

/** The documents a person must agree to again, in REQUIRED_DOCS order. */
export function dueDocs(t: Timing): DueDoc[] {
  const docs = JSON.parse(t.docs ?? "[]") as DueDoc[];
  return docs.sort((a, b) => REQUIRED_DOCS.indexOf(a.doc) - REQUIRED_DOCS.indexOf(b.doc));
}

/** How a membership row stores a stage: its state, removal reason and the deadline it waits on. */
export interface StoredStage {
  state: string;
  reason: string | null;
  deadline: string | null;
}

/**
 * Moving a person's stored state forward to the derived one (plan 3.20, 3.3): the row
 * to store and its audit entry, or null when there's nothing to move. A skipped stage
 * gets no entry of its own: `previous` says where the person was. A lapse is stored as
 * `removed` with reason `lapsed`.
 */
export function transition(
  pid: string,
  t: Timing,
): { stored: StoredStage; entry: AuditEntry } | null {
  const stage = (s: string) => (STAGES as readonly string[]).indexOf(s);
  if (stage(t.derived) <= stage(t.state)) return null;
  const who = { actor: TIMERS_ACTOR, subject: pid };
  const previous = t.state;
  switch (t.derived) {
    case "resign_required":
      return {
        stored: { state: "resign_required", reason: null, deadline: t.deadline },
        entry: {
          ...who,
          action: "member.resign_required",
          data: { docs: dueDocs(t), deadline: t.deadline, previous },
        },
      };
    case "grace":
      return {
        stored: { state: "grace", reason: null, deadline: t.lapse_at },
        entry: { ...who, action: "member.grace", data: { lapse_at: t.lapse_at, previous } },
      };
    case "lapsed":
      return {
        stored: { state: "removed", reason: "lapsed", deadline: null },
        entry: { ...who, action: "member.removed", data: { reason: "lapsed", previous } },
      };
    default:
      throw new Error(`no transition to ${t.derived}`);
  }
}

/** Stored rows whose derived state is further along, for the timers job (plan 3.20, 3.4). */
export const BEHIND = `${stageOf("t.derived")} > ${stageOf("t.state")}`;

/** Why the agree form came back: the versions changed, or some documents' boxes weren't ticked. */
export type AgreeProblem = { kind: "changed" } | { kind: "unticked"; docs: DocId[] };

export type AgreeOutcome =
  | { kind: "not-open" }
  /** Suspended or banned under the Code of Conduct, so they can't agree (plan 3.31, 2.4). */
  | { kind: "banned" }
  /** Agreed already, before this request. */
  | { kind: "agreed" }
  /** Agreed by this request. */
  /** `thanks` is where to go next: the reopen page when a reopen was queued (plan 3.32, 2.3). */
  | { kind: "joined" }
  | {
      kind: "form";
      versions: CurrentVersion[];
      /**
       * The current versions that each need a tick: every one for someone who hasn't
       * agreed, so a return records fresh assent, and only the unsigned ones while
       * renewing (plan 3.28, 2.1).
       */
      toSign: CurrentVersion[];
      problem?: AgreeProblem;
    };

/** What the agree page shows before anything is posted. */
export function agreePage(s: Standing, now = new Date().toISOString()): AgreeOutcome {
  if (activeBan(s.bans, now)) return { kind: "banned" };
  if (s.versions === null) return { kind: "not-open" };
  if (s.timing?.derived === "active") return { kind: "agreed" };
  const toSign = hasAgreed(s) ? s.unsigned : s.versions;
  return { kind: "form", versions: s.versions, toSign };
}

export interface AgreeForm {
  /** The documents whose box was ticked (plan 3.26, 3.2). */
  ticked: ReadonlySet<string>;
  /** The `document_versions.id` of each document the page showed. */
  shown: string[];
}

function showedCurrent(shown: string[], versions: CurrentVersion[]): boolean {
  return shown.length === versions.length && versions.every((v) => shown.includes(String(v.id)));
}

/**
 * Decides what agreeing does for this person and builds the change: their subject
 * when they have none, a signature for each version the page asked them to tick (a
 * version signed before gets its time updated; the audit log keeps every agreement,
 * plan 3.28, decision 2), an active membership, and the audit entries describing it. A timer transition the
 * timers job hasn't stored yet is audited first, so a lapse always shows before the
 * return (plan 3.20, 3.2).
 */
export async function decideAgreement(
  db: D1Database,
  githubId: number,
  form: AgreeForm,
  s: Standing,
  ts: string,
): Promise<Decision<AgreeOutcome>> {
  const shown = agreePage(s);
  if (shown.kind !== "form") return { result: shown };
  if (!showedCurrent(form.shown, shown.versions)) {
    return { result: { ...shown, problem: { kind: "changed" } } };
  }
  const docs = shown.toSign.map((v) => v.doc_id).filter((doc) => !form.ticked.has(doc));
  if (docs.length > 0) return { result: { ...shown, problem: { kind: "unticked", docs } } };

  const { pid, statements } = await ensureSubject(db, githubId, s.pid, ts);
  for (const v of shown.toSign) {
    statements.push(
      db
        .prepare(
          `INSERT INTO signatures (subject_id, doc_version_id, signed_at) VALUES (${subjectOf()}, ?, ?)
           ON CONFLICT (subject_id, doc_version_id) DO UPDATE SET signed_at = excluded.signed_at`,
        )
        .bind(githubId, v.id, ts),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO memberships (subject_id, state, state_since) VALUES (${subjectOf()}, 'active', ?)
         ON CONFLICT (subject_id) DO UPDATE SET state = 'active', state_since = excluded.state_since,
           deadline_at = NULL, removed_reason = NULL`,
      )
      .bind(githubId, ts),
  );

  const caughtUp = s.timing && transition(pid, s.timing);
  const who = { actor: pidActor(pid), subject: pid };
  const entries: AuditEntry[] = [
    ...(caughtUp ? [caughtUp.entry] : []),
    ...shown.toSign.map((v) => ({
      ...who,
      action: "agreement.signed",
      data: { doc: v.doc_id, version: v.version, sha256: v.content_sha256 },
    })),
  ];
  const derived = s.timing?.derived;
  entries.push({
    ...who,
    action: derived && RENEWING.has(derived) ? "member.renewed" : "member.joined",
    data: { previous: caughtUp?.stored.state ?? s.timing?.state ?? null },
  });
  return { result: { kind: "joined" }, change: { statements, entries } };
}

/** What withdrawing did: nothing to withdraw, or withdrawn by this request. */
export type WithdrawOutcome = "not-agreed" | "withdrawn";

/**
 * Withdrawing an agreement (plan 3.28, 2.2): only someone who has agreed can. Their
 * stored state becomes `left`, guarded on the state read, after any timer transition the
 * timers job hasn't stored yet. Signatures stay: they show which rules applied while
 * the person contributed.
 */
export function decideWithdraw(
  db: D1Database,
  githubId: number,
  s: Standing,
  ts: string,
): Decision<WithdrawOutcome> {
  if (!hasAgreed(s) || s.pid === null || s.timing === null) return { result: "not-agreed" };
  const caughtUp = transition(s.pid, s.timing);
  const who = { actor: pidActor(s.pid), subject: s.pid };
  const statement = db
    .prepare(
      `UPDATE memberships SET state = 'left', state_since = ?, deadline_at = NULL,
         removed_reason = NULL
       WHERE subject_id = ${subjectOf()} AND state = ?`,
    )
    .bind(ts, githubId, s.timing.state);
  return {
    result: "withdrawn",
    change: {
      statements: [statement],
      entries: [
        ...(caughtUp ? [caughtUp.entry] : []),
        {
          ...who,
          action: "member.left",
          data: { previous: caughtUp?.stored.state ?? s.timing.state },
        },
      ],
    },
  };
}

/** Counts a filled honeypot for the UTC day. Nothing else about the request is kept. */
export function countHoneypot(db: D1Database, ts: string): Promise<D1Result> {
  return db
    .prepare(
      `INSERT INTO honeypot_daily (day, hits) VALUES (?, 1)
       ON CONFLICT (day) DO UPDATE SET hits = hits + 1`,
    )
    .bind(utcDay(ts))
    .run();
}
