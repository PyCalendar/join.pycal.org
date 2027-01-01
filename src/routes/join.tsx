import { type Context, Hono } from "hono";
import type { Child } from "hono/jsx";
import { type DocId, fromPath, isKind, type Kind, PATHS } from "../config";
import { copy, fillParts, fillText } from "../copy";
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
import {
  decideReopenRequest,
  reopenable,
  reopenTargetRead,
  type TargetRow,
  thanksFromPath,
} from "../lib/reopen";
import { prefixIds } from "../lib/sanitize";
import { requireSession, type SignedIn, sessionGuard, toLogin, toSignIn } from "../lib/session";
import { utcDate } from "../lib/time";
import { type Viewer, viewerOf } from "../lib/viewer";
import { emailLink, messagePage, type ProblemProps, page } from "../views/Layout";
import { Actions, Band, ButtonLink, DocText, Heading, Submit, Tick } from "../views/Parts";

// A field people never see and form-filling bots fill in (plan 3.12).
export const HONEYPOT = "website_url";

/** What each document's checkbox is named, before its id (plan 3.26, 3.2). */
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
 * scrolling past the text. A signed one only says so (plan 3.26, 3.2).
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

/** The item a person came to reopen, from a gate comment's link (plan 3.32, 2.2). */
interface From {
  repo: number;
  kind: Kind;
  number: number;
}

/** The item `fields` name, or null when they're missing or malformed; then the post is a plain /join. */
function fromOf(fields: Record<string, unknown>): From | null {
  const repo = String(fields.from_repo ?? fields.repo ?? "");
  const kind = String(fields.from_kind ?? fields.kind ?? "");
  const number = String(fields.from_number ?? fields.number ?? "");
  if (!/^[0-9]{1,12}$/.test(repo) || !isKind(kind) || !/^[1-9][0-9]{0,9}$/.test(number)) {
    return null;
  }
  return { repo: Number(repo), kind, number: Number(number) };
}

async function joinPage(
  versions: CurrentVersion[],
  toSign: CurrentVersion[],
  ticked: ReadonlySet<string> = new Set(),
  problems: ProblemProps[] = [],
  from: From | null = null,
  viewer?: Viewer,
) {
  const links = toSign.map((v) => <a href={`#${readId(v.doc_id)}`}>{copy.docNames[v.doc_id]}</a>);
  return page(
    copy.join.title,
    <form method="post" action={PATHS.join} novalidate>
      {versions.map((v) => (
        <input type="hidden" name="version" value={String(v.id)} />
      ))}
      {from !== null && (
        <>
          <input type="hidden" name="from_repo" value={String(from.repo)} />
          <input type="hidden" name="from_kind" value={from.kind} />
          <input type="hidden" name="from_number" value={String(from.number)} />
        </>
      )}
      <div class="visually-gone" aria-hidden="true">
        <label for={HONEYPOT}>{copy.join.honeypotLabel}</label>
        <input type="text" id={HONEYPOT} name={HONEYPOT} autocomplete="off" tabindex={-1} />
      </div>
      {versions.map((v, i) => (
        <DocBand
          v={v}
          signed={!toSign.some((u) => u.id === v.id)}
          ticked={ticked}
          problems={problems}
          alt={i % 2 === 1}
        >
          {i === versions.length - 1 && (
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

/** `items` as a sentence lists them: "a and b". */
function inSentence(items: Child[]): Child[] {
  const parts = new Intl.ListFormat("en").formatToParts(items.map((_, i) => String(i)));
  return parts.map((p) => (p.type === "element" ? items[Number(p.value)] : p.value));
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
  from: From | null = null,
) {
  const viewer = viewerOf(c);
  switch (outcome.kind) {
    case "not-open":
      return c.html(messagePage(copy.join.title, copy.join.notOpen, { viewer }), 503);
    case "banned":
      return c.html(bannedPage(viewer), 403);
    case "agreed":
      return c.redirect(PATHS.status, 303);
    case "joined":
      return c.redirect(PATHS.thanks, 303);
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

join.get(PATHS.join, async (c) => respond(c, agreePage(await standingNow(c, true))));

// From a gate comment's link (plan 3.32, 2.2): the agreement form, carrying which item to
// reopen. Nothing about the item is read here; whether it's reopened is decided later.
const FROM_ROUTE = `${PATHS.from}/:repo{[0-9]{1,12}}/:kind{issue|pr|discussion}/:number{[1-9][0-9]{0,9}}`;

/** What a gate comment's link opens for someone who isn't signed in: why, and what to do (plan 3.33). */
function landingPage(from: From) {
  const t = copy.join;
  return page(fillText(t.fromTitle, { item: copy.gateComment.items[from.kind] }), null, {
    eyebrow: t.fromEyebrow,
    lead: t.fromIntro,
    actions: (
      <>
        <ButtonLink href={toLogin(fromPath(from.repo, from.kind, from.number))} primary>
          {t.fromSignIn}
        </ButtonLink>
        <ButtonLink href={PATHS.rules}>{copy.home.rules}</ButtonLink>
      </>
    ),
  });
}

// fromOf takes the route's own parts, which the pattern already checked. Someone signed out
// sees why they're here before GitHub asks them anything; a post goes to sign in.
join.use(
  FROM_ROUTE,
  sessionGuard((c) =>
    c.req.method === "GET" ? c.html(landingPage(fromOf(c.req.param()) as From)) : toSignIn(c),
  ),
);

/** The page that offers someone who has already agreed to reopen the item (plan 3.32). */
function reopenPage(from: From, viewer: Viewer) {
  const t = copy.join;
  const item = copy.gateComment.items[from.kind];
  return page(t.reopenTitle, null, {
    viewer,
    heading: fillText(t.reopenHeading, { item, number: from.number }),
    lead: fillText(t.reopenIntro, { item }),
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
  // fromOf takes the route's own parts, which the pattern already checked.
  const from = fromOf(c.req.param()) as From;
  const db = c.env.DB;
  const now = new Date().toISOString();
  const macs = await banMacs(c.env, c.var.githubId);
  const results = await db.batch([
    ...standingReads(db, c.var.githubId, now, true, macs),
    reopenTargetRead(db, from),
  ]);
  const outcome = agreePage(standing(results));
  if (outcome.kind !== "agreed") return respond(c, outcome, new Set(), from);
  // Everyone asks with a button, confirming the item follows the rules; a link a browser
  // loads ahead of time mustn't queue anything. An item that can't be reopened gets no
  // button.
  if (!reopenable(firstOf<TargetRow>(results.at(-1)))) return c.redirect(PATHS.status, 303);
  return c.html(reopenPage(from, viewerOf(c)));
});

// "Reopen it", from someone who has already agreed (plan 3.32).
join.post(FROM_ROUTE, async (c) => {
  const db = c.env.DB;
  const githubId = c.var.githubId;
  const from = fromOf(c.req.param()) as From;
  const ts = new Date().toISOString();
  const macs = await banMacs(c.env, githubId);
  const reads = [...standingReads(db, githubId, ts, false, macs), reopenTargetRead(db, from)];
  const outcome = await withAudit(db, ts, reads, async (results) =>
    decideReopenRequest(db, githubId, from, standing(results), results.at(-1), ts),
  );
  if (outcome === "banned") {
    return c.html(bannedPage(viewerOf(c)), 403);
  }
  if (outcome === "not-agreed") return c.redirect(fromPath(from.repo, from.kind, from.number), 303);
  return c.redirect(outcome === "queued" ? thanksFromPath(from) : PATHS.status, 303);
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
  const from = fromOf(body);
  const outcome = await withAudit(
    db,
    ts,
    standingReads(db, githubId, ts, true, macs),
    async (results) => {
      const s = standing(results);
      // A ban is checked by fingerprint, so deleting your data doesn't clear it (plan 3.31, 2.4).
      if (activeBan(s.bans, ts)) return { result: { kind: "banned" } as const };
      return decideAgreement(db, githubId, form, s, ts);
    },
  );
  // Agreeing through a gate comment's link leads back to it, where the person asks for the
  // reopen with a button, confirming the item follows the rules (plan 3.32).
  if (from !== null && outcome.kind === "joined") {
    return c.redirect(fromPath(from.repo, from.kind, from.number), 303);
  }
  return respond(c, outcome, ticked, from);
});
