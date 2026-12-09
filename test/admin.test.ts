import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { DOCS, type DocId, PATHS, REQUIRED_DOCS } from "../src/config";
import { copy, fillText } from "../src/copy";
import { FRESH_SIGN_IN_MS } from "../src/lib/admin";
import { GENESIS_HEAD, verifyRows } from "../src/lib/audit";
import { sha256Hex } from "../src/lib/crypto";
import { API_BASE } from "../src/lib/github";
import { isolateCache } from "../src/lib/github-app";
import { projectListHtml, projectsSha256 } from "../src/lib/projects";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "../src/lib/time";
import {
  ADMIN_ID,
  APP_TOKEN_URL,
  activeOwner,
  agree,
  agreeForm,
  appToken,
  auditRows,
  calledUrls,
  count,
  escaped,
  get,
  graceMs,
  insertDocVersion,
  iso,
  mockFetch,
  notFound,
  ownerCheck,
  pidOf,
  post,
  publishAll,
  publishVersion,
  type Route,
  settingValue,
  signIn,
  tablesHolding,
} from "./helpers";

// What the mocked sources hold; tests change them to stand for a new commit.
let commit = "c1";
let wording = "first";
const COMMITTED_AT = "2026-12-09T10:42:13Z";

function sourceText(doc: DocId) {
  return `<p>The ${wording} text of ${doc}.</p>`;
}

/** Where a document's text is read from: its pycal.org page, or its file at the current commit. */
function sourceUrl(doc: DocId) {
  const source = DOCS[doc].source;
  return source.kind === "page"
    ? source.url
    : `${API_BASE}/repos/${source.repo}/contents/${source.path}?ref=${commit}`;
}

/**
 * A source answering with `text()`, wrapped in a page for pycal.org pages. It's read on
 * every request, so tests can change the wording after mocking.
 */
function sourceAnswer(doc: DocId, text: () => string): Route {
  return DOCS[doc].source.kind === "page"
    ? () => new Response(`<html><body><nav>pycal</nav><main>${text()}</main></body></html>`)
    : () => new Response(text());
}

/** GitHub and pycal.org answering for every document's source as it is now. */
function sourceRoutes(): Record<string, Route> {
  const routes: Record<string, Route> = {};
  for (const doc of REQUIRED_DOCS) {
    const source = DOCS[doc].source;
    const query = new URLSearchParams({ path: source.path, per_page: "1" });
    routes[`GET ${API_BASE}/repos/${source.repo}/commits?${query}`] = () =>
      Response.json([{ sha: commit, commit: { committer: { date: COMMITTED_AT } } }]);
    routes[`GET ${sourceUrl(doc)}`] = sourceAnswer(doc, () => sourceText(doc));
  }
  return routes;
}

/** GitHub answering the admin checks with `membership`, and every source unless `overrides` says otherwise. */
function mockGitHub(membership: Route = activeOwner, overrides: Record<string, Route> = {}) {
  return mockFetch({
    [`POST ${APP_TOKEN_URL}`]: appToken,
    ...ownerCheck(ADMIN_ID, membership),
    ...sourceRoutes(),
    ...overrides,
  });
}

/** The commit and hash the check page for `doc` asks to publish. */
async function checked(doc: DocId, cookie: string): Promise<[string, string][]> {
  const body = await (await get(`${PATHS.admin}/${doc}/check`, cookie)).text();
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

describe("admin guard", () => {
  it("sends signed-out people to sign in and back", async () => {
    const res = await get(`${PATHS.admin}/coc/check`);
    expect([res.status, res.headers.get("location")]).toEqual([
      302,
      `/login?next=${PATHS.admin}/coc/check`,
    ]);
  });

  it("sends someone back to sign in when their sign-in is too old", async () => {
    const cookie = await signIn(ADMIN_ID);
    const stale = new Date(Date.now() - FRESH_SIGN_IN_MS - MINUTE_MS).toISOString();
    await env.DB.prepare("UPDATE sessions SET created_at = ?").bind(stale).run();
    const github = mockFetch({});
    const check = await get(`${PATHS.admin}/coc/check`, cookie);
    expect([check.status, check.headers.get("location")]).toEqual([
      302,
      `/login?next=${PATHS.admin}/coc/check`,
    ]);
    const posted = await publish("coc", cookie, []);
    expect([posted.status, posted.headers.get("location")]).toEqual([
      303,
      `/login?next=${PATHS.admin}`,
    ]);
    expect(github).not.toHaveBeenCalled();
  });

  it("counts a sign-in time it can't read as too old", async () => {
    const cookie = await signIn(ADMIN_ID);
    await env.DB.prepare("UPDATE sessions SET created_at = 'not a date'").run();
    const github = mockFetch({});
    const res = await get(PATHS.admin, cookie);
    expect([res.status, res.headers.get("location")]).toEqual([302, `/login?next=${PATHS.admin}`]);
    expect(github).not.toHaveBeenCalled();
  });

  it("refuses someone who doesn't own the org, and doesn't ask GitHub again soon", async () => {
    const someone = 1;
    const github = mockFetch({
      [`POST ${APP_TOKEN_URL}`]: appToken,
      ...ownerCheck(someone, notFound),
    });
    const cookie = await signIn(someone);
    const res = await get(PATHS.admin, cookie);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(escaped(copy.admin.notAdmin));
    const asked = calledUrls(github).length;
    expect((await get(PATHS.admin, cookie)).status).toBe(403);
    expect(calledUrls(github)).toHaveLength(asked);
  });

  it("asks an admin who hasn't agreed to agree first, without asking GitHub", async () => {
    await publishAll();
    const github = mockFetch({});
    const res = await get(PATHS.admin, await signIn(ADMIN_ID));
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toContain(escaped(copy.admin.notAgreed));
    expect(body).toContain(`<a href="${PATHS.join}">`);
    expect(github).not.toHaveBeenCalled();
  });

  it("lets an owner in who has agreed, asking GitHub every time", async () => {
    const cookie = await signIn(ADMIN_ID);
    expect((await post(PATHS.join, agreeForm(await publishAll()), cookie)).status).toBe(303);
    const github = mockGitHub();
    for (let i = 0; i < 2; i++) expect((await get(PATHS.admin, cookie)).status).toBe(200);
    const memberships = calledUrls(github).filter((url) => url.includes("/memberships/"));
    expect(memberships).toHaveLength(2);
  });

  it.each([
    ["the window to agree again", DAY_MS],
    ["grace", -DAY_MS],
  ])("lets an owner in during %s", async (_, offset) => {
    const { cookie } = await agree(ADMIN_ID);
    await insertDocVersion("coc", 2, { material: true, deadline: iso(Date.now() + offset) });
    mockGitHub();
    expect((await get(PATHS.admin, cookie)).status).toBe(200);
  });

  it("refuses an owner whose grace has ended, without asking GitHub", async () => {
    const { cookie } = await agree(ADMIN_ID);
    const deadline = iso(Date.now() - (await graceMs()) - HOUR_MS);
    await insertDocVersion("coc", 2, { material: true, deadline });
    const github = mockGitHub();
    const res = await get(PATHS.admin, cookie);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(escaped(copy.admin.notAgreed));
    expect(github).not.toHaveBeenCalled();
  });

  it("lets an admin in while a document is unpublished, since nobody can agree yet", async () => {
    await publishVersion("coc");
    mockGitHub();
    expect((await get(PATHS.admin, await signIn(ADMIN_ID))).status).toBe(200);
  });

  it("refuses an admin GitHub doesn't list as an active owner", async () => {
    mockGitHub(() => Response.json({ state: "active", role: "member" }));
    const res = await get(PATHS.admin, await signIn(ADMIN_ID));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(escaped(copy.admin.notAdmin));
  });

  it("answers 502 when GitHub fails, and publishes nothing", async () => {
    mockGitHub(() => new Response(null, { status: 503 }));
    const cookie = await signIn(ADMIN_ID);
    for (const res of [
      await get(PATHS.admin, cookie),
      await publish("coc", cookie, [["commit", "c1"]]),
    ]) {
      expect(res.status).toBe(502);
      expect(await res.text()).toContain(escaped(copy.admin.githubFailed));
    }
    expect(await count("document_versions")).toBe(0);
    expect(isolateCache.notOwner.size).toBe(0);
  });

  it.each([
    ["can't be read", () => new Response(null, { status: 500 })],
    ["has no main text", () => new Response("<html><body><nav>pycal</nav></body></html>")],
  ])("answers 502 when a source %s, and publishes nothing", async (_, answer) => {
    mockGitHub(activeOwner, { [`GET ${sourceUrl("coc")}`]: answer });
    const cookie = await signIn(ADMIN_ID);
    for (const res of [
      await get(`${PATHS.admin}/coc/check`, cookie),
      await publish("coc", cookie, [["commit", "c1"]]),
    ]) {
      expect(res.status).toBe(502);
      expect(await res.text()).toContain(escaped(copy.admin.githubFailed));
    }
    expect(await count("document_versions")).toBe(0);
  });

  // A page and a file: a file has no page to resolve the relative link against, so
  // sanitizing alone would drop the link and keep "[email protected]".
  it.each(["coc", "contributor-terms"] as const)(
    "refuses %s when Cloudflare hid its email addresses, and publishes nothing",
    async (doc) => {
      // What Email Address Obfuscation makes of a mailto link; the code after # changes every read.
      const hidden = `<p><a href="/cdn-cgi/l/email-protection#5a2e3f">[email&#160;protected]</a></p>`;
      mockGitHub(activeOwner, { [`GET ${sourceUrl(doc)}`]: sourceAnswer(doc, () => hidden) });
      const cookie = await signIn(ADMIN_ID);
      for (const res of [
        await get(`${PATHS.admin}/${doc}/check`, cookie),
        await publish(doc, cookie, [["commit", commit]]),
      ]) {
        expect(res.status).toBe(422);
        expect(await res.text()).toContain(escaped(copy.admin.emailHidden));
      }
      expect(await count("document_versions")).toBe(0);
    },
  );

  it("answers 404 for a document that doesn't exist", async () => {
    mockGitHub();
    const cookie = await signIn(ADMIN_ID);
    expect((await get(`${PATHS.admin}/membership-terms/check`, cookie)).status).toBe(404);
    expect((await publish("nope", cookie, [])).status).toBe(404);
  });

  it("answers other admin paths with a plain 404, without the admin check", async () => {
    const github = mockFetch({});
    for (const path of ["/admin", "/admin/other", `${PATHS.admin}-x`]) {
      const res = await get(path, await signIn(ADMIN_ID));
      expect([res.status, await res.text()]).toEqual([404, copy.notFound]);
    }
    expect(github).not.toHaveBeenCalled();
  });
});

describe("publishing", () => {
  it("lists every document with a link to check its source", async () => {
    mockGitHub();
    const body = await (await get(PATHS.admin, await signIn(ADMIN_ID))).text();
    for (const doc of REQUIRED_DOCS) {
      expect(body).toContain(`<a href="${PATHS.admin}/${doc}/check">${copy.admin.check}</a>`);
    }
    expect(body.split(copy.admin.notPublished)).toHaveLength(REQUIRED_DOCS.length + 1);
  });

  it("previews a page's text and publishes it as version 1", async () => {
    mockGitHub();
    const cookie = await signIn(ADMIN_ID);
    const check = await (await get(`${PATHS.admin}/coc/check`, cookie)).text();
    expect(check).toContain(sourceText("coc"));
    expect(check).not.toContain("<nav>");
    expect(check).toContain(fillText(copy.admin.publish, { version: 1 }));
    expect(check).not.toContain('name="kind"');
    expect(check).toContain(fillText(copy.admin.readingTime, { minutes: 1 }));

    const res = await publish("coc", cookie, await checked("coc", cookie));
    expect([res.status, res.headers.get("location")]).toEqual([303, PATHS.admin]);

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
    expect(rows.map((r) => [r.actor, r.subject, r.action, JSON.parse(r.data)])).toEqual([
      [
        `pid:${pid}`,
        null,
        "doc.published",
        { doc: "coc", version: 1, sha256: row?.content_sha256, commit: "c1", material: true },
      ],
    ]);
    expect(await verifyRows(rows, GENESIS_HEAD)).toEqual({ ok: true, checked: 1 });

    // The public page serves exactly the bytes whose hash was stored.
    expect(await (await get("/agreements/coc/v/1")).text()).toContain(row?.html);
  });

  it("stores the project list with the contributor terms", async () => {
    mockGitHub();
    const cookie = await signIn(ADMIN_ID);
    await publish("contributor-terms", cookie, await checked("contributor-terms", cookie));
    const [row] = await versions("contributor-terms");
    const listHash = await projectsSha256();
    expect(row?.html).toBe(`${sourceText("contributor-terms")}\n${projectListHtml()}`);
    expect(row?.projects_sha256).toBe(listHash);
    const [entry] = await auditRows();
    expect(JSON.parse(entry?.data ?? "")).toMatchObject({ projects_sha256: listHash });
  });

  it("has nothing to publish when the text is the same as the newest version", async () => {
    mockGitHub();
    const cookie = await signIn(ADMIN_ID);
    const form = await checked("coc", cookie);
    await publish("coc", cookie, form);
    commit = "c2";
    const check = await (await get(`${PATHS.admin}/coc/check`, cookie)).text();
    expect(check).toContain(escaped(fillText(copy.admin.unchanged, { version: 1 })));
    expect(check).not.toContain("<form");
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
    const check = await (await get(`${PATHS.admin}/ai-policy/check`, cookie)).text();
    expect(check).toContain(`/compare/c1...c2"`);
    expect(check).toContain("committed 9 December 2026, 10:42 UTC");
    expect(check).toContain('value="minor" checked');
    expect(check).toContain(escaped(fillText(copy.admin.materialMoves, { count: 0 })));
    expect(check).toContain(fillText(copy.admin.publish, { version: 2 }));

    const form = await checked("ai-policy", cookie);
    expect((await publish("ai-policy", cookie, [...form, ["kind", kind]])).status).toBe(303);
    const [, v2] = await versions("ai-policy");
    expect(v2).toMatchObject({ version: 2, source_commit: "c2", material });
    const days = Number(await settingValue("resign_days"));
    const deadline = new Date(Date.parse(v2?.published_at ?? "") + days * DAY_MS).toISOString();
    expect(v2?.resign_deadline).toBe(material ? deadline : null);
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

  it.each([
    ["changed", false, true],
    ["is the same", true, false],
  ])("notices when the project list %s since the terms", async (_, current, notice) => {
    const projectsSha = current ? await projectsSha256() : "an-older-list";
    await insertDocVersion("contributor-terms", 1, { projectsSha });
    mockGitHub();
    const body = await (await get(PATHS.admin, await signIn(ADMIN_ID))).text();
    expect(body.includes(escaped(copy.admin.projectsChanged))).toBe(notice);
  });

  it("keeps the admin's GitHub id only in sessions and subjects", async () => {
    mockGitHub();
    const cookie = await signIn(ADMIN_ID);
    await publish("coc", cookie, await checked("coc", cookie));
    expect(await count("document_versions")).toBe(1);
    expect(await tablesHolding(ADMIN_ID)).toEqual(["sessions", "subjects"]);
  });
});
