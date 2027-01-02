import { type Context, Hono } from "hono";
import type { Child } from "hono/jsx";
import { type DocId, FROM_ROUTE, fromPath, PATHS } from "../config";
import { copy, fillParts, fillText, inSentence } from "../copy";
import {
  type AgreeOutcome,
  type AgreeProblem,
  agreePage,
  type CurrentVersion,
  countHoneypot,
  decideAgreement,
  standing,
  standingNow,
  standingReads,
} from "../lib/agreement";
import { withAudit } from "../lib/audit";
import { activeBan, banMacs } from "../lib/bans";
import { firstOf } from "../lib/d1";
import { seeOther } from "../lib/redirect";
import {
  decideReopenRequest,
  type ReopenTarget,
  reopenable,
  reopenTargetRead,
  type TargetRow,
  targetOf,
  thanksFromPath,
} from "../lib/reopen";
import { prefixIds } from "../lib/sanitize";
import { requireSession, type SignedIn, sessionGuard, toLogin, toSignIn } from "../lib/session";
import { utcDate } from "../lib/time";
import { type Viewer, viewerOf } from "../lib/viewer";
import { emailLink, messagePage, type ProblemProps, page } from "../views/Layout";
import { Actions, Band, ButtonLink, DocText, Heading, Hidden, Submit, Tick } from "../views/Parts";
import { ItemLink } from "../views/ReopenLine";

// A field people never see and form-filling bots fill in.
export const HONEYPOT = "website_url";

/** What each document's checkbox is named, before its id. */
const AGREE_PREFIX = "agree-";

/** The checkbox of a document, by its id and name. */
export function agreeField(doc: DocId): string {
  return `${AGREE_PREFIX}${doc}`;
}

/** What /join says when it comes back with a problem, and with which status. */
function problemOf(problem: AgreeProblem): { status: 400 | 409; props: ProblemProps[] } {
  if (problem.kind === "changed") return { status: 409, props: [{ message: copy.join.changed }] };
  return {
    status: 400,
    props: problem.docs.map((doc) => ({
      message: fillText(copy.join.unticked, { doc: copy.docNames[doc] }),
      field: agreeField(doc),
    })),
  };
}

/** Where a document starts on /join, which the page's first line links to. */
const readId = (doc: DocId) => `read-${doc}`;

/** `html` with its headings one level down, since the document's own name is above them. */
function nested(html: string): string {
  return html.replace(/<(\/?)h([23])\b/g, (_, end, level) => `<${end}h${Number(level) + 1}`);
}

/**
 * One document on /join: an unsigned version's stored text inline, with its ids
 * prefixed so documents can't clash, then its own box, so reaching the box means
 * scrolling past the text. A signed one only says so.
 */
async function DocBand({
  v,
  signed,
  ticked,
  problems,
  alt,
  children,
}: {
  v: CurrentVersion;
  signed: boolean;
  ticked: ReadonlySet<string>;
  problems: ProblemProps[];
  alt: boolean;
  children?: Child;
}) {
  const name = copy.docNames[v.doc_id];
  const field = agreeField(v.doc_id);
  return (
    <Band alt={alt}>
      <Heading id={readId(v.doc_id)}>{name}</Heading>
      {signed ? (
        <p class="section-desc">{fillParts(copy.join.alreadyAgreed, { version: v.version })}</p>
      ) : (
        <>
          <p class="section-desc">
            {fillParts(copy.join.meta, {
              version: v.version,
              date: utcDate(v.published_at),
              minutes: Math.ceil((v.min_read_seconds ?? 0) / 60),
            })}
          </p>
          <div class="prose">
            <DocText html={nested(await prefixIds(v.html ?? "", `${v.doc_id}-`))} />
          </div>
          <div class="agree">
            <Tick
              id={field}
              label={fillParts(copy.join.agreeDoc, { doc: name })}
              required
              checked={ticked.has(v.doc_id)}
              error={problems.find((p) => p.field === field)?.message}
            />
          </div>
        </>
      )}
      {children}
    </Band>
  );
}

async function joinPage(
  versions: CurrentVersion[],
  toSign: CurrentVersion[],
  ticked: ReadonlySet<string> = new Set(),
  problems: ProblemProps[] = [],
  from: ReopenTarget | null = null,
  viewer?: Viewer,
) {
  // What's left to agree to comes first, with the button right after it.
  const isToSign = (v: CurrentVersion) => toSign.some((u) => u.id === v.id);
  const links = toSign.map((v) => <a href={`#${readId(v.doc_id)}`}>{copy.docNames[v.doc_id]}</a>);
  return page(
    copy.join.title,
    <form method="post" action={PATHS.join} novalidate>
      {versions.map((v) => (
        <Hidden fields={{ version: v.id }} />
      ))}
      {from !== null && (
        <Hidden fields={{ from_repo: from.repo, from_kind: from.kind, from_number: from.number }} />
      )}
      <div class="visually-gone" aria-hidden="true">
        <label for={HONEYPOT}>{copy.join.honeypotLabel}</label>
        <input type="text" id={HONEYPOT} name={HONEYPOT} autocomplete="off" tabindex={-1} />
      </div>
      {[...toSign, ...versions.filter((v) => !isToSign(v))].map((v, i) => (
        <DocBand v={v} signed={!isToSign(v)} ticked={ticked} problems={problems} alt={i % 2 === 1}>
          {i === toSign.length - 1 && (
            <Actions>
              <Submit primary>{copy.join.submit}</Submit>
            </Actions>
          )}
        </DocBand>
      ))}
    </form>,
    {
      ...(viewer && { viewer }),
      bands: true,
      lead:
        links.length === 1
          ? fillParts(copy.join.introOne, { document: links[0] })
          : fillParts(copy.join.intro, { documents: inSentence(links) }),
      problem: problems.length > 0 ? problems : undefined,
    },
  );
}

/** What a suspended or banned account gets instead of the form, with a way to its details. */
function bannedPage(viewer: Viewer) {
  return messagePage(
    copy.join.title,
    fillParts(copy.join.banned, { email: emailLink }),
    { viewer },
    <ButtonLink href={PATHS.status} primary>
      {copy.join.bannedDetails}
    </ButtonLink>,
  );
}

async function respond(
  c: Context<SignedIn>,
  outcome: AgreeOutcome,
  ticked: ReadonlySet<string> = new Set(),
  from: ReopenTarget | null = null,
) {
  const viewer = viewerOf(c);
  switch (outcome.kind) {
    case "not-open":
      return c.html(messagePage(copy.join.title, copy.join.notOpen, { viewer }), 503);
    case "banned":
      return c.html(bannedPage(viewer), 403);
    case "agreed":
      return seeOther(c, PATHS.status);
    case "joined":
      return seeOther(c, PATHS.thanks);
    case "form": {
      if (!outcome.problem) {
        return c.html(
          await joinPage(outcome.versions, outcome.toSign, ticked, undefined, from, viewer),
        );
      }
      const { status, props } = problemOf(outcome.problem);
      // A tick was for the text they read, so a version that changed needs a new one.
      const kept = outcome.problem.kind === "changed" ? new Set<string>() : ticked;
      return c.html(
        await joinPage(outcome.versions, outcome.toSign, kept, props, from, viewer),
        status,
      );
    }
  }
}

export const join = new Hono<SignedIn>();

join.use(PATHS.join, requireSession);

join.get(PATHS.join, async (c) => respond(c, agreePage((await standingNow(c, true)).standing)));

/** What a gate comment's link opens for someone who isn't signed in: why, and what to do. */
function landingPage(from: ReopenTarget) {
  const t = copy.join;
  return page(fillText(t.fromTitle, { item: copy.gateComment.items[from.kind] }), null, {
    eyebrow: t.fromEyebrow,
    lead: t.fromIntro,
    actions: (
      <>
        <ButtonLink href={toLogin(fromPath(from.repo, from.kind, from.number))} primary>
          {copy.signIn.start}
        </ButtonLink>
        <ButtonLink href={PATHS.rules}>{copy.home.rules}</ButtonLink>
      </>
    ),
  });
}

// targetOf takes the route's own parts, which the pattern already checked. Someone signed out
// sees why they're here before GitHub asks them anything; a post goes to sign in.
join.use(
  FROM_ROUTE,
  sessionGuard((c) =>
    c.req.method === "GET"
      ? c.html(landingPage(targetOf(c.req.param()) as ReopenTarget))
      : toSignIn(c),
  ),
);

/** The page that offers someone who has already agreed to reopen the item. */
function reopenPage(from: ReopenTarget, repo: string, viewer: Viewer) {
  const t = copy.join;
  const item = <ItemLink repo={repo} kind={from.kind} number={from.number} />;
  return page(t.reopenTitle, null, {
    viewer,
    heading: fillText(t.reopenHeading, { item: copy.gateComment.items[from.kind] }),
    lead: fillParts(t.reopenIntro, { item }),
    actions: (
      <>
        <form method="post" action={fromPath(from.repo, from.kind, from.number)}>
          <Submit primary>{t.reopenButton}</Submit>
        </form>
        <ButtonLink href={PATHS.status}>{t.reopenNo}</ButtonLink>
      </>
    ),
  });
}

join.get(FROM_ROUTE, async (c) => {
  // targetOf takes the route's own parts, which the pattern already checked.
  const from = targetOf(c.req.param()) as ReopenTarget;
  const now = await standingNow(c, true, [reopenTargetRead(c.env.DB, from)]);
  const outcome = agreePage(now.standing);
  if (outcome.kind !== "agreed") return respond(c, outcome, new Set(), from);
  // Everyone asks with a button, confirming the item follows the rules; a link a browser
  // loads ahead of time mustn't queue anything. An item that can't be reopened gets no
  // button.
  const target = firstOf<TargetRow>(now.also[0]);
  if (target === undefined || !reopenable(target)) return seeOther(c, PATHS.status);
  return c.html(reopenPage(from, target.full_name, viewerOf(c)));
});

// "Reopen it", from someone who has already agreed.
join.post(FROM_ROUTE, async (c) => {
  const db = c.env.DB;
  const githubId = c.var.githubId;
  const from = targetOf(c.req.param()) as ReopenTarget;
  const ts = new Date().toISOString();
  const macs = await banMacs(c.env, githubId);
  const reads = [...standingReads(db, githubId, ts, false, macs), reopenTargetRead(db, from)];
  const outcome = await withAudit(db, ts, reads, async (results) =>
    decideReopenRequest(db, githubId, from, standing(results), results.at(-1), ts),
  );
  if (outcome === "banned") {
    return c.html(bannedPage(viewerOf(c)), 403);
  }
  if (outcome === "not-agreed") return seeOther(c, fromPath(from.repo, from.kind, from.number));
  return seeOther(c, outcome === "queued" ? thanksFromPath(from) : PATHS.status);
});

join.post(PATHS.join, async (c) => {
  const db = c.env.DB;
  const githubId = c.var.githubId;
  const body = await c.req.parseBody({ all: true });
  const ts = new Date().toISOString();
  const trap = body[HONEYPOT];
  if (trap !== undefined && trap !== "") {
    await countHoneypot(db, ts);
    return c.html(
      messagePage(copy.join.title, fillParts(copy.join.refused, { email: emailLink }), {
        viewer: viewerOf(c),
      }),
    );
  }
  const ticked = new Set(
    Object.keys(body)
      .filter((field) => field.startsWith(AGREE_PREFIX))
      .map((field) => field.slice(AGREE_PREFIX.length)),
  );
  const form = { ticked, shown: [body.version ?? []].flat().filter((v) => typeof v === "string") };
  const macs = await banMacs(c.env, githubId);
  const from = targetOf(body);
  const outcome = await withAudit(
    db,
    ts,
    standingReads(db, githubId, ts, true, macs),
    async (results) => {
      const s = standing(results);
      // A ban is checked by fingerprint, so deleting your data doesn't clear it.
      if (activeBan(s.bans, ts)) return { result: { kind: "banned" } as const };
      return decideAgreement(db, githubId, form, s, ts);
    },
  );
  // Agreeing through a gate comment's link leads back to it, where the person asks for the
  // reopen with a button, confirming the item follows the rules.
  if (from !== null && outcome.kind === "joined") {
    return seeOther(c, fromPath(from.repo, from.kind, from.number));
  }
  return respond(c, outcome, ticked, from);
});
