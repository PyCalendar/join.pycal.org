// Copies pycal.org's stylesheet, fonts and icon here, byte for byte, from one commit, so
// this site looks like pycal.org and loads nothing from it (plan 3.33, A).
//
//   node scripts/sync-pycal-assets.mjs <commit>    copy them from that commit
//   node scripts/sync-pycal-assets.mjs --check     fail if a copy was edited here
//   node scripts/sync-pycal-assets.mjs --upstream  warn if pycal.org has changed them since
//
// The commit is in the folder's name, so a new copy has new addresses and browsers can
// keep the old one for good.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "PyCalendar/pycal.org";
const DIR = fileURLToPath(new URL("../public/assets/pycal", import.meta.url));
const SOURCE = join(DIR, "SOURCE.json");
/** What's copied: its path on pycal.org, and in the copy's folder. */
const FILES = {
  "assets/css/style.css": "style.css",
  "assets/fonts/fonts.css": "fonts/fonts.css",
  "assets/fonts/inter.woff2": "fonts/inter.woff2",
  "assets/fonts/playfair-700.woff2": "fonts/playfair-700.woff2",
  "assets/favicon.png": "favicon.png",
};

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const folder = (commit) => join(DIR, commit.slice(0, 7));

/** Every file as pycal.org has it at `ref`, by its path in the copy. */
async function fetchAll(ref) {
  const entries = await Promise.all(
    Object.entries(FILES).map(async ([from, to]) => {
      const res = await fetch(`https://raw.githubusercontent.com/${REPO}/${ref}/${from}`);
      if (!res.ok) throw new Error(`${from} at ${ref}: HTTP ${res.status}`);
      return [to, Buffer.from(await res.arrayBuffer())];
    }),
  );
  return Object.fromEntries(entries);
}

const [arg] = process.argv.slice(2);
if (/^[0-9a-f]{40}$/.test(arg ?? "")) {
  const files = await fetchAll(arg);
  mkdirSync(DIR, { recursive: true });
  for (const old of readdirSync(DIR, { withFileTypes: true })) {
    if (old.isDirectory()) rmSync(join(DIR, old.name), { recursive: true });
  }
  for (const [to, bytes] of Object.entries(files)) {
    const path = join(folder(arg), to);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  const hashes = Object.fromEntries(Object.entries(files).map(([to, b]) => [to, sha256(b)]));
  const source = { repo: REPO, commit: arg, files: hashes };
  writeFileSync(SOURCE, `${JSON.stringify(source, null, 2)}\n`);
  console.log(`Copied ${Object.keys(files).length} files from ${REPO} at ${arg}.`);
} else if (arg === "--check" || arg === "--upstream") {
  const { commit, files } = JSON.parse(readFileSync(SOURCE, "utf8"));
  if (arg === "--check") {
    const edited = Object.entries(files).filter(
      ([to, hash]) => sha256(readFileSync(join(folder(commit), to))) !== hash,
    );
    for (const [to] of edited) {
      console.error(
        `public/assets/pycal/${commit.slice(0, 7)}/${to} differs from pycal.org at ${commit}. Don't edit the copies: change public/assets/css/join.css, or pycal.org and then run this script.`,
      );
    }
    if (edited.length > 0) process.exitCode = 1;
  } else {
    const now = await fetchAll("main");
    const changed = Object.keys(files).filter((to) => sha256(now[to]) !== files[to]);
    if (changed.length > 0) {
      console.log(
        `::warning::pycal.org changed ${changed.join(", ")} since ${commit.slice(0, 7)}. Run scripts/sync-pycal-assets.mjs with its newest commit and look at the preview.`,
      );
    }
  }
} else {
  console.error("Give a full commit hash, --check or --upstream.");
  process.exitCode = 1;
}
