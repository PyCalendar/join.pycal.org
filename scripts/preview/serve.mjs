// Shows every page in every state in your own browser, with made-up people and data.
//
//   npm run preview
//
// Save a change and reload the page to see it. Links and forms work too, as the person
// whose page you opened last; restarting the preview puts everything back.
import { spawnSync } from "node:child_process";
import { watch } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { PATHS } from "../../src/config.ts";
import {
  answer,
  ask,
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

const PORT = Number(process.env.PORT ?? 8788);
const LIST = "/preview";
// An editor can write a file more than once when it saves.
const SETTLE_MS = 300;
// These describe the answer as the Worker sent it, not as it's passed on here.
const NOT_PASSED_ON = ["content-encoding", "content-length", "transfer-encoding", "set-cookie"];

let site;
/** The answers for EMPTY_STATES, asked before the database is filled. */
let early = new Map();
/** What's wrong with the last change, when the site can't be built from it. */
let problem = null;
/** Who the links and forms act as: whoever's page was opened last. */
let viewer;

/** Builds the site from the files as they are now, keeping the last good one if it can't. */
async function load() {
  const check = spawnSync(process.execPath, [join(ROOT, "scripts/build.mjs"), "--check"], {
    encoding: "utf8",
  });
  if (check.status !== 0) {
    problem = check.stderr;
    console.error(problem);
    return;
  }
  try {
    const next = await startSite(ROOT, BUILD_DIR);
    const answers = new Map();
    for (const state of EMPTY_STATES) answers.set(state.name, await answer(next, state));
    await seed(next.db);
    const last = site;
    site = next;
    early = answers;
    problem = null;
    await last?.mf.dispose();
  } catch (err) {
    problem = err.message;
    console.error(problem);
  }
}

let loading = load();
/** Loads again once what's loading now is done. */
function reload() {
  loading = loading.then(load);
}

function list() {
  const groups = grouped([...EMPTY_STATES, ...STATES], (s) => s.name);
  return previewPage(
    `<p>Every page of join.pycal.org, with made-up people and data. Save a change, then reload the page to see it.</p>${contents(
      groups,
      (s) => s,
      (s) => `${LIST}/${s.name}`,
    )}`,
  );
}

async function bodyOf(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function respond(req) {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const file = asset(url.pathname);
  if (file !== null) {
    return { status: 200, headers: { "content-type": file.contentType }, body: file.body };
  }
  await loading;
  const html = { "content-type": "text/html; charset=utf-8" };
  if (problem !== null) {
    const body = previewPage(`<h2>Fix this, then reload</h2><pre>${escapeHtml(problem)}</pre>`);
    return { status: 500, headers: html, body };
  }
  // There's no GitHub to sign in with here.
  if (url.pathname === LIST || url.pathname === PATHS.login) {
    return { status: 200, headers: html, body: list() };
  }
  if (url.pathname.startsWith(`${LIST}/`)) {
    const name = url.pathname.slice(LIST.length + 1);
    if (early.has(name)) return early.get(name);
    const state = STATES.find((s) => s.name === name);
    if (state === undefined) return { status: 404, headers: html, body: list() };
    viewer = state.who;
    return answer(site, state);
  }
  const post = req.method === "POST";
  const res = await ask(site, `${url.pathname}${url.search}`, viewer, {
    method: req.method,
    ...(post && {
      headers: { "content-type": req.headers["content-type"] },
      body: await bodyOf(req),
    }),
  });
  const headers = Object.fromEntries(res.headers);
  if (headers.location) headers.location = headers.location.replace(ORIGIN, "");
  return { status: res.status, headers, body: Buffer.from(await res.arrayBuffer()) };
}

const server = createServer(async (req, res) => {
  try {
    const { status, headers, body } = await respond(req);
    for (const name of NOT_PASSED_ON) delete headers[name];
    res.writeHead(status, { ...headers, "cache-control": "no-store" }).end(body);
  } catch (err) {
    res.writeHead(500, { "content-type": "text/plain" }).end(err.stack);
  }
});

let settling;
for (const dir of ["content", "src"]) {
  watch(join(ROOT, dir), { recursive: true }, (_, file) => {
    // The build writes these itself.
    if (file?.startsWith("generated")) return;
    clearTimeout(settling);
    settling = setTimeout(reload, SETTLE_MS);
  });
}

await loading;
server.listen(PORT, "localhost", () => {
  console.log(`Open http://localhost:${PORT}${LIST}. Press Ctrl+C to stop.`);
});
process.on("SIGINT", async () => {
  await site?.mf.dispose();
  process.exit();
});
