// A person's data in plain words, on /status/data and in the download.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agreementPath, PATHS } from "../src/config";
import { copy, fillText } from "../src/copy";
import { type AuditEntry, auditStatements, pidActor, readHead } from "../src/lib/audit";
import { EXPORT_FORMAT, type exportFile, VIEW_LIMIT } from "../src/lib/personal-data";
import { DESCRIBED_ACTIONS, NEVER_PERSONAL } from "../src/lib/plain-data";
import { utcDay } from "../src/lib/time";
import { ADMIN_SHOWN } from "../src/views/PersonalDataView";
import { bothAgree } from "./gate-fixtures";
import {
  agree,
  agreeForm,
  auditEntries,
  auditRows,
  escaped,
  expectD1Budget,
  fetchCounted,
  getRequest,
  getText,
  insertDocVersion,
  PERSON_ID,
  pidOf,
  post,
  signIn,
  signVersions,
} from "./helpers";

afterEach(() => vi.restoreAllMocks());

/** Appends `entries` to the log, as the site would. */
async function appendLog(entries: AuditEntry[]) {
  const ts = new Date().toISOString();
  await env.DB.batch(await auditStatements(env.DB, await readHead(env.DB), entries, ts));
}

/** The subject id of `githubId`. */
async function subjectId(githubId: number): Promise<number> {
  return Number(
    await env.DB.prepare("SELECT id FROM subjects WHERE github_id = ?").bind(githubId).first("id"),
  );
}

describe("/status/data", () => {
  it("says everything kept about someone who agreed, in plain words, and writes no log entry", async () => {
    const { cookie } = await agree(PERSON_ID);
    const before = (await auditRows()).length;
    const { res, d1 } = await fetchCounted(getRequest(PATHS.data, cookie));
    expectD1Budget(d1);
    expect(d1.roundTrips).toBeLessThanOrEqual(2);
    const body = await res.text();
    expect(body).toContain(escaped(fillText(copy.data.account, { id: PERSON_ID })));
    expect(body).toContain(escaped(copy.docNames.coc));
    expect(body).toContain(escaped(copy.data.thisSession));
    expect(body).toContain(escaped(copy.log.joinedFirst));
    expect(body).toContain(`action="${PATHS.exportData}"`);
    expect(body).toContain(`href="${PATHS.erase}"`);
    expect(body).not.toMatch(/user_key|sid_hash/);
    // The admin parts are only on an admin's own page.
    for (const text of [copy.data.keptTitle, copy.data.adminTitle, copy.data.adminIntro]) {
      expect(body).not.toContain(escaped(text));
    }
    expect(await auditRows()).toHaveLength(before);
  });

  it("shows the sign-ins of someone who never agreed", async () => {
    const body = await getText(PATHS.data, await signIn(PERSON_ID));
    expect(body).toContain(escaped(copy.data.accountSessionOnly));
    expect(body).toContain(escaped(copy.data.thisSession));
  });

  it("lists the log newest first", async () => {
    const { ids, cookie } = await agree(PERSON_ID);
    await post(PATHS.withdraw, [], cookie);
    await post(PATHS.join, agreeForm(ids), cookie);
    const body = await getText(PATHS.data, cookie);
    const at = (text: string) => body.indexOf(escaped(text));
    expect(at(copy.log.joinedAgain)).toBeGreaterThan(-1);
    expect(at(copy.log.joinedAgain)).toBeLessThan(at(copy.log.left));
    expect(at(copy.log.left)).toBeLessThan(at(copy.log.joinedFirst));
  });

  it("hides the log after too many views in a day, until the next day", async () => {
    const { cookie } = await agree(PERSON_ID);
    const key = `view:${await subjectId(PERSON_ID)}`;
    await env.DB.prepare("INSERT INTO throttle (key, window_start, count) VALUES (?, ?, ?)")
      .bind(key, utcDay(new Date().toISOString()), VIEW_LIMIT)
      .run();
    expect(await getText(PATHS.data, cookie)).toContain(escaped(copy.data.logLimited));
    await env.DB.prepare("UPDATE throttle SET window_start = '2000-01-01'").run();
    const body = await getText(PATHS.data, cookie);
    expect(body).not.toContain(escaped(copy.data.logLimited));
    expect(body).toContain(escaped(copy.log.joinedFirst));
    // The old day's count went, and deleting the data deletes today's.
    await post(PATHS.erase, [["confirm-erase", "yes"]], cookie);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM throttle").first("n")).toBe(0);
  });

  it("describes an action it doesn't know yet, and escapes every value", async () => {
    const { cookie } = await agree(PERSON_ID);
    const pid = await pidOf(PERSON_ID);
    await env.DB.prepare(
      "INSERT INTO gate_repos (repo_id, full_name, installation_id, updated_at) VALUES (9, 'PyCalendar/<b>x', 1, '2026-12-21')",
    ).run();
    await appendLog([
      { actor: "system:x", subject: pid, action: "future.thing" },
      {
        actor: pidActor(pid),
        action: "gate.mode_changed",
        data: { repo_id: 9, kind: "pr", from: "off", to: "observe" },
      },
    ]);
    const body = await getText(PATHS.data, cookie);
    expect(body).toContain(escaped(fillText(copy.log.unknownAbout, { code: "future.thing" })));
    expect(body).toContain("PyCalendar/&lt;b&gt;x");
    expect(body).not.toContain("PyCalendar/<b>x");
  });

  it("folds away admin entries, listing the newest ones", async () => {
    const { cookie } = await agree(PERSON_ID);
    const pid = await pidOf(PERSON_ID);
    await appendLog(
      Array.from({ length: ADMIN_SHOWN + 1 }, () => ({
        actor: pidActor(pid),
        action: "matrix.test",
      })),
    );
    const body = await getText(PATHS.data, cookie);
    const folded = body.slice(body.indexOf("<details>"), body.indexOf("</details>"));
    expect(folded.split(escaped(copy.log.matrixTest))).toHaveLength(ADMIN_SHOWN + 1);
    expect(folded).toContain(escaped(fillText(copy.data.adminShow, { count: ADMIN_SHOWN })));
    expect(folded).toContain(escaped(fillText(copy.data.adminMore, { count: 1 })));
    expect(body).toContain('id="admin-log"');
  });

  it("names a retired document, says it's retired, and its version still opens", async () => {
    const { cookie } = await agree(PERSON_ID);
    const retired = Number(await insertDocVersion("contributor-terms", 1, { projectsSha: "x" }));
    await signVersions([retired], await subjectId(PERSON_ID));
    const body = await getText(PATHS.data, cookie);
    expect(body).toContain(escaped(copy.docNames["contributor-terms"]));
    expect(body).toContain(escaped(copy.data.retired));
    const version = await getText(agreementPath("contributor-terms", 1));
    expect(version).toContain(escaped(copy.data.retiredBanner));
    expect((await fetchCounted(getRequest(agreementPath("contributor-terms")))).res.status).toBe(
      404,
    );
  });
});

describe("the download explains itself", () => {
  it("keeps its format, explains every field, and says what each log entry means", async () => {
    const { cookie } = await agree(PERSON_ID);
    const file = (await (await post(PATHS.exportData, [], cookie)).json()) as ReturnType<
      typeof exportFile
    >;
    expect(file.format).toBe(EXPORT_FORMAT);
    // The person's own data comes first, the explanation last.
    expect(Object.keys(file).at(-1)).toBe("about");
    const fields = file.about.fields as Record<string, string>;
    const covered = (path: string) => expect(fields[path], path).toBeTypeOf("string");
    for (const key of Object.keys(file)) covered(key);
    for (const [list, rows] of [
      ["person", [file.person]],
      ["agreement", [file.agreement]],
      ["signatures", file.signatures],
      ["sessions", file.sessions],
      ["audit", file.audit],
    ] as const) {
      for (const row of rows) for (const key of Object.keys(row ?? {})) covered(`${list}.${key}`);
    }
    const states = file.about.codes.state as Record<string, string>;
    expect(states[String(file.agreement?.derived)]).toBeTypeOf("string");
    for (const row of file.audit) expect(row.says).toBeTypeOf("string");
    expect(file.audit.map((r: { says: string }) => r.says)).toContain(copy.log.joinedFirst);
    expect(file.signatures.find((g) => g.doc_id === "coc")).toMatchObject({
      name: copy.docNames.coc,
      retired: false,
    });
  });

  it("has a sentence for every action the code writes about a person", () => {
    // The wording names the actions to explain them; every other file is where they're
    // written.
    const files = import.meta.glob<string>(["../src/**/*", "!../src/generated/**"], {
      query: "?raw",
      import: "default",
      eager: true,
    });
    const written = new Set(
      Object.values(files).flatMap((text) =>
        [
          ...text.matchAll(/"((?:member|agreement|subject|doc|gate|security|matrix)\.[a-z_]+)"/g),
        ].map((m) => m[1] as string),
      ),
    );
    const known = new Set<string>([...DESCRIBED_ACTIONS, ...NEVER_PERSONAL]);
    for (const action of written) expect(known, action).toContain(action);
    expect(Object.keys(copy.dataFile.codes.action).toSorted()).toEqual(
      [...DESCRIBED_ACTIONS].toSorted(),
    );
  });
});

describe("/admin/people page download", () => {
  it("gives an owner the person's data as a page, recorded as the admin's", async () => {
    const cookie = await bothAgree();
    const res = await post(`${PATHS.people}/page`, [["who", String(PERSON_ID)]], cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("attachment");
    expect(await res.text()).toContain(escaped(copy.log.joinedFirst));
    expect((await auditEntries()).at(-1)).toMatchObject({
      action: "subject.exported",
      data: { by: "admin", form: "page" },
    });
    vi.restoreAllMocks();
    const own = await getText(PATHS.data, await signIn(PERSON_ID));
    expect(own).toContain(escaped(copy.log.exportedForYou));
  });
});
