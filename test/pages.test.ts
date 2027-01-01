import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  agreementPath,
  BOTS,
  CLAUSE_STARTS,
  type Clause,
  CONTACT_EMAIL,
  PACKAGES_LIST,
  PATHS,
  PRIVACY_POLICY,
  REQUIRED_DOCS,
  repoUrl,
} from "../src/config";
import { copy, fillText } from "../src/copy";
import { KEPT } from "../src/lib/privacy";
import { SETTINGS } from "../src/lib/settings";
import { utcDate, utcDateTime } from "../src/lib/time";
import { PUBLIC_CACHE } from "../src/routes/pages";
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
  LONG_AGO,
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
  it("is public, sets no cookie, and says how to start", async () => {
    const plain = await get("/");
    expect(plain.status).toBe(200);
    expect(plain.headers.getSetCookie()).toEqual([]);
    const body = await plain.text();
    expect(body).toMatch(/^<!DOCTYPE html><html lang="en">/);
    expect(body).toContain(escaped(copy.home.headline));
    expect(body).toContain(`href="${PATHS.join}"`);
    expect(body).not.toContain(`action="${PATHS.logout}"`);
  });

  it("sends someone signed in to their agreement instead of signing in again", async () => {
    const body = await getText("/", await signIn(1));
    expect(body).toContain(`action="${PATHS.logout}"`);
    expect(body).toContain(`<a class="btn btn-primary" href="${PATHS.status}">`);
    expect(body).not.toContain(`href="${PATHS.join}"`);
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
      const tile = body.match(
        new RegExp(`<a class="package" href="${agreementPath(doc, 1)}">.*?</a>`),
      );
      expect(tile?.[0]).toContain(copy.docNames[doc]);
      expect(tile?.[0]).toContain(fillText(copy.status.versionBadge, { version: 1 }));
      expect(tile?.[0]).toContain(
        fillText(copy.status.signedOn, { date: utcDate(signedAt ?? "") }),
      );
    }
  });

  it("asks a removed person to agree again", async () => {
    await publishAll();
    await returning("removed", "conduct");
    const body = await getText(PATHS.status, await signIn(PERSON_ID));
    expect(body).toContain(escaped(copy.status.lapsed));
    expect(body).toContain(`href="${PATHS.join}"`);
  });

  it("says when a person withdrew, and asks them to agree again", async () => {
    await publishAll();
    await returning("left", null);
    const body = await getText(PATHS.status, await signIn(PERSON_ID));
    expect(body).toContain(escaped(fillText(copy.status.left, { date: utcDateTime(LONG_AGO) })));
    expect(body).toContain(`href="${PATHS.join}"`);
    expect(body).not.toContain(`href="${PATHS.withdraw}"`);
  });
});

describe("public pages about the rules", () => {
  const PUBLIC = [PATHS.rules, PATHS.projects, PATHS.thanks];

  it.each(PUBLIC)(
    "%s is public, cacheable, one read at most, and asks GitHub nothing",
    async (path) => {
      const github = mockFetch({});
      const { res, d1 } = await fetchCounted(getRequest(path));
      expect(res.status).toBe(200);
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(res.headers.get("cache-control")).toBe(PUBLIC_CACHE);
      expect(d1.roundTrips).toBeLessThanOrEqual(1);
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
    for (const bot of BOTS.default) expect(body).toContain(bot.login);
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
      const line = fillText(copy.rules.botsRepo, { repo, bots: "example-app[bot]" });
      expect(await getText(PATHS.rules)).toContain(`<p>${escaped(line)}</p>`);
    } finally {
      delete BOTS.perRepo[repo];
    }
  });

  it("lists the installed public repos by name, with what each does with new items", async () => {
    await addGateRepo(REPO, INSTALLATION, { issue: "enforce" });
    await addGateRepo(OTHER_REPO, INSTALLATION);
    const hidden = { id: 104, full_name: "PyCalendar/hidden" };
    const gone = { id: 105, full_name: "PyCalendar/gone" };
    await addGateRepo(hidden, INSTALLATION);
    await addGateRepo(gone, INSTALLATION);
    await env.DB.batch([
      env.DB.prepare("UPDATE gate_repos SET public = 0 WHERE repo_id = ?").bind(hidden.id),
      env.DB.prepare("UPDATE gate_repos SET status = 'removed' WHERE repo_id = ?").bind(gone.id),
    ]);
    const body = await getText(PATHS.projects);
    const tile = (repo: string, text: string) =>
      new RegExp(`<a class="package" href="${repoUrl(repo)}">.*?</span></span>${text}</a>`);
    const [gated = "", open = ""] = body.slice(body.indexOf('id="agree-first"')).split('id="open"');
    // Only some kinds ask people to agree first, so the tile says which.
    const partly = fillText(copy.projectsPage.partly, {
      gated: "issues",
      open: "pull requests and discussions",
    });
    expect(gated).toMatch(tile(REPO.full_name, `<span class="tile-text">${partly}</span>`));
    // Its list already says all there is to say.
    expect(open).toMatch(tile(OTHER_REPO.full_name, ""));
    expect(body.match(/<a class="package"/g)).toHaveLength(2);
    expect(body).toContain(`href="${PACKAGES_LIST}"`);
  });

  it("thanks people, then sends them to the packages and their agreement", async () => {
    const { res, d1 } = await fetchCounted(getRequest(PATHS.thanks));
    expect(d1.roundTrips).toBe(0);
    const body = await res.text();
    expect(body).toContain(escaped(copy.thanks.text));
    expect(body).toContain(`href="${PACKAGES_LIST}"`);
    expect(body).toContain(`href="${PATHS.status}"`);
  });

  it("sends /privacy to the one privacy policy, on pycal.org, without reading anything", async () => {
    const { res, d1 } = await fetchCounted(getRequest(PATHS.privacy));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(PRIVACY_POLICY);
    expect(d1.roundTrips).toBe(0);
  });

  it("keeps the numbers in the privacy policy in step with what the code does", () => {
    // pycal.org/privacy states these. If this fails, update it there first, then here.
    expect(KEPT).toEqual({
      signInHours: 9,
      checkDays: 90,
      closingDays: 16,
      backupDays: 7,
      adminLinkYears: 3,
      banAppealDays: 7,
    });
  });

  it("points from the rules to the privacy page", async () => {
    const body = await getText(PATHS.rules);
    expect(body).toContain(`<a href="${PATHS.privacy}">${copy.rules.privacyLink}</a>`);
  });

  it("says where to write, on the rules, where /contact leads", async () => {
    const res = await get(PATHS.contact);
    expect([res.status, res.headers.get("location")]).toEqual([302, `${PATHS.rules}#contact`]);
    const body = await getText(PATHS.rules);
    expect(body).toContain('id="contact"');
    const privacy = `<a href="${PATHS.privacy}">${copy.rules.privacyLink}</a>`;
    expect(body).toContain(rendered(copy.rules.contact, { email: EMAIL_HTML, privacy }));
  });

  it.each(["/", PATHS.rules, PATHS.projects, agreementPath("coc", 1)])(
    "%s has the menu, and the privacy policy and address in its footer",
    async (path) => {
      await publishVersion("coc");
      const body = await getText(path);
      for (const page of [PATHS.rules, PATHS.projects, PATHS.status]) {
        expect(body).toContain(`href="${page}"`);
      }
      const footer = body.match(/<footer>[\s\S]*<\/footer>/)?.[0] ?? "";
      expect(footer).toContain(`href="${PRIVACY_POLICY}"`);
      expect(footer).toContain(`href="mailto:${CONTACT_EMAIL}"`);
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
    expect(body).toContain(fillText(copy.version, { version: 2, date: utcDate(NOW) }));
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
