// Reads the wording in content/ and checks it (plan 3.33, C.4). Every problem names the
// file, the line and the key, and says how to fix it in plain words, because the people
// who change wording aren't always the people who write the code.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { isMap, isScalar, isSeq, LineCounter, parseDocument } from "yaml";

/** A `{name}` placeholder, as src/copy.ts fills them. */
const PLACEHOLDER = /\{([a-z-]+)\}/g;

/** Plan 3.14: the site talks about agreeing to the rules, never about members or a team. */
const MEMBER_WORDING =
  /\bmembers?\b|\bmembership\b|\bjoin(ing)? the team\b|\bmember of the team\b/i;

const EM_DASH = "\u2014";

/** The `{name}` placeholders in `text`, sorted, each once. */
export function placeholders(text) {
  return [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]))].sort();
}

/** Every YAML file under `dir`, as paths relative to `root`, sorted. */
function yamlFiles(dir, root) {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return yamlFiles(path, root);
      return entry.name.endsWith(".yml") && entry.name !== "checks.yml" ? [path] : [];
    })
    .map((path) => relative(root, path).replaceAll("\\", "/"))
    .sort();
}

/**
 * Turns a YAML map into a plain object, noting the line of every text in `lines`, keyed
 * by its dotted path. Anything but text or a map of them is a problem.
 */
function toObject(map, path, file, lines, problems, counter) {
  const out = {};
  for (const pair of map.items) {
    const key = String(isScalar(pair.key) ? pair.key.value : pair.key);
    const at = [...path, key].join(".");
    const line = counter.linePos(pair.key?.range?.[0] ?? 0).line;
    if (isMap(pair.value)) {
      out[key] = toObject(pair.value, [...path, key], file, lines, problems, counter);
    } else if (isScalar(pair.value) && typeof pair.value.value === "string") {
      out[key] = pair.value.value;
      lines.set(at, { file, line });
      // An unquoted ` #` starts a note, which would cut the text short without a word.
      if (pair.value.comment) {
        problems.push({
          file,
          line,
          key: at,
          message: `\`${at}\` stops at a \`#\`: YAML reads the rest of the line as a note. Put the whole text in double quotes, or move the note to its own line above.`,
        });
      }
    } else {
      const what = isSeq(pair.value) ? "a list" : "not text";
      problems.push({
        file,
        line,
        key: at,
        message: `\`${at}\` is ${what}. Each line here is a key, a colon and the text.`,
      });
    }
  }
  return out;
}

/** Every text in `value`, with its dotted path. */
function* texts(value, path = []) {
  for (const [key, inner] of Object.entries(value)) {
    if (typeof inner === "string") yield [[...path, key].join("."), inner];
    else yield* texts(inner, [...path, key]);
  }
}

/** content/checks.yml: the rules' settings, which the owners change. */
export function readChecks(root) {
  return parseDocument(readFileSync(join(root, "content", "checks.yml"), "utf8")).toJS();
}

/**
 * Reads every file in content/ into one object, the way src/copy.ts exports it, with
 * where each text came from and every problem found.
 */
export function readContent(root) {
  const files = yamlFiles(join(root, "content"), root).map((file) => ({
    file,
    text: readFileSync(join(root, file), "utf8"),
  }));
  return mergeContent(files);
}

/** The same as readContent, from files already read: `[{ file, text }]`. */
export function mergeContent(files) {
  const problems = [];
  const lines = new Map();
  const copy = {};
  const groupFile = new Map();
  for (const { file, text } of files) {
    const counter = new LineCounter();
    const doc = parseDocument(text, { lineCounter: counter, uniqueKeys: true });
    if (doc.errors.length > 0) {
      for (const error of doc.errors) {
        problems.push({
          file,
          line: error.linePos?.[0]?.line ?? 1,
          key: "",
          message: /unique/i.test(error.message)
            ? "A key appears twice here. Keep one."
            : "This line couldn't be read. If the text starts with `{` or contains `: `, put the whole text in double quotes.",
        });
      }
      continue;
    }
    if (!isMap(doc.contents)) continue;
    const groups = toObject(doc.contents, [], file, lines, problems, counter);
    for (const [group, value] of Object.entries(groups)) {
      const before = groupFile.get(group);
      if (before !== undefined) {
        problems.push({
          file,
          line: 1,
          key: group,
          message: `\`${group}\` is also in ${before}. Each group of wording lives in one file.`,
        });
        continue;
      }
      groupFile.set(group, file);
      copy[group] = value;
    }
  }
  return { copy, lines, problems };
}

/**
 * Checks `copy` against the placeholders the code fills in (`contract`) and against the
 * wording rules in `checks`. `where` finds a key's file and line.
 */
export function checkContent(copy, contract, checks, where) {
  const problems = [];
  const excepted = new Set((checks.exceptions ?? []).map((e) => `${e.key}|${e.rule}`));
  const add = (key, message) => problems.push({ ...where(key), key, message });
  const found = new Map(texts(copy));
  for (const key of Object.keys(contract)) {
    if (!found.has(key)) {
      const [group] = key.split(".");
      add(key, `There's no \`${key}\`, which a page needs. Put it back in the \`${group}\` group.`);
    }
  }
  for (const [key, text] of found) {
    const expected = contract[key];
    if (expected === undefined) {
      add(key, `\`${key}\` isn't used by any page. Check the spelling.`);
      continue;
    }
    const has = placeholders(text);
    for (const name of expected) {
      if (!has.includes(name)) {
        add(
          key,
          `\`${key}\` no longer has \`{${name}}\`. The page fills it in here, so put it back somewhere in the sentence.`,
        );
      }
    }
    for (const name of has) {
      if (!expected.includes(name)) {
        const can = expected.length > 0 ? expected.map((n) => `\`{${n}}\``).join(", ") : "none";
        add(
          key,
          `\`${key}\` has \`{${name}}\`, which the page doesn't fill in. It can use: ${can}.`,
        );
      }
    }
    const digit = text.match(/[0-9]/);
    if (digit && !excepted.has(`${key}|digit`)) {
      add(
        key,
        `\`${key}\` has the digit ${digit[0]}. Numbers come from settings, through placeholders.`,
      );
    }
    const member = text.match(MEMBER_WORDING);
    if (member && !excepted.has(`${key}|member-wording`)) {
      add(
        key,
        `\`${key}\` says "${member[0]}". Say "people who have agreed to the rules" instead.`,
      );
    }
    for (const word of checks.bannedWords ?? []) {
      if (new RegExp(`\\b${word}`, "i").test(text) && !excepted.has(`${key}|banned-word`)) {
        add(key, `\`${key}\` uses "${word}". Say plainly what happens instead.`);
      }
    }
    if (text.includes(EM_DASH) && !excepted.has(`${key}|em-dash`)) {
      add(key, `\`${key}\` has an em dash. Use a full stop, comma or colon.`);
    }
  }
  return problems;
}

/** The placeholders of every text in `copy`, as content/contract.json keeps them. */
export function contractOf(copy) {
  return Object.fromEntries(
    [...texts(copy)].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, t]) => [k, placeholders(t)]),
  );
}

/** A problem as one line for a terminal, or as a GitHub annotation in CI. */
export function formatProblem({ file, line, key, message }, annotate = false) {
  if (annotate) {
    const title = key === "" ? "wording" : key;
    return `::error file=${file},line=${line},title=${title}::${message}`;
  }
  return `${file}, line ${line}: ${message}`;
}
