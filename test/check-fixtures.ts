import { ORG, SITE_REPOS } from "../src/config";
import { API_BASE } from "../src/lib/github";
import { PER_PAGE } from "../src/lib/github-app";
import { GATE_TOKEN, OTHER_REPO, REPO } from "./gate-fixtures";
import { ADMIN_ID, JOIN_TOKEN, MATRIX, MATRIX_ENV, type Route } from "./helpers";

// Placeholder ids, logins and Matrix ids, as in gate-fixtures (plan 3.25, 6).
export const OWNER = { id: ADMIN_ID, login: `user-${ADMIN_ID}` };
export const STRANGER = { id: 9300, login: "example-stranger" };
export const HELPER = { id: 9400, login: "example-helper" };
export const BOT_MXID = "@bot:example.org";
export const ADMIN_MXID = "@admin:example.org";

/** The checks' settings; the tests' Worker has none, so those checks are skipped there. */
export const CHECKS = {
  CHECKS_HASH_KEY: "test-checks-hash-key",
  EXPECTED_OWNER_IDS: String(OWNER.id),
  MATRIX_BOT_USER: BOT_MXID,
  MATRIX_EXPECTED_MEMBERS: `${BOT_MXID}, ${ADMIN_MXID}`,
};

/** The tests' bindings with Matrix and the checks set up. */
export const CHECKS_ENV = { ...MATRIX_ENV, ...CHECKS };

/** A list GitHub answers with. */
export const listed =
  (items: object[]): Route =>
  () =>
    Response.json(items);

const page = `per_page=${PER_PAGE}`;
export const OWNERS = `GET ${API_BASE}/orgs/${ORG}/members?role=admin&${page}`;
export const INVITATIONS = `GET ${API_BASE}/orgs/${ORG}/invitations?${page}`;
export const ROOM_STATE = `GET ${MATRIX.MATRIX_HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(MATRIX.MATRIX_ROOM_ID)}/state`;

/** The URL of a mockFetch key. */
export function urlOf(key: string) {
  return key.slice(key.indexOf(" ") + 1);
}

export function collaborators(fullName: string) {
  return `GET ${API_BASE}/repos/${fullName}/collaborators?affiliation=all&${page}`;
}

/** The repo permissions GitHub lists for `role`, by its base role. */
export function permissionsOf(role: string) {
  const at = ["read", "triage", "write", "maintain", "admin"].indexOf(role);
  return { pull: true, triage: at >= 1, push: at >= 2, maintain: at >= 3, admin: at >= 4 };
}

/** `who` as a collaborator with `role`. */
export function collaborator(who: { id: number; login: string }, role = "write") {
  return { ...who, role_name: role, permissions: permissionsOf(role) };
}

/** Every repo the checks may watch in these tests: the projects' first, as they're read. */
export const WATCHABLE = [OTHER_REPO.full_name, REPO.full_name, ...SITE_REPOS];

/**
 * A quiet org: the owners expected, no collaborators or invitations, the room as it
 * should be, and the tokens, plus `routes`.
 */
export function quietOrg(routes: Record<string, Route> = {}): Record<string, Route> {
  return {
    ...JOIN_TOKEN,
    ...GATE_TOKEN,
    [OWNERS]: listed([OWNER]),
    ...Object.fromEntries(WATCHABLE.map((name) => [collaborators(name), listed([])])),
    [INVITATIONS]: listed([]),
    [ROOM_STATE]: roomState(),
    ...routes,
  };
}

/**
 * The room as plan 3.11 wants it, created by `creator`, with `people` in it, and
 * `changes` replacing its events; a null change leaves that event out.
 */
export function roomState(
  changes: Record<string, object | null> = {},
  people = [BOT_MXID, ADMIN_MXID],
  creator = ADMIN_MXID,
): Route {
  const events: Record<string, object | null> = {
    "m.room.create": {},
    "m.room.join_rules": { join_rule: "invite" },
    "m.room.history_visibility": { history_visibility: "joined" },
    "m.room.power_levels": { users: { [BOT_MXID]: 50, [ADMIN_MXID]: 100 } },
    "m.room.guest_access": { guest_access: "can_join" },
    ...changes,
  };
  const stateEvent = (type: string, content: object, key = "") => ({
    type,
    state_key: key,
    sender: creator,
    content,
  });
  return () =>
    Response.json([
      ...Object.entries(events).flatMap(([type, content]) =>
        content === null ? [] : [stateEvent(type, content)],
      ),
      ...people.map((p) => stateEvent("m.room.member", { membership: "join" }, p)),
    ]);
}
