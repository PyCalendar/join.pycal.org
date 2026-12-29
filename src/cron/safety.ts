import { BOTS, isOrgRepo, type Kind } from "../config";
import type { Env } from "../env";
import { agreementReads, agreementsOf, hasAgreed } from "../lib/agreement";
import { type AuditEntry, withAuditOrPlain } from "../lib/audit";
import { type BanRow, banMacs, banState, bansRead } from "../lib/bans";
import { rowsOf } from "../lib/d1";
import { graphql, SAFETY_WINDOW_DAYS } from "../lib/enforce";
import {
  allowedBot,
  countItem,
  type Item,
  type ItemRef,
  itemKey,
  itemRef,
  MODES_WITH_REPOS,
  queueClose,
  seeItem,
  seenAndCommented,
  writeChecks,
} from "../lib/gate";
import { GitHubError } from "../lib/github";
import { type Clock, gateToken, itemScope } from "../lib/github-app";
import { DAY_MS, MINUTE_MS, utcDay } from "../lib/time";

/** The newest open items the pass reads per repo and kind (plan 3.22, 2.7). */
const NODES_PER_KIND = 10;
/** Live permission checks per run; items past them wait for the next run. */
export const LIVE_CHECKS = 5;
/**
 * The pass's share of the cron's D1 statements, reads included (plan 3.22 addendum A,
 * 3.25, 3.3): the repos read, the audit head and four reads, then room for one close with
 * its comment, which is five statements with its audit row.
 */
export const SAFETY_STATEMENTS = 11;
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
  reopen_on_join: number;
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
    const token = await gateToken(env, installationId, itemScope(repos, "read"), clock);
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
export async function runSafety(env: Env, clock: Clock): Promise<number> {
  const db = env.DB;
  const now = clock.now.toISOString();
  const { results: enforced } = await db
    .prepare(
      `SELECT r.repo_id, r.full_name, r.installation_id, m.kind, m.enforce_since, r.reopen_on_join
       FROM ${MODES_WITH_REPOS} WHERE m.mode = 'enforce'`,
    )
    .all<Enforced>();
  // A repo renamed away holds a placeholder until GitHub names it again, and can't be
  // asked about meanwhile.
  const named = enforced.filter((e) => isOrgRepo(e.full_name));
  if (named.length === 0) return 0;
  const items = await newestItems(env, named, now, clock);
  if (items.length === 0) return 0;
  const canWriteNow = writeChecks(env, clock, LIVE_CHECKS);
  const authors = [...new Set(items.map((i) => i.author.id))];
  // Each author's ban fingerprints, to find who a ban in force is about (plan 3.31, 2.4).
  const macsOf = new Map(
    await Promise.all(authors.map(async (id) => [id, await banMacs(env, id)] as const)),
  );
  const reads = [
    seenAndCommented(db, items),
    bansRead(db, [...macsOf.values()].flat()),
    ...agreementReads(db, authors, now),
  ];
  // Items let through need no audit row, so with no close they're written on their own.
  return withAuditOrPlain(db, now, reads, async ([held, bans, ...people]) => {
    const rows = rowsOf<ItemRef & { t: string }>(held);
    const known = new Set(rows.filter((r) => r.t === "gate_items").map(itemKey));
    const greeted = new Set(rows.filter((r) => r.t === "gate_commented").map(itemKey));
    const inForce = new Set(
      rowsOf<BanRow>(bans)
        .filter((b) => banState(b, now) === "active")
        .map((b) => b.id_mac),
    );
    const isBanned = (id: number) => (macsOf.get(id) ?? []).some((m) => inForce.has(m));
    const agreementOf = agreementsOf(people);
    const statements: D1PreparedStatement[] = [];
    const entries: AuditEntry[] = [];
    // What's left of the pass's share after the repos read, the audit head and the reads.
    let room = SAFETY_STATEMENTS - 2 - reads.length;
    for (const item of items) {
      // An item without room is left unseen, so the next run judges it.
      if (room === 0) break;
      const key = itemKey(itemRef(item));
      if (known.has(key)) continue;
      const agreement = agreementOf(item.author.id);
      const banned = isBanned(item.author.id);
      let compliant =
        !banned && (allowedBot(item.repo.full_name, item.author.id) || hasAgreed(agreement));
      if (!compliant && !banned) {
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
      const reopens = named.some((e) => e.repo_id === item.repo.id && e.reopen_on_join === 1);
      const close = queueClose(db, item, greeted.has(key), agreement, now, now, banned, reopens);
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
    if (entries.length === 0) return { result: 0, plain: statements };
    return { result: entries.length, change: { statements, entries } };
  });
}
