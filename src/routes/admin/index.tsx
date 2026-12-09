import { Hono } from "hono";
import { PATHS } from "../../config";
import { copy } from "../../copy";
import { requireAdmin } from "../../lib/admin";
import { GitHubError } from "../../lib/github";
import { requireSession, type SignedIn } from "../../lib/session";
import { HiddenEmailError } from "../../lib/snapshot";
import { page } from "../../views/Layout";
import { agreements } from "./agreements";

/** Every admin page, behind sign-in and the admin check. */
export const admin = new Hono<SignedIn>();

// Only the admin paths: any other path stays a plain 404 with no D1 or GitHub call.
admin.use(`${PATHS.admin}/*`, requireSession, requireAdmin);
admin.route("/", agreements);

// The one place an admin page turns a GitHub failure or a refused source into a page;
// anything else is a bug.
admin.onError((err, c) => {
  if (err instanceof HiddenEmailError) {
    return c.html(page(copy.admin.title, <p>{copy.admin.emailHidden}</p>), 422);
  }
  if (!(err instanceof GitHubError)) throw err;
  return c.html(page(copy.admin.title, <p>{copy.admin.githubFailed}</p>), 502);
});
