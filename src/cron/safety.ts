import { BOTS, type Kind } from "../config";
import type { Env } from "../env";
import { agreementReads, agreementsOf, hasAgreed } from "../lib/agreement";
import { type AuditEntry, withAudit } from "../lib/audit";
import { graphql, SAFETY_WINDOW_DAYS } from "../lib/enforce";
import {
  allowedBot,
  countItem,
  heldIn,
  type Item,
  type ItemRef,
  isGateable,
  itemKey,
  queueClose,
  seeItem,
  writeChecks,
} from "../lib/gate";
import { GitHubError } from "../lib/github";
import { type Clock, gateInstallation, installationToken, itemReads } from "../lib/github-app";
import { DAY_MS, MINUTE_MS, utcDay } from "../lib/time";

/** The newest open items the pass reads per repo and kind (plan 3.22, 2.7). */
const NODES_PER_KIND = 10;
/** Live permission checks per run; items past them wait for the next run. */
export const LIVE_CHECKS = 5;
/** The pass's share of the cron's D1 statements, reads included (plan 3.22 addendum A, 3.23 b). */
export const SAFETY_STATEMENTS = 12;
/**
 * Items younger than this are left to their webhook, which arrives within seconds
 * (F31, F61), so the pass and the webhook never judge one item at once.
 */
export const WEBHOOK_GRACE_MS = 10 * MINUTE_MS;

/** The GraphQL connection that lists each kind. */
const CONNECTIONS = {
  issue: "issues",
  pr: "pullRequests",
  discussion: "discussions",
} as const satisfies Record<Kind, string>;

/** A repo and kind that enforces, with since when. */
interface Enforced {
  repo_id: number;
  full_name: string;
  installation_id: number;
  kind: Kind;
  enforce_since: string;
}

/** An item as the query returns it. A deleted account has no author. */
interface Node {
  id: string;
  number: number;
  createdAt: string;
  locked: boolean;
  author: { login: string; databaseId?: number } | null;
}

type RepoNodes = Partial<Record<Kind, { nodes: Node[] }>> | null;

/**
 * One query for the newest open items of every repo and kind in `enforced`, one alias
 * per repo, built with its variables so every declared variable is used (F99).
 */
function safetyQuery(enforced: Enforced[]) {
  const repos = [...new Set(enforced.map((e) => e.full_name))];
  const node = `nodes { id number createdAt locked author { login
    ... on User { databaseId } ... on Bot { databaseId } } }`;
  const fields = repos.map((name, i) => {
    const kinds = enforced.filter((e) => e.full_name === name).map((e) => e.kind);
    const lists = kinds.map(
      (k) =>
        `${k}: ${CONNECTIONS[k]}(first: ${NODES_PER_KIND}, states: [OPEN],
          orderBy: {field: CREATED_AT, direction: DESC}) { ${node} }`,
    );
    return `r${i}: repository(owner: $o${i}, name: $n${i}) { ${lists.join(" ")} }`;
  });
  const declared = repos.map((_, i) => `$o${i}: String!, $n${i}: String!`).join(", ");
  const variables = Object.fromEntries(
    repos.flatMap((name, i) => {
      const [owner, repo] = name.split("/");
      return [
        [`o${i}`, owner],
        [`n${i}`, repo],
      ];
    }),
  );
  return { repos, request: { query: `query(${declared}) { ${fields.join(" ")} }`, variables } };
}

/** The new items of every enforcing repo and kind, from GitHub, newest first. */
async function newestItems(env: Env, enforced: Enforced[], now: string, clock: Clock) {
  const floor = Date.parse(now) - SAFETY_WINDOW_DAYS * DAY_MS;
  const newest = Date.parse(now) - WEBHOOK_GRACE_MS;
  const items: Item[] = [];
  for (const installationId of new Set(enforced.map((e) => e.installation_id))) {
    const mine = enforced.filter((e) => e.installation_id === installationId);
    const { repos, request } = safetyQuery(mine);
    const app = gateInstallation(env, installationId);
    const token = await installationToken(app, itemReads(repos), clock);
    // A repo GitHub can't show, such as one renamed or removed meanwhile, comes back null
    // with an error; the others are still checked.
    const { data, error } = await graphql<Record<string, RepoNodes>>(token, request);
    if (data === null) throw new GitHubError("gate", error ?? "graphql");
    for (const e of mine) {
      const since = Math.max(Date.parse(e.enforce_since), floor);
      const nodes = data[`r${repos.indexOf(e.full_name)}`]?.[e.kind]?.nodes ?? [];
      for (const n of nodes) {
        // An item with no author id can't be judged; one a maintainer locked is theirs.
        if (!n.author || n.author.databaseId === undefined || n.locked) continue;
        const id = n.author.databaseId;
        const created = Date.parse(n.createdAt);
        if (created < since || created > newest || id === BOTS.self.id) continue;
        items.push({
          kind: e.kind,
          repo: { id: e.repo_id, full_name: e.full_name },
          installationId,
          number: n.number,
          nodeId: n.id,
          createdAt: n.createdAt,
          author: { id, login: n.author.login },
        });
      }
    }
  }
  return items;
}

/**
 * The hourly safety pass (plan 3.22, 2.7): closes new items a missed webhook left open.
 * It reads the newest open items of each enforcing repo and kind in one GraphQL request,
 * and judges only those the gate never saw, from the last SAFETY_WINDOW_DAYS but older
 * than WEBHOOK_GRACE_MS, through steps 2 to 4, asking GitHub about at most LIVE_CHECKS
 * authors. A close is queued due now, so the op runner sends it in the same run. Returns how many it queued.
 */
export async function runSafety(env: Env, now: string, clock: Clock): Promise<number> {
  const db = env.DB;
  const { results: enforced } = await db
    .prepare(
      `SELECT r.repo_id, r.full_name, r.installation_id, m.kind, m.enforce_since
       FROM gate_modes m JOIN gate_repos r ON r.repo_id = m.repo_id WHERE m.mode = 'enforce'`,
    )
    .all<Enforced>();
  // A repo only holds a project's name while GitHub names it so; one renamed away holds a
  // placeholder until GitHub names it again, and can't be asked about meanwhile.
  const named = enforced.filter((e) => isGateable(e.full_name));
  if (named.length === 0) return 0;
  const items = await newestItems(env, named, now, clock);
  if (items.length === 0) return 0;
  const canWriteNow = writeChecks(env, clock, LIVE_CHECKS);
  const reads = [
    heldIn(db, "gate_items", items),
    heldIn(db, "gate_commented", items),
    ...agreementReads(
      db,
      items.map((i) => i.author.id),
      now,
    ),
  ];
  // Items let through need no audit row, so with no close they're written on their own.
  const { caught, plain } = await withAudit(
    db,
    now,
    reads,
    async ([seen, commented, ...people]) => {
      const known = new Set(((seen?.results ?? []) as unknown as ItemRef[]).map(itemKey));
      const greeted = new Set(((commented?.results ?? []) as unknown as ItemRef[]).map(itemKey));
      const agreementOf = agreementsOf(people);
      const statements: D1PreparedStatement[] = [];
      const entries: AuditEntry[] = [];
      // What's left of the pass's share after the repos read, the audit head and the reads.
      let room = SAFETY_STATEMENTS - 2 - reads.length;
      for (const item of items) {
        // An item without room is left unseen, so the next run judges it.
        if (room === 0) break;
        const key = itemKey({ repo_id: item.repo.id, kind: item.kind, number: item.number });
        if (known.has(key)) continue;
        const agreement = agreementOf(item.author.id);
        let compliant = allowedBot(item.repo.full_name, item.author.id) || hasAgreed(agreement);
        if (!compliant) {
          const check = canWriteNow(item.installationId, item.repo.full_name, item.author.login);
          // Past the run's budget of live checks, the next run judges it.
          if (check === undefined) continue;
          compliant = await check;
        }
        if (compliant) {
          statements.push(seeItem(db, item, "compliant", now));
          room--;
          continue;
        }
        const close = queueClose(db, item, greeted.has(key), agreement, now, now);
        const writes = [
          seeItem(db, item, "closed", now),
          ...close.statements,
          countItem(db, utcDay(now), item, "missed_caught"),
        ];
        // Its audit row is one more statement.
        if (writes.length + 1 > room) continue;
        room -= writes.length + 1;
        statements.push(...writes);
        entries.push(close.entry);
      }
      if (entries.length === 0) return { result: { caught: 0, plain: statements } };
      return { result: { caught: entries.length, plain: [] }, change: { statements, entries } };
    },
  );
  if (plain.length > 0) await db.batch(plain);
  return caught;
}
