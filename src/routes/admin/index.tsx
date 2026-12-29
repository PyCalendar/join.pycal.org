import { Hono } from "hono";
import { PATHS } from "../../config";
import { copy } from "../../copy";
import { type Admin, type AdminSection, requireAdmin } from "../../lib/admin";
import { GitHubError } from "../../lib/github";
import { sessionOrNotFound } from "../../lib/session";
import { HiddenEmailError } from "../../lib/snapshot";
import { AdminBanners, adminPage, messagePage, page } from "../../views/Layout";
import { Rows, Tile } from "../../views/Parts";
import { agreements } from "./agreements";
import { bans } from "./bans";
import { gate } from "./gate";
import { people } from "./people";
import { security } from "./security";

/** Every admin page, behind the admin check: anyone else gets a plain 404 (plan 3.26, 2). */
export const admin = new Hono<Admin>();

const SECTIONS: AdminSection[] = [
  { at: "admin", title: copy.admin.title },
  { at: "gate", title: copy.gate.title },
  { at: "security", title: copy.security.title },
  { at: "people", title: copy.people.title },
  { at: "bans", title: copy.bans.title },
  // Last, since every other section's path starts with this one.
  { at: "adminHome", title: copy.menu.admin },
];

// Only the admin sections: any other path stays a plain 404 with no D1 or GitHub call.
for (const section of SECTIONS) {
  const path = section.at === "adminHome" ? PATHS.adminHome : `${PATHS[section.at]}/*`;
  admin.use(path, sessionOrNotFound, requireAdmin(section));
}

// Where the menu's link leads: every section, with what it's for.
admin.get(PATHS.adminHome, (c) => {
  const t = copy.adminHome;
  return c.html(
    page(
      copy.menu.admin,
      <>
        <AdminBanners alerts={c.var.alertsTrouble} security={c.var.securityTrouble} />
        <Rows>
          {SECTIONS.filter((s) => s.at !== "adminHome").map(({ at, title }) => (
            <Tile doc href={PATHS[at]} name={title}>
              {t.sections[at as keyof typeof t.sections]}
            </Tile>
          ))}
        </Rows>
      </>,
      { ...adminPage("adminHome"), eyebrow: copy.site, lead: t.lead },
    ),
  );
});
admin.route("/", agreements);
admin.route("/", gate);
admin.route("/", security);
admin.route("/", people);
admin.route("/", bans);

/** The section `path` is in: only its pages reach the error handler below. */
function sectionOf(path: string): AdminSection {
  return SECTIONS.find((s) => path.startsWith(PATHS[s.at])) ?? (SECTIONS[0] as AdminSection);
}

// The one place an admin page turns a GitHub failure or a refused source into a page;
// anything else is a bug. The guard answers its own failures, so only owners get here.
admin.onError((err, c) => {
  const { at, title } = sectionOf(c.req.path);
  if (err instanceof HiddenEmailError) {
    return c.html(messagePage(title, copy.admin.emailHidden, adminPage(at)), 422);
  }
  if (!(err instanceof GitHubError)) throw err;
  return c.html(messagePage(title, copy.admin.githubFailed, adminPage(at)), 502);
});
