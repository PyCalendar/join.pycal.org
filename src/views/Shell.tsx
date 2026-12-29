import { html } from "hono/html";
import type { Child } from "hono/jsx";
import { CONTACT_EMAIL, DOCS, PATHS, PRIVACY_POLICY, PYCAL_PAGES, SITE_URL } from "../config";
import { copy, fillText } from "../copy";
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

const entries = <K extends string>(labels: Record<K, string>) =>
  Object.entries(labels) as [K, string][];

/** The site's menu. Signed-in pages add signing out, and for owners the admin pages. */
function Menu({ viewer, at }: { viewer: Viewer | undefined; at: Page | undefined }) {
  const inAdmin = at !== undefined && at in ADMIN_PAGES;
  return (
    <>
      <nav class="join-nav" aria-label={copy.menu.label}>
        <div class="container join-nav-inner">
          <a class="nav-logo" href="/">
            pycal <span>join</span>
          </a>
          <ul class="join-nav-links">
            {entries(copy.menu.pages).map(([page, label]) => (
              <MenuLink page={page} label={label} at={at} />
            ))}
            {viewer?.owner && (
              <li>
                <a href={PATHS.admin} aria-current={inAdmin ? "true" : undefined}>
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

function FooterColumn({ title, links }: { title: string; links: [string, string][] }) {
  return (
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
  );
}

function Footer() {
  const t = copy.footer;
  const legal = {
    coc: DOCS.coc.link,
    aiPolicy: DOCS["ai-policy"].link,
    privacy: PRIVACY_POLICY,
  };
  return (
    <footer>
      <div class="container">
        <div class="footer-grid">
          <div class="footer-brand">
            <a class="footer-logo" href={SITE_URL}>
              pycal
            </a>
            <p>{t.about}</p>
          </div>
          <FooterColumn
            title={t.siteTitle}
            links={entries(copy.menu.pages).map(([page, label]) => [PATHS[page], label])}
          />
          <FooterColumn
            title={t.pycalTitle}
            links={entries(t.pycal).map(([page, label]) => [PYCAL_PAGES[page], label])}
          />
          <FooterColumn
            title={t.legalTitle}
            links={entries(t.legal).map(([page, label]) => [legal[page], label])}
          />
        </div>
        <div class="footer-bottom">
          <p>
            <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
          </p>
        </div>
      </div>
    </footer>
  );
}

/** A whole page in pycal.org's look (plan 3.33, B). */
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
