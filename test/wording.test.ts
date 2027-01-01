/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MEMBER_WORDING } from "../scripts/content-rules.mjs";
import { SOURCES } from "./helpers";
import { renderedPages } from "./rendered";

afterEach(() => vi.restoreAllMocks());

describe("wording", () => {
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
    // RETIRED_DOCS in config.ts, and their name in the wording, which the
    // build turns into the copy and the list of where each text lives.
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
