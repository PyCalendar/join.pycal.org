import { describe, expect, it } from "vitest";
import { CLAUSE_STARTS, DOCS, ORG, PROJECTS, type Project, REQUIRED_DOCS } from "../src/config";
import { copy } from "../src/copy";
import { projectListHtml, projectsSha256 } from "../src/lib/projects";

const A: Project = {
  name: "a-lib",
  repos: ["example-org/a2", "example-org/a1"],
  guide: "https://example.org/a",
  external: true,
};
const B: Project = {
  name: "b-lib",
  repos: [`${ORG}/b`],
  guide: "https://example.org/b",
  external: false,
};

describe("projects config", () => {
  it("lists each project and repo once, with an https guide", () => {
    const repos = PROJECTS.flatMap((p) => p.repos);
    expect(new Set(repos).size).toBe(repos.length);
    expect(new Set(PROJECTS.map((p) => p.name)).size).toBe(PROJECTS.length);
    for (const p of PROJECTS) expect(new URL(p.guide).protocol).toBe("https:");
  });

  it("marks a project external exactly when its repos belong to someone else", () => {
    for (const p of PROJECTS) {
      for (const repo of p.repos) expect(repo.startsWith(`${ORG}/`)).toBe(!p.external);
    }
  });

  it("reads every document from a repo of the org", () => {
    for (const doc of REQUIRED_DOCS) expect(DOCS[doc].source.repo).toMatch(new RegExp(`^${ORG}/`));
  });
});

describe("project list hash", () => {
  it("ignores the order of projects and repos", async () => {
    const reordered = { ...A, repos: [...A.repos].reverse() };
    expect(await projectsSha256([B, reordered])).toBe(await projectsSha256([A, B]));
  });

  it.each([
    ["name", { name: "a-other" }],
    ["repos", { repos: ["example-org/a1"] }],
    ["guide", { guide: "https://example.org/a2" }],
    ["external flag", { external: false }],
  ])("changes with the %s", async (_, change) => {
    expect(await projectsSha256([{ ...A, ...change }, B])).not.toBe(await projectsSha256([A, B]));
  });

  it("renders the list sorted, escaped and with outside projects marked", () => {
    const tricky = { ...B, name: "<b>" };
    expect(projectListHtml([tricky, A])).toBe(
      `<ul><li><a href="https://example.org/b">&lt;b&gt;</a>: ${ORG}/b</li>` +
        `<li><a href="https://example.org/a">a-lib</a>: example-org/a1, example-org/a2 (${copy.projects.external})</li></ul>`,
    );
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
