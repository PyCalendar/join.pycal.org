import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  agreementPath,
  BACKUP_DAYS,
  BOTS,
  CLAUSE_STARTS,
  type Clause,
  CONTACT_EMAIL,
  INDIA_ADULT_AGE,
  KINDS,
  PATHS,
  PRIVACY_UPDATED,
  PYCAL_PRIVACY,
  REQUIRED_DOCS,
  repoUrl,
} from "../src/config";
import { copy, fillText } from "../src/copy";
import { SETTINGS } from "../src/lib/settings";
import { utcDate, utcDateTime, utcDay } from "../src/lib/time";
import { KEPT, PUBLIC_CACHE } from "../src/routes/pages";
import { INSTALLATION, OTHER_REPO, REPO } from "./gate-fixtures";
import {
  addGateRepo,
  agree,
  agreeForm,
  EMAIL_HTML,
  escaped,
  fetchCounted,
  get,
  getRequest,
  getText,
  mockFetch,
  NOW,
  PERSON_ID,
  post,
  publishAll,
  publishVersion,
  rendered,
  returning,
  setSetting,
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
    expect(body).toContain(`href="${PATHS.join}"`);
    expect(await getText("/", await signIn(1))).toBe(body);
  });
});

describe("status", () => {
  it("shows whether the person has agreed, and sign out", async () => {
    const ids = await publishAll();
    const cookie = await signIn(1);
    const before = await getText(PATHS.status, cookie);
    expect(before).toContain(escaped(copy.status.notAgreed));
    expect(before).toContain(`action="${PATHS.logout}"`);
    await post(PATHS.join, agreeForm(ids), cookie);
    expect(await getText(PATHS.status, cookie)).toContain(escaped(copy.status.agreed));
  });

  it("lists the version of each document the person agreed to, linking it", async () => {
    const { cookie } = await agree(PERSON_ID);
    const signedAt = await env.DB.prepare("SELECT signed_at FROM signatures LIMIT 1").first<string>(
      "signed_at",
    );
    const body = await getText(PATHS.status, cookie);
    for (const doc of REQUIRED_DOCS) {
      const line = fillText(copy.status.signed, {
        doc: copy.docNames[doc],
        version: 1,
        date: utcDateTime(signedAt ?? ""),
      });
      expect(body).toContain(`<a href="${agreementPath(doc, 1)}">${escaped(line)}</a>`);
    }
  });

  it.each([
    ["left", null],
    ["removed", "conduct"],
  ])("asks a person in state %s to agree again", async (state, reason) => {
    await publishAll();
    await returning(state, reason);
    const body = await getText(PATHS.status, await signIn(PERSON_ID));
    expect(body).toContain(escaped(copy.status.lapsed));
    expect(body).toContain(`href="${PATHS.join}"`);
  });
});

describe("public pages about the rules", () => {
  const PUBLIC = [PATHS.rules, PATHS.projects, PATHS.contact, PATHS.thanks, PATHS.privacy];
  const NO_READS: string[] = [PATHS.contact, PATHS.privacy];

  it.each(PUBLIC)(
    "%s is public, cacheable, one read at most, and asks GitHub nothing",
    async (path) => {
      const github = mockFetch({});
      const { res, d1 } = await fetchCounted(getRequest(path));
      expect(res.status).toBe(200);
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(res.headers.get("cache-control")).toBe(PUBLIC_CACHE);
      expect(d1.roundTrips).toBeLessThanOrEqual(NO_READS.includes(path) ? 0 : 1);
      expect(github).not.toHaveBeenCalled();
      expect(await getText(path, await signIn(PERSON_ID))).toBe(await res.text());
    },
  );

  it.each(PUBLIC)("%s keeps nothing cacheable when it doesn't render", async (path) => {
    const res = await post(path, []);
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBeNull();
  });

  it("shows the days from the settings, as they are now", async () => {
    await setSetting(SETTINGS.resignDays, 45).run();
    const body = await getText(PATHS.rules);
    const grace = String(await settingValue(SETTINGS.graceDays));
    expect(body).toContain(escaped(fillText(copy.rules.change, { resign: 45, grace })));
  });

  it("lists the documents, the bots and the dates the rules apply from", async () => {
    const body = await getText(PATHS.rules);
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
    const repo = REPO.full_name;
    BOTS.perRepo[repo] = [{ id: 1, login: "example-app[bot]" }];
    try {
      const line = `${fillText(copy.rules.botsRepo, { repo })} example-app[bot]`;
      expect(await getText(PATHS.rules)).toContain(`<p>${escaped(line)}</p>`);
    } finally {
      delete BOTS.perRepo[repo];
    }
  });

  /** REPO observing issues, with a guide, and OTHER_REPO with none. */
  async function listed() {
    await addGateRepo(REPO, INSTALLATION, { issue: "observe" });
    await addGateRepo(OTHER_REPO, INSTALLATION);
    await env.DB.prepare("UPDATE gate_repos SET guide_url = ? WHERE repo_id = ?")
      .bind(GUIDE, REPO.id)
      .run();
  }
  const GUIDE = "https://icalendar.readthedocs.io/en/latest/contribute/";
  const guideLink = `<a href="${GUIDE}" target="_blank" rel="noopener">${copy.projectsPage.guide}</a>`;

  it("lists the installed public repos by name, with their guides and each kind's mode", async () => {
    await listed();
    const hidden = { id: 104, full_name: "PyCalendar/hidden" };
    const gone = { id: 105, full_name: "PyCalendar/gone" };
    await addGateRepo(hidden, INSTALLATION);
    await addGateRepo(gone, INSTALLATION);
    await env.DB.batch([
      env.DB.prepare("UPDATE gate_repos SET public = 0 WHERE repo_id = ?").bind(hidden.id),
      env.DB.prepare("UPDATE gate_repos SET status = 'removed' WHERE repo_id = ?").bind(gone.id),
    ]);
    const body = await getText(PATHS.projects);
    const heads = [...body.matchAll(/<h2>(.*?)<\/h2>/g)].map((m) => m[1]);
    expect(heads).toEqual([
      `<a href="${repoUrl(OTHER_REPO.full_name)}">${OTHER_REPO.full_name}</a>`,
      `<a href="${repoUrl(REPO.full_name)}">${REPO.full_name}</a> · ${guideLink}`,
    ]);
    expect(body).toContain(`<p>${copy.projectsPage.ours}</p>`);
    const kinds = KINDS.map((k) => copy.kinds[k]).join("|");
    const labels = [...body.matchAll(new RegExp(`<li>(?:${kinds}): (.*?)</li>`, "g"))].map(
      (m) => m[1],
    );
    expect(labels).toHaveLength(2 * KINDS.length);
    expect(labels.filter((l) => l !== escaped(copy.modes.off))).toEqual([
      escaped(copy.modes.observe),
    ]);
  });

  it("thanks people and lists each repo's guide, then links their agreement", async () => {
    await listed();
    const { res, d1 } = await fetchCounted(getRequest(PATHS.thanks));
    expect(d1.roundTrips).toBe(1);
    const body = await res.text();
    expect(body).toContain(escaped(copy.thanks.text));
    expect(body).toContain(escaped(copy.thanks.guides));
    expect(body.split('target="_blank"')).toHaveLength(2);
    expect(body).toContain(guideLink);
    expect(body).toContain(`<a href="${PATHS.status}">${copy.status.title}</a>`);
  });

  it("says what this site keeps, for how long, and links the shared policy", async () => {
    const body = await getText(PATHS.privacy);
    const t = copy.privacy;
    expect(body).toContain(escaped(fillText(t.updated, { date: utcDate(PRIVACY_UPDATED) })));
    expect(body).toContain(`<a href="${PYCAL_PRIVACY}">${t.policy}</a>`);
    for (const [line, slots] of [
      [t.kept.signIn, { hours: KEPT.signInHours }],
      [t.kept.checks, { days: KEPT.checkDays }],
      [t.kept.closing, { days: KEPT.closingDays }],
      [t.backups, { days: BACKUP_DAYS }],
      [t.india, { age: INDIA_ADULT_AGE }],
    ] as const) {
      expect(body).toContain(escaped(fillText(line, slots)));
    }
    expect(body).toContain(rendered(t.decisions, { email: EMAIL_HTML }));
  });

  it("keeps the numbers on the privacy page in step with what the code does", () => {
    // Eight hours of session, then the hourly purge; fourteen days after a close's last try.
    expect(KEPT).toEqual({ signInHours: 9, checkDays: 90, closingDays: 16 });
  });

  it("points from the rules to the privacy page", async () => {
    const body = await getText(PATHS.rules);
    expect(body).toContain(`<a href="${PATHS.privacy}">${copy.privacy.link}</a>`);
  });

  it("gives the address to write to", async () => {
    const body = await getText(PATHS.contact);
    expect(body).toContain(rendered(copy.contact.text, { email: EMAIL_HTML }));
  });

  it.each(["/", PATHS.rules, PATHS.projects, PATHS.contact, agreementPath("coc", 1)])(
    "%s links the rules, the projects, the contact and the privacy page in its footer",
    async (path) => {
      await publishVersion("coc");
      const body = await getText(path);
      const footer = body.match(/<footer>[\s\S]*<\/footer>/)?.[0] ?? "";
      const pages = [PATHS.rules, PATHS.projects, PATHS.contact, PATHS.privacy];
      for (const href of [...pages, `mailto:${CONTACT_EMAIL}`]) {
        expect(footer).toContain(`href="${href}"`);
      }
    },
  );
});

describe("agreement pages", () => {
  it("serve the stored snapshot of the newest or a given version", async () => {
    await publishVersion("coc", 1);
    await publishVersion("coc", 2);
    const latest = await get(agreementPath("coc"));
    expect(latest.headers.getSetCookie()).toEqual([]);
    const body = await latest.text();
    expect(body).toContain("<p>coc v2</p>");
    expect(body).toContain(fillText(copy.version, { version: 2, date: utcDay(NOW) }));
    expect(await getText(agreementPath("coc", 1))).toContain("<p>coc v1</p>");
  });

  it.each([
    agreementPath("coc"),
    agreementPath("membership-terms"),
    // Retired in plan 3.26, decision 6.
    agreementPath("contributor-terms"),
    agreementPath("contributor-terms", 1),
    agreementPath("ai-policy", 2),
    agreementPath("ai-policy", 0),
    agreementPath("ai-policy", "01"),
  ])("answer 404 for %s", async (path) => {
    await publishVersion("ai-policy");
    expect((await get(path)).status).toBe(404);
  });
});
