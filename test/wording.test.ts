/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { copy } from "../src/copy";
import { agreeForm, get, post, publishAll, signIn } from "./helpers";

// Plan 3.14: public copy is about agreeing to the rules, never about members or a team.
const MEMBER_WORDING =
  /\bmembers?\b|\bmembership\b|\bjoin(ing)? the team\b|\bmember of the team\b/i;

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

/** The body of every page this site renders, in each of its states. */
async function renderedPages() {
  const cookie = await signIn(1);
  const notOpen = await get("/join", cookie);
  const ids = await publishAll();
  const responses = [
    notOpen,
    await get("/"),
    await get("/status", cookie),
    await get("/join", cookie),
    await post("/join", agreeForm(ids, []), cookie),
    await post("/join", agreeForm(ids, [["website_url", "x"]]), cookie),
    await post("/join", agreeForm([]), cookie),
    await post("/join", agreeForm(ids), cookie),
    await get("/status", cookie),
    await get("/agreements/contributor-terms"),
    await get("/agreements/coc/v/1"),
  ];
  return Promise.all(responses.map((r) => r.text()));
}

describe("wording", () => {
  it("never calls people members in copy.ts", () => {
    for (const text of strings(copy)) expect(text).not.toMatch(MEMBER_WORDING);
  });

  it("never calls people members on a rendered page", async () => {
    for (const body of await renderedPages()) expect(body).not.toMatch(MEMBER_WORDING);
  });

  it("leaves no trace of the old document id in the code or the schema", () => {
    const sources = Object.values(
      import.meta.glob<string>("../src/**/*", { query: "?raw", import: "default", eager: true }),
    );
    const schema = env.TEST_MIGRATIONS.flatMap((m) => m.queries);
    expect(sources.length).toBeGreaterThan(0);
    for (const text of [...sources, ...schema]) expect(text).not.toContain("membership-terms");
  });
});
