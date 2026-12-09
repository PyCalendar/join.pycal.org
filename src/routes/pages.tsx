import { type Context, Hono } from "hono";
import { agreementPath, isDocId, PATHS } from "../config";
import { copy } from "../copy";
import { dueDocs, readStanding, type Standing } from "../lib/agreement";
import { versionPage } from "../lib/documents";
import { requireSession, type SignedIn } from "../lib/session";
import { utcDateTime } from "../lib/time";
import { agreeLink, fill, page, versionLine } from "../views/Layout";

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
