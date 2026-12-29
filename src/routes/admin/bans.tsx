import { type Context, Hono } from "hono";
import { BAN_CLAUSES, BANS, type BanClause, clauseStart, isBanClause, PATHS } from "../../config";
import { copy, fillParts, fillText } from "../../copy";
import type { Admin } from "../../lib/admin";
import { type AuditEntry, type AuditValue, withAudit } from "../../lib/audit";
import {
  type BanRow,
  banState,
  bansRead,
  currentMac,
  lapsesAt,
  macWith,
  pepperId,
  pepperReady,
  plusDays,
} from "../../lib/bans";
import { firstOf, rowsOf } from "../../lib/d1";
import { clockAt, findAccount, joinApp } from "../../lib/github-app";
import { alert, queueAlertsNow } from "../../lib/matrix";
import { KEPT } from "../../lib/privacy";
import { actingSubject, pidOf, pidRead } from "../../lib/subjects";
import { utcDate, utcDateTime, utcDay } from "../../lib/time";
import { Problem, titledPage } from "../../views/Layout";

/** Suspensions and bans under the Code of Conduct (plan 3.31, 2.2). */
export const bans = new Hono<Admin>();

const t = copy.bans;

/** What a case reference looks like; the trigger in 0007 checks the same. */
const CASE_REF = /^CASE-[0-9]{4}-[0-9]{3,4}$/;
const LOGIN = /^[A-Za-z0-9-]{1,39}$/;
const ACCOUNT_ID = /^[1-9][0-9]{0,15}$/;

/** What the account-check page leads to. */
type CheckFor = "propose" | "confirm" | "rekey";
const CHECK_FOR: readonly CheckFor[] = ["propose", "confirm", "rekey"];

/** The fields a proposal carries through the account check. */
const PROPOSAL_FIELDS = ["clause", "level", "days", "conduct_date", "case_ref"] as const;

type Body = Record<string, string | File>;

function text(body: Body, name: string): string {
  const v = body[name];
  return typeof v === "string" ? v.trim() : "";
}

function ticked(body: Body, name: string): boolean {
  return body[name] === "yes";
}

/** A page of this section, with a problem at the top when `problem` is set. */
function bansPage(body: unknown, problem?: string) {
  return titledPage(
    t.title,
    <>
      {problem !== undefined && <Problem message={problem} />}
      {body}
    </>,
  );
}

function refuse(c: Context<Admin>, message: string, status: 400 | 403 | 404 = 400) {
  return c.html(bansPage(<p>{t.intro}</p>, message), status);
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

function Tick({ name, label }: { name: string; label: string }) {
  return (
    <p>
      <input type="checkbox" id={name} name={name} value="yes" /> <label for={name}>{label}</label>
    </p>
  );
}

function AccountField({ forWhat, fields }: { forWhat: CheckFor; fields: Record<string, string> }) {
  const id = `account-${forWhat}-${fields.mac ?? "new"}`;
  return (
    <form method="post" action={`${PATHS.bans}/check`}>
      <Hidden fields={{ ...fields, for: forWhat }} />
      <label for={id}>{t.accountLabel}</label> <input type="text" id={id} name="account" required />{" "}
      <button type="submit">{t.check}</button>
    </form>
  );
}

function ProposeForm() {
  return (
    <form method="post" action={`${PATHS.bans}/check`}>
      <h2>{t.propose}</h2>
      <input type="hidden" name="for" value="propose" />
      <p>
        <label for="account">{t.accountLabel}</label>{" "}
        <input type="text" id="account" name="account" required />
      </p>
      <p>
        <label for="clause">{t.clauseLabel}</label>{" "}
        <select id="clause" name="clause" required>
          {BAN_CLAUSES.map((cl) => (
            <option value={cl}>{copy.banClauses[cl]}</option>
          ))}
        </select>
      </p>
      <p>
        <label for="level">{t.levelLabel}</label>{" "}
        <select id="level" name="level" required>
          <option value="3">{copy.banLevels[3]}</option>
          <option value="4">{copy.banLevels[4]}</option>
        </select>
      </p>
      <p>
        <label for="days">{t.daysLabel}</label>{" "}
        <input type="number" id="days" name="days" min="1" max={String(BANS.maxSuspensionDays)} />
      </p>
      <p>
        <label for="conduct_date">{t.conductLabel}</label>{" "}
        <input type="date" id="conduct_date" name="conduct_date" required />
      </p>
      <p>
        <label for="case_ref">{t.caseLabel}</label>{" "}
        <input type="text" id="case_ref" name="case_ref" required />
      </p>
      <button type="submit">{t.check}</button>
    </form>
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
  const rule = isBanClause(ban.clause) ? copy.banClauses[ban.clause] : ban.clause;
  const mac = { mac: ban.id_mac };
  return (
    <li>
      <p>
        {fillParts(t.row, {
          case: ban.case_ref,
          level: copy.banLevels[ban.ladder_level],
          rule,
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
    </li>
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
  if (!appealable(ban, now)) return decidedLine || null;
  return (
    <>
      {decidedLine}
      <p>
        {ban.expires_at === null
          ? t.appealAnyTime
          : fillParts(t.appealOpen, { date: utcDateTime(ban.appeal_until) })}
      </p>
      <form method="post" action={`${PATHS.bans}/appeal`}>
        <Hidden fields={{ mac: ban.id_mac, step: "received" }} />
        <button type="submit">{t.appealReceive}</button>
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
      <p>
        <label for={`${id}-outcome`}>{label}</label>{" "}
        <select id={`${id}-outcome`} name="outcome">
          {outcomes.map((o) => (
            <option value={o}>{t.outcomes[o]}</option>
          ))}
        </select>{" "}
        <label for={`${id}-days`}>{t.daysLabel}</label>{" "}
        <input
          type="number"
          id={`${id}-days`}
          name="days"
          min="1"
          max={String(BANS.maxSuspensionDays)}
        />
      </p>
      <Tick name="fallback" label={t.fallback} />
      <button type="submit">{t.decide}</button>
    </form>
  );
}

/** The UTC calendar quarter `iso` falls in, as one number. */
function quarterOf(iso: string): number {
  const d = new Date(iso);
  return d.getUTCFullYear() * 4 + Math.floor(d.getUTCMonth() / 3);
}

/**
 * Whether an appeal can be recorded for `ban` now (owner, 2026-12-28). A permanent ban
 * has no scheduled review, so it can be appealed at any time once an earlier appeal is
 * decided, but at most once per UTC calendar quarter. A suspension can be appealed once,
 * within its window.
 */
function appealable(ban: BanRow, now: string): boolean {
  const last = ban.appeal_received_at;
  if (ban.expires_at === null) {
    if (banState(ban, now) !== "active") return false;
    if (last === null) return true;
    return ban.appeal_outcome !== null && quarterOf(last) < quarterOf(now);
  }
  return last === null && ban.appeal_until > now;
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
  const pending = rows.filter((b) => b.confirmed_at === null).length;
  return c.html(
    bansPage(
      <>
        <p>{t.intro}</p>
        {!ready && <p>{t.pepperUnset}</p>}
        {pending > 0 && <p>{fillParts(t.pending, { count: pending })}</p>}
        {old.length > 0 && <p>{fillParts(t.oldKey, { count: old.length })}</p>}
        {rows.length === 0 ? (
          <p>{t.none}</p>
        ) : (
          <ul>
            {rows.map((b) => (
              <BanEntry ban={b} own={own} now={now} oldKey={old.includes(b)} />
            ))}
          </ul>
        )}
        {ready && <ProposeForm />}
      </>,
    ),
  );
});

/** The account an admin named: looked up by login, or taken as typed when it's an ID number. */
async function resolveAccount(
  c: Context<Admin>,
  account: string,
): Promise<{ id: number; login: string | null } | string> {
  if (ACCOUNT_ID.test(account) && Number.isSafeInteger(Number(account))) {
    return { id: Number(account), login: null };
  }
  if (!LOGIN.test(account)) return t.refused.noAccount;
  const found = await findAccount(joinApp(c.env), account, clockAt());
  if (found === null) return t.refused.noAccount;
  if (found.type !== "User") return t.refused.notUser;
  return { id: found.id, login: found.login };
}

bans.post(`${PATHS.bans}/check`, async (c) => {
  const body = (await c.req.parseBody()) as Body;
  const forWhat = text(body, "for") as CheckFor;
  if (!CHECK_FOR.includes(forWhat)) return refuse(c, t.refused.gone);
  const account = await resolveAccount(c, text(body, "account"));
  if (typeof account === "string") return refuse(c, account);
  if (account.id === c.var.githubId) return refuse(c, t.refused.own, 403);
  const carried: Record<string, string> = { id: String(account.id) };
  if (forWhat === "propose") for (const f of PROPOSAL_FIELDS) carried[f] = text(body, f);
  else carried.mac = text(body, "mac");
  return c.html(
    bansPage(
      <>
        <p>
          {account.login === null
            ? fillParts(t.idOnly, { id: account.id })
            : fillParts(t.isThisIt, { login: account.login, id: account.id })}
        </p>
        <form method="post" action={`${PATHS.bans}/${forWhat}`}>
          <Hidden fields={carried} />
          {forWhat === "rekey" ? (
            <Tick name="unverified" label={t.unverified} />
          ) : (
            <Tick name="attest" label={t.attest} />
          )}
          <button type="submit">
            {forWhat === "propose" ? t.propose : forWhat === "confirm" ? t.confirm : t.rekey}
          </button>
        </form>
      </>,
    ),
  );
});

/** The account ID a confirmed check page carried. */
function postedId(body: Body): number | null {
  const v = text(body, "id");
  return ACCOUNT_ID.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : null;
}

/** The validated parts of a proposal, or the refusal to show. */
function proposal(body: Body, today: string) {
  const clause = text(body, "clause");
  if (!isBanClause(clause)) return t.refused.clause;
  const level = Number(text(body, "level"));
  if (level !== 3 && level !== 4) return t.refused.clause;
  const days = Number(text(body, "days"));
  const max = BANS.maxSuspensionDays;
  if (level === 3 && !(Number.isInteger(days) && days >= 1 && days <= max)) {
    return fillText(t.refused.days, { max });
  }
  const conduct = text(body, "conduct_date");
  const valid =
    /^\d{4}-\d{2}-\d{2}$/.test(conduct) && utcDay(`${conduct}T00:00:00.000Z`) === conduct;
  if (!valid || conduct > today || conduct < clauseStart(clause as BanClause)) {
    return t.refused.conductDate;
  }
  const caseRef = text(body, "case_ref");
  if (!CASE_REF.test(caseRef)) return t.refused.caseRef;
  return {
    clause: clause as BanClause,
    level: level as 3 | 4,
    days: level === 3 ? days : null,
    conduct,
    caseRef,
  };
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

bans.post(`${PATHS.bans}/propose`, async (c) => {
  const body = (await c.req.parseBody()) as Body;
  const id = postedId(body);
  if (id === null) return refuse(c, t.refused.noAccount);
  if (id === c.var.githubId) return refuse(c, t.refused.own, 403);
  if (!ticked(body, "attest")) return refuse(c, t.refused.attest);
  const ts = new Date().toISOString();
  const p = proposal(body, utcDay(ts));
  if (typeof p === "string") return refuse(c, p);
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
          p.clause.startsWith("ai-policy.") ? "ai_policy" : "coc",
          p.clause,
          p.level,
          p.caseRef,
          p.conduct,
          ts,
          p.days === null ? null : plusDays(ts, p.days),
          acting.pid,
          plusDays(ts, KEPT.banAppealDays),
          keyed.pepperId,
        );
      const entry: AuditEntry = {
        actor: acting.actor,
        subject: pidOf(person),
        action: "ban.proposed",
        data: {
          case_ref: p.caseRef,
          basis: p.clause.startsWith("ai-policy.") ? "ai_policy" : "coc",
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
    [pidRead(db, c.var.githubId), bansRead(db, [mac]), personRead(db, id)],
    async ([adminPid, existing, person]) => {
      const ban = firstOf<BanRow>(existing);
      if (ban === undefined || ban.confirmed_at !== null) return { result: t.refused.gone };
      if (lapsesAt(ban.created_at) <= ts) return { result: t.refused.lapsed };
      if (pidOf(adminPid) === ban.created_by_pid) return { result: t.refused.proposer };
      const acting = await actingSubject(db, c.var.githubId, adminPid, ts);
      if (acting.pid === ban.created_by_pid) return { result: t.refused.proposer };
      // The suspension and the appeal window count from now, when it takes effect.
      const shift = Date.parse(ts) - Date.parse(ban.created_at);
      const ends =
        ban.expires_at === null ? null : new Date(Date.parse(ban.expires_at) + shift).toISOString();
      const appealUntil = plusDays(ts, KEPT.banAppealDays);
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
    [pidRead(db, c.var.githubId), bansRead(db, [mac])],
    async ([adminPid, existing]) => {
      const ban = firstOf<BanRow>(existing);
      if (ban === undefined || ban.confirmed_at === null) return { result: t.refused.gone };
      const acting = await actingSubject(db, c.var.githubId, adminPid, ts);
      const alertsNow = (o: string) =>
        o === "reduced" || o === "lifted"
          ? queueAlertsNow(db, [alert("ban_changed", { outcome: o })], ts)
          : [];
      if (step === "received") {
        if (!appealable(ban, ts)) return { result: t.refused.gone };
        return {
          result: null,
          change: {
            statements: [
              ...acting.statements,
              db
                .prepare(
                  "UPDATE bans SET appeal_received_at = ?, appeal_outcome = NULL WHERE id_mac = ?",
                )
                .bind(ts, mac),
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
      const involved = acting.pid === ban.created_by_pid || acting.pid === ban.confirmed_by_pid;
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
 * the old fingerprint under BAN_PEPPER_PREVIOUS; without it, an admin attests to the
 * account from the case file, and the log says it wasn't checked.
 */
bans.post(`${PATHS.bans}/rekey`, async (c) => {
  const body = (await c.req.parseBody()) as Body;
  const id = postedId(body);
  if (id === null) return refuse(c, t.refused.noAccount);
  const mac = text(body, "mac");
  const keyed = await currentMac(c.env, id);
  if (keyed === null) return refuse(c, t.refused.pepper);
  const previous = c.env.BAN_PEPPER_PREVIOUS;
  const verified =
    previous !== undefined && previous.length > 0 && (await macWith(previous, id)) === mac;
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
