import { type Context, Hono } from "hono";
import { isDocId, PATHS } from "../config";
import { copy } from "../copy";
import { hasAgreed, readStanding } from "../lib/agreement";
import { versionPage } from "../lib/documents";
import { requireSession, type SignedIn } from "../lib/session";
import { page, versionLine } from "../views/Layout";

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

pages.get(PATHS.status, requireSession, async (c) => {
  const s = await readStanding(c.env.DB, c.var.githubId);
  return c.html(
    page(
      copy.status.title,
      <>
        <h1>{copy.status.title}</h1>
        {hasAgreed(s) ? (
          <p>{copy.status.agreed}</p>
        ) : (
          <p>
            {copy.status.notAgreed} <a href={PATHS.join}>{copy.status.agreeLink}</a>
          </p>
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

pages.on("GET", ["/agreements/:doc", "/agreements/:doc/v/:version{[1-9][0-9]{0,8}}"], agreement);
