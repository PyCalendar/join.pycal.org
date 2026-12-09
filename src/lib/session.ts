import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { Env } from "../env";
import { adminIds } from "./admin";
import { deleteHostCookie, getHostCookie, setHostCookie } from "./cookies";
import { randomToken, sha256Hex } from "./crypto";

const COOKIE = "session";
const LIFETIME_SECONDS = 8 * 60 * 60;
// Shorter for people on the admin list (plan rev 3, section 5).
const ADMIN_LIFETIME_SECONDS = 2 * 60 * 60;

// The helpers take any route context whose bindings are Env, with or without variables.
type WithEnv = { Bindings: Env };

/**
 * Stores a new session for a GitHub user, lasting `lifetime` seconds, and returns its id.
 * D1 keeps only a hash of the id.
 */
export async function createSession(
  db: D1Database,
  githubId: number,
  now: Date,
  lifetime = LIFETIME_SECONDS,
): Promise<string> {
  const sid = randomToken();
  const expires = new Date(now.getTime() + lifetime * 1000);
  await db
    .prepare(
      "INSERT INTO sessions (sid_hash, github_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
    )
    .bind(await sha256Hex(sid), githubId, now.toISOString(), expires.toISOString())
    .run();
  return sid;
}

/** Starts a session for a GitHub user and sets its cookie: two hours for admins, eight otherwise. */
export async function startSession<E extends WithEnv>(
  c: Context<E>,
  githubId: number,
  now: Date,
): Promise<void> {
  const lifetime = adminIds(c.env).has(githubId) ? ADMIN_LIFETIME_SECONDS : LIFETIME_SECONDS;
  setHostCookie(c, COOKIE, await createSession(c.env.DB, githubId, now, lifetime), lifetime);
}

/** The GitHub id behind the request's session cookie, or null when there is none or it expired. */
async function sessionUser<E extends WithEnv>(c: Context<E>, now: Date): Promise<number | null> {
  const sid = getHostCookie(c, COOKIE);
  if (!sid) return null;
  return c.env.DB.prepare("SELECT github_id FROM sessions WHERE sid_hash = ? AND expires_at > ?")
    .bind(await sha256Hex(sid), now.toISOString())
    .first<number>("github_id");
}

/** Hono env for routes behind requireSession. */
export interface SignedIn extends WithEnv {
  Variables: { githubId: number };
}

/**
 * Lets signed-in requests through with their GitHub id in `c.var.githubId`, and
 * sends everyone else to sign in first, coming back here afterwards.
 */
export const requireSession = createMiddleware<SignedIn>(async (c, next) => {
  const githubId = await sessionUser(c, new Date());
  if (githubId === null) {
    return c.redirect(`/login?next=${c.req.path}`, c.req.method === "GET" ? 302 : 303);
  }
  c.set("githubId", githubId);
  await next();
});

/** Deletes the request's session, if any, and clears its cookie. */
export async function endSession<E extends WithEnv>(c: Context<E>): Promise<void> {
  const sid = getHostCookie(c, COOKIE);
  if (sid) {
    await c.env.DB.prepare("DELETE FROM sessions WHERE sid_hash = ?")
      .bind(await sha256Hex(sid))
      .run();
  }
  deleteHostCookie(c, COOKIE);
}
