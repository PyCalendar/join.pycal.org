import { type Context, Hono } from "hono";
import {
  agreementPath,
  BACKUP_DAYS,
  BOTS,
  CLAUSE_STARTS,
  type Clause,
  COC_ENFORCEMENT,
  GITHUB_MIN_AGE,
  INDIA_ADULT_AGE,
  KINDS,
  type Kind,
  PATHS,
  PRIVACY_UPDATED,
  PYCAL_PRIVACY,
  REQUIRED_DOCS,
  repoUrl,
} from "../config";
import { copy, fillParts } from "../copy";
import { dueDocs, type Standing, standingNow } from "../lib/agreement";
import { docParam, versionPage } from "../lib/documents";
import { BACKOFF_HOURS, KEPT_DAYS } from "../lib/enforce";
import { type ListedProject, listedProjects, type Mode } from "../lib/gate";
import { LIFETIME_SECONDS, requireSession, type SignedIn } from "../lib/session";
import { SETTINGS, settingSql } from "../lib/settings";
import { DAY_MS, HOUR_MS, SECOND_MS, utcDate, utcDateTime } from "../lib/time";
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

for (const path of [PATHS.rules, PATHS.contact, PATHS.projects, PATHS.thanks, PATHS.privacy]) {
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
        <p>{fillParts(t.keep, { privacy: <a href={PATHS.privacy}>{copy.privacy.link}</a> })}</p>
      </>,
    ),
  );
});

pages.get(PATHS.contact, (c) => {
  return c.html(
    titledPage(copy.contact.title, <p>{fillParts(copy.contact.text, { email: emailLink })}</p>),
  );
});

/**
 * How long /privacy says things are kept, from the values the code keeps them by, so the
 * page can't drift from what happens.
 */
export const KEPT = {
  // A session lasts its lifetime, then waits for the hourly cron to purge it.
  signInHours: (LIFETIME_SECONDS * SECOND_MS) / HOUR_MS + 1,
  checkDays: KEPT_DAYS.items,
  // A close that keeps failing is retried over the backoff, then purged after KEPT_DAYS.ops.
  closingDays:
    KEPT_DAYS.ops + Math.ceil((BACKOFF_HOURS.reduce((a, b) => a + b, 0) * HOUR_MS) / DAY_MS),
} as const;

const external = (href: string, text: string) => (
  <a href={href} target="_blank" rel="noopener">
    {text}
  </a>
);

pages.get(PATHS.privacy, (c) => {
  const t = copy.privacy;
  return c.html(
    titledPage(
      t.title,
      <>
        <p>{fillParts(t.updated, { date: utcDate(PRIVACY_UPDATED) })}</p>
        <p>{fillParts(t.intro, { policy: <a href={PYCAL_PRIVACY}>{t.policy}</a> })}</p>
        <h2>{t.collectTitle}</h2>
        <p>{t.signIn}</p>
        <p>{t.agreement}</p>
        <p>{t.gate}</p>
        <h2>{t.whyTitle}</h2>
        <p>{t.why}</p>
        <ul>
          {Object.values(t.purposes).map((purpose) => (
            <li>{purpose}</li>
          ))}
        </ul>
        <h2>{t.decisionsTitle}</h2>
        <p>{fillParts(t.decisions, { email: emailLink })}</p>
        <h2>{t.cookiesTitle}</h2>
        <p>{t.cookies}</p>
        <h2>{t.shareTitle}</h2>
        <p>{t.share}</p>
        <ul>
          <li>
            {fillParts(t.cloudflare, {
              link: external("https://www.cloudflare.com/privacypolicy/", t.cloudflareLink),
            })}
          </li>
          <li>
            {fillParts(t.github, {
              link: external(
                "https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement",
                t.githubLink,
              ),
            })}
          </li>
        </ul>
        <h2>{t.keepTitle}</h2>
        <ul>
          <li>{t.kept.agreement}</li>
          <li>{fillParts(t.kept.signIn, { hours: KEPT.signInHours })}</li>
          <li>{fillParts(t.kept.checks, { days: KEPT.checkDays })}</li>
          <li>{fillParts(t.kept.closing, { days: KEPT.closingDays })}</li>
          <li>{t.kept.comments}</li>
          <li>{t.kept.record}</li>
        </ul>
        <p>{fillParts(t.backups, { days: BACKUP_DAYS })}</p>
        <h2>{t.childrenTitle}</h2>
        <p>
          {fillParts(t.children, {
            terms: external(
              "https://docs.github.com/en/site-policy/github-terms/github-terms-of-service",
              t.terms,
            ),
            age: GITHUB_MIN_AGE,
          })}
        </p>
        <p>{fillParts(t.india, { age: INDIA_ADULT_AGE })}</p>
        <h2>{t.noDataTitle}</h2>
        <p>{t.noData}</p>
        <p>{t.changes}</p>
      </>,
    ),
  );
});

/** The repos the public pages list, read in one round trip (plan 3.26, 4.3). */
async function readProjects(db: D1Database): Promise<ListedProject[]> {
  return (await listedProjects(db).all<ListedProject>()).results;
}

/**
 * A listed repo's links: the repo, then its contributing guide when pycal.org lists one,
 * opening in a new tab (plan 3.26, 3.1). /projects and /thanks share them.
 */
function projectLinks(p: ListedProject) {
  return [
    <a href={repoUrl(p.full_name)}>{p.full_name}</a>,
    ...(p.guide_url === null
      ? []
      : [
          <a href={p.guide_url} target="_blank" rel="noopener">
            {copy.projectsPage.guide}
          </a>,
        ]),
  ];
}

pages.get(PATHS.projects, async (c) => {
  const t = copy.projectsPage;
  const projects = await readProjects(c.env.DB);
  return c.html(
    titledPage(
      t.title,
      projects.map((p) => {
        const modes = JSON.parse(p.modes ?? "{}") as Partial<Record<Kind, Mode>>;
        return (
          <section>
            <h2>{withDots(projectLinks(p))}</h2>
            <p>{p.outside ? t.outside : t.ours}</p>
            <ul>
              {KINDS.map((kind) => (
                <li>
                  {copy.kinds[kind]}: {copy.modes[modes[kind] ?? "off"]}
                </li>
              ))}
            </ul>
          </section>
        );
      }),
    ),
  );
});

// Where agreeing leads: public and cookie-free, like /projects (plan 3.26, 3.4).
pages.get(PATHS.thanks, async (c) => {
  const t = copy.thanks;
  const projects = await readProjects(c.env.DB);
  return c.html(
    titledPage(
      t.title,
      <>
        <p>{t.text}</p>
        {projects.length > 0 && (
          <>
            <p>{t.guides}</p>
            <ul>
              {projects.map((p) => (
                <li>{withDots(projectLinks(p))}</li>
              ))}
            </ul>
          </>
        )}
        <p>
          <a href={PATHS.status}>{copy.status.title}</a>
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
