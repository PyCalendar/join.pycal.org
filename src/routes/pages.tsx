import { type Context, Hono } from "hono";
import {
  agreementPath,
  BOTS,
  CLAUSE_STARTS,
  type Clause,
  COC_APPEALS,
  COC_ENFORCEMENT,
  DOCS,
  isDocId,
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
import { viewerOf } from "../lib/viewer";
import { BanCard, relevantBan } from "../views/BanCard";
import { docLink, emailLink, heroPage, page, versionLine } from "../views/Layout";
import {
  Actions,
  ButtonLink,
  Card,
  Contents,
  DocText,
  Notice,
  type Section,
  Sections,
} from "../views/Parts";
import { ReopenLine } from "../views/ReopenLine";

export const pages = new Hono<SignedIn>();

const privacyLink = <a href={PATHS.privacy}>{copy.rules.privacyLink}</a>;

// Public and cookie-free.
pages.get("/", (c) => {
  const t = copy.home;
  return c.html(
    heroPage(
      t.title,
      <>
        <ButtonLink href={PATHS.join} primary>
          {t.start}
        </ButtonLink>
        <ButtonLink href={PATHS.rules}>{t.rules}</ButtonLink>
      </>,
      { heading: t.headline, eyebrow: copy.site, lead: t.lead },
      <>
        <h2>{t.stepsTitle}</h2>
        <ol>
          {Object.values(t.steps).map((step) => (
            <li>{step}</li>
          ))}
        </ol>
        <p>{fillParts(t.keep, { privacy: privacyLink })}</p>
      </>,
    ),
  );
});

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
  const sections: Section[] = [
    {
      id: "who",
      title: t.whoTitle,
      body: (
        <>
          <p>{t.who}</p>
          <ul>
            {REQUIRED_DOCS.map((doc) => (
              <li>{docLink(doc)}</li>
            ))}
          </ul>
        </>
      ),
    },
    {
      id: "changes",
      title: t.changeTitle,
      body: <p>{fillParts(t.change, { resign: days?.resign, grace: days?.grace })}</p>,
    },
    {
      id: "repositories",
      title: t.reposTitle,
      body: <p>{fillParts(t.repos, { projects: <a href={PATHS.projects}>{t.reposLink}</a> })}</p>,
    },
    {
      id: "closing",
      title: t.closingTitle,
      body: (
        <>
          <p>{t.closing}</p>
          <p>{t.comments}</p>
        </>
      ),
    },
    {
      id: "bots",
      title: t.botsTitle,
      body: (
        <>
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
        </>
      ),
    },
    {
      id: "breaking",
      title: t.brokenTitle,
      body: (
        <>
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
        </>
      ),
    },
    { id: "keep", title: t.keepTitle, body: <p>{fillParts(t.keep, { privacy: privacyLink })}</p> },
  ];
  return c.html(
    page(
      t.title,
      <>
        <Contents title={copy.contents} sections={sections} />
        <Sections sections={sections} />
        <Card>
          <h2>{t.readyTitle}</h2>
          <Actions>
            <ButtonLink href={PATHS.join} primary>
              {t.ready}
            </ButtonLink>
          </Actions>
        </Card>
      </>,
      { at: "rules" },
    ),
  );
});

pages.get(PATHS.contact, (c) => {
  return c.html(
    page(copy.contact.title, <p>{fillParts(copy.contact.text, { email: emailLink })}</p>, {
      at: "contact",
    }),
  );
});

// The privacy policy lives on pycal.org, so there's one copy to keep right.
pages.get(PATHS.privacy, (c) => c.redirect(PRIVACY_POLICY));

/** The repos the public pages list, read in one round trip (plan 3.26, 4.3). */
async function readProjects(db: D1Database): Promise<ListedProject[]> {
  return (await listedProjects(db).all<ListedProject>()).results;
}

/** A listed repo, linked to it on GitHub. */
function repoLink(p: ListedProject) {
  return <a href={repoUrl(p.full_name)}>{p.full_name}</a>;
}

/** Its contributing guide when pycal.org lists one, opening in a new tab (plan 3.26, 3.1). */
function guideLine(p: ListedProject) {
  if (p.guide_url === null) return null;
  return (
    <p>
      <a href={p.guide_url} target="_blank" rel="noopener">
        {copy.projectsPage.guide}
      </a>
    </p>
  );
}

pages.get(PATHS.projects, async (c) => {
  const t = copy.projectsPage;
  const projects = await readProjects(c.env.DB);
  return c.html(
    page(
      t.title,
      <div class="repos">
        {projects.map((p) => {
          const modes = JSON.parse(p.modes ?? "{}") as Partial<Record<Kind, Mode>>;
          return (
            <section class="card">
              <h2>{repoLink(p)}</h2>
              {guideLine(p)}
              <p>{p.outside ? t.outside : t.ours}</p>
              {p.reopen_on_join === 1 && <p>{t.reopens}</p>}
              <dl>
                {KINDS.map((kind) => (
                  <>
                    <dt>{copy.kinds[kind]}</dt>
                    <dd>{copy.modes[modes[kind] ?? "off"]}</dd>
                  </>
                ))}
              </dl>
            </section>
          );
        })}
      </div>,
      { at: "projects", wide: true },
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
  return page(
    t.title,
    <>
      {from !== null && repo !== undefined && repo.reopen_on_join === 1 && (
        <Notice>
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
        </Notice>
      )}
      <Actions>
        <ButtonLink href={PATHS.status} primary>
          {t.next}
        </ButtonLink>
      </Actions>
      {projects.length > 0 && (
        <>
          <h2>{t.guidesTitle}</h2>
          <p>{t.guides}</p>
          <div class="repos">
            {projects.map((p) => (
              <section class="card">
                <h3>{repoLink(p)}</h3>
                {guideLine(p)}
              </section>
            ))}
          </div>
        </>
      )}
    </>,
    { lead: t.text },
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

/** The card for where a person stands, with the button that changes it (plan 3.20, 3.5). */
function standingCard({ timing, versions }: Standing) {
  const t = copy.status;
  const agree = (
    <Actions>
      <ButtonLink href={PATHS.join} primary>
        {t.agreeLink}
      </ButtonLink>
    </Actions>
  );
  switch (timing?.derived) {
    case "active":
      return (
        <Card tag={t.tags.agreed}>
          <p>{t.agreed}</p>
        </Card>
      );
    case "resign_required":
    case "grace": {
      const [text, date] =
        timing.derived === "grace" ? [t.grace, timing.lapse_at] : [t.resign, timing.deadline];
      // The current versions, which /join signs, of the documents to agree to again.
      const due = new Set(dueDocs(timing).map((d) => d.doc));
      return (
        <Card tag={fillParts(t.tags.renew, { date: utcDate(date) })}>
          <p>{fillParts(text, { date: utcDateTime(date) })}</p>
          <ul class="links">
            {(versions ?? [])
              .filter((v) => due.has(v.doc_id))
              .map((v) => (
                <li>
                  {docLink(
                    v.doc_id,
                    v.version,
                    fillParts(t.newVersion, {
                      doc: copy.docNames[v.doc_id],
                      version: v.version,
                    }),
                  )}
                </li>
              ))}
          </ul>
          {agree}
        </Card>
      );
    }
    case undefined:
      return (
        <Card tag={t.tags.none}>
          <p>{t.notAgreed}</p>
          {agree}
        </Card>
      );
    case "left":
      return (
        <Card tag={t.tags.none}>
          <p>{fillParts(t.left, { date: utcDateTime(timing.state_since ?? "") })}</p>
          {agree}
        </Card>
      );
    default:
      return (
        <Card tag={t.tags.none}>
          <p>{t.lapsed}</p>
          {agree}
        </Card>
      );
  }
}

/** The line about the person's newest reopen, if any (plan 3.32, 2.5). */
function reopenLine(op: ReopenStatus | undefined) {
  if (op === undefined) return null;
  const a = JSON.parse(op.payload) as { kind?: string; number?: number; full_name?: string };
  const skipped = op.last_error?.startsWith(SKIPPED) ? op.last_error.slice(SKIPPED.length) : null;
  return (
    <Notice>
      <ReopenLine
        op={{
          repo: op.full_name ?? a.full_name ?? "",
          kind: a.kind ?? "issue",
          number: a.number ?? 0,
          status: op.status,
          skipped,
        }}
      />
    </Notice>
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
    page(
      t.title,
      <>
        {ban === undefined || banState(ban, now) !== "active" ? standingCard(s) : null}
        {ban !== undefined && <BanCard ban={ban} now={now} />}
        {reopenLine(reopen)}
        {s.signed.length > 0 && (
          <>
            <h2>{t.signedTitle}</h2>
            <ul class="links">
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
        <Actions>
          <ButtonLink href={PATHS.data}>{t.seeData}</ButtonLink>
          {hasAgreed(s) && <ButtonLink href={PATHS.withdraw}>{t.withdraw}</ButtonLink>}
        </Actions>
      </>,
      { viewer: viewerOf(c), at: "status" },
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
    page(
      copy.docNames[doc],
      <>
        {isRetired(doc) && <Notice role="note">{copy.data.retiredBanner}</Notice>}
        <DocText html={v.html} />
        {isDocId(doc) && (
          <p>
            <a href={DOCS[doc].link}>{copy.agreement.current}</a>
          </p>
        )}
      </>,
      { eyebrow: copy.agreement.eyebrow, lead: versionLine(v) },
    ),
  );
}

pages.on(
  "GET",
  [agreementPath(":doc"), agreementPath(":doc", ":version{[1-9][0-9]{0,8}}")],
  agreement,
);
