import { env } from "cloudflare:test";
import { agreementPath, fromPath, ORG, PATHS } from "../src/config";
import { REOPEN_SKIPS, SKIPPED } from "../src/lib/enforce";
import { DAY_MS } from "../src/lib/time";
import { HONEYPOT } from "../src/routes/join";
import { asOwner } from "./gate-fixtures";
import {
  ADMIN_ID,
  addGateRepo,
  agreeForm,
  banned,
  get,
  insertDocVersion,
  iso,
  NOW,
  post,
  publishAll,
  signIn,
} from "./helpers";

/** A page as someone got it, named by its title. */
export interface Rendered {
  title: string;
  status: number;
  headers: Headers;
  body: string;
}

/** Every page this site renders, in each of its states. */
export async function renderedPages(): Promise<Rendered[]> {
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
    await get(PATHS.withdraw, cookie),
    await get(PATHS.erase, cookie),
    await post(PATHS.erase, [], cookie),
    await get(PATHS.erased),
    await get(PATHS.data, cookie),
    await get(`${PATHS.data}?wait=1`, cookie),
    await get(fromPath(1, "pr", 7)),
    await get(fromPath(1, "pr", 7), cookie),
    await get("/nope"),
    await get(PATHS.callback),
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
  // A suspension, a ban, then a proposal (plan 3.31).
  await env.DB.prepare("UPDATE memberships SET state = 'active', removed_reason = NULL").run();
  for (const level of [3, 4] as const) {
    await env.DB.prepare("DELETE FROM bans").run();
    await banned(1, level);
    responses.push(
      await get(PATHS.status, cookie),
      await get(PATHS.data, cookie),
      await get(PATHS.join, cookie),
    );
  }
  await env.DB.prepare("UPDATE bans SET confirmed_at = NULL, confirmed_by_pid = NULL").run();
  responses.push(await get(PATHS.status, cookie));
  // An owner's pages. Those that ask GitHub for more are in their own tests.
  asOwner();
  const owner = await signIn(ADMIN_ID);
  responses.push(await get(PATHS.admin, owner));
  const { results } = await env.DB.prepare(
    "SELECT MAX(id) AS id FROM document_versions GROUP BY doc_id",
  ).all<{ id: number }>();
  await post(PATHS.join, agreeForm(results.map((v) => v.id)), owner);
  for (const path of [
    PATHS.adminHome,
    PATHS.admin,
    PATHS.gate,
    PATHS.security,
    PATHS.people,
    PATHS.bans,
    `${PATHS.bans}/new`,
  ]) {
    responses.push(await get(path, owner));
  }
  responses.push(await get(`${PATHS.people}?who=1`, owner), await get(PATHS.status, owner));
  const bodies = await Promise.all(responses.map((r) => r.text()));
  return responses.map(({ status, headers }, i) => {
    const body = bodies[i] ?? "";
    return { title: /<title>(.*?)<\/title>/.exec(body)?.[1] ?? "", status, headers, body };
  });
}
