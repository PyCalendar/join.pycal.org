import { html } from "hono/html";
import type { Child } from "hono/jsx";
import {
  CONTACT_EMAIL,
  DOCS,
  JOIN_REPO,
  PATHS,
  PRIVACY_POLICY,
  PYCAL_PAGES,
  REQUIRED_DOCS,
  repoUrl,
} from "../config";
import { copy, fillParts, fillText } from "../copy";
import { assets } from "../generated/assets";
import type { Viewer } from "../lib/viewer";

/** The id of the page's main part, which the skip link goes to. */
const MAIN = "main";
/** pycal.org's `--off-white`, for the browser's own bar. */
const THEME_COLOR = "#f8f7f4";

/** The admin sections, in the order their menu shows them. */
const ADMIN_PAGES = {
  admin: copy.admin.title,
  gate: copy.gate.title,
  security: copy.security.title,
  people: copy.people.title,
  bans: copy.bans.title,
} as const;

type Page = keyof typeof PATHS;

/** The footer's columns: each label's page, in the order the wording lists them. */
const FOOTER = [
  {
    title: copy.footer.joinTitle,
    links: [
      ...linksTo(copy.menu.pages, PATHS),
      [repoUrl(JOIN_REPO), copy.footer.source] as [string, string],
    ],
  },
  { title: copy.footer.pycalTitle, links: linksTo(copy.footer.pycal, PYCAL_PAGES) },
  {
    title: copy.footer.rulesTitle,
    links: [
      ...REQUIRED_DOCS.map((doc): [string, string] => [DOCS[doc].link, copy.docNames[doc]]),
      [PRIVACY_POLICY, copy.footer.privacy] as [string, string],
    ],
  },
];

/** Each label with the address its key has in `pages`. */
function linksTo<K extends string>(labels: Record<K, string>, pages: Record<NoInfer<K>, string>) {
  return entries(labels).map(([key, label]): [string, string] => [pages[key], label]);
}

export interface ShellOptions {
  /** Whose page it is. Without one it's a public page, which never reads a cookie. */
  viewer?: Viewer;
  /** Which menu entry this page is, or is part of. */
  at?: Page;
  /** The page's title band, and what's below it. */
  header: Child;
  body?: Child;
  /** Whether the page says something went wrong, which its title then says first. */
  error?: boolean;
}

function MenuLink({ page, label, at }: { page: Page; label: string; at: Page | undefined }) {
  return (
    <li>
      <a href={PATHS[page]} aria-current={page === at ? "page" : undefined}>
        {label}
      </a>
    </li>
  );
}

function entries<K extends string>(labels: Record<K, string>) {
  return Object.entries(labels) as [K, string][];
}

/** The site's menu. Signed-in pages add signing out, and for owners the admin pages. */
function Menu({ viewer, at }: { viewer: Viewer | undefined; at: Page | undefined }) {
  // The page the admin link leads to lists the sections itself, so it has no menu of them.
  const inAdmin = at !== undefined && at in ADMIN_PAGES;
  return (
    <>
      <nav class="join-nav" aria-label={copy.menu.label}>
        <div class="container join-nav-inner">
          <Logo look="nav-logo" />
          <ul class="join-nav-links">
            {entries(copy.menu.pages).map(([page, label]) => (
              <MenuLink page={page} label={label} at={at} />
            ))}
            {viewer?.owner && (
              <li>
                <a
                  href={PATHS.adminHome}
                  aria-current={at === "adminHome" ? "page" : inAdmin ? "true" : undefined}
                >
                  {copy.menu.admin}
                </a>
              </li>
            )}
            {viewer && (
              <li>
                <form method="post" action={PATHS.logout}>
                  <button type="submit" class="nav-button">
                    {copy.menu.signOut}
                  </button>
                </form>
              </li>
            )}
          </ul>
        </div>
      </nav>
      {inAdmin && (
        <nav class="join-nav join-nav--admin" aria-label={copy.menu.adminLabel}>
          <div class="container join-nav-inner">
            <ul class="join-nav-links">
              {entries(ADMIN_PAGES).map(([page, label]) => (
                <MenuLink page={page} label={label} at={at} />
              ))}
            </ul>
          </div>
        </nav>
      )}
    </>
  );
}

/** The site's name, which leads to its home page. `look` is the class for where it is. */
function Logo({ look }: { look: "nav-logo" | "footer-logo" }) {
  return (
    <a class={look} href="/">
      pycal <span>join</span>
    </a>
  );
}

/** The address to write to, as a link. */
export const emailLink = <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>;

/** The privacy policy, as a link inside a sentence. */
export const privacyLink = <a href={PRIVACY_POLICY}>{copy.footer.privacyLink}</a>;

/** Laid out as pycal.org's, with this site's pages first. */
function Footer() {
  const t = copy.footer;
  return (
    <footer>
      <div class="container">
        <div class="footer-grid">
          <div class="footer-brand">
            <Logo look="footer-logo" />
            <p>{t.about}</p>
          </div>
          {FOOTER.map(({ title, links }) => (
            <div class="footer-col">
              <h2>{title}</h2>
              <ul>
                {links.map(([href, label]) => (
                  <li>
                    <a href={href}>{label}</a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <div class="footer-bottom">
          <p>{fillParts(t.questions, { email: emailLink })}</p>
        </div>
      </div>
    </footer>
  );
}

/** A whole page in pycal.org's look. */
export function shell(title: string, { viewer, at, header, body, error }: ShellOptions) {
  return html`<!DOCTYPE html>${(
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>
          {fillText(error ? copy.titles.error : copy.titles.page, { title, site: copy.site })}
        </title>
        <meta name="theme-color" content={THEME_COLOR} />
        <link rel="icon" href={assets.icon} type="image/png" />
        {assets.fonts.map((font) => (
          <link rel="preload" href={font} as="font" type="font/woff2" crossorigin="anonymous" />
        ))}
        {assets.stylesheets.map((sheet) => (
          <link rel="stylesheet" href={sheet} />
        ))}
      </head>
      <body class="join">
        <a class="skip-link" href={`#${MAIN}`}>
          {copy.menu.skip}
        </a>
        <Menu viewer={viewer} at={at} />
        <main id={MAIN} tabindex={-1}>
          {header}
          {body}
        </main>
        <Footer />
      </body>
    </html>
  )}`;
}
