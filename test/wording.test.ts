/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copy } from "../src/copy";
import { SOURCES } from "./helpers";
import { renderedPages } from "./rendered";

// Plan 3.14: public copy is about agreeing to the rules, never about members or a team.
const MEMBER_WORDING =
  /\bmembers?\b|\bmembership\b|\bjoin(ing)? the team\b|\bmember of the team\b/i;

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

afterEach(() => vi.restoreAllMocks());

describe("wording", () => {
  it("never calls people members in copy.ts", () => {
    for (const text of strings(copy)) expect(text).not.toMatch(MEMBER_WORDING);
  });

  it("keeps every number out of the copy, so numbers only come in through placeholders", () => {
    for (const text of strings(copy)) expect(text).not.toMatch(/[0-9]/);
  });

  it("never calls people members, or leaves a placeholder unfilled, on a rendered page", async () => {
    for (const { body } of await renderedPages()) {
      expect(body).not.toMatch(MEMBER_WORDING);
      // A `{name}` left in a page means the code didn't fill in what the wording asks for.
      expect(body).not.toMatch(/\{[a-z-]+\}/);
    }
  });

  it("leaves no trace of the old document id in the code or the schema", () => {
    const schema = env.TEST_MIGRATIONS.flatMap((m) => m.queries);
    expect(SOURCES.length).toBeGreaterThan(0);
    for (const text of [...SOURCES, ...schema]) expect(text).not.toContain("membership-terms");
  });

  it("names the retired contributor terms only where they're listed and named", () => {
    // Plan 3.29, 2.8: RETIRED_DOCS in config.ts, and their name in the wording, which the
    // build turns into the copy and the list of where each text lives (plan 3.33, C.2).
    const files = import.meta.glob<string>("../src/**/*", {
      query: "?raw",
      import: "default",
      eager: true,
    });
    const named = Object.entries(files).flatMap(([path, text]) =>
      Array.from({ length: text.split("contributor-terms").length - 1 }, () => path),
    );
    expect(named.toSorted()).toEqual([
      "../src/config.ts",
      "../src/generated/copy.ts",
      "../src/generated/sources.ts",
    ]);
    for (const text of SOURCES) expect(text).not.toContain("projects_sha256");
  });
});
