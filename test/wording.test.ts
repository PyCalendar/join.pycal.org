/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { agreementPath, fromPath, ORG, PATHS } from "../src/config";
import { copy } from "../src/copy";
import { REOPEN_SKIPS, SKIPPED } from "../src/lib/enforce";
import { DAY_MS } from "../src/lib/time";
import { HONEYPOT } from "../src/routes/join";
import {
  addGateRepo,
  agreeForm,
  get,
  insertDocVersion,
  iso,
  NOW,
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
    await get(fromPath(1, "pr", 7), cookie),
    await get(`${PATHS.thanks}${fromPath(1, "pr", 7)}`),
  ];
  // A repo that reopens, and the person's reopen in each state it can end in (plan 3.32).
  await addGateRepo({ id: 1, full_name: `${ORG}/example` }, 1);
  await env.DB.prepare("UPDATE gate_repos SET reopen_on_join = 1, in_packages = 1").run();
  responses.push(await get(PATHS.projects), await get(`${PATHS.thanks}${fromPath(1, "pr", 7)}`));
  const payload = JSON.stringify({
    repo_id: 1,
    full_name: `${ORG}/example`,
    kind: "pr",
    number: 7,
  });
  for (const [state, error] of [
    ["queued", null],
    ["confirmed", null],
    ["failed", "http:500"],
    ...REOPEN_SKIPS.map((r) => ["failed", `${SKIPPED}${r}`]),
  ] as const) {
    await env.DB.prepare("DELETE FROM github_ops").run();
    await env.DB.prepare(
      `INSERT INTO github_ops (kind, subject_id, payload, status, last_error, next_at, created_at)
       VALUES ('reopen', (SELECT id FROM subjects LIMIT 1), ?, ?, ?, ?, ?)`,
    )
      .bind(payload, state, error, NOW, NOW)
      .run();
    responses.push(await get(PATHS.status, cookie), await get(PATHS.data, cookie));
  }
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

  it("never calls people members, or leaves a placeholder unfilled, on a rendered page", async () => {
    for (const body of await renderedPages()) {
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
