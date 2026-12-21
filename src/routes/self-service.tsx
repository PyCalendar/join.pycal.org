import { type Context, Hono } from "hono";
import { PATHS } from "../config";
import { copy, fillParts } from "../copy";
import { decideWithdraw, standing, standingReads } from "../lib/agreement";
import { pidActor, withAudit, withAuditOrPlain } from "../lib/audit";
import {
  decideOwnErase,
  exportEntry,
  exportedRecently,
  exportFile,
  exportStatements,
  personalReads,
  subjectOf,
} from "../lib/personal-data";
import { KEPT } from "../lib/privacy";
import { clearSessionCookie, requireSession, type SignedIn, toSignIn } from "../lib/session";
import { MINUTE_MS } from "../lib/time";
import { messagePage, Problem, titledPage } from "../views/Layout";

/** Deleting your data needs a sign-in this recent (plan 3.28, decision 4). */
export const ERASE_FRESH_MS = 10 * MINUTE_MS;

/** The box that confirms a deletion. */
export const CONFIRM_ERASE = "confirm-erase";

/** What a downloaded file is called. */
export const EXPORT_FILENAME = "join-pycal-org-data.json";

/** A person's data as a file to download, never kept by a cache. */
export function download(file: unknown): Response {
  return new Response(JSON.stringify(file, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${EXPORT_FILENAME}"`,
      "Cache-Control": "no-store",
    },
  });
}

export const selfService = new Hono<SignedIn>();

for (const path of [PATHS.withdraw, PATHS.exportData, PATHS.erase]) {
  selfService.use(path, requireSession);
}

/** A page with one form: its text, then a button posting back to `action`. */
function confirmPage(title: string, intro: string, action: string, button: string) {
  return titledPage(
    title,
    <>
      <p>{intro}</p>
      <form method="post" action={action}>
        <button type="submit">{button}</button>
      </form>
    </>,
  );
}

selfService.get(PATHS.withdraw, (c) => {
  const t = copy.withdraw;
  return c.html(confirmPage(t.title, t.intro, PATHS.withdraw, t.confirm));
});

selfService.post(PATHS.withdraw, async (c) => {
  const db = c.env.DB;
  const ts = new Date().toISOString();
  await withAudit(db, ts, standingReads(db, c.var.githubId, ts), (results) =>
    decideWithdraw(db, c.var.githubId, standing(results), ts),
  );
  return c.redirect(PATHS.status, 303);
});

// A POST, so a link that's fetched ahead of time can't start a download.
selfService.post(PATHS.exportData, async (c) => {
  const db = c.env.DB;
  const ts = new Date().toISOString();
  const outcome = await withAudit(
    db,
    ts,
    personalReads(db, { githubId: c.var.githubId }, ts, true),
    (results) => {
      const person = subjectOf(results);
      if (person !== null && exportedRecently(results)) return { result: null };
      const file = exportFile(results, ts, c.env.PUBLIC_ORIGIN);
      if (person === null) return { result: file };
      return {
        result: file,
        change: {
          statements: exportStatements(db, person, "self", ts),
          entries: [exportEntry(person, pidActor(person.pid), "self")],
        },
      };
    },
  );
  if (outcome === null) {
    return c.html(messagePage(copy.status.dataTitle, copy.status.exportWait), 429);
  }
  return download(outcome);
});

/** Whether the person signed in recently enough to delete their data. */
function freshEnough(c: Context<SignedIn>): boolean {
  return Date.now() - c.var.signedInAt.getTime() <= ERASE_FRESH_MS;
}

function erasePage(unconfirmed = false) {
  const t = copy.erase;
  return titledPage(
    t.title,
    <>
      {unconfirmed && <Problem message={t.unconfirmed} field={CONFIRM_ERASE} />}
      <p>{fillParts(t.intro, { days: KEPT.backupDays })}</p>
      <form method="post" action={PATHS.erase}>
        <p>
          <input type="checkbox" id={CONFIRM_ERASE} name={CONFIRM_ERASE} value="yes" required />{" "}
          <label for={CONFIRM_ERASE}>{t.confirmLabel}</label>
        </p>
        <button type="submit">{t.confirm}</button>
      </form>
    </>,
  );
}

selfService.get(PATHS.erase, (c) => {
  if (!freshEnough(c)) return toSignIn(c);
  return c.html(erasePage());
});

selfService.post(PATHS.erase, async (c) => {
  // A form can't be sent again after signing in, so a stale one comes back to the page.
  if (!freshEnough(c)) return toSignIn(c, PATHS.erase);
  const body = await c.req.parseBody();
  if (body[CONFIRM_ERASE] !== "yes") return c.html(erasePage(true), 400);
  const db = c.env.DB;
  const ts = new Date().toISOString();
  await withAuditOrPlain(
    db,
    ts,
    personalReads(db, { githubId: c.var.githubId }, ts, false).slice(0, 1),
    async (results) => decideOwnErase(db, c.var.githubId, results),
  );
  // The deletion removed every session of theirs, this one too.
  clearSessionCookie(c);
  return c.redirect(PATHS.erased, 303);
});

// Public and cookie-free: the person has just been signed out.
selfService.get(PATHS.erased, (c) => c.html(messagePage(copy.erase.doneTitle, copy.erase.done)));
