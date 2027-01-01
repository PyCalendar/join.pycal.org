import { type Context, Hono } from "hono";
import type { Child } from "hono/jsx";
import { BAN_CLAUSES, BANS, type BanClause, clauseStart, isBanClause, PATHS } from "../../config";
import { copy, fillParts, fillText } from "../../copy";
import type { Admin } from "../../lib/admin";
import { type AuditEntry, type AuditValue, withAudit } from "../../lib/audit";
import {
  type BanRow,
  banState,
  bansRead,
  basisOf,
  currentMac,
  lapsesAt,
  macWith,
  pepperId,
  pepperReady,
  plusDays,
  ruleName,
} from "../../lib/bans";
import { firstOf, rowsOf } from "../../lib/d1";
import { accountId, accountNamed } from "../../lib/github-app";
import { alert, queueAlertsNow } from "../../lib/matrix";
import { type AdminLink, linksRead } from "../../lib/personal-data";
import { actingSubject, pidOf, pidRead } from "../../lib/subjects";
import { utcDate, utcDateTime, utcDay } from "../../lib/time";
import { adminPage, docLink, type ProblemProps, page } from "../../views/Layout";
import {
  Actions,
  Badge,
  ButtonLink,
  Field,
  hintId,
  Notice,
  Row,
  Rows,
  Submit,
  Tick,
} from "../../views/Parts";

/** Suspensions and bans under the Code of Conduct (plan 3.31, 2.2). */
export const bans = new Hono<Admin>();

const t = copy.bans;

/** What a case reference looks like; the trigger in 0007 checks the same. */
const CASE_REF = /^CASE-[0-9]{4}-[0-9]{3,4}$/;

/** What the account-check page leads to. */
type CheckFor = "propose" | "confirm" | "rekey";
const CHECK_FOR: readonly CheckFor[] = ["propose", "confirm", "rekey"];

/** The page with the form for a new proposal. */
const NEW = `${PATHS.bans}/new`;

/** What the form for a new proposal asks; the account check carries it to the proposal. */
const PROPOSAL_FIELDS = ["account", "clause", "level", "days", "conduct_date", "case_ref"] as const;
type ProposalFields = Partial<Record<(typeof PROPOSAL_FIELDS)[number], string>>;

/** The kinds of decision recorded here, as the Code of Conduct's ladder numbers them. */
const LEVELS = [3, 4] as const;

type Body = Record<string, string | File>;

function text(body: Body, name: string): string {
  const v = body[name];
  return typeof v === "string" ? v.trim() : "";
}

function ticked(body: Body, name: string): boolean {
  return body[name] === "yes";
}

/** A page of this section, with a problem at the top when `problem` is set. */
function bansPage(body: Child, message?: string) {
  const problem = message === undefined ? undefined : { message };
  return page(t.title, body, { ...adminPage("bans"), problem });
}

function refuse(c: Context<Admin>, message: string, status: 400 | 403 | 404 = 400) {
  return c.html(
    bansPage(
      <p>
        <a href={PATHS.bans}>{t.back}</a>
      </p>,
      message,
    ),
    status,
  );
}

/** "you" when `pid` is the admin's own, "another admin" otherwise. Never a pid or a login. */
function who(pid: string | null, own: string | null): string {
  return pid !== null && pid === own ? t.you : t.another;
}

function Hidden({ fields }: { fields: Record<string, string> }) {
  return (
    <>
      {Object.entries(fields).map(([name, value]) => (
        <input type="hidden" name={name} value={value} />
      ))}
    </>
  );
}

function AccountField({ forWhat, fields }: { forWhat: CheckFor; fields: Record<string, string> }) {
  const id = `account-${forWhat}-${fields.mac ?? "new"}`;
  return (
    <form method="post" action={`${PATHS.bans}/check`} class="inline-form">
      <Hidden fields={{ ...fields, for: forWhat }} />
      <Field id={id} label={t.accountLabel}>
        <input type="text" id={id} name="account" required />
      </Field>
      <Submit>{t.check}</Submit>
    </form>
  );
}

/** The documents whose rules a ban can be under, as groups in the menu of rules. */
const RULE_GROUPS = [
  ["coc", copy.docNames.coc],
  ["ai_policy", copy.docNames["ai-policy"]],
] as const;

/** The form for a new proposal, holding what was already filled in. */
function ProposeForm({ values }: { values: ProposalFields }) {
  const now = new Date();
  return (
    <form method="post" action={`${PATHS.bans}/check`}>
      <input type="hidden" name="for" value="propose" />
      <Field id="account" label={t.accountLabel}>
        <input type="text" id="account" name="account" value={values.account} required />
      </Field>
      <Field
        id="clause"
        label={t.clauseLabel}
        hint={fillParts(t.clauseHint, { coc: docLink("coc"), policy: docLink("ai-policy") })}
      >
        <select id="clause" name="clause" aria-describedby={hintId("clause")} required>
          <option value="">{t.chooseRule}</option>
          {RULE_GROUPS.map(([basis, label]) => (
            <optgroup label={label}>
              {BAN_CLAUSES.filter((cl) => basisOf(cl) === basis).map((cl) => (
                <option value={cl} selected={cl === values.clause}>
                  {copy.banClauses[cl]}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </Field>
      <Field id="level" label={t.levelLabel}>
        <select id="level" name="level" required>
          {LEVELS.map((level) => (
            <option value={level} selected={String(level) === values.level}>
              {copy.banLevels[level]}
            </option>
          ))}
        </select>
      </Field>
      <DaysField id="days" value={values.days} />
      <Field id="conduct_date" label={t.conductLabel} hint={t.conductHint}>
        <input
          type="date"
          id="conduct_date"
          name="conduct_date"
          max={utcDay(now.getTime())}
          value={values.conduct_date}
          aria-describedby={hintId("conduct_date")}
          required
        />
      </Field>
      <Field
        id="case_ref"
        label={t.caseLabel}
        hint={fillParts(t.caseHint, { example: `CASE-${now.getUTCFullYear()}-001` })}
      >
        <input
          type="text"
          id="case_ref"
          name="case_ref"
          value={values.case_ref}
          aria-describedby={hintId("case_ref")}
          required
        />
      </Field>
      <Submit primary>{t.review}</Submit>
    </form>
  );
}

/** The page with the form for a new proposal, and everything that's wrong with what was sent. */
function proposePage(values: ProposalFields, problems: ProblemProps[] = []) {
  return page(t.propose, <ProposeForm values={values} />, {
    ...adminPage("bans"),
    lead: t.proposeIntro,
    problem: problems.length > 0 ? problems : undefined,
  });
}

/** What was filled in on the form for a new proposal. */
function filledIn(body: Body): ProposalFields {
  return Object.fromEntries(PROPOSAL_FIELDS.map((f) => [f, text(body, f)]));
}

/** How many days a suspension lasts. */
function DaysField({
  id,
  value,
  hint = fillText(t.daysHint, { max: BANS.maxSuspensionDays }),
}: {
  id: string;
  value?: string | undefined;
  hint?: string;
}) {
  return (
    <Field id={id} label={t.daysLabel} hint={hint}>
      <input
        type="number"
        id={id}
        name="days"
        min="1"
        max={String(BANS.maxSuspensionDays)}
        value={value}
        aria-describedby={hintId(id)}
      />
    </Field>
  );
}

/** One recorded suspension or ban, with what can be done about it. */
function BanEntry({
  ban,
  own,
  now,
  oldKey,
}: {
  ban: BanRow;
  own: string | null;
  now: string;
  oldKey: boolean;
}) {
  const state = banState(ban, now);
  const mac = { mac: ban.id_mac };
  return (
    <Row name={ban.case_ref} badge={<Badge>{t.states[state]}</Badge>}>
      <p>
        {fillParts(t.row, {
          level: copy.banLevels[ban.ladder_level],
          rule: ruleName(ban.clause),
          date: utcDate(ban.conduct_date),
        })}
      </p>
      {state === "proposed" && (
        <>
          <p>
            {fillParts(t.proposedBy, {
              who: who(ban.created_by_pid, own),
              date: utcDateTime(ban.created_at),
              lapses: utcDateTime(lapsesAt(ban.created_at)),
            })}
          </p>
          <p>{t.confirmHow}</p>
          <AccountField forWhat="confirm" fields={mac} />
        </>
      )}
      {state === "active" && (
        <p>
          {ban.expires_at === null
            ? fillParts(t.activePermanent, {
                who: who(ban.confirmed_by_pid, own),
                date: utcDateTime(ban.confirmed_at ?? ""),
              })
            : fillParts(t.activeUntil, {
                who: who(ban.confirmed_by_pid, own),
                date: utcDateTime(ban.confirmed_at ?? ""),
                end: utcDateTime(ban.expires_at),
              })}
        </p>
      )}
      {state === "ended" && <p>{fillParts(t.ended, { date: utcDateTime(ban.appeal_until) })}</p>}
      {state !== "proposed" && <AppealPart ban={ban} now={now} />}
      {oldKey && <AccountField forWhat="rekey" fields={mac} />}
    </Row>
  );
}

function AppealPart({ ban, now }: { ban: BanRow; now: string }) {
  const decidedLine = ban.appeal_outcome !== null && (
    <p>{fillParts(t.appealDecided, { outcome: t.outcomes[ban.appeal_outcome] })}</p>
  );
  if (ban.appeal_received_at !== null && ban.appeal_outcome === null) {
    return (
      <>
        <p>{fillParts(t.appealReceived, { date: utcDateTime(ban.appeal_received_at) })}</p>
        <OutcomeForm
          action="appeal"
          mac={ban.id_mac}
          label={t.decideLabel}
          outcomes={["upheld", "reduced", "lifted"]}
        />
      </>
    );
  }
  // One appeal for each suspension or ban (owner, 2026-12-29).
  if (ban.appeal_received_at !== null) return decidedLine || null;
  return (
    <>
      <p>
        {fillParts(ban.appeal_until > now ? t.appealOpen : t.appealClosed, {
          date: utcDateTime(ban.appeal_until),
        })}
      </p>
      <form method="post" action={`${PATHS.bans}/appeal`}>
        <Hidden fields={{ mac: ban.id_mac, step: "received" }} />
        <Submit>{t.appealReceive}</Submit>
      </form>
    </>
  );
}

function OutcomeForm({
  action,
  mac,
  label,
  outcomes,
}: {
  action: "appeal";
  mac: string;
  label: string;
  outcomes: (keyof typeof t.outcomes)[];
}) {
  const id = `${action}-${mac.slice(0, 12)}`;
  return (
    <form method="post" action={`${PATHS.bans}/${action}`}>
      <Hidden fields={{ mac, step: "decided" }} />
      <Field id={`${id}-outcome`} label={label}>
        <select id={`${id}-outcome`} name="outcome">
          {outcomes.map((o) => (
            <option value={o}>{t.outcomes[o]}</option>
          ))}
        </select>
      </Field>
      <DaysField id={`${id}-days`} hint={t.reducedHint} />
      <Tick id={`${id}-fallback`} name="fallback" label={t.fallback} />
      <Submit>{t.decide}</Submit>
    </form>
  );
}

/** What a recorded suspension or ban needs, in the order the page shows them. */
const GROUPS = ["proposed", "appealed", "active", "ended"] as const;

/** Where `ban` goes on the page: a waiting appeal comes before whether it's in force. */
function groupOf(ban: BanRow, now: string): (typeof GROUPS)[number] {
  return ban.appeal_received_at !== null && ban.appeal_outcome === null
    ? "appealed"
    : banState(ban, now);
}

bans.get(PATHS.bans, async (c) => {
  const db = c.env.DB;
  const now = new Date().toISOString();
  const [ownPid, all] = await db.batch([
    pidRead(db, c.var.githubId),
    db.prepare("SELECT * FROM bans ORDER BY created_at DESC"),
  ]);
  const own = pidOf(ownPid);
  const rows = rowsOf<BanRow>(all);
  const ready = pepperReady(c.env);
  const current = ready ? await pepperId(c.env.BAN_PEPPER) : null;
  const old = rows.filter((b) => current !== null && b.pepper_id !== current);
  return c.html(
    page(
      t.title,
      <>
        {!ready && <Notice>{t.pepperUnset}</Notice>}
        {old.length > 0 && <Notice>{fillParts(t.oldKey, { count: old.length })}</Notice>}
        {rows.length === 0 && <p>{t.none}</p>}
        {GROUPS.map((group) => {
          const inGroup = rows.filter((b) => groupOf(b, now) === group);
          if (inGroup.length === 0) return null;
          return (
            <>
              <h2>{fillParts(t.groups[group], { count: inGroup.length })}</h2>
              <Rows>
                {inGroup.map((b) => (
                  <BanEntry ban={b} own={own} now={now} oldKey={old.includes(b)} />
                ))}
              </Rows>
            </>
          );
        })}
        {ready && (
          <Actions>
            <ButtonLink href={NEW} primary>
              {t.propose}
            </ButtonLink>
          </Actions>
        )}
        <h2>{t.stepsTitle}</h2>
        <ol>
          <li>{t.steps.decide}</li>
          <li>{t.steps.propose}</li>
          <li>{fillParts(t.steps.confirm, { days: BANS.confirmDays })}</li>
          <li>{t.steps.tell}</li>
          <li>{fillParts(t.steps.appeal, { days: BANS.appealDays })}</li>
        </ol>
      </>,
      { ...adminPage("bans"), lead: t.intro },
    ),
  );
});

bans.get(NEW, (c) => (pepperReady(c.env) ? c.html(proposePage({})) : refuse(c, t.refused.pepper)));

// Back from the review, with everything still filled in.
bans.post(NEW, async (c) => c.html(proposePage(filledIn((await c.req.parseBody()) as Body))));

/** The account an admin named: looked up by username, or taken as typed when it's an ID number. */
async function resolveAccount(
  c: Context<Admin>,
  account: string,
): Promise<{ id: number; login: string | null } | string> {
  const id = accountId(account);
  if (id !== null) return { id, login: null };
  const found = await accountNamed(c.env, account);
  if (found === null) return t.refused.noAccount;
  if (found.type !== "User") return t.refused.notUser;
  return { id: found.id, login: found.login };
}

/** Everything a proposal says, for the admin to check before it's recorded. */
function Review({ account, p }: { account: Child; p: Proposal }) {
  const rows: [string, Child][] = [
    [t.accountHead, account],
    [t.clauseLabel, ruleName(p.clause)],
    [
      t.levelLabel,
      p.days === null
        ? copy.banLevels[p.level]
        : fillParts(t.forDays, { level: copy.banLevels[p.level], days: p.days }),
    ],
    [t.conductLabel, utcDate(p.conduct)],
    [t.caseLabel, p.caseRef],
  ];
  return (
    <dl class="terms">
      {rows.map(([name, value]) => (
        <>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </>
      ))}
    </dl>
  );
}

bans.post(`${PATHS.bans}/check`, async (c) => {
  const body = (await c.req.parseBody()) as Body;
  const forWhat = text(body, "for") as CheckFor;
  if (!CHECK_FOR.includes(forWhat)) return refuse(c, t.refused.gone);
  const proposing = forWhat === "propose";
  const values = filledIn(body);
  const account = await resolveAccount(c, text(body, "account"));
  // Everything wrong with a proposal at once, with what was filled in still there.
  const p = proposal(body, utcDay(Date.now()));
  const problems = proposing && Array.isArray(p) ? p : [];
  if (typeof account === "string") {
    return proposing
      ? c.html(proposePage(values, [{ message: account, field: "account" }, ...problems]), 400)
      : refuse(c, account);
  }
  if (account.id === c.var.githubId) return refuse(c, t.refused.own, 403);
  if (problems.length > 0) return c.html(proposePage(values, problems), 400);
  const name =
    account.login === null
      ? fillParts(t.idOnly, { id: account.id })
      : fillParts(t.isThisIt, {
          login: <a href={`https://github.com/${account.login}`}>{account.login}</a>,
          id: account.id,
        });
  const carried: Record<string, string> = {
    id: String(account.id),
    ...(proposing ? values : { mac: text(body, "mac") }),
  };
  const label = { propose: t.propose, confirm: t.confirm, rekey: t.rekey }[forWhat];
  return c.html(
    page(
      t.title,
      <>
        {proposing && !Array.isArray(p) ? <Review account={name} p={p} /> : <p>{name}</p>}
        <form method="post" action={`${PATHS.bans}/${forWhat}`}>
          <Hidden fields={carried} />
          {forWhat === "rekey" ? (
            <Tick id="unverified" label={t.unverified} />
          ) : (
            <Tick id="attest" label={t.attest} />
          )}
          <Submit primary>{label}</Submit>
        </form>
        {proposing ? (
          <form method="post" action={NEW}>
            <Hidden fields={carried} />
            <Actions>
              <Submit>{t.change}</Submit>
            </Actions>
          </form>
        ) : (
          <Actions>
            <ButtonLink href={PATHS.bans}>{t.back}</ButtonLink>
          </Actions>
        )}
      </>,
      { ...adminPage("bans"), heading: t.reviewTitle, lead: t.reviewIntro[forWhat] },
    ),
  );
});

/** The account ID a confirmed check page carried. */
function postedId(body: Body): number | null {
  return accountId(text(body, "id"));
}

interface Proposal {
  clause: BanClause;
  level: (typeof LEVELS)[number];
  days: number | null;
  conduct: string;
  caseRef: string;
}

/** The validated parts of a proposal, or everything that's wrong with it. */
function proposal(body: Body, today: string): Proposal | ProblemProps[] {
  const problems: ProblemProps[] = [];
  const clause = text(body, "clause");
  if (!isBanClause(clause)) problems.push({ message: t.refused.clause, field: "clause" });
  const level = LEVELS.find((l) => String(l) === text(body, "level"));
  if (level === undefined) problems.push({ message: t.refused.level, field: "level" });
  const typed = text(body, "days");
  const days = Number(typed);
  const max = BANS.maxSuspensionDays;
  if (level === 3 && !(Number.isInteger(days) && days >= 1 && days <= max)) {
    problems.push({ message: fillText(t.refused.days, { max }), field: "days" });
  }
  if (level === 4 && typed !== "") problems.push({ message: t.refused.noDays, field: "days" });
  const conduct = text(body, "conduct_date");
  const valid =
    /^\d{4}-\d{2}-\d{2}$/.test(conduct) && utcDay(`${conduct}T00:00:00.000Z`) === conduct;
  if (!valid || conduct > today) {
    problems.push({ message: t.refused.conductDate, field: "conduct_date" });
  } else if (isBanClause(clause) && conduct < clauseStart(clause)) {
    const message = fillText(t.refused.tooEarly, { date: utcDate(clauseStart(clause)) });
    problems.push({ message, field: "conduct_date" });
  }
  const caseRef = text(body, "case_ref");
  if (!CASE_REF.test(caseRef)) problems.push({ message: t.refused.caseRef, field: "case_ref" });
  if (problems.length > 0 || !isBanClause(clause) || level === undefined) return problems;
  return { clause, level, days: level === 3 ? days : null, conduct, caseRef };
}

/** The person a fingerprint's account is, for the audit row: their pid, or null. */
function personRead(db: D1Database, githubId: number) {
  return db
    .prepare(
      `SELECT s.pid, m.state FROM subjects s LEFT JOIN memberships m ON m.subject_id = s.id
       WHERE s.github_id = ?`,
    )
    .bind(githubId);
}

/**
 * Every code the admin `acting` has had: their own, and old ones kept after they deleted
 * their data. Without those, a new code would make them someone else (plan 3.30).
 */
function codesOf(acting: string, links: D1Result | undefined): Set<string> {
  return new Set([acting, ...rowsOf<AdminLink>(links).map((l) => l.pid)]);
}

bans.post(`${PATHS.bans}/propose`, async (c) => {
  const body = (await c.req.parseBody()) as Body;
  const id = postedId(body);
  if (id === null) return refuse(c, t.refused.noAccount);
  if (id === c.var.githubId) return refuse(c, t.refused.own, 403);
  if (!ticked(body, "attest")) return refuse(c, t.refused.attest);
  const ts = new Date().toISOString();
  const p = proposal(body, utcDay(ts));
  if (Array.isArray(p)) return c.html(proposePage(filledIn(body), p), 400);
  const keyed = await currentMac(c.env, id);
  if (keyed === null) return refuse(c, t.refused.pepper);
  const db = c.env.DB;
  const result = await withAudit(
    db,
    ts,
    [pidRead(db, c.var.githubId), bansRead(db, [keyed.mac]), personRead(db, id)],
    async ([adminPid, existing, person]) => {
      const old = firstOf<BanRow>(existing);
      if (old !== undefined && banState(old, ts) !== "ended") return { result: t.refused.taken };
      const acting = await actingSubject(db, c.var.githubId, adminPid, ts);
      const insert = db
        .prepare(
          `INSERT ${old === undefined ? "" : "OR REPLACE "}INTO bans (id_mac, basis, clause, ladder_level,
             case_ref, conduct_date, created_at, expires_at, created_by_pid, confirmed_by_pid,
             appeal_until, pepper_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .bind(
          keyed.mac,
          basisOf(p.clause),
          p.clause,
          p.level,
          p.caseRef,
          p.conduct,
          ts,
          p.days === null ? null : plusDays(ts, p.days),
          acting.pid,
          plusDays(ts, BANS.appealDays),
          keyed.pepperId,
        );
      const entry: AuditEntry = {
        actor: acting.actor,
        subject: pidOf(person),
        action: "ban.proposed",
        data: {
          case_ref: p.caseRef,
          basis: basisOf(p.clause),
          clause: p.clause,
          level: p.level,
          conduct_date: p.conduct,
          days: p.days,
        },
      };
      return {
        result: null,
        change: {
          statements: [
            ...acting.statements,
            insert,
            ...queueAlertsNow(db, [alert("ban_proposed", {})], ts),
          ],
          entries: [entry],
        },
      };
    },
  );
  if (result !== null) return refuse(c, result);
  return c.redirect(PATHS.bans, 303);
});

bans.post(`${PATHS.bans}/confirm`, async (c) => {
  const body = (await c.req.parseBody()) as Body;
  const id = postedId(body);
  if (id === null) return refuse(c, t.refused.noAccount);
  if (id === c.var.githubId) return refuse(c, t.refused.own, 403);
  if (!ticked(body, "attest")) return refuse(c, t.refused.attest);
  const mac = text(body, "mac");
  const keyed = await currentMac(c.env, id);
  if (keyed === null) return refuse(c, t.refused.pepper);
  if (keyed.mac !== mac) return refuse(c, t.refused.wrongAccount);
  const db = c.env.DB;
  const ts = new Date().toISOString();
  const result = await withAudit(
    db,
    ts,
    [
      pidRead(db, c.var.githubId),
      bansRead(db, [mac]),
      personRead(db, id),
      linksRead(db, { githubId: c.var.githubId }),
    ],
    async ([adminPid, existing, person, links]) => {
      const ban = firstOf<BanRow>(existing);
      if (ban === undefined || ban.confirmed_at !== null) return { result: t.refused.gone };
      if (lapsesAt(ban.created_at) <= ts) return { result: t.refused.lapsed };
      const acting = await actingSubject(db, c.var.githubId, adminPid, ts);
      if (codesOf(acting.pid, links).has(ban.created_by_pid)) {
        return { result: t.refused.proposer };
      }
      // The suspension and the appeal window count from now, when it takes effect.
      const shift = Date.parse(ts) - Date.parse(ban.created_at);
      const ends =
        ban.expires_at === null ? null : new Date(Date.parse(ban.expires_at) + shift).toISOString();
      const appealUntil = plusDays(ts, BANS.appealDays);
      const found = firstOf<{ pid: string; state: string | null }>(person);
      const previous = found?.state ?? null;
      const entries: AuditEntry[] = [
        {
          actor: acting.actor,
          subject: found?.pid ?? null,
          action: "ban.confirmed",
          data: { case_ref: ban.case_ref, ends, appeal_until: appealUntil },
        },
      ];
      if (previous !== null && previous !== "removed") {
        entries.push({
          actor: acting.actor,
          subject: found?.pid ?? null,
          action: "member.removed",
          data: { reason: "conduct", previous },
        });
      }
      return {
        result: null,
        change: {
          statements: [
            ...acting.statements,
            db
              .prepare(
                `UPDATE bans SET confirmed_by_pid = ?, confirmed_at = ?, expires_at = ?, appeal_until = ?
                 WHERE id_mac = ? AND confirmed_at IS NULL`,
              )
              .bind(acting.pid, ts, ends, appealUntil, mac),
            // Confirming ends the agreement, whatever it was (plan 3.31, decision 6).
            db
              .prepare(
                `UPDATE memberships SET state = 'removed', removed_reason = 'conduct',
                   deadline_at = NULL, state_since = ?
                 WHERE subject_id = (SELECT id FROM subjects WHERE github_id = ?)
                   AND NOT (state = 'removed' AND removed_reason = 'conduct')`,
              )
              .bind(ts, id),
            ...queueAlertsNow(db, [alert("ban_confirmed", {})], ts),
          ],
          entries,
        },
      };
    },
  );
  if (result !== null) return refuse(c, result);
  return c.redirect(PATHS.bans, 303);
});

/** How a decision about a ban changes it: kept, a shorter end, or deleted. */
function decided(
  db: D1Database,
  ban: BanRow,
  outcome: string,
  days: number,
): { statements: D1PreparedStatement[]; ends?: string | null } | string {
  if (outcome === "lifted") {
    return { statements: [db.prepare("DELETE FROM bans WHERE id_mac = ?").bind(ban.id_mac)] };
  }
  if (outcome !== "reduced") return { statements: [] };
  if (!(Number.isInteger(days) && days >= 1 && days <= BANS.maxSuspensionDays)) {
    return fillText(t.refused.days, { max: BANS.maxSuspensionDays });
  }
  const ends = plusDays(ban.confirmed_at ?? ban.created_at, days);
  if (ban.expires_at !== null && ends >= ban.expires_at) return t.refused.longer;
  return {
    ends,
    statements: [
      db
        .prepare("UPDATE bans SET ladder_level = 3, expires_at = ? WHERE id_mac = ?")
        .bind(ends, ban.id_mac),
    ],
  };
}

/** Records an appeal, or decides one, by an admin not involved unless it falls back. */
bans.post(`${PATHS.bans}/appeal`, async (c) => {
  const body = (await c.req.parseBody()) as Body;
  const mac = text(body, "mac");
  const step = text(body, "step");
  const outcome = text(body, "outcome");
  const allowed = ["upheld", "reduced", "lifted"];
  if (step === "decided" && !allowed.includes(outcome)) return refuse(c, t.refused.gone);
  const fallback = ticked(body, "fallback");
  const db = c.env.DB;
  const ts = new Date().toISOString();
  const result = await withAudit(
    db,
    ts,
    [pidRead(db, c.var.githubId), bansRead(db, [mac]), linksRead(db, { githubId: c.var.githubId })],
    async ([adminPid, existing, links]) => {
      const ban = firstOf<BanRow>(existing);
      if (ban === undefined || ban.confirmed_at === null) return { result: t.refused.gone };
      const acting = await actingSubject(db, c.var.githubId, adminPid, ts);
      const alertsNow = (o: string) =>
        o === "reduced" || o === "lifted"
          ? queueAlertsNow(db, [alert("ban_changed", { outcome: o })], ts)
          : [];
      if (step === "received") {
        // After the window too: an email that arrived in time may be recorded late.
        if (ban.appeal_received_at !== null) return { result: t.refused.gone };
        return {
          result: null,
          change: {
            statements: [
              ...acting.statements,
              db.prepare("UPDATE bans SET appeal_received_at = ? WHERE id_mac = ?").bind(ts, mac),
            ],
            entries: [
              {
                actor: acting.actor,
                subject: null,
                action: "ban.appeal_received",
                data: { case_ref: ban.case_ref },
              },
            ],
          },
        };
      }
      const codes = codesOf(acting.pid, links);
      const involved = codes.has(ban.created_by_pid) || codes.has(ban.confirmed_by_pid ?? "");
      if (involved && !fallback) return { result: t.refused.involved };
      const change = decided(db, ban, outcome, Number(text(body, "days")));
      if (typeof change === "string") return { result: change };
      if (ban.appeal_received_at === null || ban.appeal_outcome !== null) {
        return { result: t.refused.gone };
      }
      const marks =
        outcome !== "lifted"
          ? [db.prepare("UPDATE bans SET appeal_outcome = ? WHERE id_mac = ?").bind(outcome, mac)]
          : [];
      const data: Record<string, AuditValue> = { case_ref: ban.case_ref, outcome };
      if (change.ends !== undefined) data.ends = change.ends;
      if (involved) data.fallback = true;
      return {
        result: null,
        change: {
          statements: [...acting.statements, ...change.statements, ...marks, ...alertsNow(outcome)],
          entries: [
            {
              actor: acting.actor,
              subject: null,
              action: "ban.appeal_decided",
              data,
            },
          ],
        },
      };
    },
  );
  if (result !== null) return refuse(c, result);
  return c.redirect(PATHS.bans, 303);
});

/**
 * Moves a ban to the current BAN_PEPPER (plan 3.31, 2.6). The account is checked against
 * the old fingerprint under BAN_PEPPER_PREVIOUS. Only when the ban's own pepper is lost may
 * an admin attest to the account from the case file, and the log says it wasn't checked: a
 * ban whose fingerprint can be checked must match, or one admin could ban anyone with it.
 */
bans.post(`${PATHS.bans}/rekey`, async (c) => {
  const body = (await c.req.parseBody()) as Body;
  const id = postedId(body);
  if (id === null) return refuse(c, t.refused.noAccount);
  const mac = text(body, "mac");
  const keyed = await currentMac(c.env, id);
  if (keyed === null) return refuse(c, t.refused.pepper);
  const previous = c.env.BAN_PEPPER_PREVIOUS;
  const verified = Boolean(previous) && (await macWith(previous ?? "", id)) === mac;
  const previousId = previous ? await pepperId(previous) : null;
  if (!verified && !ticked(body, "unverified")) return refuse(c, t.refused.oldKey);
  const db = c.env.DB;
  const ts = new Date().toISOString();
  const result = await withAudit(
    db,
    ts,
    [pidRead(db, c.var.githubId), bansRead(db, [mac]), bansRead(db, [keyed.mac])],
    async ([adminPid, existing, taken]) => {
      const ban = firstOf<BanRow>(existing);
      if (ban === undefined) return { result: t.refused.gone };
      if (ban.pepper_id === keyed.pepperId) return { result: t.refused.current };
      if (!verified && ban.pepper_id === previousId) return { result: t.refused.wrongAccount };
      if (firstOf<BanRow>(taken) !== undefined) return { result: t.refused.taken };
      const acting = await actingSubject(db, c.var.githubId, adminPid, ts);
      return {
        result: null,
        change: {
          statements: [
            ...acting.statements,
            db
              .prepare("UPDATE bans SET id_mac = ?, pepper_id = ? WHERE id_mac = ?")
              .bind(keyed.mac, keyed.pepperId, mac),
          ],
          entries: [
            {
              actor: acting.actor,
              subject: null,
              action: "ban.rekeyed",
              data: { case_ref: ban.case_ref, verified },
            },
          ],
        },
      };
    },
  );
  if (result !== null) return refuse(c, result);
  return c.redirect(PATHS.bans, 303);
});
