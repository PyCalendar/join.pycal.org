import { isKind, itemUrl, type Kind } from "../config";
import { copy, fillParts, fillText } from "../copy";
import type { ReopenSkip } from "../lib/enforce";
import { emailLink } from "./Layout";

/** One reopen the person asked for, as `/status` and `/status/data` show it (plan 3.32). */
export interface Reopen {
  repo: string;
  kind: string;
  number: number;
  status: string;
  skipped: string | null;
}

/** Says where a reopen stands, in the person's words. */
export function ReopenLine({ op }: { op: Reopen }) {
  const t = copy.status;
  const kind: Kind = isKind(op.kind) ? op.kind : "issue";
  const name = fillText(t.itemName, {
    kind: copy.gateComment.items[kind],
    number: op.number,
    repo: op.repo,
  });
  const item = op.repo === "" ? name : <a href={itemUrl(op.repo, kind, op.number)}>{name}</a>;
  if (op.status === "queued") return <>{fillParts(t.reopenQueued, { item })}</>;
  if (op.status === "confirmed") return <>{fillParts(t.reopened, { item })}</>;
  if (op.skipped !== null && op.skipped in t.reopenSkipped) {
    return <>{fillParts(t.reopenSkipped[op.skipped as ReopenSkip], { item, repo: op.repo })}</>;
  }
  return <>{fillParts(t.reopenFailed, { item, email: emailLink })}</>;
}
