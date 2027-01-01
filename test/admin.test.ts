import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  agreementPath,
  DOCS,
  type DocId,
  PATHS,
  REQUIRED_DOCS,
  RULE_DATES_URL,
} from "../src/config";
import { copy, fillText, PLACEHOLDER } from "../src/copy";
import { FRESH_SIGN_IN_MS } from "../src/lib/admin";
import { GENESIS_HEAD, pidActor, verifyRows } from "../src/lib/audit";
import { sha256Hex } from "../src/lib/crypto";
import { API_BASE } from "../src/lib/github";
import { isolateCache, NOT_OWNER_MS } from "../src/lib/github-app";
import { resignDeadline } from "../src/lib/publishing";
import { SETTINGS } from "../src/lib/settings";
import { DAY_MS, MINUTE_MS, utcDateTime } from "../src/lib/time";
import {
  ADMIN_ID,
  activeOwner,
  agreeForm,
  auditEntries,
  auditRows,
  calledUrls,
  changeRules,
  count,
  escaped,
  expectD1Budget,
  expectPage,
  fetchCounted,
  get,
  getRequest,
  getText,
  mockFetch,
  notFound,
  orgMembership,
  ownerAnswers,
  pastGrace,
  pidOf,
  post,
  publishAll,
  publishVersion,
  type Route,
  redirectOf,
  rendered,
  settingValue,
  signIn,
  signInUrl,
  status,
  tablesHolding,
} from "./helpers";

// What the mocked sources hold; tests change them to stand for a new commit.
let commit = "c1";
let wording = "first";
const COMMITTED_AT = "2026-12-09T10:42:13Z";

function sourceText(doc: DocId) {
  return `<p>The ${wording} text of ${doc}.</p>`;
}

/** Where a document's text is read from: its pycal.org page. */
function sourceUrl(doc: DocId) {
  return DOCS[doc].source.url;
}

/**
 * A source answering with `text()`, wrapped in a page. It's read on every request, so
 * tests can change the wording after mocking.
 */
function sourceAnswer(text: () => string): Route {
  return () => new Response(`<html><body><nav>pycal</nav><main>${text()}</main></body></html>`);
}

/** GitHub and pycal.org answering for every document's source as it is now. */
function sourceRoutes(): Record<string, Route> {
  const routes: Record<string, Route> = {};
  for (const doc of REQUIRED_DOCS) {
    const source = DOCS[doc].source;
    const query = new URLSearchParams({ path: source.path, per_page: "1" });
    routes[`GET ${API_BASE}/repos/${source.repo}/commits?${query}`] = () =>
      Response.json([{ sha: commit, commit: { committer: { date: COMMITTED_AT } } }]);
    routes[`GET ${sourceUrl(doc)}`] = sourceAnswer(() => sourceText(doc));
  }
  return routes;
}

/** GitHub answering the admin checks with `membership`, and every source unless `overrides` says otherwise. */
function mockGitHub(membership: Route = activeOwner, overrides: Record<string, Route> = {}) {
  return mockFetch({ ...ownerAnswers(membership), ...sourceRoutes(), ...overrides });
}

/** The commit and hash the check page for `doc` asks to publish. */
async function checked(doc: DocId, cookie: string): Promise<[string, string][]> {
  const body = await getText(`${PATHS.admin}/${doc}/check`, cookie);
  const field = (name: string) => body.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1];
  return [
    ["commit", field("commit") ?? ""],
    ["sha256", field("sha256") ?? ""],
  ];
}

function publish(doc: string, cookie: string, form: [string, string][]) {
  return post(`${PATHS.admin}/${doc}`, form, cookie);
}

interface VersionRow {
  version: number;
  source_repo: string;
  source_path: string;
  source_commit: string;
  html: string;
  content_sha256: string;
  min_read_seconds: number;
  material: number;
  resign_deadline: string | null;
  projects_sha256: string | null;
  published_at: string;
  published_by_pid: string;
}

async function versions(doc: DocId) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM document_versions WHERE doc_id = ? ORDER BY version",
  )
    .bind(doc)
    .all<VersionRow>();
  return results;
}

beforeEach(() => {
  commit = "c1";
  wording = "first";
});

/** Every admin section's first page. */
const SECTIONS = [
  PATHS.adminHome,
  PATHS.admin,
  PATHS.gate,
  PATHS.security,
  PATHS.people,
  PATHS.bans,
];

/** A response as a client sees it: status, headers and body. */
async function seen(res: Response) {
  return { status: res.status, headers: [...res.headers], body: await res.text() };
}

/** A GET or a POST of `path` with `cookie`. */
function send(method: string, path: string, cookie: string) {
  return method === "GET" ? get(path, cookie) : post(path, [], cookie);
}

/** Every text an admin page could carry, without its placeholders. */
function adminTexts(): string[] {
  const all = (v: unknown): string[] =>
    typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(all) : [];
  return [copy.admin, copy.gate, copy.security]
    .flatMap(all)
    .flatMap((t) => t.split(PLACEHOLDER))
    .filter((t) => t.trim().length > 3);
}

/** What a path with no page answers. */
const notFoundText = async () => (await get("/nope")).text();

describe("the way to the admin pages", () => {
  it("lists every section, for an owner", async () => {
    mockGitHub();
    const body = await getText(PATHS.adminHome, await signIn(ADMIN_ID));
    for (const at of ["admin", "gate", "security", "people", "bans"] as const) {
      expect(body).toContain(`<a class="package" href="${PATHS[at]}">`);
      expect(body).toContain(escaped(copy.adminHome.sections[at]));
    }
  });

  it("is in the home page's menu for owners only, and asks GitHub nothing", async () => {
    const github = mockFetch({});
    const link = `href="${PATHS.adminHome}"`;
    const owners = { EXPECTED_OWNER_IDS: String(ADMIN_ID) };
    const owner = await get("/", await signIn(ADMIN_ID), owners);
    expect(await owner.text()).toContain(link);
    expect(owner.headers.get("cache-control")).toBe("private, no-store");
    expect(await getText("/", await signIn(1), owners)).not.toContain(link);
    const { res, d1 } = await fetchCounted(getRequest("/"), owners);
    expect(await res.text()).not.toContain(link);
    expect(d1.roundTrips).toBe(0);
    expect(github).not.toHaveBeenCalled();
  });
});

describe("admin guard", () => {
  // Everyone GitHub doesn't confirm as an owner gets an unknown path's 404.
  it.each<[string, () => Promise<string>]>([
    ["isn't signed in", async () => ""],
    ["hasn't agreed", () => signIn(1)],
    [
      "has agreed",
      async () => {
        const { cookie } = await changeRules(1, DAY_MS);
        return cookie;
      },
    ],
    [
      "has a stale session",
      async () => {
        const cookie = await signIn(1);
        const stale = new Date(Date.now() - FRESH_SIGN_IN_MS - MINUTE_MS).toISOString();
        await env.DB.prepare("UPDATE sessions SET created_at = ?").bind(stale).run();
        return cookie;
      },
    ],
  ])("answers someone who %s and doesn't own the org like an unknown path", async (_, who) => {
    const cookie = await who();
    mockFetch(ownerAnswers(notFound, 1));
    const unknown = [await seen(await get("/admin/nope", cookie)), await seen(await get("/nope"))];
    expect(unknown[0]).toEqual(unknown[1]);
    const texts = adminTexts();
    for (const home of SECTIONS) {
      for (const path of [home, `${home}/check`]) {
        for (const method of ["GET", "POST"]) {
          const res = await seen(await send(method, path, cookie));
          expect(res, `${method} ${path}`).toEqual(unknown[0]);
          for (const text of texts) expect(res.body).not.toContain(text);
        }
      }
    }
  });

  it("reads nothing and asks GitHub nothing for someone who isn't signed in", async () => {
    const github = mockFetch({});
    for (const home of SECTIONS) {
      const { res, d1 } = await fetchCounted(getRequest(home));
      expect(res.status).toBe(404);
      expect(d1.roundTrips).toBe(0);
    }
    expect(github).not.toHaveBeenCalled();
  });

  it("asks GitHub about someone who doesn't own the org at most twice per ten minutes", async () => {
    const someone = 1;
    const github = mockFetch(ownerAnswers(notFound, someone));
    const cookie = await signIn(someone);
    const asks = () => calledUrls(github).filter((u) => u.startsWith(`${API_BASE}/user/`)).length;
    expect((await get(PATHS.admin, cookie)).status).toBe(404);
    const first = calledUrls(github).filter((u) => !u.endsWith("/access_tokens"));
    expect(first.length).toBeLessThanOrEqual(2);
    expect((await get(PATHS.gate, cookie)).status).toBe(404);
    expect(asks()).toBe(1);
    // Past the cached answer, GitHub is asked again.
    for (const [id, until] of isolateCache.notOwner) {
      isolateCache.notOwner.set(id, until - NOT_OWNER_MS - 1);
    }
    await get(PATHS.admin, cookie);
    expect(asks()).toBe(2);
  });

  it("answers 404 when GitHub fails before confirming an owner, and asks again next time", async () => {
    mockGitHub(status(503));
    const cookie = await signIn(ADMIN_ID);
    for (const res of [
      await get(PATHS.admin, cookie),
      await publish("coc", cookie, [["commit", "c1"]]),
    ]) {
      expect([res.status, await res.text()]).toEqual([404, await notFoundText()]);
    }
    expect(await count("document_versions")).toBe(0);
    expect(isolateCache.notOwner.size).toBe(0);
  });

  it("sends an owner back to sign in when their sign-in is too old", async () => {
    const cookie = await signIn(ADMIN_ID);
    const stale = new Date(Date.now() - FRESH_SIGN_IN_MS - MINUTE_MS).toISOString();
    await env.DB.prepare("UPDATE sessions SET created_at = ?").bind(stale).run();
    mockGitHub();
    expect(redirectOf(await get(`${PATHS.admin}/coc/check`, cookie))).toEqual([
      302,
      signInUrl(`${PATHS.admin}/coc/check`),
    ]);
    expect(redirectOf(await publish("coc", cookie, []))).toEqual([303, signInUrl(PATHS.admin)]);
  });

  it("counts a sign-in time it can't read as too old", async () => {
    const cookie = await signIn(ADMIN_ID);
    await env.DB.prepare("UPDATE sessions SET created_at = 'not a date'").run();
    mockGitHub();
    expect(redirectOf(await get(PATHS.admin, cookie))).toEqual([302, signInUrl(PATHS.admin)]);
  });

  it("asks an owner who hasn't agreed to agree first", async () => {
    await publishAll();
    mockGitHub();
    const res = await get(PATHS.admin, await signIn(ADMIN_ID));
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toContain(escaped(copy.admin.notAgreed));
    expect(body).toContain(`<a href="${PATHS.join}">`);
  });

  it("lets an owner in who has agreed, asking GitHub every time, within three D1 round trips", async () => {
    const cookie = await signIn(ADMIN_ID);
    expect((await post(PATHS.join, agreeForm(await publishAll()), cookie)).status).toBe(303);
    const github = mockGitHub();
    for (const path of SECTIONS) {
      const { res, d1 } = await fetchCounted(getRequest(path, cookie));
      expect(res.status).toBe(200);
      expectD1Budget(d1);
    }
    const memberships = calledUrls(github).filter((url) => url.includes("/memberships/"));
    expect(memberships).toHaveLength(SECTIONS.length);
  });

  it.each([
    ["the window to agree again", DAY_MS],
    ["grace", -DAY_MS],
  ])("lets an owner in during %s", async (_, offset) => {
    const { cookie } = await changeRules(ADMIN_ID, offset);
    mockGitHub();
    expect((await get(PATHS.admin, cookie)).status).toBe(200);
  });

  it("refuses an owner whose grace has ended", async () => {
    const { cookie } = await changeRules(ADMIN_ID, await pastGrace());
    mockGitHub();
    await expectPage(await get(PATHS.admin, cookie), 403, copy.admin.notAgreed);
  });

  it("lets an admin in while a document is unpublished, since nobody can agree yet", async () => {
    await publishVersion("coc");
    mockGitHub();
    expect((await get(PATHS.admin, await signIn(ADMIN_ID))).status).toBe(200);
  });

  it("answers an active member who isn't an owner with a plain 404", async () => {
    mockGitHub(orgMembership("active", "member"));
    const res = await get(PATHS.admin, await signIn(ADMIN_ID));
    expect([res.status, await res.text()]).toEqual([404, await notFoundText()]);
  });

  it.each([
    ["can't be read", status(500)],
    ["has no main text", () => new Response("<html><body><nav>pycal</nav></body></html>")],
  ])("answers 502 when a source %s, and publishes nothing", async (_, answer) => {
    mockGitHub(activeOwner, { [`GET ${sourceUrl("coc")}`]: answer });
    const cookie = await signIn(ADMIN_ID);
    for (const res of [
      await get(`${PATHS.admin}/coc/check`, cookie),
      await publish("coc", cookie, [["commit", "c1"]]),
    ]) {
      await expectPage(res, 502, copy.admin.githubFailed);
    }
    expect(await count("document_versions")).toBe(0);
  });

  it("refuses a page when Cloudflare hid its email addresses, and publishes nothing", async () => {
    // What Email Address Obfuscation makes of a mailto link; the code after # changes every read.
    const hidden = `<p><a href="/cdn-cgi/l/email-protection#5a2e3f">[email&#160;protected]</a></p>`;
    mockGitHub(activeOwner, { [`GET ${sourceUrl("coc")}`]: sourceAnswer(() => hidden) });
    const cookie = await signIn(ADMIN_ID);
    for (const res of [
      await get(`${PATHS.admin}/coc/check`, cookie),
      await publish("coc", cookie, [["commit", commit]]),
    ]) {
      await expectPage(res, 422, copy.admin.emailHidden);
    }
    expect(await count("document_versions")).toBe(0);
  });

  it.each(["membership-terms", "contributor-terms"])(
    "answers 404 for the document %s, which doesn't exist",
    async (doc) => {
      mockGitHub();
      const cookie = await signIn(ADMIN_ID);
      expect((await get(`${PATHS.admin}/${doc}/check`, cookie)).status).toBe(404);
      expect((await publish(doc, cookie, [])).status).toBe(404);
    },
  );

  it("answers other admin paths with a plain 404, without the admin check", async () => {
    const github = mockFetch({});
    for (const path of ["/admin/other", "/administrator", `${PATHS.admin}-x`]) {
      const res = await get(path, await signIn(ADMIN_ID));
      expect([res.status, await res.text()]).toEqual([404, await notFoundText()]);
    }
    expect(github).not.toHaveBeenCalled();
  });
});

describe("publishing", () => {
  it("lists every document with a link to check its source", async () => {
    mockGitHub();
    const body = await getText(PATHS.admin, await signIn(ADMIN_ID));
    for (const doc of REQUIRED_DOCS) {
      expect(body).toMatch(
        new RegExp(`<a [^>]*href="${PATHS.admin}/${doc}/check">${copy.admin.check}</a>`),
      );
    }
    expect(body.split(copy.admin.notPublished)).toHaveLength(REQUIRED_DOCS.length + 1);
  });

  it("previews a page's text and publishes it as version 1", async () => {
    mockGitHub();
    const cookie = await signIn(ADMIN_ID);
    const check = await getText(`${PATHS.admin}/coc/check`, cookie);
    expect(check).toContain(sourceText("coc"));
    expect(check).not.toContain("<nav>");
    expect(check).toContain(fillText(copy.admin.publish, { version: 1 }));
    expect(check).not.toContain('name="kind"');
    expect(check).toContain(fillText(copy.admin.readingTime, { minutes: 1 }));

    const res = await publish("coc", cookie, await checked("coc", cookie));
    expect(redirectOf(res)).toEqual([303, PATHS.admin]);

    const [row] = await versions("coc");
    const pid = await pidOf(ADMIN_ID);
    expect(row).toMatchObject({
      version: 1,
      source_repo: DOCS.coc.source.repo,
      source_path: DOCS.coc.source.path,
      source_commit: "c1",
      html: sourceText("coc"),
      content_sha256: await sha256Hex(sourceText("coc")),
      material: 1,
      resign_deadline: null,
      projects_sha256: null,
      published_by_pid: pid,
    });

    const rows = await auditRows();
    expect((await auditEntries()).map((r) => [r.actor, r.subject, r.action, r.data])).toEqual([
      [
        pidActor(pid),
        null,
        "doc.published",
        { doc: "coc", version: 1, sha256: row?.content_sha256, commit: "c1", material: true },
      ],
    ]);
    expect(await verifyRows(rows, GENESIS_HEAD)).toEqual({ ok: true, checked: 1 });

    // The public page serves exactly the bytes whose hash was stored.
    expect(await getText(agreementPath("coc", 1))).toContain(row?.html);
  });

  it("has nothing to publish when the text is the same as the newest version", async () => {
    mockGitHub();
    const cookie = await signIn(ADMIN_ID);
    const form = await checked("coc", cookie);
    await publish("coc", cookie, form);
    commit = "c2";
    const check = await getText(`${PATHS.admin}/coc/check`, cookie);
    expect(check).toContain(escaped(fillText(copy.admin.unchanged, { version: 1 })));
    expect(check).not.toContain(`action="${PATHS.admin}`);
    const again = await publish("coc", cookie, await checked("coc", cookie));
    expect(again.status).toBe(409);
    expect(await count("document_versions")).toBe(1);
  });

  it.each([
    ["minor", 0],
    ["material", 1],
  ])("publishes a %s version 2", async (kind, material) => {
    mockGitHub();
    const cookie = await signIn(ADMIN_ID);
    await publish("ai-policy", cookie, await checked("ai-policy", cookie));
    commit = "c2";
    wording = "second";
    const check = await getText(`${PATHS.admin}/ai-policy/check`, cookie);
    expect(check).toContain(`/compare/c1...c2"`);
    const source = rendered(copy.admin.source, {
      repo: DOCS["ai-policy"].source.repo,
      commit: "<code>c2</code>",
      date: utcDateTime(COMMITTED_AT),
    });
    expect(check).toContain(source);
    // Neither kind of change is chosen for them.
    expect(check).toContain('name="kind" value="minor" required');
    expect(check).not.toContain(" checked");
    expect(check).toContain(escaped(fillText(copy.admin.materialMoves, { count: 0 })));
    // And a reminder that a new rule needs a start date.
    expect(check).toContain(`href="${RULE_DATES_URL}"`);
    expect(check).toContain(fillText(copy.admin.publish, { version: 2 }));

    const form = await checked("ai-policy", cookie);
    expect((await publish("ai-policy", cookie, [...form, ["kind", kind]])).status).toBe(303);
    const [, v2] = await versions("ai-policy");
    expect(v2).toMatchObject({ version: 2, source_commit: "c2", material });
    const days = Number(await settingValue(SETTINGS.resignDays));
    const deadline = resignDeadline(v2?.published_at ?? "", days);
    expect(v2?.resign_deadline).toBe(material ? deadline : null);
  });

  it("refuses a material version while resign_days is missing, publishing nothing", async () => {
    mockGitHub();
    const cookie = await signIn(ADMIN_ID);
    await publish("ai-policy", cookie, await checked("ai-policy", cookie));
    commit = "c2";
    wording = "second";
    await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(SETTINGS.resignDays).run();
    const form = await checked("ai-policy", cookie);
    expect((await publish("ai-policy", cookie, [...form, ["kind", "material"]])).status).toBe(500);
    expect(await versions("ai-policy")).toHaveLength(1);
  });

  it("sends the admin back to check when the source changed after checking", async () => {
    mockGitHub();
    const cookie = await signIn(ADMIN_ID);
    const form = await checked("coc", cookie);
    commit = "c2";
    wording = "second";
    const res = await publish("coc", cookie, form);
    expect(res.status).toBe(409);
    const body = await res.text();
    expect(body).toContain(escaped(copy.admin.moved));
    expect(body).toContain(sourceText("coc"));
    expect(await count("document_versions")).toBe(0);
    expect(await count("audit_log")).toBe(0);
  });

  it("publishes once when two posts race", async () => {
    mockGitHub();
    const cookie = await signIn(ADMIN_ID);
    const form = await checked("coc", cookie);
    const responses = await Promise.all([1, 2].map(() => publish("coc", cookie, form)));
    expect(responses.map((r) => r.status).sort()).toEqual([303, 409]);
    expect(await count("document_versions")).toBe(1);
    expect(await count("subjects")).toBe(1);
    expect(await verifyRows(await auditRows(), GENESIS_HEAD)).toEqual({ ok: true, checked: 1 });
  });

  it("keeps the admin's GitHub id only in sessions and subjects", async () => {
    mockGitHub();
    const cookie = await signIn(ADMIN_ID);
    await publish("coc", cookie, await checked("coc", cookie));
    expect(await count("document_versions")).toBe(1);
    expect(await tablesHolding(ADMIN_ID)).toEqual(["sessions", "subjects"]);
  });
});
