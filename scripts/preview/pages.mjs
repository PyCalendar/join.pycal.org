// What looking at the pages in a browser (serve.mjs) and taking screenshots of them
// (run.mjs) share.
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ORIGIN, signIn } from "./site.mjs";
import { GROUPS } from "./states.mjs";

export const ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const BUILD_DIR = join(ROOT, "dist", "preview");
const TYPES = {
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

/** The site's answer to one request, with `who` signed in. */
export async function ask(site, path, who, init = {}) {
  const headers = { ...init.headers, origin: ORIGIN };
  if (who !== undefined) headers.cookie = await signIn(site.db, who);
  return site.mf.dispatchFetch(`${ORIGIN}${path}`, { ...init, redirect: "manual", headers });
}

/** The site's answer for a state, asked the way a browser would. */
export async function answer(site, { path, who, form }) {
  let init;
  if (form !== undefined) {
    const fields =
      typeof form === "function" ? form(await (await ask(site, path, who)).text()) : form;
    init = { method: "POST", body: new URLSearchParams(fields) };
  }
  const res = await ask(site, path, who, init);
  return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
}

/** A file under public/assets/, or null when there's none at `pathname`. */
export function asset(pathname) {
  const file = join(ROOT, "public", pathname);
  if (!pathname.startsWith("/assets/") || !existsSync(file)) return null;
  return {
    contentType: TYPES[extname(file)] ?? "application/octet-stream",
    body: readFileSync(file),
  };
}

export const escapeHtml = (text) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

/** `items` under the gallery's headings, leaving out the headings that have none. */
export function grouped(items, nameOf) {
  return GROUPS.map(([title, starts], i) => ({
    title,
    id: `group-${i}`,
    items: items.filter((item) => starts.test(nameOf(item))),
  })).filter((g) => g.items.length > 0);
}

/** Every state's name as a link, under its group's heading. */
export function contents(groups, stateOf, hrefOf) {
  const lists = groups.map(({ title, items }) => {
    const links = items.map(stateOf).map((s) => {
      return `<li><a href="${hrefOf(s)}">${escapeHtml(s.shows)}</a></li>`;
    });
    return `<li><strong>${title}</strong><ul>${links.join("")}</ul></li>`;
  });
  return `<nav><ul>${lists.join("")}</ul></nav>`;
}

/** A page of the preview itself, not of the site. */
export function previewPage(body, css = "") {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Page previews</title><style>body{font:16px/1.5 system-ui;margin:2rem;background:#eee}nav ul{columns:3 18rem;list-style:none;padding:0}nav li{break-inside:avoid}nav li ul{columns:1;margin-bottom:1rem;padding-left:1rem}${css}</style><h1>Page previews</h1>${body}</html>`;
}
