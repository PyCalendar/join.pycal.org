import { type Context, Hono } from "hono";
import { PATHS } from "../../config";
import { copy, fillParts } from "../../copy";
import type { Admin } from "../../lib/admin";
import { withAudit } from "../../lib/audit";
import {
  type ExportForm,
  eraseEntry,
  eraseStatements,
  exportEntry,
  exportFile,
  personalData,
  personalReads,
  subjectOf,
  type Who,
} from "../../lib/personal-data";
import { actingSubject, pidRead } from "../../lib/subjects";
import { AdminBanners, messagePage, Problem, titledPage } from "../../views/Layout";
import { PersonalDataView } from "../../views/PersonalDataView";
import { CONFIRM_ERASE, download, pageDownload } from "../self-service";

/** Data requests that come by email (plan 3.28, 2.4.7). */
export const people = new Hono<Admin>();

/** The field naming whose data: a GitHub account's ID number, or a pid. */
const WHO = "who";

/** The person `value` names: digits are a GitHub id, sixty-four hex characters a pid. */
function whoOf(value: unknown): Who | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (/^[1-9][0-9]{0,15}$/.test(v) && Number.isSafeInteger(Number(v))) {
    return { githubId: Number(v) };
  }
  return /^[0-9a-f]{64}$/.test(v) ? { pid: v } : null;
}

function whoValue(who: Who): string {
  return "githubId" in who ? String(who.githubId) : who.pid;
}

function lookupForm(value = "", invalid = false) {
  const t = copy.people;
  return (
    <>
      {invalid && <Problem message={t.invalid} field={WHO} />}
      <form method="get" action={PATHS.people}>
        <label for={WHO}>{t.lookup}</label>{" "}
        <input type="text" id={WHO} name={WHO} value={value} required />{" "}
        <button type="submit">{t.find}</button>
      </form>
    </>
  );
}

people.get(PATHS.people, async (c) => {
  const t = copy.people;
  const value = c.req.query(WHO);
  const page = (body: unknown, status: 200 | 400 = 200) =>
    c.html(
      titledPage(
        t.title,
        <>
          <AdminBanners alerts={c.var.alertsTrouble} security={c.var.securityTrouble} />
          <p>{t.intro}</p>
          {body}
        </>,
      ),
      status,
    );
  if (value === undefined) return page(lookupForm());
  const who = whoOf(value);
  if (who === null) return page(lookupForm(value, true), 400);
  const [found] = await c.env.DB.batch(
    personalReads(c.env.DB, who, new Date().toISOString(), "none").slice(0, 1),
  );
  const person = subjectOf([found as D1Result]);
  if (person === null)
    return page(
      <>
        {lookupForm(value)}
        <p>{t.none}</p>
      </>,
    );
  return page(
    <>
      {lookupForm(value)}
      <p>{fillParts(t.found, { state: person.state ?? t.noState })}</p>
      <form method="post" action={`${PATHS.people}/export`}>
        <input type="hidden" name={WHO} value={whoValue(who)} />
        <button type="submit">{t.exportData}</button>
      </form>
      <form method="post" action={`${PATHS.people}/page`}>
        <input type="hidden" name={WHO} value={whoValue(who)} />
        <button type="submit">{t.page}</button>
      </form>
      <form method="post" action={`${PATHS.people}/erase`}>
        <input type="hidden" name={WHO} value={whoValue(who)} />
        <p>
          <input type="checkbox" id={CONFIRM_ERASE} name={CONFIRM_ERASE} value="yes" required />{" "}
          <label for={CONFIRM_ERASE}>{t.confirmLabel}</label>
        </p>
        <button type="submit">{t.erase}</button>
      </form>
    </>,
  );
});

/** The person a posted form names, or the page saying it names nobody valid. */
async function postedWho(c: Context<Admin>) {
  const body = await c.req.parseBody();
  return { body, who: whoOf(body[WHO]) };
}

function nobody(c: Context<Admin>, status: 400 | 404) {
  const t = copy.people;
  return c.html(messagePage(t.title, status === 400 ? t.invalid : t.none), status);
}

/**
 * Someone's data for an admin to send with an email reply (plan 3.28, 2.4.7; 3.29, 2.6):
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
      [pidRead(db, adminId), ...personalReads(db, who, ts, "none")],
      async ([adminPid, ...results]) => {
        const found = personalData(results);
        if (found.person === null) return { result: null };
        const acting = await actingSubject(db, adminId, adminPid, ts);
        return {
          result: found,
          change: {
            statements: acting.statements,
            entries: [exportEntry(found.person, acting.actor, "admin", form)],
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
        forms={false}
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
  if (body[CONFIRM_ERASE] !== "yes")
    return c.html(messagePage(t.title, copy.erase.unconfirmed), 400);
  const db = c.env.DB;
  const ts = new Date().toISOString();
  const adminId = c.var.githubId;
  const done = await withAudit(
    db,
    ts,
    [pidRead(db, adminId), ...personalReads(db, who, ts, "none").slice(0, 1)],
    async ([adminPid, found]) => {
      const person = subjectOf([found as D1Result]);
      if (person === null) return { result: false };
      const acting = await actingSubject(db, adminId, adminPid, ts);
      return {
        result: true,
        change: {
          statements: [...acting.statements, ...eraseStatements(db, person, null)],
          entries: [eraseEntry(person, acting.actor, "admin")],
        },
      };
    },
  );
  if (!done) return nobody(c, 404);
  return c.html(messagePage(t.title, t.erased));
});
