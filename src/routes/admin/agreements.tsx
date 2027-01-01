import { type Context, Hono } from "hono";
import {
  DOCS,
  type DocId,
  PATHS,
  REQUIRED_DOCS,
  RULE_DATES_PATH,
  RULE_DATES_URL,
  repoUrl,
} from "../../config";
import { copy, fillParts } from "../../copy";
import type { Admin } from "../../lib/admin";
import { countActive } from "../../lib/agreement";
import { withAudit } from "../../lib/audit";
import { docParam } from "../../lib/documents";
import { clockAt, joinApp } from "../../lib/github-app";
import {
  decidePublish,
  newestVersions,
  publishReads,
  type StoredVersion,
} from "../../lib/publishing";
import { seeOther } from "../../lib/redirect";
import { type Snapshot, takeSnapshot } from "../../lib/snapshot";
import { utcDateTime } from "../../lib/time";
import { AdminBanners, adminPage, page, versionLine } from "../../views/Layout";
import { ButtonLink, DocText, Hidden, Row, Rows, Submit } from "../../views/Parts";

export const agreements = new Hono<Admin>();

function snapshotNow(c: Context<Admin>, doc: DocId): Promise<Snapshot> {
  return takeSnapshot(joinApp(c.env), doc, clockAt());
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
  problem?: string,
) {
  const { repo } = DOCS[doc].source;
  const commit = <code>{snap.commit.slice(0, 7)}</code>;
  return page(
    copy.admin.title,
    <>
      <p>
        {fillParts(copy.admin.source, { repo, commit, date: utcDateTime(snap.committedAt) })}
        {newest && newest.source_commit !== snap.commit && (
          <>
            {" "}
            <a href={`${repoUrl(repo)}/compare/${newest.source_commit}...${snap.commit}`}>
              {copy.admin.compare}
            </a>
          </>
        )}
      </p>
      <p>{fillParts(copy.admin.readingTime, { minutes: Math.ceil(snap.minReadSeconds / 60) })}</p>
      <DocText html={snap.html} />
      {newest?.content_sha256 === snap.sha256 ? (
        <p>{fillParts(copy.admin.unchanged, { version: newest.version })}</p>
      ) : (
        <form method="post" action={`${PATHS.admin}/${doc}`} class="agree">
          <Hidden fields={{ commit: snap.commit, sha256: snap.sha256 }} />
          {newest && (
            <fieldset>
              <legend>{copy.admin.kind}</legend>
              <div class="tick tick-row">
                <input type="radio" id="minor" name="kind" value="minor" required />
                <label for="minor">{copy.admin.minor}</label>
              </div>
              <div class="tick tick-row">
                <input type="radio" id="material" name="kind" value="material" required />
                <label for="material">{copy.admin.material}</label>
              </div>
              <p>{fillParts(copy.admin.materialMoves, { count: moves })}</p>
              <p>
                {fillParts(copy.admin.startDates, {
                  file: <a href={RULE_DATES_URL}>{RULE_DATES_PATH}</a>,
                })}
              </p>
            </fieldset>
          )}
          <Submit primary>
            {fillParts(copy.admin.publish, { version: (newest?.version ?? 0) + 1 })}
          </Submit>
        </form>
      )}
    </>,
    {
      ...adminPage("admin"),
      heading: copy.docNames[doc],
      problem: problem === undefined ? undefined : { message: problem },
    },
  );
}

agreements.get(PATHS.admin, async (c) => {
  const newest = await newestVersions(c.env.DB);
  return c.html(
    page(
      copy.admin.title,
      <>
        <AdminBanners alerts={c.var.alertsTrouble} security={c.var.securityTrouble} />
        <p>{copy.admin.intro}</p>
        <Rows>
          {REQUIRED_DOCS.map((doc) => {
            const v = newest.find((n) => n.doc_id === doc);
            return (
              <Row name={copy.docNames[doc]}>
                <p>{v ? versionLine(v) : copy.admin.notPublished}</p>
                <ButtonLink href={`${PATHS.admin}/${doc}/check`}>{copy.admin.check}</ButtonLink>
              </Row>
            );
          })}
        </Rows>
      </>,
      adminPage("admin"),
    ),
  );
});

agreements.get(`${PATHS.admin}/:doc/check`, async (c) => {
  const doc = docParam(c);
  if (doc === null) return c.notFound();
  const [snap, state] = await Promise.all([snapshotNow(c, doc), stateOf(c.env.DB, doc)]);
  return c.html(checkPage(doc, snap, state));
});

// Publishes exactly what the admin checked: the source is read again, and a different
// commit or text sends them back to check it.
agreements.post(`${PATHS.admin}/:doc`, async (c) => {
  const doc = docParam(c);
  if (doc === null) return c.notFound();
  const db = c.env.DB;
  const body = await c.req.parseBody();
  const snap = await snapshotNow(c, doc);
  const state = await stateOf(db, doc);
  const checkAgain = (status: 400 | 409, problem?: string) =>
    c.html(checkPage(doc, snap, state, problem), status);
  if (body.commit !== snap.commit || body.sha256 !== snap.sha256) {
    return checkAgain(409, copy.admin.moved);
  }
  // The first version has nobody to ask again, so its form doesn't ask.
  if (state.newest !== undefined && body.kind !== "minor" && body.kind !== "material") {
    return checkAgain(400, copy.admin.kindMissing);
  }
  const githubId = c.var.githubId;
  const ts = new Date().toISOString();
  const request = { doc, snapshot: snap, material: body.kind === "material", githubId, ts };
  const outcome = await withAudit(db, ts, publishReads(db, doc, githubId), (results) =>
    decidePublish(db, request, results),
  );
  if (outcome.kind === "unchanged") return checkAgain(409);
  return seeOther(c, PATHS.admin);
});
