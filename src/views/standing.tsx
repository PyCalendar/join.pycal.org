import type { Child } from "hono/jsx";
import { copy, fillParts } from "../copy";
import { utcDate, utcDateTime } from "../lib/time";

/** What the timer rule says about someone (plan 3.20, 3.1), as `/status` and the data page need it. */
export interface Stands {
  derived?: unknown;
  deadline?: unknown;
  lapse_at?: unknown;
  state_since?: unknown;
}

/** Where someone stands: a heading, the sentence that explains it, and whether agreeing changes it. */
export function standingText(at: Stands | null | undefined): {
  head: Child;
  text: Child;
  agree: boolean;
} {
  const t = copy.status;
  const when = (v: unknown) => utcDateTime(String(v ?? ""));
  switch (at?.derived) {
    case "active":
      return { head: t.heads.agreed, text: t.agreed, agree: false };
    case "resign_required":
    case "grace": {
      const [text, date] =
        at.derived === "grace" ? [t.grace, at.lapse_at] : [t.resign, at.deadline];
      return {
        head: fillParts(t.heads.renew, { date: utcDate(String(date ?? "")) }),
        text: fillParts(text, { date: when(date) }),
        agree: true,
      };
    }
    case undefined:
      return { head: t.heads.none, text: t.notAgreed, agree: true };
    case "left":
      return {
        head: t.heads.left,
        text: fillParts(t.left, { date: when(at.state_since) }),
        agree: true,
      };
    default:
      return { head: t.heads.lapsed, text: t.lapsed, agree: true };
  }
}
