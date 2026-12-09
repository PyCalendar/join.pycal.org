import { createMiddleware } from "hono/factory";
import { PATHS } from "../config";
import { copy } from "../copy";
import type { Env } from "../env";
import { page } from "../views/Layout";
import { hasAgreed, readStanding } from "./agreement";
import { isOrgOwner, isolateCache, joinApp } from "./github-app";
import type { SignedIn } from "./session";

function refused(message: string) {
  return page(copy.admin.title, <p>{message}</p>);
}

const ID_LIST = /^[1-9][0-9]*(\s*,\s*[1-9][0-9]*)*$/;

/** The GitHub ids in ADMIN_GITHUB_IDS. Throws on a malformed list, so a typo fails loudly. */
export function adminIds(env: Env): Set<number> {
  const raw = env.ADMIN_GITHUB_IDS.trim();
  if (raw === "") return new Set();
  if (!ID_LIST.test(raw)) {
    throw new Error("ADMIN_GITHUB_IDS must be GitHub ids separated by commas");
  }
  return new Set(raw.split(",").map(Number));
}

/**
 * Lets an admin through, checking from cheapest to dearest: the allowlist (no I/O),
 * then the agreement rule (one D1 batch), then GitHub, live on every request, saying
 * the person is an active owner of ORG. Admins agree to the rules like everyone else,
 * except before every document has a version, when nobody can (proposal for plan 3.15).
 * A GitHub failure throws GitHubError, for the admin router to answer.
 */
export const requireAdmin = createMiddleware<SignedIn>(async (c, next) => {
  const githubId = c.var.githubId;
  if (!adminIds(c.env).has(githubId)) return c.html(refused(copy.admin.notAdmin), 403);
  const s = await readStanding(c.env.DB, githubId);
  if (s.versions !== null && !hasAgreed(s)) {
    return c.html(
      page(
        copy.admin.title,
        <p>
          {copy.admin.notAgreed} <a href={PATHS.join}>{copy.status.agreeLink}</a>
        </p>,
      ),
      403,
    );
  }
  const clock = { now: new Date(), cache: isolateCache };
  if (!(await isOrgOwner(joinApp(c.env), githubId, clock))) {
    return c.html(refused(copy.admin.notAdmin), 403);
  }
  await next();
});
