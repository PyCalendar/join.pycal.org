import { type Context, Hono } from "hono";
import { DOCS, type DocId, GITHUB_WEB, isDocId, PATHS, REQUIRED_DOCS } from "../../config";
import { copy } from "../../copy";
import type { Admin } from "../../lib/admin";
import { countActive } from "../../lib/agreement";
import { withAudit } from "../../lib/audit";
import { isolateCache, joinApp } from "../../lib/github-app";
import { projectsChanged } from "../../lib/projects";
import {
  decidePublish,
  newestVersions,
  publishReads,
  type StoredVersion,
} from "../../lib/publishing";
import { type Snapshot, takeSnapshot } from "../../lib/snapshot";
import { utcDateTime } from "../../lib/time";
import { AlertsBanner, fill, Problem, page, versionLine } from "../../views/Layout";

export const agreements = new Hono<Admin>();

function snapshotNow(c: Context<Admin>, doc: DocId): Promise<Snapshot> {
  return takeSnapshot(joinApp(c.env), doc, { now: new Date(), cache: isolateCache });
}

/** The document's newest version, and how many people a material version would move. */
async function stateOf(db: D1Database, doc: DocId) {
  const [versions, moves] = await Promise.all([
    newestVersions(db),
    countActive(db, new Date().toISOString()),
  ]);
  return { newest: versions.find((v) => v.doc_id === doc), moves };
}

/** The document's current source next to its newest version, and the form to publish it. */
function checkPage(
  doc: DocId,
  snap: Snapshot,
  { newest, moves }: { newest: StoredVersion | undefined; moves: number },
  moved = false,
) {
  const { repo } = DOCS[doc].source;
  const commit = <code>{snap.commit.slice(0, 7)}</code>;
  return page(
    copy.admin.title,
    <>
      {moved && <Problem message={copy.admin.moved} />}
      <h1>{copy.docNames[doc]}</h1>
      <p>
        {fill(copy.admin.source, { repo, commit, date: utcDateTime(snap.committedAt) })}
        {newest && newest.source_commit !== snap.commit && (
          <>
            {" "}
            <a href={`${GITHUB_WEB}/${repo}/compare/${newest.source_commit}...${snap.commit}`}>
              {copy.admin.compare}
            </a>
          </>
        )}
      </p>
      {newest?.content_sha256 === snap.sha256 ? (
        <p>{fill(copy.admin.unchanged, { version: newest.version })}</p>
      ) : (
        <form method="post" action={`${PATHS.admin}/${doc}`}>
          <input type="hidden" name="commit" value={snap.commit} />
          <input type="hidden" name="sha256" value={snap.sha256} />
          {newest && (
            <fieldset>
              <legend>{copy.admin.kind}</legend>
              <p>
                <input type="radio" id="minor" name="kind" value="minor" checked />{" "}
                <label for="minor">{copy.admin.minor}</label>
              </p>
              <p>
                <input type="radio" id="material" name="kind" value="material" />{" "}
                <label for="material">{copy.admin.material}</label>
              </p>
              <p>{fill(copy.admin.materialMoves, { count: moves })}</p>
            </fieldset>
          )}
          <button type="submit">
            {fill(copy.admin.publish, { version: (newest?.version ?? 0) + 1 })}
          </button>
        </form>
      )}
      <p>{fill(copy.admin.readingTime, { minutes: Math.ceil(snap.minReadSeconds / 60) })}</p>
      <div dangerouslySetInnerHTML={{ __html: snap.html }} />
    </>,
  );
}

agreements.get(PATHS.admin, async (c) => {
  const newest = await newestVersions(c.env.DB);
  const listChanged = await projectsChanged(
    newest.find((v) => v.projects_sha256 !== null)?.projects_sha256 ?? null,
  );
  return c.html(
    page(
      copy.admin.title,
      <>
        <h1>{copy.admin.title}</h1>
        <AlertsBanner trouble={c.var.alertsTrouble} />
        <p>{copy.admin.intro}</p>
        {listChanged && <p role="status">{copy.admin.projectsChanged}</p>}
        <ul>
          {REQUIRED_DOCS.map((doc) => {
            const v = newest.find((n) => n.doc_id === doc);
            return (
              <li>
                <strong>{copy.docNames[doc]}</strong>:{" "}
                {v ? versionLine(v) : copy.admin.notPublished}.{" "}
                <a href={`${PATHS.admin}/${doc}/check`}>{copy.admin.check}</a>
              </li>
            );
          })}
        </ul>
      </>,
    ),
  );
});

agreements.get(`${PATHS.admin}/:doc/check`, async (c) => {
  const doc = c.req.param("doc");
  if (!isDocId(doc)) return c.notFound();
  const [snap, state] = await Promise.all([snapshotNow(c, doc), stateOf(c.env.DB, doc)]);
  return c.html(checkPage(doc, snap, state));
});

// Publishes exactly what the admin checked: the source is read again, and a different
// commit or text sends them back to check it.
agreements.post(`${PATHS.admin}/:doc`, async (c) => {
  const doc = c.req.param("doc");
  if (!isDocId(doc)) return c.notFound();
  const db = c.env.DB;
  const body = await c.req.parseBody();
  const snap = await snapshotNow(c, doc);
  if (body.commit !== snap.commit || body.sha256 !== snap.sha256) {
    return c.html(checkPage(doc, snap, await stateOf(db, doc), true), 409);
  }
  const githubId = c.var.githubId;
  const ts = new Date().toISOString();
  const request = { doc, snapshot: snap, material: body.kind === "material", githubId, ts };
  const outcome = await withAudit(db, ts, publishReads(db, doc, githubId), (results) =>
    decidePublish(db, request, results),
  );
  if (outcome.kind === "unchanged")
    return c.html(checkPage(doc, snap, await stateOf(db, doc)), 409);
  return c.redirect(PATHS.admin, 303);
});
