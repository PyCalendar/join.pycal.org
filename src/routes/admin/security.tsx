import { type Context, Hono } from "hono";
import { PATHS } from "../../config";
import { copy, fillParts } from "../../copy";
import type { Env } from "../../env";
import type { Admin } from "../../lib/admin";
import { clockAt, orgInvitations, orgOwners, repoCollaborators } from "../../lib/github-app";
import { type RoomFlag, roomFlags } from "../../lib/matrix";
import {
  acceptedBaseline,
  type Checked,
  checkedOf,
  checksRead,
  expectedOwners,
  ownerDrift,
  parseBaseline,
  REPOS_PER_DAY,
  roomWatch,
  stateHasher,
  type Writers,
  writersOf,
} from "../../lib/security";
import { repoCheckKey, SETTINGS, settingWrite } from "../../lib/settings";
import { writeAs } from "../../lib/subjects";
import { AdminBanners, adminPage, page, problemPage } from "../../views/Layout";
import { Actions, Notice, Submit } from "../../views/Parts";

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

/** The alert room as it is now: how it drifted, or why it wasn't read. */
function roomNow(env: Env): Promise<RoomFlag[] | "skipped" | "failed"> {
  const watch = roomWatch(env);
  if (watch === null) return Promise.resolve("skipped");
  return settled(roomFlags(watch.config, watch.bot, watch.people));
}

security.get(PATHS.security, async (c) => {
  const t = copy.security;
  const { repos, checks } = await checkedNow(c.env.DB);
  return c.html(
    page(
      t.title,
      <>
        <AdminBanners alerts={c.var.alertsTrouble} security={c.var.securityTrouble} />
        {c.var.securityTrouble.drift !== null && (
          <form method="post" action={`${PATHS.security}/room-fixed`}>
            <Submit>{t.markFixed}</Submit>
          </form>
        )}
        <p>{t.intro}</p>
        <h2>{t.reposTitle}</h2>
        {repos.length > REPOS_PER_DAY && (
          <Notice role="status">{fillParts(t.notDaily, { count: repos.length })}</Notice>
        )}
        <ul>
          {repos.map(({ full_name: repo }) => {
            const kept = parseBaseline(checks[repoCheckKey(repo)]);
            return (
              <li>
                {kept === null
                  ? fillParts(t.noBaseline, { repo })
                  : fillParts(t.baseline, { repo, writers: kept.writers })}
              </li>
            );
          })}
        </ul>
        <form method="post" action={`${PATHS.security}/run`}>
          <Actions>
            <Submit primary>{t.run}</Submit>
          </Actions>
        </form>
      </>,
      adminPage("security"),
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
  const room = await roomNow(env);
  return c.html(
    page(
      t.title,
      <>
        <p>{t.runIntro}</p>
        <h2>{t.ownersTitle}</h2>
        {owners === null ? (
          <p>{t.skipped}</p>
        ) : owners === "failed" || drift === null ? (
          <p>{t.githubFailed}</p>
        ) : (
          <>
            <ul>
              {owners.map(({ id, login }) => (
                <li>{unexpected.has(id) ? fillParts(t.unexpectedOwner, { login }) : login}</li>
              ))}
            </ul>
            <p>{fillParts(t.missing, { count: drift.missing.length })}</p>
          </>
        )}
        {hash === null && (
          <>
            <h2>{t.reposTitle}</h2>
            <p>{t.skipped}</p>
          </>
        )}
        {repos.map(({ full_name: repo }, i) => {
          const found = writers[i];
          if (found === undefined) return null;
          const title = <h2>{fillParts(t.writers, { repo })}</h2>;
          if (found === "failed") {
            return (
              <section>
                {title}
                <p>{t.githubFailed}</p>
              </section>
            );
          }
          const kept = parseBaseline(checks[repoCheckKey(repo)]);
          return (
            <section>
              {title}
              <ul>
                {found.people.map((p) => (
                  <li>{fillParts(t.writer, { login: p.login, role: p.role_name })}</li>
                ))}
              </ul>
              {kept?.sha === found.sha ? (
                <p>{t.matches}</p>
              ) : (
                <>
                  <p>{kept === null ? fillParts(t.noBaseline, { repo }) : t.differs}</p>
                  <form method="post" action={`${PATHS.security}/accept`}>
                    <input type="hidden" name="repo" value={repo} />
                    <input type="hidden" name="sha" value={found.sha} />
                    <Submit>{t.accept}</Submit>
                  </form>
                </>
              )}
            </section>
          );
        })}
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
        <p>
          {room === "skipped"
            ? t.skipped
            : room === "failed"
              ? t.roomFailed
              : room.length === 0
                ? t.roomOk
                : room.map((flag) => t.roomFlags[flag]).join(", ")}
        </p>
        <p>
          <a href={PATHS.security}>{t.title}</a>
        </p>
      </>,
      adminPage("security"),
    ),
  );
});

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
