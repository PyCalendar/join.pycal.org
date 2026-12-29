import { createMiddleware } from "hono/factory";
import { PATHS } from "../config";
import { copy } from "../copy";
import type { Env } from "../env";
import { adminPage, agreeLink, messagePage } from "../views/Layout";
import { hasAgreed, standing, standingReads } from "./agreement";
import { GitHubError } from "./github";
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

/** A part of the admin pages: its menu entry, and the title its pages carry. */
export interface AdminSection {
  at: "adminHome" | "admin" | "gate" | "security" | "people" | "bans";
  title: string;
}

/**
 * Whether GitHub confirms `githubId` as an active owner of ORG now. When GitHub can't
 * answer, nobody is confirmed: the failure is logged without the id and not cached, so
 * the next request asks again (plan 3.26, 2, decision 2).
 */
async function confirmedOwner(env: Env, githubId: number, now: Date): Promise<boolean> {
  try {
    return await isOrgOwner(joinApp(env), githubId, clockAt(now));
  } catch (err) {
    if (!(err instanceof GitHubError)) throw err;
    console.warn(`admin owner check: ${err.message}`);
    return false;
  }
}

/**
 * Lets an admin into `section` (plan 3.26, 2, replacing the 3.16 order). Being an owner
 * is what makes an admin, so that comes first: anyone GitHub doesn't confirm as an active
 * owner of ORG gets the plain 404 of an unknown path, and no response to them carries
 * admin content. A "no" is cached (plan 3.16). Then, for owners only, a sign-in within
 * FRESH_SIGN_IN_MS, then the agreement rule (one D1 batch). Admins agree to the rules
 * like everyone else, except before every document has a version, when nobody can (plan
 * 3.15 A1). The agreement batch also reads whether alerts stopped working and the alert
 * room's drift, for the admin pages' banners (plan 3.23 c, 3.25).
 */
export function requireAdmin({ at, title }: AdminSection) {
  return createMiddleware<Admin>(async (c, next) => {
    const now = new Date();
    const githubId = c.var.githubId;
    if (!(await confirmedOwner(c.env, githubId, now))) return c.notFound();
    // An unreadable sign-in time counts as too old. A form can't be sent again after
    // signing in, so a POST comes back to the section's first page.
    if (!(now.getTime() - c.var.signedInAt.getTime() <= FRESH_SIGN_IN_MS)) {
      return toSignIn(c, c.req.method === "GET" ? c.req.path : PATHS[at]);
    }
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
          adminPage(at),
        ),
        403,
      );
    }
    c.set("alertsTrouble", alertsTrouble(c.env, broken));
    c.set("securityTrouble", securityTrouble(c.env, room));
    await next();
  });
}
