/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { agreementPath, PATHS } from "../src/config";
import { copy } from "../src/copy";
import { DAY_MS } from "../src/lib/time";
import { HONEYPOT } from "../src/routes/join";
import {
  agreeForm,
  get,
  insertDocVersion,
  iso,
  post,
  publishAll,
  SOURCES,
  signIn,
} from "./helpers";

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
  const notOpen = await get(PATHS.join, cookie);
  const ids = await publishAll();
  const responses = [
    notOpen,
    await get("/"),
    await get(PATHS.status, cookie),
    await get(PATHS.join, cookie),
    await post(PATHS.join, agreeForm(ids, []), cookie),
    await post(PATHS.join, agreeForm(ids, [[HONEYPOT, "x"]]), cookie),
    await post(PATHS.join, agreeForm([]), cookie),
    await post(PATHS.join, agreeForm(ids), cookie),
    await get(PATHS.status, cookie),
    await get(PATHS.thanks),
    await get(agreementPath("coc", 1)),
    await get(PATHS.rules),
    await get(PATHS.projects),
    await get(PATHS.contact),
    await get(PATHS.withdraw, cookie),
    await get(PATHS.erase, cookie),
    await post(PATHS.erase, [], cookie),
    await get(PATHS.erased),
    await get(PATHS.data, cookie),
    await get(`${PATHS.data}?wait=1`, cookie),
  ];
  // The window to agree again, then grace: the earliest deadline applies.
  const changes: [string, number][] = [
    ["coc", DAY_MS],
    ["ai-policy", -DAY_MS],
  ];
  for (const [doc, offset] of changes) {
    const deadline = iso(Date.now() + offset);
    await insertDocVersion(doc, 2, { material: true, deadline });
    responses.push(await get(PATHS.status, cookie), await get(PATHS.join, cookie));
  }
  // Past grace, a lapse.
  await env.DB.prepare("UPDATE memberships SET state = 'removed', removed_reason = 'lapsed'").run();
  responses.push(await get(PATHS.status, cookie));
  return Promise.all(responses.map((r) => r.text()));
}

describe("wording", () => {
  it("never calls people members in copy.ts", () => {
    for (const text of strings(copy)) expect(text).not.toMatch(MEMBER_WORDING);
  });

  it("keeps every number out of the copy, so numbers only come in through placeholders", () => {
    for (const text of strings(copy)) expect(text).not.toMatch(/[0-9]/);
  });

  it("never calls people members on a rendered page", async () => {
    for (const body of await renderedPages()) expect(body).not.toMatch(MEMBER_WORDING);
  });

  it("leaves no trace of the old document id in the code or the schema", () => {
    const schema = env.TEST_MIGRATIONS.flatMap((m) => m.queries);
    expect(SOURCES.length).toBeGreaterThan(0);
    for (const text of [...SOURCES, ...schema]) expect(text).not.toContain("membership-terms");
  });

  it("names the retired contributor terms only where they're listed and named", () => {
    // Plan 3.29, 2.8: RETIRED_DOCS in config.ts, and their name in copy.ts.
    const files = import.meta.glob<string>("../src/**/*", {
      query: "?raw",
      import: "default",
      eager: true,
    });
    const named = Object.entries(files).flatMap(([path, text]) =>
      Array.from({ length: text.split("contributor-terms").length - 1 }, () => path),
    );
    expect(named.toSorted()).toEqual(["../src/config.ts", "../src/copy.ts"]);
    for (const text of SOURCES) expect(text).not.toContain("projects_sha256");
  });
});
