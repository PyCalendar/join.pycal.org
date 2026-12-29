import { type Context, Hono } from "hono";
import { type DocId, PATHS } from "../config";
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
import { prefixIds } from "../lib/sanitize";
import { requireSession, type SignedIn } from "../lib/session";
import {
  emailLink,
  messagePage,
  Problem,
  type ProblemProps,
  page,
  versionLine,
} from "../views/Layout";

// A field people never see and form-filling bots fill in (plan 3.12).
export const HONEYPOT = "website_url";

/** What each document's checkbox is named, before its id (plan 3.26, 3.2). */
const AGREE_PREFIX = "agree-";

/** The checkbox of a document, by its id and name. */
export function agreeField(doc: DocId): string {
  return `${AGREE_PREFIX}${doc}`;
}

/** What /join says when it comes back with a problem, and with which status. */
function problemOf(problem: AgreeProblem): { status: 400 | 409; props: ProblemProps } {
  if (problem.kind === "changed") return { status: 409, props: { message: copy.join.changed } };
  return {
    status: 400,
    props: {
      message: fillText(copy.join.unticked, { doc: copy.docNames[problem.doc] }),
      field: agreeField(problem.doc),
    },
  };
}

/**
 * One document on /join: an unsigned version's stored text inline, with its ids
 * prefixed so documents can't clash, then its own box, so reaching the box means
 * scrolling past the text. A signed one only says so (plan 3.26, 3.2).
 */
async function docSection(v: CurrentVersion, signed: boolean, ticked: ReadonlySet<string>) {
  const name = copy.docNames[v.doc_id];
  if (signed) {
    return (
      <section>
        <h2>{name}</h2>
        <p>{fillParts(copy.join.alreadyAgreed, { doc: name, version: v.version })}</p>
      </section>
    );
  }
  const field = agreeField(v.doc_id);
  return (
    <section>
      <h2>{name}</h2>
      <p>{versionLine(v)}</p>
      <div dangerouslySetInnerHTML={{ __html: await prefixIds(v.html ?? "", `${v.doc_id}-`) }} />
      <p>
        <input
          type="checkbox"
          id={field}
          name={field}
          value="yes"
          required
          checked={ticked.has(v.doc_id)}
        />{" "}
        <label for={field}>{fillParts(copy.join.agreeDoc, { doc: name })}</label>
      </p>
    </section>
  );
}

async function joinPage(
  versions: CurrentVersion[],
  toSign: CurrentVersion[],
  ticked: ReadonlySet<string> = new Set(),
  problem?: ProblemProps,
) {
  const sections = await Promise.all(
    versions.map((v) => docSection(v, !toSign.some((u) => u.id === v.id), ticked)),
  );
  return page(
    copy.join.title,
    <>
      {problem && <Problem {...problem} />}
      <h1>{copy.join.title}</h1>
      <p>{copy.join.intro}</p>
      <form method="post" action={PATHS.join}>
        {versions.map((v) => (
          <input type="hidden" name="version" value={String(v.id)} />
        ))}
        <div class="visually-gone" aria-hidden="true">
          <label for={HONEYPOT}>{copy.join.honeypotLabel}</label>
          <input type="text" id={HONEYPOT} name={HONEYPOT} autocomplete="off" tabindex={-1} />
        </div>
        {sections}
        <button type="submit">{copy.join.submit}</button>
      </form>
    </>,
  );
}

async function respond(
  c: Context<SignedIn>,
  outcome: AgreeOutcome,
  ticked: ReadonlySet<string> = new Set(),
) {
  switch (outcome.kind) {
    case "not-open":
      return c.html(messagePage(copy.join.title, copy.join.notOpen), 503);
    case "banned":
      return c.html(
        messagePage(copy.join.title, fillParts(copy.join.banned, { email: emailLink })),
        403,
      );
    case "agreed":
      return c.redirect(PATHS.status, 303);
    case "joined":
      return c.redirect(PATHS.thanks, 303);
    case "form": {
      if (!outcome.problem) return c.html(await joinPage(outcome.versions, outcome.toSign));
      const { status, props } = problemOf(outcome.problem);
      return c.html(await joinPage(outcome.versions, outcome.toSign, ticked, props), status);
    }
  }
}

export const join = new Hono<SignedIn>();

join.use(PATHS.join, requireSession);

join.get(PATHS.join, async (c) => respond(c, agreePage(await standingNow(c, true))));

join.post(PATHS.join, async (c) => {
  const db = c.env.DB;
  const githubId = c.var.githubId;
  const body = await c.req.parseBody({ all: true });
  const ts = new Date().toISOString();
  const trap = body[HONEYPOT];
  if (trap !== undefined && trap !== "") {
    await countHoneypot(db, ts);
    return c.html(messagePage(copy.join.title, fillParts(copy.join.refused, { email: emailLink })));
  }
  const ticked = new Set(
    Object.keys(body)
      .filter((field) => field.startsWith(AGREE_PREFIX))
      .map((field) => field.slice(AGREE_PREFIX.length)),
  );
  const form = { ticked, shown: [body.version ?? []].flat().filter((v) => typeof v === "string") };
  const macs = await banMacs(c.env, githubId);
  const outcome = await withAudit(
    db,
    ts,
    standingReads(db, githubId, ts, true, macs),
    (results) => {
      const s = standing(results);
      // A ban is checked by fingerprint, so deleting your data doesn't clear it (plan 3.31, 2.4).
      if (activeBan(s.bans, ts)) return { result: { kind: "banned" } as const };
      return decideAgreement(db, githubId, form, s, ts);
    },
  );
  return respond(c, outcome, ticked);
});
