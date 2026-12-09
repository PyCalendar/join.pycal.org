import { type Context, Hono } from "hono";
import {
  agreementPath,
  BOTS,
  CLAUSE_STARTS,
  type Clause,
  COC_ENFORCEMENT,
  GITHUB_WEB,
  isDocId,
  KINDS,
  PATHS,
  PROJECTS,
  REQUIRED_DOCS,
} from "../config";
import { copy } from "../copy";
import { dueDocs, readStanding, type Standing } from "../lib/agreement";
import { versionPage } from "../lib/documents";
import { publicModes } from "../lib/gate";
import { requireSession, type SignedIn } from "../lib/session";
import { utcDate, utcDateTime } from "../lib/time";
import { agreeLink, emailLink, fill, page, versionLine, withDots } from "../views/Layout";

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
const PUBLIC_CACHE = "public, max-age=300";

pages.get(PATHS.rules, async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT key, value FROM settings WHERE key IN ('resign_days', 'grace_days')",
  ).all<{ key: string; value: string }>();
  const days = Object.fromEntries(results.map((r) => [r.key, r.value]));
  const t = copy.rules;
  c.header("Cache-Control", PUBLIC_CACHE);
  return c.html(
    page(
      t.title,
      <>
        <h1>{t.title}</h1>
        <h2>{t.whoTitle}</h2>
        <p>{t.who}</p>
        <ul>
          {REQUIRED_DOCS.map((doc) => (
            <li>
              <a href={agreementPath(doc)}>{copy.docNames[doc]}</a>
            </li>
          ))}
        </ul>
        <h2>{t.changeTitle}</h2>
        <p>{fill(t.change, { resign: days.resign_days, grace: days.grace_days })}</p>
        <h2>{t.reposTitle}</h2>
        <p>{fill(t.repos, { projects: <a href={PATHS.projects}>{t.reposLink}</a> })}</p>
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
            {fill(t.botsRepo, { repo })} {bots.map((b) => b.login).join(", ")}
          </p>
        ))}
        <p>{t.otherBots}</p>
        <h2>{t.brokenTitle}</h2>
        <p>
          {fill(t.broken, {
            email: emailLink,
            coc: <a href={COC_ENFORCEMENT}>{copy.docNames.coc}</a>,
          })}
        </p>
        <p>{t.starts}</p>
        <ul>
          {(Object.keys(CLAUSE_STARTS) as Clause[]).map((clause) => (
            <li>
              {fill(t.clause, {
                rule: t.clauses[clause],
                date: utcDate(CLAUSE_STARTS[clause]),
              })}
            </li>
          ))}
        </ul>
        <p>{fill(t.appeal, { email: emailLink })}</p>
        <h2>{t.keepTitle}</h2>
        <p>{fill(t.keep, { email: emailLink })}</p>
        <p>{t.alerts}</p>
      </>,
    ),
  );
});

pages.get(PATHS.contact, (c) => {
  c.header("Cache-Control", PUBLIC_CACHE);
  return c.html(
    page(
      copy.contact.title,
      <>
        <h1>{copy.contact.title}</h1>
        <p>{fill(copy.contact.text, { email: emailLink })}</p>
      </>,
    ),
  );
});

pages.get(PATHS.projects, async (c) => {
  const mode = await publicModes(c.env.DB);
  const t = copy.projectsPage;
  c.header("Cache-Control", PUBLIC_CACHE);
  return c.html(
    page(
      t.title,
      <>
        <h1>{t.title}</h1>
        {PROJECTS.map((p) => (
          <section>
            <h2>{p.name}</h2>
            <p>{withDots([p.external ? t.outside : t.ours, <a href={p.guide}>{t.guide}</a>])}</p>
            {p.repos.map((repo) => (
              <>
                <h3>
                  <a href={`${GITHUB_WEB}/${repo}`}>{repo}</a>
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
          {fill(t.footnote, {
            terms: (
              <a href={agreementPath("contributor-terms")}>{copy.docNames["contributor-terms"]}</a>
            ),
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
            {fill(text, { date: utcDateTime(date) })} {agreeLink}
          </p>
          <ul>
            {(versions ?? [])
              .filter((v) => due.has(v.doc_id))
              .map((v) => (
                <li>
                  <a href={agreementPath(v.doc_id, v.version)}>
                    {fill(copy.status.newVersion, {
                      doc: copy.docNames[v.doc_id],
                      version: v.version,
                    })}
                  </a>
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
  const s = await readStanding(c.env.DB, c.var.githubId, new Date().toISOString());
  return c.html(
    page(
      copy.status.title,
      <>
        <h1>{copy.status.title}</h1>
        {standingCard(s)}
        {s.signed.length > 0 && (
          <>
            <h2>{copy.status.signedTitle}</h2>
            <ul>
              {s.signed.map((v) => (
                <li>
                  <a href={agreementPath(v.doc_id, v.version)}>
                    {fill(copy.status.signed, {
                      doc: copy.docNames[v.doc_id],
                      version: v.version,
                      date: utcDateTime(v.signed_at),
                    })}
                  </a>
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
  const doc = c.req.param("doc") ?? "";
  const version = c.req.param("version");
  if (!isDocId(doc)) return c.notFound();
  const v = await versionPage(c.env.DB, doc, version === undefined ? undefined : Number(version));
  if (v === null) return c.notFound();
  return c.html(
    page(
      copy.docNames[doc],
      <>
        <h1>{copy.docNames[doc]}</h1>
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
