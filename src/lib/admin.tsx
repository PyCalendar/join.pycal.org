import { createMiddleware } from "hono/factory";
import { copy } from "../copy";
import { agreeLink, messagePage } from "../views/Layout";
import { hasAgreed, standing, standingReads } from "./agreement";
import { clockAt, isOrgOwner, joinApp } from "./github-app";
import { type AlertsTrouble, alertsTrouble, brokenRead } from "./matrix";
import { type SecurityTrouble, securityTrouble } from "./security";
import { type SignedIn, toSignIn, type WithEnv } from "./session";
import { SETTINGS, settingRead } from "./settings";
import { HOUR_MS } from "./time";

/** Admin pages need a sign-in this recent (plan 3.16). */
export const FRESH_SIGN_IN_MS = 2 * HOUR_MS;

/**
 * An admin's request: who they are, why alerts aren't reaching the room, if they aren't,
 * and what the security checks lack or found wrong with the room (plan 3.25).
 */
export interface Admin extends WithEnv {
  Variables: SignedIn["Variables"] & {
    alertsTrouble: AlertsTrouble;
    securityTrouble: SecurityTrouble;
  };
}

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
 * document has a version, when nobody can (plan 3.15 A1). The agreement batch also reads
 * whether alerts stopped working and the alert room's drift, for the admin pages' banners
 * (plan 3.23 c, 3.25). A GitHub failure throws GitHubError, for the admin router to answer.
 */
export function requireAdmin({ home, title }: AdminSection) {
  return createMiddleware<Admin>(async (c, next) => {
    const now = new Date();
    // An unreadable sign-in time counts as too old. A form can't be sent again after
    // signing in, so a POST comes back to the section's first page.
    if (!(now.getTime() - c.var.signedInAt.getTime() <= FRESH_SIGN_IN_MS)) {
      return toSignIn(c, c.req.method === "GET" ? c.req.path : home);
    }
    const githubId = c.var.githubId;
    const db = c.env.DB;
    const [broken, room, ...person] = await db.batch([
      brokenRead(db),
      settingRead(db, SETTINGS.roomCheck),
      ...standingReads(db, githubId, now.toISOString()),
    ]);
    const s = standing(person);
    if (s.versions !== null && !hasAgreed(s)) {
      return c.html(
        messagePage(
          title,
          <>
            {copy.admin.notAgreed} {agreeLink}
          </>,
        ),
        403,
      );
    }
    if (!(await isOrgOwner(joinApp(c.env), githubId, clockAt(now)))) {
      return c.html(messagePage(title, copy.admin.notAdmin), 403);
    }
    c.set("alertsTrouble", alertsTrouble(c.env, broken));
    c.set("securityTrouble", securityTrouble(c.env, room));
    await next();
  });
}
