// Takes a screenshot of every page in every state, at a phone's and a desktop's width, and
// checks each one: accessibility (axe, WCAG 2.2 AA), valid HTML, nothing wider than the
// screen, and nothing loaded from another site.
//
//   npm run screenshots             every page
//   npm run screenshots -- status   only the states whose name contains "status"
//
// Open preview/index.html for the result. Any problem makes the run fail.
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AxeBuilder } from "@axe-core/playwright";
import { HtmlValidate } from "html-validate";
import { chromium } from "playwright";
import {
  answer,
  asset,
  BUILD_DIR,
  contents,
  escapeHtml,
  grouped,
  previewPage,
  ROOT,
} from "./pages.mjs";
import { ORIGIN, seed, startSite } from "./site.mjs";
import { EMPTY_STATES, STATES } from "./states.mjs";

const OUT = join(ROOT, "preview");
const WIDTHS = [320, 1280];
const HEIGHT = 800;
// Each open page takes a few hundred MB, which a laptop may not have to spare.
const PAGES_AT_ONCE = process.env.CI ? 4 : 1;
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];
const html = new HtmlValidate({
  extends: ["html-validate:recommended"],
  rules: {
    // About how the source looks, not what it does: JSX writes it, not a person.
    "attribute-boolean-style": "off",
    "attribute-empty-style": "off",
    "no-trailing-whitespace": "off",
    "void-style": "off",
    "doctype-style": "off",
    // The site's titles name the page and the site, which passes 70 characters at times.
    "long-title": "off",
    // /join sends one hidden `version` for each document on purpose.
    "form-dup-name": "off",
  },
});

/** Serves a page from `page`'s answer and assets from public/, and nothing else. */
function serve(context, res, path, problems) {
  return context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) {
      problems.push(`loads ${url.href} from another site`);
      return route.abort();
    }
    if (`${url.pathname}${url.search}` === path) return route.fulfill(res);
    const file = asset(url.pathname);
    if (file === null) {
      problems.push(`asks for ${url.pathname}, which isn't there`);
      return route.fulfill({ status: 404, body: "" });
    }
    return route.fulfill({ status: 200, ...file });
  });
}

async function look(browser, site, state) {
  const problems = [];
  const { status, headers, body } = await answer(site, state);
  const expected = state.status ?? 200;
  if (status !== expected) problems.push(`answered ${status}, not ${expected}`);
  const isPage = headers["content-type"]?.startsWith("text/html");
  if (isPage) {
    const report = await html.validateString(body);
    for (const m of report.results.flatMap((r) => r.messages)) {
      problems.push(`HTML: ${m.message} (${m.ruleId}${m.selector ? ` at ${m.selector}` : ""})`);
    }
  }
  for (const width of WIDTHS) {
    const context = await browser.newContext({ viewport: { width, height: HEIGHT } });
    try {
      await serve(context, { status, headers, body }, state.path, problems);
      const page = await context.newPage();
      await page.goto(`${ORIGIN}${state.path}`);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth);
      if (wide > width) problems.push(`is ${wide}px wide on a ${width}px screen`);
      if (isPage) {
        const { violations } = await new AxeBuilder({ page })
          // No page has a frame, and this saves axe opening a second page.
          .setLegacyMode()
          .withTags(AXE_TAGS)
          .analyze();
        for (const v of violations) {
          problems.push(
            `accessibility at ${width}px: ${v.help} (${v.id}) at ${v.nodes[0]?.target}`,
          );
        }
      }
      await page.screenshot({ path: join(OUT, `${state.name}-${width}.png`), fullPage: true });
    } finally {
      await context.close();
    }
  }
  return { state, problems: [...new Set(problems)] };
}

/** Looks at every state, a few at a time. */
async function lookAll(browser, site, states) {
  const queue = [...states];
  const results = [];
  await Promise.all(
    Array.from({ length: PAGES_AT_ONCE }, async () => {
      for (let state = queue.shift(); state !== undefined; state = queue.shift()) {
        results.push(await look(browser, site, state));
      }
    }),
  );
  return states.map((s) => results.find((r) => r.state === s));
}

/** One state in the gallery: what it shows, any problems, and its screenshots. */
function card({ state, problems }) {
  const shots = WIDTHS.map((w) => {
    const device = w === WIDTHS[0] ? "Phone" : "Desktop";
    const file = `${state.name}-${w}.png`;
    return `<figure><figcaption>${device}</figcaption><a href="${file}"><img src="${file}" alt="${escapeHtml(state.shows)}, ${device.toLowerCase()}" loading="lazy"></a></figure>`;
  }).join("");
  const list = problems.map((p) => `<li>${escapeHtml(p)}</li>`).join("");
  const found =
    list &&
    `<details><summary>Problems found: ${problems.length}</summary><ul>${list}</ul></details>`;
  return `<section id="${state.name}"><h3>${escapeHtml(state.shows)}</h3><p><code>${escapeHtml(state.path)}</code></p>${found}<div>${shots}</div></section>`;
}

/** One page with every screenshot, to open in a browser. */
function gallery(results) {
  const groups = grouped(results, (r) => r.state.name);
  const list = contents(
    groups,
    (r) => r.state,
    (state) => `#${state.name}`,
  );
  const body = groups
    .map((g) => `<h2 id="${g.id}">${g.title}</h2>${g.items.map(card).join("")}`)
    .join("");
  return previewPage(
    `<p>Every page of join.pycal.org, with made-up people and data. Select a picture to see it full size.</p>${list}${body}`,
    "h2{border-top:3px solid #333;padding-top:1rem}section{margin-bottom:3rem}div{display:flex;gap:1rem;align-items:flex-start}figure{margin:0;min-width:0}img{max-width:100%;max-height:900px;border:1px solid #999;background:#fff}summary,details li{color:#a00}",
  );
}

/** The result as Markdown, for the job's summary page. */
function summary(results) {
  const rows = results.map(
    ({ state, problems }) =>
      `| ${state.shows} | \`${state.path}\` | ${problems.length === 0 ? "OK" : problems.map((p) => p.replaceAll("|", "\\|").replaceAll("<", "&lt;")).join("<br>")} |`,
  );
  return `## Page previews\n\nThe screenshots are in this run's \`preview\` artifact: download it and open \`index.html\`.\n\n| Page | Path | Problems |\n| --- | --- | --- |\n${rows.join("\n")}\n`;
}

const only = process.argv[2] ?? "";
const chosen = (states) => states.filter((s) => s.name.includes(only));
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const [site, browser] = await Promise.all([startSite(ROOT, BUILD_DIR), chromium.launch()]);
let results;
try {
  const empty = await lookAll(browser, site, chosen(EMPTY_STATES));
  await seed(site.db);
  results = [...empty, ...(await lookAll(browser, site, chosen(STATES)))];
} finally {
  await Promise.all([browser.close(), site.mf.dispose()]);
}
writeFileSync(join(OUT, "index.html"), gallery(results));
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary(results));

const bad = results.filter((r) => r.problems.length > 0);
// For the comment on the pull request (comment.mjs).
if (process.env.GITHUB_OUTPUT) {
  const problems = bad.map(({ state, problems }) => ({ shows: state.shows, found: problems }));
  const found = JSON.stringify({ pages: results.length, problems });
  appendFileSync(process.env.GITHUB_OUTPUT, `found=${found}\n`);
}
for (const { state, problems } of bad)
  for (const p of problems) console.error(`${state.name}: ${p}`);
for (const failure of new Set(site.failures)) console.error(`the site made an ${failure}`);
console.log(
  `${results.length} pages, ${bad.length} with problems. Open preview/index.html to see them.`,
);
if (bad.length > 0 || site.failures.length > 0) process.exitCode = 1;
