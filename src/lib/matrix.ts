import { escapeToBuffer } from "hono/utils/html";
import {
  BANS,
  isKind,
  isOrgRepo,
  itemUrl,
  type Kind,
  PACKAGES_SOURCE_PATH,
  PACKAGES_SOURCE_URL,
  PATHS,
  repoUrl,
} from "../config";
import { copy, fillParts, fillText } from "../copy";
import type { Env } from "../env";
import { firstOf } from "./d1";
import { type Claimed, leaseEnd, type OpRef, queueOp, type Sent, settleOp } from "./enforce";
import { type InstallAction, OUTCOMES, type Outcome } from "./gate";
import { SETTINGS, settingSql, settingWrite } from "./settings";
import { HOUR_MS, utcDate } from "./time";

/** What each alert is about (plan 3.23 a, 3.25). */
type Template =
  | "close_failed"
  | "installation_lost"
  | "installation_added"
  | "installation_unknown"
  | "package_missing"
  | "repo_lost"
  | "override"
  | "digest"
  | "owners_changed"
  | "write_access_changed"
  | "invitations_changed"
  | "ban_proposed"
  | "ban_confirmed"
  | "ban_changed";

/** The alerts that ping everyone in the room. */
const URGENT = new Set<Template>([
  "close_failed",
  "installation_lost",
  "repo_lost",
  "owners_changed",
  "write_access_changed",
  // A second admin has to confirm it in time (plan 3.31, 2.8).
  "ban_proposed",
]);

/** Whether `a` pings the room: an urgent template, or invitations that would make an owner. */
function isUrgent(a: Alert): boolean {
  if (a.template === "invitations_changed") return (a.args.owners as number) > 0;
  return URGENT.has(a.template);
}

/**
 * The security checks' alerts (plan 3.25). The change each reports is stored when it's
 * queued, and no later run raises it again, so these are never dropped or given up on:
 * they wait in the outbox until the room takes them.
 */
export const KEPT_UNTIL_SENT: readonly Template[] = [
  "owners_changed",
  "write_access_changed",
  "invitations_changed",
];

/** What an urgent alert starts with, so the room is notified (F112). */
const ROOM_MENTION = "@room ";

/** An alert for the outbox. `key` finds its op again after the write that queued it. */
export interface Alert {
  key: string;
  template: Template;
  args: Record<string, unknown>;
}

/** What the digest counts for each repo and kind: the gate's outcomes, and overrides. */
type DigestOutcome = Outcome | "overridden";

// Reads OUTCOMES when called, not when this module loads: gate.ts imports this module,
// so OUTCOMES isn't set yet at that point.
function isDigestOutcome(v: unknown): boolean {
  return v === "overridden" || (OUTCOMES as readonly unknown[]).includes(v);
}

/** One digest line's source: a repo, a kind, an outcome and how many. */
export type DigestRow = [string, Kind, DigestOutcome, number];

/** A check for one argument. */
type Check = (value: unknown) => boolean;

const count: Check = (v) => Number.isSafeInteger(v) && (v as number) >= 0;
// A repo of ORG by its shape: a login has no `/` and an id is a number (plan 3.26, 4.1).
const orgRepo: Check = (v) => typeof v === "string" && isOrgRepo(v);
// Repos an installation event names that the gate doesn't register: `owner/name` only.
const anyRepo: Check = (v) => typeof v === "string" && /^[\w.-]+\/[\w.-]+$/.test(v);
const kind: Check = (v) => typeof v === "string" && isKind(v);
const installAction: Check = (v) => typeof v === "string" && v in copy.alerts.actions;
const repoLostAction: Check = (v) => typeof v === "string" && v in copy.alerts.repoActions;
const day: Check = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const listOf =
  (check: Check): Check =>
  (v) =>
    Array.isArray(v) && v.every(check);
const nonEmpty =
  (check: Check): Check =>
  (v) =>
    listOf(check)(v) && (v as unknown[]).length > 0;
const digestRow: Check = (v) =>
  Array.isArray(v) &&
  v.length === 4 &&
  orgRepo(v[0]) &&
  kind(v[1]) &&
  isDigestOutcome(v[2]) &&
  count(v[3]);

/**
 * What each template may carry (plan 3.23 e): counts, fixed words, and the names and
 * numbers of ORG's repos and items. Never a login, a GitHub id or free text, so
 * nothing about a person reaches the room. Links are built when the message is.
 */
const INSTALLATION_ARGS = { action: installAction, count, repos: listOf(orgRepo) };
const ITEM_ARGS = { repo: orgRepo, kind, number: count };

/** The arguments naming an item, for the templates about one. */
export function itemArgs(fullName: string, itemKind: Kind, number: number) {
  return { repo: fullName, kind: itemKind, number };
}

/** The digest's plain counts, read and sent under the same names. */
export const DIGEST_COUNTS = [
  "resign_required",
  "grace",
  "lapsed",
  "failed",
  "queued",
  "honeypot",
  // Suspensions and bans (plan 3.31, 2.8): waiting for a second admin, appeals waiting
  // for a decision, and suspensions ending within a week.
  "ban_proposals",
  "ban_appeals",
  "ban_ending",
] as const;
export type DigestCounts = Record<(typeof DIGEST_COUNTS)[number], number>;

const ARGS: Record<Template, Record<string, Check>> = {
  close_failed: { ...ITEM_ARGS, attempts: count },
  installation_lost: INSTALLATION_ARGS,
  installation_added: INSTALLATION_ARGS,
  installation_unknown: { repos: listOf(anyRepo) },
  package_missing: { repos: nonEmpty(orgRepo) },
  repo_lost: { repo: orgRepo, action: repoLostAction },
  override: ITEM_ARGS,
  digest: {
    day,
    gate: listOf(digestRow),
    ...Object.fromEntries(DIGEST_COUNTS.map((name) => [name, count])),
  },
  owners_changed: { unexpected: count, missing: count },
  write_access_changed: { repo: orgRepo, before: count, after: count },
  invitations_changed: { owners: count, others: count },
  // Never an account, a fingerprint, a case or a rule: those stay on the admin page.
  ban_proposed: {},
  ban_confirmed: {},
  ban_changed: { outcome: (v) => v === "reduced" || v === "lifted" },
};

/** Whether `args` is exactly what `template` may carry. */
export function isAllowed(template: Template, args: Record<string, unknown>): boolean {
  const checks = ARGS[template];
  const keys = Object.keys(args);
  return (
    keys.length === Object.keys(checks).length && keys.every((k) => checks[k]?.(args[k]) === true)
  );
}

/** An alert, refused unless its arguments are allowed. */
export function alert(template: Template, args: Record<string, unknown>): Alert {
  if (!isAllowed(template, args)) throw new Error(`alert ${template} carries something it may not`);
  return { key: crypto.randomUUID(), template, args };
}

/** A link in an alert. Plain text shows the address after its words, unless they're the same. */
interface Link {
  text: string;
  href: string;
}

/** A piece of a line in an alert: words, a count, or a link. */
type Piece = string | number | Link;

/** One part of an alert: a line, a bold title, or a bullet list. */
type Block = { tag: "p" | "strong"; line: Piece[] } | { tag: "ul"; items: Piece[][] };

const link = (href: string, text = href): Link => ({ text, href });
const p = (...line: Piece[]): Block => ({ tag: "p", line });

/** `text` safe inside HTML, attribute values included, escaped as the pages escape it. */
function escapeHtml(text: string): string {
  const buffer = [""];
  escapeToBuffer(text, buffer);
  return buffer.join("");
}

function pieceText(piece: Piece): string {
  if (typeof piece !== "object") return String(piece);
  return piece.text === piece.href ? piece.href : `${piece.text} (${piece.href})`;
}

function pieceHtml(piece: Piece): string {
  if (typeof piece !== "object") return escapeHtml(String(piece));
  return `<a href="${escapeHtml(piece.href)}">${escapeHtml(piece.text)}</a>`;
}

/** An alert as plain text, for the event's `body`. */
function blocksText(blocks: Block[]): string {
  const line = (pieces: Piece[]) => pieces.map(pieceText).join("");
  return blocks
    .map((b) => (b.tag === "ul" ? b.items.map((i) => `- ${line(i)}`).join("\n") : line(b.line)))
    .join("\n\n");
}

/** An alert as HTML, for the event's `formatted_body`; every value is escaped. */
export function blocksHtml(blocks: Block[]): string {
  const line = (pieces: Piece[]) => pieces.map(pieceHtml).join("");
  return blocks
    .map((b) => {
      if (b.tag === "ul") return `<ul>${b.items.map((i) => `<li>${line(i)}</li>`).join("")}</ul>`;
      return b.tag === "strong"
        ? `<p><strong>${line(b.line)}</strong></p>`
        : `<p>${line(b.line)}</p>`;
    })
    .join("");
}

/** "owner/name#7", linked to the item on GitHub, from an alert's ITEM_ARGS. */
function itemLink(x: Record<string, unknown>): Link {
  const [repo, k, n] = [x.repo as string, x.kind as Kind, x.number as number];
  return link(itemUrl(repo, k, n), `${repo}#${n}`);
}

/** A repo, `owner/name`, as a link to it on GitHub. */
function repoLink(repo: string): Link {
  return link(repoUrl(repo), repo);
}

/** Repos as links to them on GitHub, with commas between. */
function repoLinks(repos: string[]): Piece[] {
  return repos.flatMap((repo, i) => [...(i === 0 ? [] : [", "]), repoLink(repo)]);
}

/** An alert's text around the repos it names. */
interface NamingRepos {
  lead: string;
  after: string;
}

/**
 * An alert naming `repos`: one repo goes inline after the lead, more go in a bullet list
 * between the lead and the rest, so a long list stays readable.
 */
function namingRepos(text: NamingRepos, repos: string[], slots: Record<string, Piece>): Block[] {
  const lead = fillParts<Piece>(text.lead, slots);
  const after = fillParts<Piece>(text.after, slots).filter((piece) => piece !== "");
  if (repos.length > 1) {
    return [
      p(...lead),
      { tag: "ul", items: repos.map((repo) => [repoLink(repo)]) },
      ...(after.length > 0 ? [p(...after)] : []),
    ];
  }
  const named = repos.length === 1 ? [" ", repoLink(repos[0] as string), "."] : [];
  return [p(...lead, ...named, ...(after.length > 0 ? [" ", ...after] : []))];
}

/** The blocks of an alert, from its template and arguments. */
function alertBlocks(a: Alert, origin: string): Block[] {
  const t = copy.alerts;
  const x = a.args;
  const admin = link(`${origin}${PATHS.gate}`);
  // The security checks' alerts: their counts filled in, and a link to their page.
  const checked = (template: string, slots: Record<string, Piece>) => [
    p(...fillParts<Piece>(template, { ...slots, link: link(`${origin}${PATHS.security}`) })),
  ];
  const counts = x as Record<string, number>;
  switch (a.template) {
    case "close_failed":
      return [
        p(
          ...fillParts<Piece>(t.closeFailed, {
            item: itemLink(x),
            attempts: x.attempts as number,
            link: admin,
          }),
        ),
      ];
    case "override":
      return [p(...fillParts<Piece>(t.override, { item: itemLink(x) }))];
    case "installation_lost":
    case "installation_added": {
      const slots = { action: t.actions[x.action as InstallAction], count: x.count as number };
      const text = a.template === "installation_lost" ? t.installationLost : t.installationAdded;
      return namingRepos(text, x.repos as string[], { ...slots, link: admin });
    }
    case "repo_lost":
      return [
        p(
          ...fillParts<Piece>(t.repoLost, {
            repo: repoLink(x.repo as string),
            action: t.repoActions[x.action as keyof typeof t.repoActions],
            link: admin,
          }),
        ),
      ];
    case "installation_unknown":
      return namingRepos(t.installationUnknown, x.repos as string[], {});
    case "package_missing":
      return namingRepos(t.packageMissing, x.repos as string[], {
        file: link(PACKAGES_SOURCE_URL, PACKAGES_SOURCE_PATH),
        link: admin,
      });
    case "digest":
      return digestBlocks(x, admin);
    case "owners_changed":
      return checked(t.ownersChanged, counts);
    case "write_access_changed":
      return checked(t.writeAccessChanged, { ...counts, repo: repoLink(x.repo as string) });
    case "invitations_changed":
      return checked(t.invitationsChanged, counts);
    case "ban_proposed":
      return [
        p(
          ...fillParts<Piece>(t.banProposed, {
            days: BANS.confirmDays,
            link: link(`${origin}${PATHS.bans}`),
          }),
        ),
      ];
    case "ban_confirmed":
      return [p(...fillParts<Piece>(t.banConfirmed, { link: link(`${origin}${PATHS.bans}`) }))];
    case "ban_changed":
      return [
        p(
          ...fillParts<Piece>(x.outcome === "lifted" ? t.banLifted : t.banReduced, {
            link: link(`${origin}${PATHS.bans}`),
          }),
        ),
      ];
  }
}

/** The digest: a bold title, then one bullet list of counts per repo, then the other counts. */
function digestBlocks(x: Record<string, unknown>, admin: Link): Block[] {
  const t = copy.alerts.digest;
  const byRepo = new Map<string, Map<Kind, string[]>>();
  for (const [repo, k, outcome, n] of x.gate as DigestRow[]) {
    const label = outcome === "overridden" ? t.overridden : copy.gate.outcomes[outcome];
    const kinds = byRepo.get(repo) ?? new Map<Kind, string[]>();
    kinds.set(k, [...(kinds.get(k) ?? []), `${label} ${n}`]);
    byRepo.set(repo, kinds);
  }
  const blocks: Block[] = [
    { tag: "strong", line: [fillText(t.title, { date: utcDate(x.day as string) })] },
    p(byRepo.size === 0 ? `${t.gate} ${t.nothingNew}` : t.gate),
  ];
  for (const [repo, kinds] of byRepo) {
    blocks.push(p(...repoLinks([repo])), {
      tag: "ul",
      items: [...kinds].map(([k, counts]) => [`${copy.kinds[k]}: ${counts.join(", ")}`]),
    });
  }
  const n = (k: string) => x[k] as number;
  if (n("resign_required") + n("grace") + n("lapsed") > 0) {
    blocks.push(
      p(
        fillText(t.agreements, {
          resign: n("resign_required"),
          grace: n("grace"),
          lapsed: n("lapsed"),
        }),
      ),
    );
  }
  if (n("failed") + n("queued") > 0) {
    blocks.push(p(fillText(t.ops, { failed: n("failed"), queued: n("queued") })));
  }
  if (n("honeypot") > 0) blocks.push(p(fillText(t.honeypot, { hits: n("honeypot") })));
  // A digest queued before bans existed has no ban counts, so they read as nothing.
  const ban = (k: string) => n(k) || 0;
  const bans = {
    proposals: ban("ban_proposals"),
    appeals: ban("ban_appeals"),
    ending: ban("ban_ending"),
  };
  if (Object.values(bans).some((v) => v > 0)) blocks.push(p(fillText(t.bans, bans)));
  blocks.push(p(admin));
  return blocks;
}

/** `blocks` led by "@room", so the room is notified whatever the alert starts with. */
function withMention([first, ...rest]: Block[]): Block[] {
  if (first === undefined) return [p(ROOM_MENTION)];
  if (first.tag !== "ul") return [{ ...first, line: [ROOM_MENTION, ...first.line] }, ...rest];
  const [item = [], ...items] = first.items;
  return [{ tag: "ul", items: [[ROOM_MENTION, ...item], ...items] }, ...rest];
}

/**
 * The Matrix event for an alert, as plain text and as HTML (plan 3.2 B): urgent ones
 * ping the room, starting both with "@room" (F112); the rest are quiet notices.
 */
export function alertEvent(a: Alert, origin: string): Record<string, unknown> {
  const blocks = alertBlocks(a, origin);
  const urgent = isUrgent(a);
  const shown = urgent ? withMention(blocks) : blocks;
  return {
    msgtype: urgent ? "m.text" : "m.notice",
    body: blocksText(shown),
    format: "org.matrix.custom.html",
    formatted_body: blocksHtml(shown),
    // Quiet notices mention nobody, so no keyword in them can ping anyone.
    "m.mentions": urgent ? { room: true } : {},
  };
}

/** Where alerts go: the server, the room and the bot's token. */
export interface MatrixConfig {
  base: string;
  room: string;
  token: string;
}

/** Where alerts go, or null when any setting is missing and alerts are off (plan 3.23). */
export function matrixConfig(env: Env): MatrixConfig | null {
  const { MATRIX_HOMESERVER: base, MATRIX_ROOM_ID: room, MATRIX_TOKEN: token } = env;
  return base && room && token ? { base: base.replace(/\/$/, ""), room, token } : null;
}

/** The alert room in the client API, which its paths follow. */
function roomUrl(config: MatrixConfig): string {
  return `${config.base}/_matrix/client/v3/rooms/${encodeURIComponent(config.room)}`;
}

/** What can drift in the alert room, in the order the pages list them (plan 3.11, 3.25). */
const ROOM_FLAGS = ["join_rule", "history", "encryption", "power", "people"] as const;

export type RoomFlag = (typeof ROOM_FLAGS)[number];

/** The alert room as it is: how it differs from how it should be, and who is wrongly in it or missing. */
export interface RoomNow {
  flags: RoomFlag[];
  strangers: string[];
  absent: string[];
}

/**
 * The join rule the room keeps: nobody gets in without an invite (plan 3.11). It's also
 * the rule of a room with no join rules event, in the Matrix spec.
 */
const INVITE_ONLY = "invite";
/** The history settings that keep earlier alerts from people who weren't there yet. */
const PRIVATE_HISTORY = new Set(["invited", "joined"]);
/** The history setting of a room with no history event, in the Matrix spec: not one of those. */
const DEFAULT_HISTORY = "shared";
/** Who counts as in the room: people who joined, and people invited, who can join any time. */
const IN_ROOM = new Set(["join", "invite"]);
/** The level `@room` needs when the room doesn't set one, from the Matrix spec. */
const ROOM_NOTIFY_LEVEL = 50;
/** The creator's level in a room with no power levels event, from the Matrix spec. */
const CREATOR_LEVEL = 100;
/**
 * The first room version whose creators, the creation event's sender and its
 * `additional_creators`, have unlimited power and aren't in the power levels (Matrix spec).
 */
const UNLIMITED_CREATORS_VERSION = 12;

/** One event of the room's state. */
interface StateEvent {
  type: string;
  state_key: string;
  sender?: string;
  content: Record<string, unknown>;
}

/** The power levels the room check reads. */
interface PowerLevels {
  users?: Record<string, number>;
  users_default?: number;
  notifications?: { room?: number };
}

/**
 * How the alert room differs from plan 3.11's target, from one read-only GET of its state
 * (plan 3.25, 3.1): who can join and read the history, encryption, whether `bot` can
 * still ping the room, and whether exactly `people` are in it. Throws when the room
 * doesn't answer.
 */
export async function roomNow(
  config: MatrixConfig,
  bot: string,
  people: string[],
): Promise<RoomNow> {
  const res = await fetch(`${roomUrl(config)}/state`, {
    headers: { authorization: `Bearer ${config.token}` },
  });
  if (!res.ok) throw new Error(`Matrix room state: HTTP ${res.status}`);
  const events = await res.json<StateEvent[]>();
  const state = (type: string) => events.find((e) => e.type === type && e.state_key === "");
  const content = (type: string) => state(type)?.content ?? {};
  // A missing event counts as the Matrix spec's default, never as drift by itself.
  const power = state("m.room.power_levels")?.content as PowerLevels | undefined;
  // The creation event's sender is the room's creator, in every room version. A version
  // that isn't a number, or none, which means version 1, is an older one.
  const create = state("m.room.create");
  const creator = create?.sender;
  const unlimited =
    Number(create?.content.room_version) >= UNLIMITED_CREATORS_VERSION &&
    [creator, ...((create?.content.additional_creators as string[] | undefined) ?? [])].includes(
      bot,
    );
  const level = unlimited
    ? Number.POSITIVE_INFINITY
    : power === undefined
      ? bot === creator
        ? CREATOR_LEVEL
        : 0
      : (power.users?.[bot] ?? power.users_default ?? 0);
  const inRoom = events
    .filter((e) => e.type === "m.room.member" && IN_ROOM.has(String(e.content.membership)))
    .map((e) => e.state_key);
  const strangers = [...new Set(inRoom)].filter((id) => !people.includes(id)).sort();
  const absent = [...new Set(people)].filter((id) => !inRoom.includes(id)).sort();
  const drift: Record<RoomFlag, boolean> = {
    join_rule: (content("m.room.join_rules").join_rule ?? INVITE_ONLY) !== INVITE_ONLY,
    history: !PRIVATE_HISTORY.has(
      String(content("m.room.history_visibility").history_visibility ?? DEFAULT_HISTORY),
    ),
    encryption: events.some((e) => e.type === "m.room.encryption"),
    power: level < (power?.notifications?.room ?? ROOM_NOTIFY_LEVEL),
    people: strangers.length > 0 || absent.length > 0,
  };
  return { flags: ROOM_FLAGS.filter((flag) => drift[flag]), strangers, absent };
}

/** The wait before each retry of an alert, in hours; late alerts are worth little (plan 3.23 c). */
export const ALERT_BACKOFF_HOURS = [1, 2, 4] as const;

/**
 * How long an alert may wait unsent before the purge drops it: late alerts are worth
 * little, and after a broken token a backlog would flood the room and crowd out the
 * digest. Longer than the retry waits added up, so a working room gets every try.
 */
export const ALERT_MAX_AGE_MS = 8 * HOUR_MS;

/**
 * What sending an alert did, and whether to stop sending: `broken` when the token or the
 * bot's place in the room is gone, `limited` when the room asked to slow down.
 */
interface AlertSent extends Sent {
  halt: "broken" | "limited" | null;
}

/**
 * Sends `a` to the room (plan 3.2 B, 3.23 c). The transaction id comes from the alert's
 * key, so a retry that already went through isn't posted twice (M1, F108).
 */
async function sendAlert(config: MatrixConfig, a: Alert, origin: string): Promise<AlertSent> {
  const url = `${roomUrl(config)}/send/m.room.message/join-${a.key}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "PUT",
      headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
      body: JSON.stringify(alertEvent(a, origin)),
    });
  } catch {
    return { resultRef: null, error: "network", halt: null };
  }
  // The room answers JSON; a body that isn't changes nothing about what the status says.
  const body = await res.json<{ event_id?: unknown; retry_after_ms?: unknown }>().catch(() => ({}));
  if (res.ok) {
    const id = "event_id" in body && typeof body.event_id === "string" ? body.event_id : null;
    return { resultRef: id, error: null, halt: null };
  }
  const error = `HTTP ${res.status}`;
  if (res.status === 401 || res.status === 403) return { resultRef: null, error, halt: "broken" };
  if (res.status !== 429) return { resultRef: null, error, halt: null };
  const after = "retry_after_ms" in body ? body.retry_after_ms : undefined;
  return {
    resultRef: null,
    error,
    halt: "limited",
    ...(count(after) ? { retryAfterMs: after as number } : {}),
  };
}

/** When alerts stopped working, as `broken`, null while they work. */
export const BROKEN_SQL = `${settingSql(SETTINGS.matrixBrokenSince)} AS broken`;

/** When alerts stopped working, for a batch: one row whose `broken` is null while they work. */
export function brokenRead(db: D1Database): D1PreparedStatement {
  return db.prepare(`SELECT ${BROKEN_SQL}`);
}

/** Records that alerts stopped, keeping when they first did. */
function markBroken(db: D1Database, ts: string): D1PreparedStatement {
  return db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING")
    .bind(SETTINGS.matrixBrokenSince, ts);
}

/** Records that alerts work again. */
function markWorking(db: D1Database): D1PreparedStatement {
  return settingWrite(db, SETTINGS.matrixBrokenSince, null);
}

/** Why alerts aren't reaching the room, for the admin pages, or null when they are. */
export type AlertsTrouble = { kind: "unset" } | { kind: "broken"; since: string } | null;

export function alertsTrouble(env: Env, broken: D1Result | undefined): AlertsTrouble {
  if (matrixConfig(env) === null) return { kind: "unset" };
  const since = firstOf<{ broken: string | null }>(broken)?.broken ?? null;
  return since === null ? null : { kind: "broken", since };
}

/** An alert op to send: how to find it, what it says, and how often it was tried. */
interface AlertOp {
  ref: OpRef;
  alert: Alert;
  attempts: number;
}

/** The alert ops the claim took. */
export function claimedAlerts(claimed: Claimed[]): AlertOp[] {
  return claimed.map((op) => ({
    ref: { id: op.id },
    alert: JSON.parse(op.payload) as Alert,
    attempts: op.attempts,
  }));
}

/**
 * Sends `ops` in turn and returns how many went through and the writes recording each.
 * A refused token stops the rest, leaving them queued, and marks alerts broken; a 429
 * stops the rest too, which come back once their lease ends. A success while
 * `wasBroken` marks alerts working again (plan 3.23 c).
 */
export async function sendEach(
  db: D1Database,
  config: MatrixConfig,
  origin: string,
  ops: AlertOp[],
  wasBroken: boolean,
): Promise<{ sent: number; writes: D1PreparedStatement[] }> {
  const writes: D1PreparedStatement[] = [];
  let sent = 0;
  for (const op of ops) {
    const result = await sendAlert(config, op.alert, origin);
    const ts = new Date().toISOString();
    if (result.halt === "broken") {
      writes.push(markBroken(db, ts));
      break;
    }
    // An alert kept until sent never reaches its last try: it waits the longest wait again.
    const tried = KEPT_UNTIL_SENT.includes(op.alert.template)
      ? Math.min(op.attempts, ALERT_BACKOFF_HOURS.length - 1)
      : op.attempts;
    writes.push(settleOp(db, op.ref, tried, result, ts, ALERT_BACKOFF_HOURS));
    if (result.error === null) sent++;
    if (result.halt === "limited") break;
  }
  if (sent > 0 && wasBroken) writes.push(markWorking(db));
  return { sent, writes };
}

/**
 * Queues `alerts` with the write that triggered them, held until the lease ends, so the
 * cron doesn't take them while they're sent right after the response.
 */
export function queueAlertsNow(db: D1Database, alerts: Alert[], ts: string): D1PreparedStatement[] {
  return alerts.map((a) => queueOp(db, "matrix_send", a, ts, leaseEnd(ts)));
}

/**
 * Sends alerts a request just queued, after its response (plan 3.23 b). Whether alerts
 * were broken isn't read: a success always marks them working. Anything that fails is
 * left to the cron.
 */
export async function sendAlertsNow(env: Env, alerts: Alert[]): Promise<void> {
  const config = matrixConfig(env);
  if (config === null || alerts.length === 0) return;
  const ops = alerts.map((alert) => ({ ref: { key: alert.key }, alert, attempts: 0 }));
  const { writes } = await sendEach(env.DB, config, env.PUBLIC_ORIGIN, ops, true);
  await env.DB.batch(writes);
}
