import { escapeToBuffer } from "hono/utils/html";
import { isKind, itemUrl, type Kind, PATHS, repoUrl } from "../config";
import { copy, fillParts, fillText } from "../copy";
import type { Env } from "../env";
import type { Decision } from "./audit";
import { firstOf } from "./d1";
import { type Claimed, leaseEnd, type OpRef, queueOp, type Sent, settleOp } from "./enforce";
import { type InstallAction, isGateable, OUTCOMES, type Outcome } from "./gate";
import { SETTINGS, settingSql } from "./settings";
import { actingSubject } from "./subjects";
import { HOUR_MS, utcDate } from "./time";

/** What each alert is about (plan 3.23 a). The test notice is the admin page's button. */
type Template =
  | "close_failed"
  | "installation_lost"
  | "installation_added"
  | "installation_unknown"
  | "override"
  | "digest"
  | "test";

/** The alerts that ping everyone in the room. */
const URGENT = new Set<Template>(["close_failed", "installation_lost"]);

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
const projectRepo: Check = (v) => typeof v === "string" && isGateable(v);
// Repos an installation event names that aren't projects: public `owner/name` only.
const anyRepo: Check = (v) => typeof v === "string" && /^[\w.-]+\/[\w.-]+$/.test(v);
const kind: Check = (v) => typeof v === "string" && isKind(v);
const installAction: Check = (v) => typeof v === "string" && v in copy.alerts.actions;
const flag: Check = (v) => typeof v === "boolean";
const day: Check = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const listOf =
  (check: Check): Check =>
  (v) =>
    Array.isArray(v) && v.every(check);
const digestRow: Check = (v) =>
  Array.isArray(v) &&
  v.length === 4 &&
  projectRepo(v[0]) &&
  kind(v[1]) &&
  isDigestOutcome(v[2]) &&
  count(v[3]);

/**
 * What each template may carry (plan 3.23 e): counts, fixed words, and the public names
 * and numbers of projects' repos and items. Never a login, a GitHub id or free text, so
 * nothing about a person reaches the room. Links are built when the message is.
 */
const INSTALLATION_ARGS = { action: installAction, count, repos: listOf(projectRepo) };
const ITEM_ARGS = { repo: projectRepo, kind, number: count };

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
] as const;
export type DigestCounts = Record<(typeof DIGEST_COUNTS)[number], number>;

const ARGS: Record<Template, Record<string, Check>> = {
  close_failed: { ...ITEM_ARGS, attempts: count },
  installation_lost: INSTALLATION_ARGS,
  installation_added: INSTALLATION_ARGS,
  installation_unknown: { repos: listOf(anyRepo) },
  override: ITEM_ARGS,
  digest: {
    day,
    gate: listOf(digestRow),
    ...Object.fromEntries(DIGEST_COUNTS.map((name) => [name, count])),
    projects_changed: flag,
  },
  test: {},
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

/** Repos as links to them on GitHub, with commas between. */
function repoLinks(repos: string[]): Piece[] {
  return repos.flatMap((repo, i) => [...(i === 0 ? [] : [", "]), link(repoUrl(repo), repo)]);
}

/** The blocks of an alert, from its template and arguments. */
function alertBlocks(a: Alert, origin: string): Block[] {
  const t = copy.alerts;
  const x = a.args;
  const admin = link(`${origin}${PATHS.gate}`);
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
    case "installation_added":
      return [
        p(
          ...fillParts<Piece | Piece[]>(
            a.template === "installation_lost" ? t.installationLost : t.installationAdded,
            {
              action: t.actions[x.action as InstallAction],
              count: x.count as number,
              repos: repoLinks(x.repos as string[]),
              link: admin,
            },
          ).flat(),
        ),
      ];
    case "installation_unknown":
      return [
        p(...fillParts(t.installationUnknown, { repos: repoLinks(x.repos as string[]) }).flat()),
      ];
    case "digest":
      return digestBlocks(x, admin);
    case "test":
      return [p(t.test)];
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
  if (x.projects_changed === true) blocks.push(p(copy.admin.projectsChanged));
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
  const urgent = URGENT.has(a.template);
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
interface MatrixConfig {
  base: string;
  room: string;
  token: string;
}

/** Where alerts go, or null when any setting is missing and alerts are off (plan 3.23). */
export function matrixConfig(env: Env): MatrixConfig | null {
  const { MATRIX_HOMESERVER: base, MATRIX_ROOM_ID: room, MATRIX_TOKEN: token } = env;
  return base && room && token ? { base: base.replace(/\/$/, ""), room, token } : null;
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
  const url = `${config.base}/_matrix/client/v3/rooms/${encodeURIComponent(config.room)}/send/m.room.message/join-${a.key}`;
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
  return db.prepare("DELETE FROM settings WHERE key = ?").bind(SETTINGS.matrixBrokenSince);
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
    writes.push(settleOp(db, op.ref, op.attempts, result, ts, ALERT_BACKOFF_HOURS));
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

/** Queues `test` for the admin who asked, audited as `matrix.test` (plan 3.23 c). */
export async function decideTestAlert(
  db: D1Database,
  githubId: number,
  test: Alert,
  ts: string,
  [pidResult]: D1Result[],
): Promise<Decision<null>> {
  const { actor, statements } = await actingSubject(db, githubId, pidResult, ts);
  return {
    result: null,
    change: {
      statements: [...statements, ...queueAlertsNow(db, [test], ts)],
      entries: [{ actor, action: "matrix.test" }],
    },
  };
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
