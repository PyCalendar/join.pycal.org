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
  PACKAGES_LIST,
  PATHS,
  PRIVACY_POLICY,
  REQUIRED_DOCS,
  repoUrl,
} from "../config";
import { copy, fillParts, fillText } from "../copy";
import { hasAgreed, type Standing, standing, standingReads } from "../lib/agreement";
import { banMacs, banState } from "../lib/bans";
import { firstOf } from "../lib/d1";
import { docParam, signedDocParam, versionPage } from "../lib/documents";
import { SKIPPED } from "../lib/enforce";
import { type ListedProject, listedProjects, type Mode } from "../lib/gate";
import { isRetired } from "../lib/plain-data";
import { latestReopenRead, type ReopenStatus } from "../lib/reopen";
import { noteSession, requireSession, type SignedIn } from "../lib/session";
import { SETTINGS, settingSql } from "../lib/settings";
import { utcDate } from "../lib/time";
import { viewerFor, viewerOf } from "../lib/viewer";
import { BanDetails, banStanding, relevantBan } from "../views/BanDetails";
import { docLink, emailLink, page, versionLine } from "../views/Layout";
import {
  Badge,
  Band,
  ButtonLink,
  DocText,
  Grid,
  Heading,
  Notice,
  type Section,
  Sections,
  Tile,
} from "../views/Parts";
import { type Reopen, ReopenLine } from "../views/ReopenLine";
import { standingText } from "../views/standing";

export const pages = new Hono<SignedIn>();

const privacyLink = <a href={PATHS.privacy}>{copy.rules.privacyLink}</a>;

/** Where /rules says whom to write to. */
const CONTACT = "contact";

// Public. Its menu shows someone signed in the way to sign out, and an owner the admin
// pages; nobody else's visit reads anything.
pages.get("/", noteSession, (c) => {
  const t = copy.home;
  const { githubId } = c.var;
  if (githubId !== undefined) c.header("Cache-Control", "private, no-store");
  return c.html(
    page(
      t.title,
      <>
        <Band>
          <div class="prose">
            <p>{t.how}</p>
            <p>{fillParts(t.why, { privacy: privacyLink })}</p>
          </div>
        </Band>
        <Band alt>
          <Heading id="documents">{t.documentsTitle}</Heading>
          <Grid two>
            {REQUIRED_DOCS.map((doc) => (
              <Tile doc href={agreementPath(doc)} name={copy.docNames[doc]}>
                {t.documents[doc]}
              </Tile>
            ))}
          </Grid>
        </Band>
      </>,
      {
        ...(githubId !== undefined && { viewer: viewerFor(c.env, githubId) }),
        bands: true,
        heading: t.headline,
        lead: t.lead,
        actions: (
          <>
            {githubId === undefined ? (
              <ButtonLink href={PATHS.join} primary>
                {t.start}
              </ButtonLink>
            ) : (
              <ButtonLink href={PATHS.status} primary>
                {copy.status.title}
              </ButtonLink>
            )}
            <ButtonLink href={PATHS.rules}>{t.rules}</ButtonLink>
          </>
        ),
      },
    ),
  );
});

/**
 * The public pages about the rules (plan 3.21). They read no cookie and set none, so
 * browsers may keep them a few minutes; a changed mode or setting shows soon after.
 */
export const PUBLIC_CACHE = "public, max-age=300";

for (const path of [PATHS.rules, PATHS.projects, PATHS.thanks, `${PATHS.thanks}${PATHS.from}/*`]) {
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
      body: <p>{fillParts(t.who, { coc: docLink("coc"), ai: docLink("ai-policy") })}</p>,
    },
    {
      id: "changes",
      title: t.changeTitle,
      body: <p>{fillParts(t.change, { resign: days?.resign, grace: days?.grace })}</p>,
    },
    {
      id: "gate",
      title: t.gateTitle,
      body: (
        <>
          <p>{fillParts(t.closing, { projects: <a href={PATHS.projects}>{t.projectsLink}</a> })}</p>
          <p>{t.reopening}</p>
          <p>{t.comments}</p>
        </>
      ),
    },
    {
      id: "bots",
      title: t.botsTitle,
      body: (
        <>
          <p>{fillParts(t.bots, { bots: botNames(BOTS.default) })}</p>
          {Object.entries(BOTS.perRepo).map(([repo, bots]) => (
            <p>{fillParts(t.botsRepo, { repo, bots: botNames(bots) })}</p>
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
              handled: <a href={COC_ENFORCEMENT}>{t.handledLink}</a>,
              appeal: <a href={COC_APPEALS}>{t.appealLink}</a>,
            })}
          </p>
          <p>{t.bans}</p>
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
        </>
      ),
    },
    {
      id: CONTACT,
      title: t.contactTitle,
      body: <p>{fillParts(t.contact, { email: emailLink, privacy: privacyLink })}</p>,
    },
  ];
  return c.html(
    page(t.title, <Sections sections={sections} />, {
      at: "rules",
      lead: t.lead,
      actions: (
        <ButtonLink href={PATHS.join} primary>
          {copy.status.agreeLink}
        </ButtonLink>
      ),
    }),
  );
});

/** `bots` by name, in one sentence. */
function botNames(bots: { login: string }[]): string {
  return listed(bots.map((b) => b.login));
}

/** `items` as a sentence lists them: "a, b, and c". */
function listed(items: string[]): string {
  return new Intl.ListFormat("en").format(items);
}

// Asking something is one line, so it's a part of the rules rather than a page.
pages.get(PATHS.contact, (c) => c.redirect(`${PATHS.rules}#${CONTACT}`));

// The privacy policy lives on pycal.org, so there's one copy to keep right.
pages.get(PATHS.privacy, (c) => c.redirect(PRIVACY_POLICY));

/** The repos the public pages list, read in one round trip (plan 3.26, 4.3). */
async function readProjects(db: D1Database): Promise<ListedProject[]> {
  return (await listedProjects(db).all<ListedProject>()).results;
}

/** The kinds a repo takes only from people who have agreed. */
function gatedKinds(p: ListedProject): Kind[] {
  const modes = JSON.parse(p.modes ?? "{}") as Partial<Record<Kind, Mode>>;
  return KINDS.filter((kind) => modes[kind] === "enforce");
}

/** One repo on /projects, with a sentence only when it does something its list doesn't say. */
function ProjectTile({ project: p }: { project: ListedProject }) {
  const t = copy.projectsPage;
  const gated = gatedKinds(p);
  const names = (kinds: Kind[]) => listed(kinds.map((kind) => copy.gateComment.kinds[kind]));
  const partly = gated.length > 0 && gated.length < KINDS.length;
  const lines = [
    partly &&
      fillText(t.partly, {
        gated: names(gated),
        open: names(KINDS.filter((kind) => !gated.includes(kind))),
      }),
    gated.length > 0 && p.reopen_on_join === 1 && t.reopens,
    p.outside === 1 && t.outside,
  ].filter((line) => line !== false);
  return (
    <Tile href={repoUrl(p.full_name)} name={p.full_name.slice(p.full_name.indexOf("/") + 1)}>
      {lines.join(" ")}
    </Tile>
  );
}

pages.get(PATHS.projects, async (c) => {
  const t = copy.projectsPage;
  const projects = await readProjects(c.env.DB);
  const lists = [
    {
      id: "agree-first",
      title: t.gatedTitle,
      text: t.gatedText,
      repos: projects.filter((p) => gatedKinds(p).length > 0),
    },
    {
      id: "open",
      title: t.openTitle,
      text: t.openText,
      repos: projects.filter((p) => gatedKinds(p).length === 0),
    },
  ].filter(({ repos }) => repos.length > 0);
  return c.html(
    page(
      t.title,
      lists.map(({ id, title, text, repos }, i) => (
        <Band alt={i % 2 === 1}>
          <Heading id={id}>{title}</Heading>
          <p class="section-desc">{text}</p>
          <Grid>
            {repos.map((p) => (
              <ProjectTile project={p} />
            ))}
          </Grid>
        </Band>
      )),
      {
        at: "projects",
        bands: true,
        lead: fillParts(t.lead, { guides: <a href={PACKAGES_LIST}>{t.guidesLink}</a> }),
      },
    ),
  );
});

/** The thanks page, about the reopen when `from` is a listed repo that reopens. */
async function thanksPage(
  db: D1Database,
  from: { repo: number; kind: Kind; number: number } | null,
) {
  const t = copy.thanks;
  const repo =
    from === null ? undefined : (await readProjects(db)).find((p) => p.repo_id === from.repo);
  const reopen = from !== null && repo?.reopen_on_join === 1 && (
    <a href={itemUrl(repo.full_name, from.kind, from.number)}>
      {fillText(copy.status.itemName, {
        kind: copy.gateComment.items[from.kind],
        number: from.number,
        repo: repo.full_name,
      })}
    </a>
  );
  const packages = { href: PACKAGES_LIST, text: copy.status.choose };
  const status = { href: PATHS.status, text: copy.status.title };
  // Someone waiting for a reopen looks at their agreement next, which says how it went.
  const [first, second] = reopen ? [status, packages] : [packages, status];
  return page(reopen ? t.reopenTitle : t.title, null, {
    lead: reopen ? fillParts(t.reopen, { item: reopen }) : t.text,
    actions: (
      <>
        <ButtonLink href={first.href} primary>
          {first.text}
        </ButtonLink>
        <ButtonLink href={second.href}>{second.text}</ButtonLink>
      </>
    ),
  });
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

/** Where a person stands, in a heading and a sentence, and whether agreeing changes it (plan 3.20, 3.5). */
function standsAt({ timing, bans }: Standing, now: string) {
  const ban = relevantBan(bans, now);
  if (ban !== undefined && banState(ban, now) === "active") {
    return { ...banStanding(ban), agree: false };
  }
  return standingText(timing);
}

/** The person's newest reopen, if any, as the line about it reads it (plan 3.32, 2.5). */
function reopenOf(op: ReopenStatus | undefined): Reopen | null {
  if (op === undefined) return null;
  const a = JSON.parse(op.payload) as { kind?: string; number?: number; full_name?: string };
  return {
    repo: op.full_name ?? a.full_name ?? "",
    kind: a.kind ?? "issue",
    number: a.number ?? 0,
    status: op.status,
    skipped: op.last_error?.startsWith(SKIPPED) ? op.last_error.slice(SKIPPED.length) : null,
  };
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
  const reopen = reopenOf(firstOf<ReopenStatus>(results.at(-1)));
  const t = copy.status;
  const ban = relevantBan(s.bans, now);
  const { head, text, agree } = standsAt(s, now);
  const details = ban !== undefined || reopen !== null;
  const signed = s.signed.length > 0;
  return c.html(
    page(
      t.title,
      <>
        {details && (
          <Band>
            <div class="prose">
              {ban !== undefined && <BanDetails ban={ban} now={now} headed />}
              {reopen !== null && (
                <section>
                  <Heading id="reopen">{t.reopenTitle}</Heading>
                  <p>
                    <ReopenLine op={reopen} />
                  </p>
                </section>
              )}
            </div>
          </Band>
        )}
        {signed && (
          <Band alt={details}>
            <Heading id="signed">{t.signedTitle}</Heading>
            <Grid two>
              {s.signed.map((v) => (
                <Tile
                  doc
                  href={agreementPath(v.doc_id, v.version)}
                  name={copy.docNames[v.doc_id]}
                  badge={<Badge>{fillParts(t.versionBadge, { version: v.version })}</Badge>}
                >
                  {fillParts(t.signedOn, { date: utcDate(v.signed_at) })}
                </Tile>
              ))}
            </Grid>
          </Band>
        )}
        <Band alt={details !== signed}>
          <div class="prose">
            <Heading id="data">{t.dataTitle}</Heading>
            <p>{fillParts(t.data, { data: <a href={PATHS.data}>{t.seeData}</a> })}</p>
            {hasAgreed(s) && (
              <p>{fillParts(t.leaving, { withdraw: <a href={PATHS.withdraw}>{t.withdraw}</a> })}</p>
            )}
          </div>
        </Band>
      </>,
      {
        viewer: viewerOf(c),
        at: "status",
        bands: true,
        heading: head,
        eyebrow: t.title,
        lead: text,
        actions: agree ? (
          <ButtonLink href={PATHS.join} primary>
            {t.agreeLink}
          </ButtonLink>
        ) : hasAgreed(s) ? (
          <ButtonLink href={PACKAGES_LIST} primary>
            {t.choose}
          </ButtonLink>
        ) : undefined,
      },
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
      { lead: versionLine(v) },
    ),
  );
}

pages.on(
  "GET",
  [agreementPath(":doc"), agreementPath(":doc", ":version{[1-9][0-9]{0,8}}")],
  agreement,
);
