// Plan 3.33: every page has the site's layout, and nothing the design rules out.
import { afterEach, describe, expect, it, vi } from "vitest";
import checksYml from "../content/checks.yml?raw";
import headersFile from "../public/_headers?raw";
import joinCss from "../public/assets/css/join.css?raw";
import SOURCE from "../public/assets/pycal/SOURCE.json";
import { PATHS } from "../src/config";
import { assets } from "../src/generated/assets";
import { sha256Hex } from "../src/lib/crypto";
import { OWN_PAGE } from "../src/lib/session";
import { serverErrorPage } from "../src/views/Layout";
import { get } from "./helpers";
import { type Rendered, renderedPages } from "./rendered";

afterEach(() => vi.restoreAllMocks());

/** What join.css may weigh, in bytes (plan 3.33, decision 4). */
const CSS_BUDGET = 8192;
const CSP =
  "default-src 'self'; script-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const count = (body: string, what: RegExp) => [...body.matchAll(what)].length;

/** Every page, the one a bug answers with included. */
async function allPages(): Promise<Rendered[]> {
  const body = String(await serverErrorPage());
  const broken = { title: "a bug", status: 500, headers: new Headers(), body };
  return [...(await renderedPages()), broken].filter((p) => p.body !== "");
}

describe("every page", () => {
  it("has the layout: a skip link first, one main part, one heading, the menu and the footer", async () => {
    for (const { title, body } of await allPages()) {
      expect(body, title).toMatch(/<html lang="en">/);
      expect(body, title).toMatch(/<body class="join"><a class="skip-link" href="#main">/);
      expect(count(body, /<main id="main"/g), title).toBe(1);
      expect(count(body, /<h1[ >]/g), title).toBe(1);
      expect(count(body, /<nav class="join-nav"/g), title).toBe(1);
      expect(count(body, /<footer>/g), title).toBe(1);
      for (const sheet of assets.stylesheets) {
        expect(body, title).toContain(`<link rel="stylesheet" href="${sheet}"/>`);
      }
    }
  });

  it("has no script, no inline style, and loads nothing from another site", async () => {
    for (const { title, body } of await allPages()) {
      expect(body, title).not.toMatch(/<script|<style|<iframe|\sstyle=/);
      expect(body, title).not.toMatch(/<(?:link|img)[^>]*(?:href|src)="(?:https?:)?\/\//);
    }
  });

  it("says one problem at most, first in its title, and points at the field", async () => {
    const pages = await allPages();
    const withProblem = pages.filter((p) => p.body.includes('role="alert"'));
    expect(withProblem.length).toBeGreaterThan(0);
    for (const { title, body } of withProblem) {
      expect(count(body, /role="alert"/g), title).toBe(1);
      expect(count(body, /autofocus/g), title).toBe(1);
      expect(title).toMatch(/^Error: /);
      const field = /role="alert"[\s\S]*?<a href="#([^"]+)"/.exec(body)?.[1];
      if (field) expect(body, title).toContain(`id="${field}"`);
    }
    for (const { title, body } of pages) {
      for (const [, id] of body.matchAll(/aria-describedby="([^"]+)"/g)) {
        expect(body, title).toContain(`id="${id}"`);
      }
    }
  });

  it("has button labels short enough for a phone", async () => {
    const max = Number(/^buttonMaxChars: (\d+)$/m.exec(checksYml)?.[1]);
    expect(max).toBeGreaterThan(0);
    const button = /<button[^>]*>([^<]*)<\/button>|<a class="btn[^>]*>([^<]*)<\/a>/g;
    for (const { title, body } of await allPages()) {
      for (const [, sent, linked] of body.matchAll(button)) {
        const label = (sent ?? linked ?? "").replaceAll(/&#?\w+;/g, "'");
        expect(label.length, `"${label}" on ${title}`).toBeLessThanOrEqual(max);
      }
    }
  });

  it("shows the admin sections' menu in those sections only", async () => {
    for (const { title, body } of await allPages()) {
      const admin = / aria-current="true">Admin pages</.test(body);
      expect(body.includes("join-nav--admin"), title).toBe(admin);
    }
  });

  it("isn't kept by the browser when it's someone's own", async () => {
    const own = (await renderedPages()).filter((p) => p.body.includes(`action="${PATHS.logout}"`));
    expect(own.length).toBeGreaterThan(0);
    for (const { title, headers } of own) {
      expect(headers.get("cache-control"), title).toBe(OWN_PAGE);
    }
  });

  it("keeps the same content security policy", async () => {
    for (const path of ["/", PATHS.rules, "/nope"]) {
      expect((await get(path)).headers.get("content-security-policy")).toBe(CSP);
    }
  });
});

describe("the styles", () => {
  it("take their colours and fonts from pycal.org's, within the budget", () => {
    const rules = joinCss.replaceAll(/\/\*[\s\S]*?\*\//g, "");
    expect(joinCss.length).toBeLessThanOrEqual(CSS_BUDGET);
    expect(rules).not.toMatch(/#[0-9a-f]{3,8}\b|\b(?:rgb|hsl)a?\(|!important|url\(|@import/i);
    for (const [, value] of rules.matchAll(/[\s;{](?:background|color|accent-color): ([^;]+);/g)) {
      expect(value).toMatch(/^(?:var\(--[\w-]+\)|none)$/);
    }
    // Too pale to read, or to show where a control ends (plan 3.33, F260).
    expect(rules).not.toMatch(/color: var\(--stone-(?:200|400)\)/);
  });

  it("use pycal.org's files as they were copied", async () => {
    const copied = import.meta.glob<string>("../public/assets/pycal/**/*.css", {
      query: "?raw",
      import: "default",
      eager: true,
    });
    const folder = `../public/assets/pycal/${SOURCE.commit.slice(0, 7)}/`;
    expect(Object.keys(copied).toSorted()).toEqual([
      `${folder}fonts/fonts.css`,
      `${folder}style.css`,
    ]);
    for (const [path, text] of Object.entries(copied)) {
      const file = path.slice(folder.length) as keyof typeof SOURCE.files;
      expect(await sha256Hex(text), file).toBe(SOURCE.files[file]);
    }
  });

  it("are kept by browsers for good, since their addresses change with them", () => {
    expect(headersFile).toMatch(
      /^\/assets\/\*\n {2}Cache-Control: public, max-age=31536000, immutable$/m,
    );
  });
});
