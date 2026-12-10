import { Hono } from "hono";
import { PATHS } from "../../config";
import { copy } from "../../copy";
import { type Admin, type AdminSection, requireAdmin } from "../../lib/admin";
import { GitHubError } from "../../lib/github";
import { requireSession } from "../../lib/session";
import { HiddenEmailError } from "../../lib/snapshot";
import { messagePage } from "../../views/Layout";
import { agreements } from "./agreements";
import { gate } from "./gate";
import { security } from "./security";

/** Every admin page, behind sign-in and the admin check. */
export const admin = new Hono<Admin>();

const SECTIONS: AdminSection[] = [
  { home: PATHS.admin, title: copy.admin.title },
  { home: PATHS.gate, title: copy.gate.title },
  { home: PATHS.security, title: copy.security.title },
];

// Only the admin sections: any other path stays a plain 404 with no D1 or GitHub call.
for (const section of SECTIONS) {
  admin.use(`${section.home}/*`, requireSession, requireAdmin(section));
}
admin.route("/", agreements);
admin.route("/", gate);
admin.route("/", security);

function titleFor(path: string): string {
  return SECTIONS.find((s) => path.startsWith(s.home))?.title ?? copy.admin.title;
}

// The one place an admin page turns a GitHub failure or a refused source into a page;
// anything else is a bug.
admin.onError((err, c) => {
  const title = titleFor(c.req.path);
  if (err instanceof HiddenEmailError) {
    return c.html(messagePage(title, copy.admin.emailHidden), 422);
  }
  if (!(err instanceof GitHubError)) throw err;
  return c.html(messagePage(title, copy.admin.githubFailed), 502);
});
