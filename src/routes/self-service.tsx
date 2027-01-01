import { type Context, Hono } from "hono";
import type { Child } from "hono/jsx";
import { PATHS } from "../config";
import { copy, fillParts } from "../copy";
import { decideWithdraw, standing, standingReads } from "../lib/agreement";
import { pidActor, withAudit, withAuditOrPlain } from "../lib/audit";
import { banMacs } from "../lib/bans";
import {
  adminLastRead,
  decideOwnErase,
  exportEntry,
  exportFile,
  exportStatements,
  personalData,
  personalReads,
} from "../lib/personal-data";
import { KEPT } from "../lib/privacy";
import { seeOther } from "../lib/redirect";
import { clearSessionCookie, requireSession, type SignedIn, toSignIn } from "../lib/session";
import { MINUTE_MS } from "../lib/time";
import { viewerOf } from "../lib/viewer";
import { emailLink, page } from "../views/Layout";
import { Actions, ButtonLink, Notice, Sections, Submit, Tick } from "../views/Parts";
import { PersonalDataView } from "../views/PersonalDataView";

/** Deleting your data needs a sign-in this recent. */
export const ERASE_FRESH_MS = 10 * MINUTE_MS;

/** Tells the done page that an admin's code stayed linked; it reveals nothing. */
const KEPT_PARAM = "kept";
const KEPT_QUERY = `${KEPT_PARAM}=1`;

/** The box that confirms a deletion. */
export const CONFIRM_ERASE = "confirm-erase";

/** What a downloaded file is called. */
export const EXPORT_FILENAME = "join-pycal-org-data.json";

/** What a downloaded page of someone's data is called. */
export const PAGE_FILENAME = "join-pycal-org-data.html";

/** Just enough style for a downloaded page to read well on its own. */
const PAGE_STYLE =
  "body{font-family:system-ui,sans-serif;max-width:42rem;margin:2rem auto;padding:0 1rem;line-height:1.5}";

/**
 * Someone's data in plain words as a standalone page to download: its
 * links are absolute and its style is inline, so it reads the same once saved.
 */
export async function pageDownload(view: Child): Promise<Response> {
  const html = await (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <title>{copy.data.title}</title>
        <style>{PAGE_STYLE}</style>
      </head>
      <body>
        <h1>{copy.data.title}</h1>
        <p>{copy.data.intro}</p>
        {view}
      </body>
    </html>
  ).toString();
  return new Response(`<!DOCTYPE html>${html}`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Disposition": `attachment; filename="${PAGE_FILENAME}"`,
    },
  });
}

/** A person's data as a file to download, never kept by a cache. */
export function download(file: unknown): Response {
  return new Response(JSON.stringify(file, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${EXPORT_FILENAME}"`,
    },
  });
}

export const selfService = new Hono<SignedIn>();

for (const path of [PATHS.data, PATHS.withdraw, PATHS.exportData, PATHS.erase]) {
  selfService.use(path, requireSession);
}

/** The query the data page reads to say a download was held back. */
const WAIT = "wait";

// Your data in plain words: viewing it writes no log entry, but counts
// against a daily limit on reading the log.
selfService.get(PATHS.data, async (c) => {
  const db = c.env.DB;
  const ts = new Date().toISOString();
  const macs = await banMacs(c.env, c.var.githubId);
  const data = personalData(
    await db.batch(personalReads(db, { githubId: c.var.githubId }, ts, "view", macs)),
  );
  return c.html(
    page(
      copy.data.title,
      <>
        {c.req.query(WAIT) !== undefined && <Notice role="status">{copy.status.exportWait}</Notice>}
        <PersonalDataView
          data={data}
          githubId={c.var.githubId}
          origin={c.env.PUBLIC_ORIGIN}
          signedInAt={c.var.signedInAt}
        />
        <Sections
          sections={[
            {
              id: "delete",
              title: copy.data.deleteTitle,
              body: (
                <>
                  <p>{copy.data.deleteText}</p>
                  <ButtonLink href={PATHS.erase}>{copy.status.erase}</ButtonLink>
                </>
              ),
            },
          ]}
        />
      </>,
      {
        viewer: viewerOf(c),
        at: "status",
        lead: copy.data.intro,
        actions: (
          <form method="post" action={PATHS.exportData}>
            <Submit primary>{copy.status.exportData}</Submit>
          </form>
        ),
      },
    ),
  );
});

selfService.get(PATHS.withdraw, (c) => {
  const t = copy.withdraw;
  return c.html(
    page(t.title, null, {
      viewer: viewerOf(c),
      at: "status",
      lead: t.intro,
      actions: (
        <>
          <form method="post" action={PATHS.withdraw}>
            <Submit danger>{t.confirm}</Submit>
          </form>
          <ButtonLink href={PATHS.status}>{t.cancel}</ButtonLink>
        </>
      ),
    }),
  );
});

selfService.post(PATHS.withdraw, async (c) => {
  const db = c.env.DB;
  const ts = new Date().toISOString();
  await withAudit(db, ts, standingReads(db, c.var.githubId, ts), (results) =>
    decideWithdraw(db, c.var.githubId, standing(results), ts),
  );
  return seeOther(c, PATHS.status);
});

// A POST, so a link that's fetched ahead of time can't start a download.
selfService.post(PATHS.exportData, async (c) => {
  const db = c.env.DB;
  const ts = new Date().toISOString();
  const macs = await banMacs(c.env, c.var.githubId);
  const outcome = await withAudit(
    db,
    ts,
    personalReads(db, { githubId: c.var.githubId }, ts, "export", macs),
    (results) => {
      const data = personalData(results);
      const person = data.person;
      if (person !== null && data.heldBack) return { result: null };
      const file = exportFile(data, ts, c.env.PUBLIC_ORIGIN);
      if (person === null) return { result: file };
      return {
        result: file,
        change: {
          statements: exportStatements(db, person, "self", ts),
          entries: [exportEntry(person.pid, pidActor(person.pid), "self")],
        },
      };
    },
  );
  // Back to the data page, which says when they can download again.
  if (outcome === null) return seeOther(c, `${PATHS.data}?${WAIT}=1`);
  return download(outcome);
});

/** Whether the person signed in recently enough to delete their data. */
function freshEnough(c: Context<SignedIn>): boolean {
  return Date.now() - c.var.signedInAt.getTime() <= ERASE_FRESH_MS;
}

function erasePage(c: Context<SignedIn>, unconfirmed = false) {
  const t = copy.erase;
  const error = unconfirmed ? t.unconfirmed : undefined;
  return page(
    t.title,
    <>
      <h2>{t.beforeTitle}</h2>
      <p>{fillParts(t.final, { download: <a href={PATHS.data}>{t.downloadLink}</a> })}</p>
      <p>{fillParts(t.instead, { withdraw: <a href={PATHS.withdraw}>{t.withdrawLink}</a> })}</p>
      <h2>{t.goesTitle}</h2>
      <p>{t.goes}</p>
      <h2>{t.staysTitle}</h2>
      <p>{t.stays}</p>
      <p>{fillParts(t.backups, { days: KEPT.backupDays })}</p>
      <p>{t.banNote}</p>
      <form method="post" action={PATHS.erase} novalidate>
        <Tick id={CONFIRM_ERASE} label={t.confirmLabel} required error={error} />
        <Actions>
          <Submit danger>{t.confirm}</Submit>
          <ButtonLink href={PATHS.status}>{copy.withdraw.cancel}</ButtonLink>
        </Actions>
      </form>
    </>,
    {
      viewer: viewerOf(c),
      at: "status",
      problem: error === undefined ? undefined : { message: error, field: CONFIRM_ERASE },
    },
  );
}

selfService.get(PATHS.erase, (c) => {
  if (!freshEnough(c)) return toSignIn(c);
  return c.html(erasePage(c));
});

selfService.post(PATHS.erase, async (c) => {
  // A form can't be sent again after signing in, so a stale one comes back to the page.
  if (!freshEnough(c)) return toSignIn(c, PATHS.erase);
  const body = await c.req.parseBody();
  if (body[CONFIRM_ERASE] !== "yes") return c.html(erasePage(c, true), 400);
  const db = c.env.DB;
  const ts = new Date().toISOString();
  const who = { githubId: c.var.githubId };
  const kept = await withAuditOrPlain(
    db,
    ts,
    [...personalReads(db, who, ts, "none").slice(0, 1), adminLastRead(db, who)],
    async (results) => decideOwnErase(db, c.var.githubId, results, ts),
  );
  // The deletion removed every session of theirs, this one too.
  clearSessionCookie(c);
  return seeOther(c, kept ? `${PATHS.erased}?${KEPT_QUERY}` : PATHS.erased);
});

// Public and cookie-free: the person has just been signed out.
selfService.get(PATHS.erased, (c) => {
  const t = copy.erase;
  const kept = c.req.query(KEPT_PARAM) === "1";
  return c.html(
    page(t.doneTitle, null, {
      lead: (
        <>
          {t.done}
          {kept && <> {fillParts(t.doneKept, { years: KEPT.adminLinkYears, email: emailLink })}</>}
        </>
      ),
      actions: <ButtonLink href="/">{copy.errors.home}</ButtonLink>,
    }),
  );
});
