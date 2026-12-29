import { CONTACT_EMAIL, isBanClause } from "../config";
import { copy, fillParts } from "../copy";
import { type BanRow, banState, lapsesAt } from "../lib/bans";
import { utcDate, utcDateTime } from "../lib/time";
import { Card } from "./Parts";

/** The ban among `bans` the person most needs to know about: in force, then proposed, then over. */
export function relevantBan(bans: BanRow[], now: string): BanRow | undefined {
  const order = ["active", "proposed", "ended"] as const;
  return [...bans].sort(
    (a, b) => order.indexOf(banState(a, now)) - order.indexOf(banState(b, now)),
  )[0];
}

/**
 * What a person sees about a suspension or ban of their own account (plan 3.31, 2.4;
 * GDPR Art. 15): the rule, the dates, the reference and how to appeal. Never what
 * happened, and never which admins decided.
 */
export function BanCard({ ban, now }: { ban: BanRow; now: string }) {
  const t = copy.status;
  const state = banState(ban, now);
  const email = <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>;
  const rule = isBanClause(ban.clause) ? copy.banClauses[ban.clause] : ban.clause;
  const appeal =
    ban.appeal_outcome !== null
      ? fillParts(t.banAppealDecided, { outcome: copy.bans.outcomes[ban.appeal_outcome] })
      : ban.appeal_received_at !== null
        ? fillParts(t.banAppealReceived, { date: utcDateTime(ban.appeal_received_at) })
        : ban.appeal_until > now
          ? fillParts(t.banAppeal, { date: utcDateTime(ban.appeal_until), email })
          : null;
  const ends = ban.expires_at;
  const [tag, text] =
    state === "proposed"
      ? [t.tags.proposed, fillParts(t.proposed, { date: utcDateTime(lapsesAt(ban.created_at)) })]
      : state === "ended"
        ? [t.tags.ended, t.banEnded]
        : ends === null
          ? [t.tags.banned, t.banned]
          : [
              fillParts(t.tags.suspended, { date: utcDate(ends) }),
              fillParts(t.suspended, { date: utcDateTime(ends) }),
            ];
  return (
    <Card tag={tag}>
      <p>{text}</p>
      <p>{fillParts(t.banRule, { rule, date: utcDate(ban.conduct_date), case: ban.case_ref })}</p>
      {state !== "proposed" && appeal !== null && <p>{appeal}</p>}
      <p>{t.banEvidence}</p>
    </Card>
  );
}
