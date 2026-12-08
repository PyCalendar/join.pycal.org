import { type Context, Hono } from "hono";
import { DOC_LINKS, PATHS, REQUIRED_DOCS } from "../config";
import { copy } from "../copy";
import {
  type AgreeOutcome,
  agreePage,
  type CurrentVersion,
  countHoneypot,
  decideAgreement,
  readStanding,
  standing,
  standingReads,
} from "../lib/agreement";
import { withAudit } from "../lib/audit";
import { requireSession, type SignedIn } from "../lib/session";
import { fill, page, versionLine } from "../views/Layout";

// A field people never see and form-filling bots fill in (plan 3.12).
const HONEYPOT = "website_url";

const docLinks = Object.fromEntries(
  REQUIRED_DOCS.map((doc) => [doc, <a href={DOC_LINKS[doc]}>{copy.docNames[doc]}</a>]),
);

interface ProblemProps {
  message: string;
  /** The id of the field the message links to. */
  field?: string;
}

const PROBLEMS = {
  changed: { status: 409, props: { message: copy.join.changed } },
  unticked: { status: 400, props: { message: copy.join.unticked, field: "agree" } },
} as const;

function Problem({ message, field }: ProblemProps) {
  return (
    <div role="alert" tabindex={-1} autofocus>
      <h2>{copy.join.problem}</h2>
      <p>{field ? <a href={`#${field}`}>{message}</a> : message}</p>
    </div>
  );
}

function joinPage(versions: CurrentVersion[], problem?: ProblemProps) {
  return page(
    copy.join.title,
    <>
      {problem && <Problem {...problem} />}
      <h1>{copy.join.title}</h1>
      <p>{copy.join.intro}</p>
      <ul>
        {versions.map((v) => (
          <li>
            <a href={`/agreements/${v.doc_id}/v/${v.version}`}>{copy.docNames[v.doc_id]}</a>:{" "}
            {versionLine(v)}
          </li>
        ))}
      </ul>
      <form method="post" action={PATHS.join}>
        {versions.map((v) => (
          <input type="hidden" name="version" value={String(v.id)} />
        ))}
        <div class="visually-gone" aria-hidden="true">
          <label for={HONEYPOT}>{copy.join.honeypotLabel}</label>
          <input type="text" id={HONEYPOT} name={HONEYPOT} autocomplete="off" tabindex={-1} />
        </div>
        <p>
          <input type="checkbox" id="agree" name="agree" value="yes" required />{" "}
          <label for="agree">{fill(copy.join.agree, docLinks)}</label>
        </p>
        <button type="submit">{copy.join.submit}</button>
      </form>
    </>,
  );
}

function respond(c: Context<SignedIn>, outcome: AgreeOutcome) {
  switch (outcome.kind) {
    case "not-open":
      return c.html(page(copy.join.title, <p>{copy.join.notOpen}</p>), 503);
    case "agreed":
      return c.redirect(PATHS.status, 303);
    case "form": {
      if (!outcome.problem) return c.html(joinPage(outcome.versions));
      const { status, props } = PROBLEMS[outcome.problem];
      return c.html(joinPage(outcome.versions, props), status);
    }
  }
}

export const join = new Hono<SignedIn>();

join.use(PATHS.join, requireSession);

join.get(PATHS.join, async (c) =>
  respond(c, agreePage(await readStanding(c.env.DB, c.var.githubId))),
);

join.post(PATHS.join, async (c) => {
  const db = c.env.DB;
  const githubId = c.var.githubId;
  const body = await c.req.parseBody({ all: true });
  const ts = new Date().toISOString();
  const trap = body[HONEYPOT];
  if (trap !== undefined && trap !== "") {
    await countHoneypot(db, ts);
    return c.html(page(copy.join.title, <p>{copy.join.refused}</p>));
  }
  const form = {
    ticked: body.agree !== undefined,
    shown: [body.version ?? []].flat().filter((v) => typeof v === "string"),
  };
  const outcome = await withAudit(db, ts, standingReads(db, githubId), (results) =>
    decideAgreement(db, githubId, form, standing(results), ts),
  );
  return respond(c, outcome);
});
