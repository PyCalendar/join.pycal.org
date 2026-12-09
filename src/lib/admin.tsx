import { createMiddleware } from "hono/factory";
import { PATHS } from "../config";
import { copy } from "../copy";
import { page } from "../views/Layout";
import { hasAgreed, readStanding } from "./agreement";
import { isOrgOwner, isolateCache, joinApp } from "./github-app";
import { type SignedIn, toSignIn } from "./session";

/** Admin pages need a sign-in this recent (plan 3.16). */
export const FRESH_SIGN_IN_MS = 2 * 60 * 60 * 1000;

/** A part of the admin pages: where it starts, and the title its pages carry. */
export interface AdminSection {
  home: string;
  title: string;
}

/**
 * Lets an admin into `section`, checking from cheapest to dearest: a sign-in within
 * FRESH_SIGN_IN_MS (no I/O), then the agreement rule (one D1 batch), then GitHub
 * saying the person is an active owner of ORG (plan 3.16). Being an owner is what
 * makes an admin. Admins agree to the rules like everyone else, except before every
 * document has a version, when nobody can (plan 3.15 A1). A GitHub failure throws
 * GitHubError, for the admin router to answer.
 */
export function requireAdmin({ home, title }: AdminSection) {
  return createMiddleware<SignedIn>(async (c, next) => {
    const now = new Date();
    // An unreadable sign-in time counts as too old. A form can't be sent again after
    // signing in, so a POST comes back to the section's first page.
    if (!(now.getTime() - c.var.signedInAt.getTime() <= FRESH_SIGN_IN_MS)) {
      return toSignIn(c, c.req.method === "GET" ? c.req.path : home);
    }
    const githubId = c.var.githubId;
    const s = await readStanding(c.env.DB, githubId);
    if (s.versions !== null && !hasAgreed(s)) {
      return c.html(
        page(
          title,
          <p>
            {copy.admin.notAgreed} <a href={PATHS.join}>{copy.status.agreeLink}</a>
          </p>,
        ),
        403,
      );
    }
    if (!(await isOrgOwner(joinApp(c.env), githubId, { now, cache: isolateCache }))) {
      return c.html(page(title, <p>{copy.admin.notAdmin}</p>), 403);
    }
    await next();
  });
}
