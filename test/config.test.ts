import { describe, expect, it } from "vitest";
import { CLAUSE_STARTS, DOCS, ORG, REQUIRED_DOCS } from "../src/config";

describe("documents config", () => {
  it("reads every document from a repo of the org", () => {
    for (const doc of REQUIRED_DOCS) expect(DOCS[doc].source.repo).toMatch(new RegExp(`^${ORG}/`));
  });
});

describe("rule start dates", () => {
  it("cover the clauses of plan 3.10 with real dates", () => {
    expect(Object.keys(CLAUSE_STARTS).sort()).toEqual([
      "ai-policy.*",
      "coc.*",
      "coc.other.5-ai-policy",
    ]);
    for (const date of Object.values(CLAUSE_STARTS)) {
      expect(new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10)).toBe(date);
    }
  });
});
