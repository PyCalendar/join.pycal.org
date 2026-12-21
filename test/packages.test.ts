// Plan 3.27: telling the maintainers when a registered repo isn't on pycal.org.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CATEGORIES_SOURCE_PATH,
  ORG,
  PACKAGES_SOURCE_PATH,
  PACKAGES_SOURCE_URL,
  PACKAGES_URL,
  PATHS,
  repoUrl,
  SITE_REPOS,
} from "../src/config";
import { copy, fillText } from "../src/copy";
import { GITHUB_ACTOR } from "../src/lib/audit";
import { API_BASE } from "../src/lib/github";
import { PER_PAGE } from "../src/lib/github-app";
import { alert, alertEvent } from "../src/lib/matrix";
import { PACKAGE_FIELDS, PLANNED_BADGE, packageStub } from "../src/lib/packages";
import {
  adminPageText,
  asOwner,
  deliver,
  GATE_TOKEN,
  INSTALLATION,
  ORG_INSTALLATION,
  OTHER_REPO,
  PACKAGES,
  packagesJson,
  REPO,
  REPO_GUIDE,
  refresh,
  repoEvent,
} from "./gate-fixtures";
import {
  ADMIN_ID,
  addGateRepo,
  auditEntries,
  escaped,
  mockFetch,
  ORIGIN,
  outbox,
  type Route,
  signIn,
  status,
} from "./helpers";

/** A public repo of ORG that pycal.org's package data doesn't list. */
const MISSING = { id: 111, full_name: `${ORG}/ical-diff`, private: false };
/** The website's repo, which is never a package. */
const SITE = { id: 112, full_name: SITE_REPOS[0] as string, private: false };

/** Package data listing exactly `repos`, with no guides. */
const listing =
  (...repos: string[]): Route =>
  () =>
    Response.json(repos.map((repo) => ({ repo })));

/** Each stored repo's guide and whether pycal.org lists it. */
async function packageRows() {
  const { results } = await env.DB.prepare(
    "SELECT repo_id, guide_url, in_packages FROM gate_repos ORDER BY repo_id",
  ).all();
  return results;
}

/** The package notices queued for the room. */
async function notices() {
  return (await outbox("matrix_send"))
    .map((o) => o.payload as { template: string; args: Record<string, unknown> })
    .filter((p) => p.template === "package_missing");
}

async function packageAudits() {
  return (await auditEntries()).filter((e) => e.action === "gate.package_missing");
}

/** Delivers the installation adding `repos`, with pycal.org answering `packages`. */
function addWith(packages: Route, repos: object[]) {
  vi.restoreAllMocks();
  mockFetch({ [PACKAGES]: packages });
  return deliver(...repoEvent("added", repos));
}

afterEach(() => vi.restoreAllMocks());

describe("what pycal.org lists", () => {
  it("stores each repo's listing and guide, and reports a missing one once, never the website", async () => {
    const { d1 } = await addWith(packagesJson, [REPO, OTHER_REPO, MISSING, SITE]);
    expect(await packageRows()).toEqual([
      { repo_id: REPO.id, guide_url: REPO_GUIDE, in_packages: 1 },
      { repo_id: OTHER_REPO.id, guide_url: null, in_packages: 1 },
      { repo_id: MISSING.id, guide_url: null, in_packages: 0 },
      { repo_id: SITE.id, guide_url: null, in_packages: null },
    ]);
    expect(await notices()).toMatchObject([{ args: { repos: [MISSING.full_name] } }]);
    expect(await packageAudits()).toMatchObject([
      { actor: GITHUB_ACTOR, data: { repo_ids: [MISSING.id] } },
    ]);
    expect(d1.roundTrips).toBeLessThanOrEqual(3);
    await addWith(packagesJson, [REPO, OTHER_REPO, MISSING, SITE]);
    expect(await notices()).toHaveLength(1);
    expect(await packageAudits()).toHaveLength(1);
  });

  it("stays quiet when a missing repo is listed, and reports it again once it's dropped", async () => {
    await addWith(packagesJson, [MISSING]);
    await addWith(listing(MISSING.full_name), [MISSING]);
    expect(await packageRows()).toEqual([{ repo_id: MISSING.id, guide_url: null, in_packages: 1 }]);
    expect(await notices()).toHaveLength(1);
    await addWith(listing(REPO.full_name), [MISSING]);
    expect(await notices()).toHaveLength(2);
  });

  it("matches repos whatever their case", async () => {
    await addWith(listing(MISSING.full_name.toLowerCase()), [MISSING]);
    expect((await packageRows())[0]).toMatchObject({ in_packages: 1 });
    expect(await notices()).toEqual([]);
  });

  it.each<[string, Route]>([
    ["can't be read", status(404)],
    ["names no repo", () => Response.json([{ name: "no repo" }])],
    ["is an empty list", listing()],
  ])("keeps what's stored and reports nothing when pycal.org's data %s", async (_, answer) => {
    await addGateRepo(MISSING, INSTALLATION);
    await env.DB.prepare("UPDATE gate_repos SET in_packages = 1").run();
    await addWith(answer, [MISSING]);
    expect((await packageRows())[0]).toMatchObject({ in_packages: 1 });
    expect(await notices()).toEqual([]);
  });

  it("reports from an admin refresh once, even when two refreshes run at once", async () => {
    asOwner({
      [ORG_INSTALLATION]: () => Response.json({ id: INSTALLATION }),
      ...GATE_TOKEN,
      [`GET ${API_BASE}/installation/repositories?per_page=${PER_PAGE}`]: () =>
        Response.json({ total_count: 2, repositories: [REPO, MISSING] }),
      [PACKAGES]: packagesJson,
    });
    const cookie = await signIn(ADMIN_ID);
    await Promise.all([refresh(cookie), refresh(cookie)]);
    await refresh(cookie);
    expect(await notices()).toMatchObject([{ args: { repos: [MISSING.full_name] } }]);
    const [entry, ...rest] = await packageAudits();
    expect(rest).toEqual([]);
    expect(entry?.actor).not.toBe(GITHUB_ACTOR);
  });
});

describe("the notice", () => {
  it("is a quiet notice naming each repo, the file and the gate page", () => {
    const event = alertEvent(
      alert("package_missing", { repos: [MISSING.full_name, REPO.full_name] }),
      ORIGIN,
    );
    expect(event).toMatchObject({ msgtype: "m.notice", "m.mentions": {} });
    for (const text of [event.body, event.formatted_body] as string[]) {
      for (const url of [
        repoUrl(MISSING.full_name),
        repoUrl(REPO.full_name),
        PACKAGES_SOURCE_URL,
        `${ORIGIN}${PATHS.gate}`,
      ]) {
        expect(text).toContain(url);
      }
    }
    expect(event.formatted_body).toContain(
      `<a href="${PACKAGES_SOURCE_URL}">${PACKAGES_SOURCE_PATH}</a>`,
    );
  });

  it.each([
    ["no repos", []],
    ["a login", ["example-contributor"]],
    ["an outside repo", ["someone/elsewhere"]],
    ["free text", ["PyCalendar/a b"]],
    ["a number", [9001]],
  ])("refuses %s", (_, repos) => {
    expect(() => alert("package_missing", { repos })).toThrow();
  });
});

describe("the entry to paste", () => {
  const lines = packageStub(MISSING.full_name).split("\n");
  const keys = lines.flatMap((l) => l.match(/^[- ] (\w+):/)?.[1] ?? []);

  it("has pycal.org's fields in their order, with every value quoted", () => {
    expect(keys).toEqual([...PACKAGE_FIELDS]);
    const values = lines.flatMap((l) => l.match(/^(?:- | {2}|\s+- )(?:\w+: )?(".*")$/)?.[1] ?? []);
    expect(values.map((v) => JSON.parse(v))).toEqual([
      "ical-diff",
      repoUrl(MISSING.full_name),
      MISSING.full_name,
      PLANNED_BADGE.badge,
      PLANNED_BADGE.badge_label,
      copy.gate.stub.description,
      fillText(copy.gate.stub.category, { file: CATEGORIES_SOURCE_PATH }),
    ]);
  });

  it("has the same fields as a full entry in pycal.org's data", async () => {
    const [full] = (await (await packagesJson(new Request(PACKAGES_URL))).json()) as [
      Record<string, unknown>,
    ];
    expect(keys.toSorted()).toEqual(Object.keys(full ?? {}).toSorted());
  });
});

describe("/admin/gate", () => {
  /** Stores `repo` installed with `inPackages` and `guide`. */
  async function stored(repo: { id: number; full_name: string }, inPackages: number | null) {
    await addGateRepo(repo, INSTALLATION);
    await env.DB.prepare("UPDATE gate_repos SET in_packages = ? WHERE repo_id = ?")
      .bind(inPackages, repo.id)
      .run();
  }

  it("says what pycal.org lists for each repo, with an entry to paste only when it's missing", async () => {
    await stored(REPO, 1);
    await env.DB.prepare("UPDATE gate_repos SET guide_url = ? WHERE repo_id = ?")
      .bind(REPO_GUIDE, REPO.id)
      .run();
    await stored(OTHER_REPO, 1);
    await stored(MISSING, 0);
    await stored(SITE, null);
    await stored({ id: 113, full_name: `${ORG}/unchecked` }, null);
    const body = await adminPageText();
    expect(body).toContain(`href="${REPO_GUIDE}"`);
    for (const line of [copy.gate.noGuide, copy.gate.notPackage, copy.gate.packagesUnchecked]) {
      expect(body.split(escaped(line))).toHaveLength(2);
    }
    expect(body.split("<pre>")).toHaveLength(2);
    expect(body).toContain(escaped(packageStub(MISSING.full_name)));
  });

  it("shows nothing about pycal.org for a private or removed repo", async () => {
    await stored(MISSING, 0);
    await env.DB.prepare("UPDATE gate_repos SET public = 0").run();
    await stored({ id: 113, full_name: `${ORG}/gone` }, 0);
    await env.DB.prepare("UPDATE gate_repos SET status = 'removed' WHERE repo_id = 113").run();
    expect(await adminPageText()).not.toContain("<pre>");
  });
});
