import type { Context } from "hono";
import type { Env } from "../env";
import { expectedOwners } from "./security";
import type { SignedIn } from "./session";

/** Who a signed-in page is for, as far as its menu goes. */
export interface Viewer {
  /** Whether the menu links the admin pages. Only a shortcut: they check for themselves. */
  owner: boolean;
}

/**
 * The viewer of a signed-in page. Owners are told apart by EXPECTED_OWNER_IDS, which
 * costs no GitHub call; the admin pages still ask GitHub every time (plan 3.16).
 */
export function viewerOf<E extends SignedIn>(c: Context<E>): Viewer {
  return viewerFor(c.env, c.var.githubId);
}

/** The viewer signed in as `githubId`. */
export function viewerFor(env: Env, githubId: number): Viewer {
  const owners = expectedOwners(env);
  return { owner: owners instanceof Set && owners.has(githubId) };
}
