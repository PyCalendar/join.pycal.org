import { type Context, Hono } from "hono";
import {
  agreementPath,
  BOTS,
  CLAUSE_STARTS,
  type Clause,
  COC_ENFORCEMENT,
  KINDS,
  PATHS,
  PROJECTS,
  REQUIRED_DOCS,
  repoUrl,
} from "../config";
import { copy, fillParts } from "../copy";
import { dueDocs, type Standing, standingNow } from "../lib/agreement";
import { docParam, versionPage } from "../lib/documents";
import { publicModes } from "../lib/gate";
import { requireSession, type SignedIn } from "../lib/session";
import { SETTINGS, settingSql } from "../lib/settings";
import { utcDate, utcDateTime } from "../lib/time";
import {
  agreeLink,
  docLink,
  emailLink,
  page,
  titledPage,
  versionLine,
  withDots,
} from "../views/Layout";

export const pages = new Hono<SignedIn>();

// Public and cookie-free.
pages.get("/", (c) =>
  c.html(
    page(
      copy.home.title,
      <>
        <h1>{copy.home.headline}</h1>
        <p>
          <a href={PATHS.join}>{copy.home.start}</a>
        </p>
      </>,
    ),
  ),
);

/**
 * The public pages about the rules (plan 3.21). They read no cookie and set none, so
 * browsers may keep them a few minutes; a changed mode or setting shows soon after.
 */
export const PUBLIC_CACHE = "public, max-age=300";

for (const path of [PATHS.rules, PATHS.contact, PATHS.projects]) {
  pages.use(path, async (c, next) => {
    await next();
    // Only a page that rendered: an error or a 404 must not be kept.
    if (c.res.status === 200) c.header("Cache-Control", PUBLIC_CACHE);
  });
}

pages.get(PATHS.rules, async (c) => {
  const days = await c.env.DB.prepare(
    `SELECT ${settingSql(SETTINGS.resignDays)} AS resign, ${settingSql(SETTINGS.graceDays)} AS grace`,
  ).first<{ resign: string; grace: string }>();
  const t = copy.rules;
  return c.html(
    titledPage(
      t.title,
      <>
        <h2>{t.whoTitle}</h2>
        <p>{t.who}</p>
        <ul>
          {REQUIRED_DOCS.map((doc) => (
            <li>{docLink(doc)}</li>
          ))}
        </ul>
        <h2>{t.changeTitle}</h2>
        <p>{fillParts(t.change, { resign: days?.resign, grace: days?.grace })}</p>
        <h2>{t.reposTitle}</h2>
        <p>{fillParts(t.repos, { projects: <a href={PATHS.projects}>{t.reposLink}</a> })}</p>
        <h2>{t.closingTitle}</h2>
        <p>{t.closing}</p>
        <p>{t.comments}</p>
        <h2>{t.botsTitle}</h2>
        <p>{t.bots}</p>
        <ul>
          {BOTS.default.map((b) => (
            <li>{b.login}</li>
          ))}
        </ul>
        {Object.entries(BOTS.perRepo).map(([repo, bots]) => (
          <p>
            {fillParts(t.botsRepo, { repo })} {bots.map((b) => b.login).join(", ")}
          </p>
        ))}
        <p>{t.otherBots}</p>
        <h2>{t.brokenTitle}</h2>
        <p>
          {fillParts(t.broken, {
            email: emailLink,
            coc: <a href={COC_ENFORCEMENT}>{copy.docNames.coc}</a>,
          })}
        </p>
        <p>{t.starts}</p>
        <ul>
          {(Object.keys(CLAUSE_STARTS) as Clause[]).map((clause) => (
            <li>
              {fillParts(t.clause, {
                rule: t.clauses[clause],
                date: utcDate(CLAUSE_STARTS[clause]),
              })}
            </li>
          ))}
        </ul>
        <p>{fillParts(t.appeal, { email: emailLink })}</p>
        <h2>{t.keepTitle}</h2>
        <p>{fillParts(t.keep, { email: emailLink })}</p>
        <p>{t.alerts}</p>
      </>,
    ),
  );
});

pages.get(PATHS.contact, (c) => {
  return c.html(
    titledPage(copy.contact.title, <p>{fillParts(copy.contact.text, { email: emailLink })}</p>),
  );
});

pages.get(PATHS.projects, async (c) => {
  const mode = await publicModes(c.env.DB);
  const t = copy.projectsPage;
  return c.html(
    titledPage(
      t.title,
      <>
        {PROJECTS.map((p) => (
          <section>
            <h2>{p.name}</h2>
            <p>{withDots([p.external ? t.outside : t.ours, <a href={p.guide}>{t.guide}</a>])}</p>
            {p.repos.map((repo) => (
              <>
                <h3>
                  <a href={repoUrl(repo)}>{repo}</a>
                </h3>
                <ul>
                  {KINDS.map((kind) => (
                    <li>
                      {copy.kinds[kind]}: {copy.modes[mode(repo, kind)]}
                    </li>
                  ))}
                </ul>
              </>
            ))}
          </section>
        ))}
        <p>
          {fillParts(t.footnote, {
            terms: docLink("contributor-terms"),
          })}
        </p>
      </>,
    ),
  );
});

/** The card for where a person stands (plan 3.20, 3.5). */
function standingCard({ timing, versions }: Standing) {
  switch (timing?.derived) {
    case "active":
      return <p>{copy.status.agreed}</p>;
    case "resign_required":
    case "grace": {
      const [text, date] =
        timing.derived === "grace"
          ? [copy.status.grace, timing.lapse_at]
          : [copy.status.resign, timing.deadline];
      // The current versions, which /join signs, of the documents to agree to again.
      const due = new Set(dueDocs(timing).map((d) => d.doc));
      return (
        <>
          <p>
            {fillParts(text, { date: utcDateTime(date) })} {agreeLink}
          </p>
          <ul>
            {(versions ?? [])
              .filter((v) => due.has(v.doc_id))
              .map((v) => (
                <li>
                  {docLink(
                    v.doc_id,
                    v.version,
                    fillParts(copy.status.newVersion, {
                      doc: copy.docNames[v.doc_id],
                      version: v.version,
                    }),
                  )}
                </li>
              ))}
          </ul>
        </>
      );
    }
    case undefined:
      return (
        <p>
          {copy.status.notAgreed} {agreeLink}
        </p>
      );
    default:
      return (
        <p>
          {copy.status.lapsed} {agreeLink}
        </p>
      );
  }
}

pages.get(PATHS.status, requireSession, async (c) => {
  const s = await standingNow(c);
  return c.html(
    titledPage(
      copy.status.title,
      <>
        {standingCard(s)}
        {s.signed.length > 0 && (
          <>
            <h2>{copy.status.signedTitle}</h2>
            <ul>
              {s.signed.map((v) => (
                <li>
                  {docLink(
                    v.doc_id,
                    v.version,
                    fillParts(copy.status.signed, {
                      doc: copy.docNames[v.doc_id],
                      version: v.version,
                      date: utcDateTime(v.signed_at),
                    }),
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
        <form method="post" action={PATHS.logout}>
          <button type="submit">{copy.status.signOut}</button>
        </form>
      </>,
    ),
  );
});

// The stored snapshot people signed. Signatures link here for years, so these paths never change.
async function agreement(c: Context<SignedIn>) {
  const doc = docParam(c);
  const version = c.req.param("version");
  if (doc === null) return c.notFound();
  const v = await versionPage(c.env.DB, doc, version === undefined ? undefined : Number(version));
  if (v === null) return c.notFound();
  return c.html(
    titledPage(
      copy.docNames[doc],
      <>
        <p>{versionLine(v)}</p>
        <div dangerouslySetInnerHTML={{ __html: v.html }} />
      </>,
    ),
  );
}

pages.on(
  "GET",
  [agreementPath(":doc"), agreementPath(":doc", ":version{[1-9][0-9]{0,8}}")],
  agreement,
);
