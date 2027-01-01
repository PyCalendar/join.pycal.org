import { type Context, Hono } from "hono";
import type { Child } from "hono/jsx";
import { CLAIMS_BEFORE, PATHS } from "../../config";
import { copy, fillParts, fillText } from "../../copy";
import type { Admin } from "../../lib/admin";
import { pidActor, withAudit } from "../../lib/audit";
import { banMacs } from "../../lib/bans";
import { accountId, accountNamed } from "../../lib/github-app";
import {
  type AdminLink,
  adminLastRead,
  type ExportForm,
  eraseEntry,
  eraseStatements,
  exportEntry,
  exportFile,
  keptLink,
  linksRead,
  personalData,
  personalReads,
  subjectOf,
  type Who,
} from "../../lib/personal-data";
import { KEPT } from "../../lib/privacy";
import { actingSubject, pidRead } from "../../lib/subjects";
import { addUtcYears, utcDate, utcDateTime } from "../../lib/time";
import { AdminBanners, adminPage, messagePage, type ProblemProps, page } from "../../views/Layout";
import { Actions, Field, Hidden, hintId, Submit, Tick } from "../../views/Parts";
import { PersonalDataView } from "../../views/PersonalDataView";
import { CONFIRM_ERASE, download, pageDownload } from "../self-service";

/** Data requests that come by email. */
export const people = new Hono<Admin>();

/** The field naming whose data: a GitHub account's ID number, or a pid. */
const WHO = "who";

/** The person `value` names: digits are a GitHub id, sixty-four hex characters a pid. */
function whoOf(value: unknown): Who | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  const githubId = accountId(v);
  if (githubId !== null) return { githubId };
  return /^[0-9a-f]{64}$/.test(v) ? { pid: v } : null;
}

function whoValue(who: Who): string {
  return "githubId" in who ? String(who.githubId) : who.pid;
}

function lookupForm(value = "") {
  const t = copy.people;
  return (
    <form method="get" action={PATHS.people}>
      <Field id={WHO} label={copy.admin.accountLabel} hint={t.lookupHint}>
        <input
          type="text"
          id={WHO}
          name={WHO}
          value={value}
          aria-describedby={hintId(WHO)}
          required
        />
      </Field>
      <Submit primary>{t.find}</Submit>
    </form>
  );
}

/** The id of the field an admin types their old code in. */
const CLAIM = `${WHO}-claim`;

/** Which old codes can be claimed back, as the page says it. */
const CLAIM_LIMITS = { years: KEPT.adminLinkYears, date: utcDate(CLAIMS_BEFORE) };

/** The form for claiming back a code an admin used before they deleted their data. */
function claimForm() {
  const t = copy.people;
  return (
    <form method="post" action={`${PATHS.people}/claim`}>
      <Field id={CLAIM} label={t.claimLabel} hint={t.claimHint}>
        <input type="text" id={CLAIM} name={WHO} aria-describedby={hintId(CLAIM)} required />
      </Field>
      <Submit>{t.claim}</Submit>
    </form>
  );
}

/** The line saying which old codes stay linked, and until when. */
function keptLine(links: AdminLink[]) {
  const last = links.at(-1);
  return last && <p>{fillParts(copy.people.kept, { date: utcDateTime(last.keep_until) })}</p>;
}

people.get(PATHS.people, async (c) => {
  const t = copy.people;
  const value = c.req.query(WHO);
  const answer = (body: Child, problem?: ProblemProps) =>
    c.html(
      page(
        t.title,
        <>
          <AdminBanners alerts={c.var.alertsTrouble} security={c.var.securityTrouble} />
          {body}
        </>,
        { ...adminPage("people"), lead: t.intro, problem },
      ),
      problem === undefined ? 200 : 400,
    );
  if (value === undefined)
    return answer(
      <>
        <h2>{t.stepsTitle}</h2>
        <ol>
          <li>{fillParts(t.steps.self, { page: <a href={PATHS.data}>{copy.data.title}</a> })}</li>
          <li>{t.steps.check}</li>
          <li>{t.steps.act}</li>
        </ol>
        <p>{t.final}</p>
        <h2>{t.lookupTitle}</h2>
        {lookupForm()}
        <details>
          <summary>{t.backupTitle}</summary>
          <p>{fillParts(t.backupIntro, { days: KEPT.backupDays })}</p>
          <ol>
            <li>
              {fillParts(t.backupSteps.before, {
                table: <code>audit_log</code>,
                column: <code>subject</code>,
                action: <code>subject.erased</code>,
              })}
            </li>
            <li>{t.backupSteps.after}</li>
          </ol>
        </details>
        <details>
          <summary>{t.claimTitle}</summary>
          <p>{fillParts(t.claimIntro, CLAIM_LIMITS)}</p>
          {claimForm()}
        </details>
      </>,
    );
  // An ID number or a log code as typed, otherwise a username GitHub knows the ID number of.
  const typed = whoOf(value);
  const account = typed === null ? await accountNamed(c.env, value.trim()) : null;
  const who = typed ?? (account && { githubId: account.id });
  if (who === null) return answer(lookupForm(value), { message: t.invalid, field: WHO });
  const db = c.env.DB;
  const [found, linked] = await db.batch([
    ...personalReads(db, who, new Date().toISOString(), "none").slice(0, 1),
    linksRead(db, who),
  ]);
  const person = subjectOf([found as D1Result]);
  const links = (linked?.results ?? []) as unknown as AdminLink[];
  const name =
    account !== null
      ? fillText(copy.admin.accountNamed, { login: account.login, id: account.id })
      : "githubId" in who
        ? fillText(copy.admin.accountById, { id: who.githubId })
        : t.accountCode;
  const state = person?.state as keyof typeof t.states | null | undefined;
  return answer(
    <>
      <h2>{name}</h2>
      {person !== null ? (
        <p>{fillParts(t.found, { state: state ? t.states[state] : t.noState })}</p>
      ) : (
        links.length === 0 && <p>{t.none}</p>
      )}
      {keptLine(links)}
      {(person !== null || links.length > 0) && (
        <>
          <h2>{t.downloadTitle}</h2>
          <p>{t.downloadIntro}</p>
          {downloadForms(who)}
        </>
      )}
      {person !== null && (
        <>
          <h2>{t.eraseTitle}</h2>
          <p>{fillParts(t.eraseIntro, { years: KEPT.adminLinkYears })}</p>
          <form method="post" action={`${PATHS.people}/erase`}>
            <Hidden fields={{ [WHO]: whoValue(who) }} />
            <Tick id={CONFIRM_ERASE} label={t.confirmLabel} required />
            <Submit danger>{t.erase}</Submit>
          </form>
        </>
      )}
      <h2>{t.again}</h2>
      {lookupForm(value)}
    </>,
  );
});

/** The two downloads of someone's data. */
function downloadForms(who: Who) {
  const t = copy.people;
  return (
    <Actions>
      <form method="post" action={`${PATHS.people}/page`}>
        <Hidden fields={{ [WHO]: whoValue(who) }} />
        <Submit>{t.page}</Submit>
      </form>
      <form method="post" action={`${PATHS.people}/export`}>
        <Hidden fields={{ [WHO]: whoValue(who) }} />
        <Submit>{t.exportData}</Submit>
      </form>
    </Actions>
  );
}

/** The person a posted form names, or the page saying it names nobody valid. */
async function postedWho(c: Context<Admin>) {
  const body = await c.req.parseBody();
  return { body, who: whoOf(body[WHO]) };
}

/** The people page saying only `message`. */
function said(message: Child) {
  return messagePage(copy.people.title, message, adminPage("people"));
}

function nobody(c: Context<Admin>, status: 400 | 404) {
  const t = copy.people;
  return c.html(said(status === 400 ? t.invalid : t.none), status);
}

/**
 * Someone's data for an admin to send with an email reply:
 * the file programs read, or the same data in plain words as a page to read. Either way
 * it's downloaded and audited, so every admin look at someone's data is on record.
 */
function adminDownload(form: ExportForm) {
  return async (c: Context<Admin>) => {
    const { who } = await postedWho(c);
    if (who === null) return nobody(c, 400);
    const db = c.env.DB;
    const ts = new Date().toISOString();
    const adminId = c.var.githubId;
    const origin = c.env.PUBLIC_ORIGIN;
    const data = await withAudit(
      db,
      ts,
      [
        pidRead(db, adminId),
        // A pid lookup can't make fingerprints: those need the GitHub id.
        ...personalReads(
          db,
          who,
          ts,
          "none",
          "githubId" in who ? await banMacs(c.env, who.githubId) : [],
        ),
      ],
      async ([adminPid, ...results]) => {
        const found = personalData(results);
        // Someone whose data is deleted can still have old admin codes kept.
        const subject = found.person?.pid ?? found.links.at(-1)?.pid;
        if (subject === undefined) return { result: null };
        const acting = await actingSubject(db, adminId, adminPid, ts);
        return {
          result: found,
          change: {
            statements: acting.statements,
            entries: [exportEntry(subject, acting.actor, "admin", form)],
          },
        };
      },
    );
    if (data === null) return nobody(c, 404);
    if (form === "json") return download(exportFile(data, ts, origin));
    return pageDownload(
      <PersonalDataView
        data={data}
        githubId={data.person?.github_id ?? 0}
        origin={origin}
        signedInAt={null}
      />,
    );
  };
}

people.post(`${PATHS.people}/export`, adminDownload("json"));
people.post(`${PATHS.people}/page`, adminDownload("page"));

people.post(`${PATHS.people}/erase`, async (c) => {
  const { body, who } = await postedWho(c);
  if (who === null) return nobody(c, 400);
  const t = copy.people;
  if (body[CONFIRM_ERASE] !== "yes") return c.html(said(copy.erase.unconfirmed), 400);
  const db = c.env.DB;
  const ts = new Date().toISOString();
  const adminId = c.var.githubId;
  const done = await withAudit(
    db,
    ts,
    [
      pidRead(db, adminId),
      ...personalReads(db, who, ts, "none").slice(0, 1),
      adminLastRead(db, who),
    ],
    async ([adminPid, found, last]) => {
      const person = subjectOf([found as D1Result]);
      if (person === null) return { result: null };
      const link = keptLink(last, ts);
      const acting = await actingSubject(db, adminId, adminPid, ts);
      return {
        result: { link },
        change: {
          statements: [...acting.statements, ...eraseStatements(db, person, null, link)],
          entries: [eraseEntry(person, acting.actor, "admin", link !== null)],
        },
      };
    },
  );
  if (done === null) return nobody(c, 404);
  if (done.link === null) return c.html(said(fillParts(t.erased, { days: KEPT.backupDays })));
  return c.html(said(fillParts(t.erasedKept, { date: utcDateTime(done.link.keepUntil) })));
});

/**
 * "This code was mine": an admin links back a code they used before they
 * deleted their data, from before every deletion kept such links. The claim is in the log.
 */
people.post(`${PATHS.people}/claim`, async (c) => {
  const { who } = await postedWho(c);
  const t = copy.people;
  const problem = { message: fillText(t.claimRefused, CLAIM_LIMITS), field: CLAIM };
  const refused = () =>
    c.html(page(t.title, claimForm(), { ...adminPage("people"), problem }), 400);
  if (who === null || !("pid" in who)) return refused();
  const db = c.env.DB;
  const ts = new Date().toISOString();
  const adminId = c.var.githubId;
  const pid = who.pid;
  const actor = pidActor(pid);
  const until = await withAudit(
    db,
    ts,
    [
      pidRead(db, adminId),
      db
        .prepare(
          `SELECT EXISTS (SELECT 1 FROM subjects WHERE pid = ?1) AS taken,
             EXISTS (SELECT 1 FROM admin_links WHERE pid = ?1) AS linked,
             (SELECT MAX(ts) FROM audit_log WHERE actor = ?2
                AND (subject IS NULL OR subject <> ?1)) AS last,
             (SELECT MIN(ts) FROM audit_log WHERE action = 'subject.erased' AND subject = ?1)
               AS erased_at`,
        )
        .bind(pid, actor),
    ],
    async ([adminPid, state]) => {
      const row = state?.results?.[0] as
        | { taken: number; linked: number; last: string | null; erased_at: string | null }
        | undefined;
      if (!row || row.taken || row.linked || row.last === null || row.erased_at === null) {
        return { result: null };
      }
      const keepUntil = addUtcYears(row.last, KEPT.adminLinkYears);
      if (row.erased_at >= CLAIMS_BEFORE || keepUntil <= ts) return { result: null };
      const acting = await actingSubject(db, adminId, adminPid, ts);
      return {
        result: keepUntil,
        change: {
          statements: [
            ...acting.statements,
            db
              .prepare(
                `INSERT INTO admin_links (pid, github_id, last_admin_at, keep_until, created_at)
                 VALUES (?, ?, ?, ?, ?)`,
              )
              .bind(pid, adminId, row.last, keepUntil, ts),
          ],
          entries: [{ actor: acting.actor, subject: pid, action: "admin.code_claimed", data: {} }],
        },
      };
    },
  );
  if (until === null) return refused();
  return c.html(said(fillParts(t.claimed, { date: utcDateTime(until) })));
});
