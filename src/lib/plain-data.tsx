import type { Child } from "hono/jsx";
import {
  agreementPath,
  BANS,
  isBanClause,
  isKind,
  isSignedDocId,
  itemUrl,
  type Kind,
  REQUIRED_DOCS,
  repoUrl,
} from "../config";
import { copy, fillParts, fillText } from "../copy";
import { pidActor } from "./audit";
import { utcDate, utcDateTime } from "./time";

/** A value in a sentence: words or a number, or a link. */
type Piece = string | number | { text: string; href: string };

/** A sentence, before it's written out as text or as a page. */
interface Sentence {
  template: string;
  slots: Record<string, Piece>;
}

/** A log row about the person or by them, with its data parsed. */
export interface LogRow {
  seq: number;
  ts: string;
  actor: string;
  action: string;
  subject: string | null;
  data: Record<string, unknown>;
}

/**
 * What describing a row needs: the person's codes (their current one and any old ones kept
 * as an admin's, plan 3.30), repo names by id, and the site's origin.
 */
export interface Context {
  pids: readonly string[];
  repos: Map<number, string>;
  origin: string;
}

/**
 * The actions this page has a sentence for (plan 3.29, Section 3). `member.joined` and
 * `member.renewed` are chosen in code, so they're listed here for the coverage test.
 */
export const DESCRIBED_ACTIONS = [
  "agreement.signed",
  "member.joined",
  "member.renewed",
  "member.left",
  "member.resign_required",
  "member.grace",
  "member.removed",
  "subject.exported",
  "subject.erased",
  "doc.published",
  "gate.mode_changed",
  "gate.op_retried",
  "gate.reopen_queued",
  "gate.reopen_changed",
  "gate.repo_changed",
  "gate.installation_changed",
  "gate.package_missing",
  "matrix.test",
  "security.baseline_accepted",
  "security.room_drift_fixed",
  "admin.code_claimed",
  "ban.proposed",
  "ban.confirmed",
  "ban.appeal_received",
  "ban.appeal_decided",
  "ban.rekeyed",
] as const;

/** Actions whose actor is a system and whose subject is nobody, so no person's log has them. */
export const NEVER_PERSONAL = [
  "gate.close_queued",
  "gate.overridden",
  "security.owners_changed",
  "security.baseline_recorded",
  "security.collaborators_changed",
  "security.invitations_changed",
  "security.room_drift",
] as const;

const t = copy.log;

/** Whether a document is no longer part of the rules. */
export function isRetired(doc: string): boolean {
  return !(REQUIRED_DOCS as readonly string[]).includes(doc);
}

/** A document's name, linked to the version's text when there is one. */
function docPiece(doc: unknown, version: unknown, origin: string): Piece {
  if (typeof doc !== "string" || !isSignedDocId(doc)) {
    return fillText(t.unknownDoc, { doc: String(doc) });
  }
  const name = copy.docNames[doc];
  if (typeof version !== "number") return name;
  return { text: name, href: `${origin}${agreementPath(doc, version)}` };
}

/** A repo by its id, linked to it on GitHub, or a note when it's no longer registered. */
function repoPiece(id: unknown, ctx: Context): Piece {
  const name = typeof id === "number" ? ctx.repos.get(id) : undefined;
  return name === undefined ? t.unknownRepo : { text: name, href: repoUrl(name) };
}

/** An item in a repo by the repo's id, linked to it on GitHub. */
function repoItemPiece(id: unknown, kind: unknown, number: unknown, ctx: Context): Piece {
  const name = typeof id === "number" ? ctx.repos.get(id) : undefined;
  if (name === undefined || typeof kind !== "string" || !isKind(kind)) return t.unknownRepo;
  const n = Number(number);
  const text = fillText(copy.data.item, { kind: copy.data.itemKinds[kind], number: n, repo: name });
  return { text, href: itemUrl(name, kind, n) };
}

/** Several repos by id, as one phrase. */
function reposText(ids: unknown, ctx: Context): string {
  const names = (Array.isArray(ids) ? ids : []).map((id) => pieceText(repoPiece(id, ctx)));
  return new Intl.ListFormat("en", { type: "conjunction" }).format(names);
}

function pieceText(piece: Piece): string {
  return typeof piece === "object" ? piece.text : String(piece);
}

function banLevel(value: unknown): string {
  return value === 3 || value === 4 ? copy.banLevels[value] : String(value ?? "");
}

function outcomeText(value: unknown): string {
  return typeof value === "string" && value in copy.bans.outcomes
    ? copy.bans.outcomes[value as keyof typeof copy.bans.outcomes]
    : String(value ?? "");
}

function dateOf(value: unknown): string {
  return typeof value === "string" ? utcDateTime(value) : "";
}

/** What a row says, in a sentence: about the person, or something they did as an admin. */
export function describe(row: LogRow, ctx: Context): Sentence {
  const d = row.data;
  const you = isAboutThem(row, ctx.pids);
  const s = (template: string, slots: Record<string, Piece> = {}) => ({ template, slots });
  switch (row.action) {
    case "agreement.signed":
      return s(t.signed, {
        doc: docPiece(d.doc, d.version, ctx.origin),
        version: Number(d.version),
      });
    case "member.joined":
      return s(d.previous === null || d.previous === undefined ? t.joinedFirst : t.joinedAgain);
    case "member.renewed":
      return s(t.renewed);
    case "member.left":
      return s(t.left);
    case "member.resign_required": {
      const docs = (Array.isArray(d.docs) ? d.docs : []).map(
        (x: { doc?: unknown; version?: unknown }) =>
          fillText(t.docVersion, {
            doc: pieceText(docPiece(x.doc, undefined, ctx.origin)),
            version: Number(x.version),
          }),
      );
      return s(t.resignRequired, {
        docs: new Intl.ListFormat("en", { type: "conjunction" }).format(docs),
        date: dateOf(d.deadline),
      });
    }
    case "member.grace":
      return s(t.grace, { date: dateOf(d.lapse_at) });
    case "member.removed":
      return s(
        d.reason === "lapsed"
          ? t.removedLapsed
          : d.reason === "conduct"
            ? t.removedConduct
            : d.reason === "revoked"
              ? t.removedRevoked
              : t.removedOther,
      );
    case "subject.exported":
      if (!you) return s(t.exportedByYou);
      return s(ctx.pids.some((p) => row.actor === pidActor(p)) ? t.exportedSelf : t.exportedForYou);
    case "subject.erased":
      return s(t.erasedByYou);
    case "ban.proposed": {
      const rule = isBanClause(d.clause) ? copy.banClauses[d.clause] : String(d.clause ?? "");
      const level = banLevel(d.level);
      if (you) {
        return s(t.banProposedAbout, {
          level,
          rule,
          date: typeof d.conduct_date === "string" ? utcDate(d.conduct_date) : "",
          days: BANS.confirmDays,
        });
      }
      return s(t.banProposedByYou, { level, rule, case: String(d.case_ref ?? "") });
    }
    case "ban.confirmed": {
      if (!you) return s(t.banConfirmedByYou, { case: String(d.case_ref ?? "") });
      const ends =
        typeof d.ends === "string"
          ? fillText(t.banEnds, { date: utcDateTime(d.ends) })
          : t.banNoEnd;
      return s(t.banConfirmedAbout, { ends, date: dateOf(d.appeal_until) });
    }
    case "ban.appeal_received":
      return s(t.appealReceivedByYou, { case: String(d.case_ref ?? "") });
    case "ban.appeal_decided":
      return s(t.appealDecidedByYou, {
        case: String(d.case_ref ?? ""),
        outcome: outcomeText(d.outcome),
      });
    case "ban.rekeyed":
      return s(t.rekeyedByYou, { case: String(d.case_ref ?? "") });
    case "admin.code_claimed":
      return s(t.claimedByYou, { pid: row.subject ?? "" });
    case "doc.published": {
      const doc = docPiece(d.doc, d.version, ctx.origin);
      if (d.version === 1) return s(t.publishedFirst, { doc });
      return s(d.material ? t.publishedMaterial : t.publishedMinor, {
        doc,
        version: Number(d.version),
      });
    }
    case "gate.mode_changed": {
      const kind = typeof d.kind === "string" && isKind(d.kind) ? d.kind : null;
      const mode = (m: unknown) =>
        typeof m === "string" && m in copy.gate.modes
          ? copy.gate.modes[m as keyof typeof copy.gate.modes]
          : String(m);
      return s(t.modeChanged, {
        repo: repoPiece(d.repo_id, ctx),
        kind: kind === null ? String(d.kind) : copy.gateComment.kinds[kind],
        from: mode(d.from),
        to: mode(d.to),
      });
    }
    case "gate.op_retried":
      return s(t.opRetried);
    case "gate.reopen_queued":
      return s(t.reopenQueued, {
        item: repoItemPiece(d.repo_id, d.kind, d.number, ctx),
      });
    case "gate.reopen_changed":
      return s(t.reopenChanged, {
        state: Number(d.to) === 1 ? t.reopenStates.on : t.reopenStates.off,
        repo: repoPiece(d.repo_id, ctx),
      });
    case "gate.repo_changed": {
      const action = String(d.action);
      return s(t.repoChanged, {
        repo: repoPiece(d.repo_id, ctx),
        action:
          action in t.repoActions ? t.repoActions[action as keyof typeof t.repoActions] : action,
      });
    }
    case "gate.installation_changed": {
      const action = String(d.action);
      const actions = copy.alerts.actions as Record<string, string>;
      return s(t.installationChanged, {
        action: actions[action] ?? action,
        repos: reposText(d.repo_ids, ctx),
      });
    }
    case "gate.package_missing":
      return s(t.packageMissing, { repos: reposText(d.repo_ids, ctx) });
    case "matrix.test":
      return s(t.matrixTest);
    case "security.baseline_accepted": {
      const name = typeof d.repo === "string" ? d.repo : "";
      return s(t.baselineAccepted, {
        repo: name === "" ? t.unknownRepo : { text: name, href: repoUrl(name) },
        writers: Number(d.writers),
      });
    }
    case "security.room_drift_fixed":
      return s(t.roomFixed);
    default:
      return s(you ? t.unknownAbout : t.unknownBy, { code: row.action });
  }
}

/** A sentence as plain text, for the download. */
export function sentenceText({ template, slots }: Sentence): string {
  return fillText(
    template,
    Object.fromEntries(Object.entries(slots).map(([k, v]) => [k, pieceText(v)])),
  );
}

/** A sentence for a page; links become links, and JSX escapes every value. */
export function sentenceHtml({ template, slots }: Sentence): Child[] {
  return fillParts<Child>(
    template,
    Object.fromEntries(
      Object.entries(slots).map(([k, v]) => [
        k,
        typeof v === "object" ? <a href={v.href}>{v.text}</a> : v,
      ]),
    ),
  );
}

/** Whether a row is about the person, rather than something they did as an admin. */
export function isAboutThem(row: LogRow, pids: readonly string[]): boolean {
  return row.subject !== null && pids.includes(row.subject);
}

/** An item PyCal Gate is closing, linked to it on GitHub. */
export function itemPiece(repo: string, kind: string, number: number): Child {
  const label = isKind(kind) ? copy.data.itemKinds[kind as Kind] : kind;
  return (
    <a href={itemUrl(repo, kind as Kind, number)}>
      {fillText(copy.data.item, { kind: label, number, repo })}
    </a>
  );
}
