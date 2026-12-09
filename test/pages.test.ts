import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  agreementPath,
  BOTS,
  CLAUSE_STARTS,
  type Clause,
  CONTACT_EMAIL,
  KINDS,
  ORG,
  PATHS,
  PROJECTS,
  REQUIRED_DOCS,
} from "../src/config";
import { copy, fillText } from "../src/copy";
import { utcDate, utcDateTime, utcDay } from "../src/lib/time";
import {
  addGateRepo,
  addMembership,
  addSubject,
  agree,
  agreeForm,
  EMAIL_HTML,
  escaped,
  fetchCounted,
  get,
  mockFetch,
  NOW,
  ORIGIN,
  PERSON_ID,
  post,
  publishAll,
  publishVersion,
  rendered,
  settingValue,
  signIn,
} from "./helpers";

describe("home", () => {
  it("is public, sets no cookie and ignores a session", async () => {
    const plain = await get("/");
    expect(plain.status).toBe(200);
    expect(plain.headers.getSetCookie()).toEqual([]);
    const body = await plain.text();
    expect(body).toMatch(/^<!DOCTYPE html><html lang="en">/);
    expect(body).toContain(escaped(copy.home.headline));
    expect(body).toContain('href="/join"');
    expect(await (await get("/", await signIn(1))).text()).toBe(body);
  });
});

describe("status", () => {
  it("shows whether the person has agreed, and sign out", async () => {
    const ids = await publishAll();
    const cookie = await signIn(1);
    const before = await (await get("/status", cookie)).text();
    expect(before).toContain(escaped(copy.status.notAgreed));
    expect(before).toContain('action="/logout"');
    await post("/join", agreeForm(ids), cookie);
    expect(await (await get("/status", cookie)).text()).toContain(escaped(copy.status.agreed));
  });

  it("lists the version of each document the person agreed to, linking it", async () => {
    const { cookie } = await agree(PERSON_ID);
    const signedAt = await env.DB.prepare("SELECT signed_at FROM signatures LIMIT 1").first<string>(
      "signed_at",
    );
    const body = await (await get("/status", cookie)).text();
    for (const doc of REQUIRED_DOCS) {
      const line = fillText(copy.status.signed, {
        doc: copy.docNames[doc],
        version: 1,
        date: utcDateTime(signedAt ?? ""),
      });
      expect(body).toContain(`<a href="/agreements/${doc}/v/1">${escaped(line)}</a>`);
    }
  });

  it.each([
    ["left", null],
    ["removed", "conduct"],
  ])("asks a person in state %s to agree again", async (state, reason) => {
    await publishAll();
    await env.DB.batch([addSubject(PERSON_ID), addMembership(1, state, reason)]);
    const body = await (await get("/status", await signIn(PERSON_ID))).text();
    expect(body).toContain(escaped(copy.status.lapsed));
    expect(body).toContain('href="/join"');
  });
});

describe("public pages about the rules", () => {
  const PUBLIC = [PATHS.rules, PATHS.projects, PATHS.contact];

  it.each(PUBLIC)(
    "%s is public, cacheable, one read at most, and asks GitHub nothing",
    async (path) => {
      const github = mockFetch({});
      const { res, d1 } = await fetchCounted(new Request(`${ORIGIN}${path}`));
      expect(res.status).toBe(200);
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(res.headers.get("cache-control")).toBe("public, max-age=300");
      expect(d1.roundTrips).toBeLessThanOrEqual(path === PATHS.contact ? 0 : 1);
      expect(github).not.toHaveBeenCalled();
      expect(await (await get(path, await signIn(PERSON_ID))).text()).toBe(await res.text());
    },
  );

  it("shows the days from the settings, as they are now", async () => {
    await env.DB.prepare("UPDATE settings SET value = '45' WHERE key = 'resign_days'").run();
    const body = await (await get(PATHS.rules)).text();
    const grace = String(await settingValue("grace_days"));
    expect(body).toContain(escaped(fillText(copy.rules.change, { resign: 45, grace })));
  });

  it("lists the documents, the bots and the dates the rules apply from", async () => {
    const body = await (await get(PATHS.rules)).text();
    for (const doc of REQUIRED_DOCS) expect(body).toContain(`href="${agreementPath(doc)}"`);
    for (const bot of BOTS.default) expect(body).toContain(`<li>${bot.login}</li>`);
    expect(body).toContain(escaped(copy.rules.otherBots));
    for (const clause of Object.keys(CLAUSE_STARTS) as Clause[]) {
      const line = fillText(copy.rules.clause, {
        rule: copy.rules.clauses[clause],
        date: utcDate(CLAUSE_STARTS[clause]),
      });
      expect(body).toContain(escaped(line));
    }
    expect(body).toContain(`href="${PATHS.projects}"`);
    for (const unbuilt of ["comment_gate", "reopen_on_join", "appeal within"]) {
      expect(body).not.toContain(unbuilt);
    }
  });

  it("lists a repo's own bots under that repo", async () => {
    const repo = `${ORG}/icalendar`;
    BOTS.perRepo[repo] = [{ id: 1, login: "example-app[bot]" }];
    try {
      const { res } = await fetchCounted(new Request(`${ORIGIN}${PATHS.rules}`));
      const line = `${fillText(copy.rules.botsRepo, { repo })} example-app[bot]`;
      expect(await res.text()).toContain(`<p>${escaped(line)}</p>`);
    } finally {
      delete BOTS.perRepo[repo];
    }
  });

  it("shows each project with its guide and each repo's mode per kind", async () => {
    const repo = `${ORG}/icalendar`;
    await addGateRepo({ id: 1, full_name: repo }, 1, { issue: "observe" });
    const body = await (await get(PATHS.projects)).text();
    for (const p of PROJECTS) {
      expect(body).toContain(`<h2>${p.name}</h2>`);
      expect(body).toContain(`href="${p.guide}"`);
    }
    expect(body).toContain(`<li>${copy.kinds.issue}: ${escaped(copy.modes.observe)}</li>`);
    // Every other kind of that repo, and every repo the gate isn't installed on, is open.
    const kinds = KINDS.map((k) => copy.kinds[k]).join("|");
    const labels = [...body.matchAll(new RegExp(`<li>(?:${kinds}): (.*?)</li>`, "g"))].map(
      (m) => m[1],
    );
    expect(labels).toHaveLength(PROJECTS.flatMap((p) => p.repos).length * KINDS.length);
    expect(labels.filter((l) => l !== escaped(copy.modes.off))).toEqual([
      escaped(copy.modes.observe),
    ]);
    expect(body).toContain(`href="${agreementPath("contributor-terms")}"`);
  });

  it("gives the address to write to", async () => {
    const body = await (await get(PATHS.contact)).text();
    expect(body).toContain(rendered(copy.contact.text, { email: EMAIL_HTML }));
  });

  it.each(["/", PATHS.rules, PATHS.projects, PATHS.contact, "/agreements/coc/v/1"])(
    "%s links the rules, the projects and the contact page in its footer",
    async (path) => {
      await publishVersion("coc");
      const body = await (await get(path)).text();
      const footer = body.match(/<footer>[\s\S]*<\/footer>/)?.[0] ?? "";
      for (const href of [PATHS.rules, PATHS.projects, PATHS.contact, `mailto:${CONTACT_EMAIL}`]) {
        expect(footer).toContain(`href="${href}"`);
      }
    },
  );
});

describe("agreement pages", () => {
  it("serve the stored snapshot of the newest or a given version", async () => {
    await publishVersion("coc", 1);
    await publishVersion("coc", 2);
    const latest = await get("/agreements/coc");
    expect(latest.headers.getSetCookie()).toEqual([]);
    const body = await latest.text();
    expect(body).toContain("<p>coc v2</p>");
    expect(body).toContain(fillText(copy.version, { version: 2, date: utcDay(NOW) }));
    expect(await (await get("/agreements/coc/v/1")).text()).toContain("<p>coc v1</p>");
  });

  it.each([
    "/agreements/coc",
    "/agreements/membership-terms",
    "/agreements/ai-policy/v/2",
    "/agreements/ai-policy/v/0",
    "/agreements/ai-policy/v/01",
  ])("answer 404 for %s", async (path) => {
    await publishVersion("ai-policy");
    expect((await get(path)).status).toBe(404);
  });
});
