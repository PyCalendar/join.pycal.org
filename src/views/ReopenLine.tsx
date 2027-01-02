import { isKind, itemUrl, type Kind } from "../config";
import { copy, fillParts, fillText } from "../copy";
import type { ReopenSkip } from "../lib/enforce";
import { emailLink } from "./Layout";

/** One reopen the person asked for, as `/status` and `/status/data` show it. */
export interface Reopen {
  repo: string;
  kind: string;
  number: number;
  status: string;
  skipped: string | null;
}

/** An item as a sentence names it, such as "issue 7 in PyCalendar/icalendar", linked to it on GitHub. */
export function ItemLink({ repo, kind, number }: { repo: string; kind: Kind; number: number }) {
  const name = fillText(copy.status.itemName, {
    kind: copy.gateComment.items[kind],
    number,
    repo,
  });
  return repo === "" ? name : <a href={itemUrl(repo, kind, number)}>{name}</a>;
}

/** Says where a reopen stands, in the person's words. */
export function ReopenLine({ op }: { op: Reopen }) {
  const t = copy.status;
  const kind: Kind = isKind(op.kind) ? op.kind : "issue";
  const item = <ItemLink repo={op.repo} kind={kind} number={op.number} />;
  if (op.status === "queued") return <>{fillParts(t.reopenQueued, { item })}</>;
  if (op.status === "confirmed") return <>{fillParts(t.reopened, { item })}</>;
  if (op.skipped !== null && op.skipped in t.reopenSkipped) {
    return <>{fillParts(t.reopenSkipped[op.skipped as ReopenSkip], { item, repo: op.repo })}</>;
  }
  return <>{fillParts(t.reopenFailed, { item, email: emailLink })}</>;
}
