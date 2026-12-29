import { describe, expect, it } from "vitest";
import {
  checkContent,
  contractOf,
  formatProblem,
  mergeContent,
  placeholders,
} from "../scripts/content-rules.mjs";
import { copy } from "../src/copy";
import { sources } from "../src/generated/sources";
import { copy as before } from "./fixtures/copy-before";

const FILE = "content/pages/status.yml";
const CHECKS = { bannedWords: ["seamless"], exceptions: [] };

/** Checks one file's YAML against a contract, as the build does. */
function check(text: string, contract: Record<string, string[]>, checks: object = CHECKS) {
  const { copy: read, lines, problems } = mergeContent([{ file: FILE, text }]);
  if (problems.length > 0) return problems;
  const where = (key: string) => lines.get(key) ?? { file: FILE, line: 1 };
  return checkContent(read, contract, checks, where);
}

const ONE = { "status.resign": ["date"] };

describe("the wording in content/", () => {
  // Plan 3.33, T11: moving the wording out of copy.ts changed no text. Deleted once the
  // design pass lands.
  it("is exactly the wording copy.ts had", () => {
    expect(copy).toEqual(before);
  });

  it("names where every text lives", () => {
    expect(sources["status.resign"]).toMatch(/^content\/pages\/status\.yml:[0-9]+$/);
  });

  it("passes with the placeholders the code fills in", () => {
    expect(check("status:\n  resign: Agree by {date}.\n", ONE)).toEqual([]);
  });

  it.each([
    [
      "a line that can't be read",
      "status:\n  resign: {date} is the day: agree by then.\n",
      ONE,
      2,
      "put the whole text in double quotes",
    ],
    ["a key twice", "status:\n  resign: a {date}\n  resign: b {date}\n", ONE, 3, "appears twice"],
    [
      "a missing key",
      "status:\n  other: x\n",
      { ...ONE, "status.other": [] },
      1,
      "which a page needs",
    ],
    [
      "a misspelt key",
      "status:\n  resign: by {date}\n  resing: x\n",
      ONE,
      3,
      "isn't used by any page. Check the spelling",
    ],
    ["a lost placeholder", "status:\n  resign: Agree soon.\n", ONE, 2, "no longer has `{date}`"],
    [
      "an unknown placeholder",
      "status:\n  resign: Agree by {date} or {when}.\n",
      ONE,
      2,
      "It can use: `{date}`",
    ],
    ["a digit", "status:\n  resign: Agree by {date}, in 7 days.\n", ONE, 2, "the digit 7"],
    ["member wording", "status:\n  resign: Members agree by {date}.\n", ONE, 2, '"Members"'],
    ["a banned word", "status:\n  resign: A seamless {date}.\n", ONE, 2, '"seamless"'],
    ["an em dash", "status:\n  resign: Agree \u2014 by {date}.\n", ONE, 2, "an em dash"],
    ["a list", "status:\n  resign:\n    - a\n", ONE, 2, "is a list"],
    [
      "text cut short by a #",
      "status:\n  resign: Agree by {date} #soon\n",
      ONE,
      2,
      "stops at a `#`",
    ],
  ])("explains %s, with the file and line", (_, text, contract, line, message) => {
    const problems = check(text, contract);
    expect(problems.map((p) => [p.file, p.line])).toContainEqual([FILE, line]);
    expect(problems.map((p) => p.message).join("\n")).toContain(message);
  });

  it("lets a listed exception through, and only for its rule", () => {
    const checks = {
      ...CHECKS,
      exceptions: [{ key: "status.resign", rule: "member-wording", reason: "test" }],
    };
    expect(check("status:\n  resign: Members agree by {date}.\n", ONE, checks)).toEqual([]);
    expect(check("status:\n  resign: Members, in 7 days {date}.\n", ONE, checks)).toHaveLength(1);
  });

  it("refuses a group in two files", () => {
    const { problems } = mergeContent([
      { file: "content/a.yml", text: "status:\n  x: a\n" },
      { file: "content/b.yml", text: "status:\n  y: b\n" },
    ]);
    expect(problems[0]?.message).toContain("is also in content/a.yml");
  });

  it("writes GitHub annotations in CI, and plain lines otherwise", () => {
    const problem = { file: FILE, line: 4, key: "status.resign", message: "Fix it." };
    expect(formatProblem(problem, true)).toBe(
      `::error file=${FILE},line=4,title=status.resign::Fix it.`,
    );
    expect(formatProblem(problem)).toBe(`${FILE}, line 4: Fix it.`);
  });

  it("keeps the contract to the placeholders each text has", () => {
    expect(placeholders("{b} {a} {b}")).toEqual(["a", "b"]);
    expect(contractOf({ status: { resign: "by {date}" } })).toEqual(ONE);
  });
});
