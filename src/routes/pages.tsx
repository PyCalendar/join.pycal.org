import { type Context, Hono } from "hono";
import {
  agreementPath,
  BOTS,
  CLAUSE_STARTS,
  type Clause,
  COC_APPEALS,
  COC_ENFORCEMENT,
  itemUrl,
  KINDS,
  type Kind,
  PATHS,
  PRIVACY_POLICY,
  REQUIRED_DOCS,
  repoUrl,
} from "../config";
import { copy, fillParts, fillText } from "../copy";
import { dueDocs, hasAgreed, type Standing, standing, standingReads } from "../lib/agreement";
import { banMacs, banState } from "../lib/bans";
import { firstOf } from "../lib/d1";
import { docParam, signedDocParam, versionPage } from "../lib/documents";
import { SKIPPED } from "../lib/enforce";
import { type ListedProject, listedProjects, type Mode } from "../lib/gate";
import { isRetired } from "../lib/plain-data";
import { KEPT } from "../lib/privacy";
import { latestReopenRead, type ReopenStatus } from "../lib/reopen";
import { requireSession, type SignedIn } from "../lib/session";
import { SETTINGS, settingSql } from "../lib/settings";
import { utcDate, utcDateTime } from "../lib/time";
import { BanCard, relevantBan } from "../views/BanCard";
import {
  agreeLink,
  docLink,
  emailLink,
  page,
  titledPage,
  versionLine,
  withDots,
} from "../views/Layout";
import { ReopenLine } from "../views/ReopenLine";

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

for (const path of [
  PATHS.rules,
  PATHS.contact,
  PATHS.projects,
  PATHS.thanks,
  `${PATHS.thanks}${PATHS.from}/*`,
]) {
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
        <p>
          {fillParts(t.appeal, {
            days: KEPT.banAppealDays,
            email: emailLink,
            appeals: <a href={COC_APPEALS}>{t.appealsLink}</a>,
          })}
        </p>
        <p>{t.bans}</p>
        <h2>{t.keepTitle}</h2>
        <p>{fillParts(t.keep, { privacy: <a href={PATHS.privacy}>{t.privacyLink}</a> })}</p>
      </>,
    ),
  );
});

pages.get(PATHS.contact, (c) => {
  return c.html(
    titledPage(copy.contact.title, <p>{fillParts(copy.contact.text, { email: emailLink })}</p>),
  );
});

// The privacy policy lives on pycal.org, so there's one copy to keep right.
pages.get(PATHS.privacy, (c) => c.redirect(PRIVACY_POLICY));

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
            {p.reopen_on_join === 1 && <p>{t.reopens}</p>}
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

/** The thanks page, with a line about the reopen when `from` is a listed repo that reopens. */
async function thanksPage(
  db: D1Database,
  from: { repo: number; kind: Kind; number: number } | null,
) {
  const t = copy.thanks;
  const projects = await readProjects(db);
  const repo = from === null ? undefined : projects.find((p) => p.repo_id === from.repo);
  return titledPage(
    t.title,
    <>
      <p>{t.text}</p>
      {from !== null && repo !== undefined && repo.reopen_on_join === 1 && (
        <p>
          {fillParts(t.reopen, {
            item: (
              <a href={itemUrl(repo.full_name, from.kind, from.number)}>
                {fillText(copy.status.itemName, {
                  kind: copy.gateComment.items[from.kind],
                  number: from.number,
                  repo: repo.full_name,
                })}
              </a>
            ),
            status: <a href={PATHS.status}>{copy.status.title}</a>,
          })}
        </p>
      )}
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
  );
}

// Where agreeing leads: public and cookie-free, like /projects (plan 3.26, 3.4).
pages.get(PATHS.thanks, async (c) => c.html(await thanksPage(c.env.DB, null)));

// After agreeing through a gate comment's link (plan 3.32, 2.5). Anyone can build this
// URL, so the line about the reopen only says what happens if the item was theirs.
pages.get(
  `${PATHS.thanks}${PATHS.from}/:repo{[0-9]{1,12}}/:kind{issue|pr|discussion}/:number{[1-9][0-9]{0,9}}`,
  async (c) => {
    const { repo, kind, number } = c.req.param();
    return c.html(
      await thanksPage(c.env.DB, {
        repo: Number(repo),
        kind: kind as Kind,
        number: Number(number),
      }),
    );
  },
);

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
    case "left":
      return (
        <p>
          {fillParts(copy.status.left, { date: utcDateTime(timing.state_since ?? "") })} {agreeLink}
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

/** The line about the person's newest reopen, if any (plan 3.32, 2.5). */
function reopenLine(op: ReopenStatus | undefined) {
  if (op === undefined) return null;
  const a = JSON.parse(op.payload) as { kind?: string; number?: number; full_name?: string };
  const skipped = op.last_error?.startsWith(SKIPPED) ? op.last_error.slice(SKIPPED.length) : null;
  return (
    <p>
      <ReopenLine
        op={{
          repo: op.full_name ?? a.full_name ?? "",
          kind: a.kind ?? "issue",
          number: a.number ?? 0,
          status: op.status,
          skipped,
        }}
      />
    </p>
  );
}

pages.get(PATHS.status, requireSession, async (c) => {
  const db = c.env.DB;
  const now = new Date().toISOString();
  const macs = await banMacs(c.env, c.var.githubId);
  const results = await db.batch([
    ...standingReads(db, c.var.githubId, now, false, macs),
    latestReopenRead(db, c.var.githubId),
  ]);
  const s = standing(results);
  const reopen = firstOf<ReopenStatus>(results.at(-1));
  const t = copy.status;
  const ban = relevantBan(s.bans, now);
  return c.html(
    titledPage(
      copy.status.title,
      <>
        {ban === undefined || banState(ban, now) !== "active" ? standingCard(s) : null}
        {ban !== undefined && <BanCard ban={ban} now={now} />}
        {reopenLine(reopen)}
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
        <p>
          <a href={PATHS.projects}>{t.guides}</a>
        </p>
        <h2>{t.dataTitle}</h2>
        <p>
          <a href={PATHS.data}>{t.seeData}</a>
        </p>
        {hasAgreed(s) && (
          <p>
            <a href={PATHS.withdraw}>{t.withdraw}</a>
          </p>
        )}
        <form method="post" action={PATHS.logout}>
          <button type="submit">{t.signOut}</button>
        </form>
      </>,
    ),
  );
});

// The stored snapshot people signed. Signatures link here for years, so these paths never change.
async function agreement(c: Context<SignedIn>) {
  const version = c.req.param("version");
  // A retired document stays readable at its versioned path only (plan 3.29, 2.8).
  const doc = version === undefined ? docParam(c) : signedDocParam(c);
  if (doc === null) return c.notFound();
  const v = await versionPage(c.env.DB, doc, version === undefined ? undefined : Number(version));
  if (v === null) return c.notFound();
  return c.html(
    titledPage(
      copy.docNames[doc],
      <>
        {isRetired(doc) && <p role="note">{copy.data.retiredBanner}</p>}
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
