import { type Context, Hono } from "hono";
import { PATHS } from "../../config";
import { copy, fillParts } from "../../copy";
import type { Env } from "../../env";
import type { Admin } from "../../lib/admin";
import { clockAt, orgInvitations, orgOwners, repoCollaborators } from "../../lib/github-app";
import { type RoomNow, roomNow } from "../../lib/matrix";
import {
  acceptedBaseline,
  type Baseline,
  type Checked,
  checkedOf,
  checksRead,
  expectedOwners,
  ownerDrift,
  parseBaseline,
  REPOS_PER_DAY,
  type RoomDrift,
  roomWatch,
  stateHasher,
  type Writers,
  writersOf,
} from "../../lib/security";
import { repoCheckKey, SETTINGS, settingWrite } from "../../lib/settings";
import { writeAs } from "../../lib/subjects";
import { utcDateTime } from "../../lib/time";
import { AdminBanners, adminPage, page, problemPage } from "../../views/Layout";
import { Actions, ButtonLink, Fold, Notice, Rows, Submit, Table } from "../../views/Parts";

/** The security checks' page (plan 3.25, 3.1). */
export const security = new Hono<Admin>();

/** The watched repos and every check's row, as they are now. */
async function checkedNow(db: D1Database): Promise<Checked> {
  return checkedOf(await checksRead(db).all());
}

/** Back to the security page after a change. */
function backToSecurity(c: Context<Admin>) {
  return c.redirect(PATHS.security, 303);
}

/** What a read found, or "failed" when it threw, so the page shows the rest. */
function settled<T>(read: Promise<T>): Promise<T | "failed"> {
  return read.catch(() => "failed" as const);
}

/** The alert room as it is now, or why it wasn't read. */
function roomFound(env: Env): Promise<RoomNow | "skipped" | "failed"> {
  const watch = roomWatch(env);
  if (watch === null) return Promise.resolve("skipped");
  return settled(roomNow(watch.config, watch.bot, watch.people));
}

/** The button that runs every check, with what that does. */
function RunForm() {
  const t = copy.security;
  return (
    <form method="post" action={`${PATHS.security}/run`}>
      <Actions>
        <Submit primary>{t.run}</Submit>
        <span class="tile-text">{t.runMeans}</span>
      </Actions>
    </form>
  );
}

/** How the alert room differs from how it should be, what to do about it, and the button to say it's done. */
function RoomDrifted({ drift }: { drift: RoomDrift }) {
  const t = copy.security;
  return (
    <>
      <h2>{t.driftTitle}</h2>
      <p>{fillParts(t.driftSince, { date: utcDateTime(drift.since) })}</p>
      <ul>
        {drift.flags.map((flag) => (
          <li>{t.roomFixes[flag]}</li>
        ))}
      </ul>
      <form method="post" action={`${PATHS.security}/room-fixed`}>
        <Actions>
          <Submit>{t.markFixed}</Submit>
          <span class="tile-text">{t.markFixedMeans}</span>
        </Actions>
      </form>
    </>
  );
}

security.get(PATHS.security, async (c) => {
  const t = copy.security;
  const { repos, checks } = await checkedNow(c.env.DB);
  const { drift, ...trouble } = c.var.securityTrouble;
  return c.html(
    page(
      t.title,
      <>
        {/* The room's drift has its own part below, which says what to do about it. */}
        <AdminBanners alerts={c.var.alertsTrouble} security={{ ...trouble, drift: null }} />
        {drift !== null && <RoomDrifted drift={drift} />}
        <h2>{t.checksTitle}</h2>
        <dl class="terms">
          {Object.values(t.checks).map((check) => (
            <>
              <dt>{check.name}</dt>
              <dd>
                {check.looks} {check.change}
              </dd>
            </>
          ))}
        </dl>
        <RunForm />
        <h2>{t.reposTitle}</h2>
        <p>{t.reposIntro}</p>
        {repos.length > REPOS_PER_DAY && (
          <Notice role="status">{fillParts(t.notDaily, { count: repos.length })}</Notice>
        )}
        <Table name={t.reposTitle} head={[t.repoHead, t.writersHead, t.stateHead]}>
          {repos.map(({ full_name: repo }) => {
            const kept = parseBaseline(checks[repoCheckKey(repo)]);
            return (
              <tr>
                <th scope="row">{repo}</th>
                <td>{kept === null ? t.unknown : kept.writers}</td>
                <td>
                  {kept === null ? t.noBaseline : kept.seen === kept.sha ? t.accepted : t.changed}
                </td>
              </tr>
            );
          })}
        </Table>
      </>,
      { ...adminPage("security"), lead: t.intro },
    ),
  );
});

// Runs every check live and shows what it found, logins included, to the admin only.
// Nothing is stored: accepting a baseline is its own step.
security.post(`${PATHS.security}/run`, async (c) => {
  const env = c.env;
  const t = copy.security;
  const clock = clockAt();
  const { repos, checks } = await checkedNow(env.DB);
  const expected = expectedOwners(env);
  const owners = expected instanceof Set ? await settled(orgOwners(env, clock)) : null;
  const drift =
    owners === null || owners === "failed" || !(expected instanceof Set)
      ? null
      : ownerDrift(owners, expected);
  const unexpected = new Set(drift?.unexpected.map((o) => o.id));
  const hash = stateHasher(env);
  // Each repo on its own, with a token for it alone, so one GitHub can't read leaves the
  // others usable.
  const writers: (Writers | "failed")[] = [];
  if (hash !== null) {
    for (const repo of repos) {
      writers.push(
        await settled(repoCollaborators(env, repo, clock).then((l) => writersOf(l, hash))),
      );
    }
  }
  const invitations = await settled(orgInvitations(env, clock));
  const room = await roomFound(env);
  return c.html(
    page(
      t.title,
      <>
        <h2>{t.ownersTitle}</h2>
        {owners === null ? (
          <p>{t.skipped}</p>
        ) : owners === "failed" || drift === null ? (
          <p>{t.githubFailed}</p>
        ) : (
          <>
            <p>
              {unexpected.size === 0 && drift.missing.length === 0 ? t.ownersOk : t.ownersDiffer}
            </p>
            <ul>
              {owners.map(({ id, login }) => (
                <li>{unexpected.has(id) ? fillParts(t.unexpectedOwner, { login }) : login}</li>
              ))}
            </ul>
            {drift.missing.length > 0 && (
              <p>{fillParts(t.missing, { count: drift.missing.length })}</p>
            )}
          </>
        )}
        <h2>{t.invitationsTitle}</h2>
        <p>
          {invitations === "failed"
            ? t.githubFailed
            : fillParts(t.invitations, {
                owners: invitations.owners.length,
                others: invitations.others.length,
              })}
        </p>
        <h2>{t.roomTitle}</h2>
        <RoomResult room={room} />
        <h2>{t.reposTitle}</h2>
        {hash === null ? (
          <p>{t.skipped}</p>
        ) : (
          <>
            <p>{t.writersIntro}</p>
            <Rows>
              {repos.map(({ full_name: repo }, i) => {
                const found = writers[i] ?? "failed";
                const kept = parseBaseline(checks[repoCheckKey(repo)]);
                return <WritersFound repo={repo} found={found} kept={kept} />;
              })}
            </Rows>
          </>
        )}
        <Actions>
          <ButtonLink href={PATHS.security}>{t.back}</ButtonLink>
        </Actions>
      </>,
      { ...adminPage("security"), heading: t.resultsTitle, lead: t.runIntro },
    ),
  );
});

/** What the room check found: that it's as it should be, or what to fix and who it's about. */
function RoomResult({ room }: { room: RoomNow | "skipped" | "failed" }) {
  const t = copy.security;
  if (room === "skipped") return <p>{t.skipped}</p>;
  if (room === "failed") return <p>{t.roomFailed}</p>;
  if (room.flags.length === 0) return <p>{t.roomOk}</p>;
  return (
    <ul>
      {/* Who is in the room is said by name, below. */}
      {room.flags
        .filter((flag) => flag !== "people")
        .map((flag) => (
          <li>{t.roomFixes[flag]}</li>
        ))}
      {room.strangers.length > 0 && (
        <li>{fillParts(t.strangers, { people: room.strangers.join(", ") })}</li>
      )}
      {room.absent.length > 0 && <li>{fillParts(t.absent, { people: room.absent.join(", ") })}</li>}
    </ul>
  );
}

/** Who can write to one repo: open when an admin has something to look at, folded otherwise. */
function WritersFound({
  repo,
  found,
  kept,
}: {
  repo: string;
  found: Writers | "failed";
  kept: Baseline | null;
}) {
  const t = copy.security;
  const title = <h2>{repo}</h2>;
  if (found === "failed") {
    return (
      <Fold title={title} note={t.githubFailed} open>
        <p>{t.tryAgain}</p>
      </Fold>
    );
  }
  const same = kept?.sha === found.sha;
  return (
    <Fold
      title={title}
      note={same ? t.accepted : kept === null ? t.noBaseline : t.differs}
      open={!same}
    >
      <ul>
        {found.people.map((p) => (
          <li>{fillParts(t.writer, { login: p.login, role: p.role_name })}</li>
        ))}
      </ul>
      {!same && (
        <form method="post" action={`${PATHS.security}/accept`}>
          <input type="hidden" name="repo" value={repo} />
          <input type="hidden" name="sha" value={found.sha} />
          <Actions>
            <Submit>{t.accept}</Submit>
            <span class="tile-text">{t.acceptMeans}</span>
          </Actions>
        </form>
      )}
    </Fold>
  );
}

// Accepts who can write to a repo as expected, exactly as the admin saw them: they
// are read again, and a different answer sends the admin back to run the checks.
security.post(`${PATHS.security}/accept`, async (c) => {
  const body = await c.req.parseBody();
  const db = c.env.DB;
  const repo = (await checkedNow(db)).repos.find((r) => r.full_name === body.repo);
  const hash = stateHasher(c.env);
  if (repo === undefined || hash === null) return c.notFound();
  const now = new Date();
  const found = await writersOf(await repoCollaborators(c.env, repo, clockAt(now)), hash);
  if (found.sha !== body.sha) {
    return c.html(
      problemPage(copy.security.title, PATHS.security, copy.security.moved, adminPage("security")),
      409,
    );
  }
  await writeAs(
    db,
    c.var.githubId,
    now.toISOString(),
    {
      action: "security.baseline_accepted",
      data: { repo: repo.full_name, writers: found.writers },
    },
    [settingWrite(db, repoCheckKey(repo.full_name), acceptedBaseline(found))],
  );
  return backToSecurity(c);
});

// Clears the alert room's drift once an admin has fixed it. A room still drifting is
// found again by the next daily check.
security.post(`${PATHS.security}/room-fixed`, async (c) => {
  const db = c.env.DB;
  await writeAs(
    db,
    c.var.githubId,
    new Date().toISOString(),
    { action: "security.room_drift_fixed" },
    [settingWrite(db, SETTINGS.roomCheck, null)],
  );
  return backToSecurity(c);
});
