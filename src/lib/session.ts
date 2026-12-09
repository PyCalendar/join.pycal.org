import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { PATHS } from "../config";
import type { Env } from "../env";
import { deleteHostCookie, getHostCookie, setHostCookie } from "./cookies";
import { randomToken, sha256Hex } from "./crypto";

const COOKIE = "session";
/** How long every session lasts (plan 3.16). */
export const LIFETIME_SECONDS = 8 * 60 * 60;

// The helpers take any route context whose bindings are Env, with or without variables.
export type WithEnv = { Bindings: Env };

/** Stores a new session for a GitHub user and returns its id. D1 keeps only a hash of the id. */
export async function createSession(db: D1Database, githubId: number, now: Date): Promise<string> {
  const sid = randomToken();
  const expires = new Date(now.getTime() + LIFETIME_SECONDS * 1000);
  await db
    .prepare(
      "INSERT INTO sessions (sid_hash, github_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
    )
    .bind(await sha256Hex(sid), githubId, now.toISOString(), expires.toISOString())
    .run();
  return sid;
}

/** Starts a session for a GitHub user and sets its cookie. */
export async function startSession<E extends WithEnv>(
  c: Context<E>,
  githubId: number,
  now: Date,
): Promise<void> {
  setHostCookie(c, COOKIE, await createSession(c.env.DB, githubId, now), LIFETIME_SECONDS);
}

interface Session {
  github_id: number;
  created_at: string;
}

/** The request's session, or null when there is none or it expired. */
async function currentSession<E extends WithEnv>(
  c: Context<E>,
  now: Date,
): Promise<Session | null> {
  const sid = getHostCookie(c, COOKIE);
  if (!sid) return null;
  return c.env.DB.prepare(
    "SELECT github_id, created_at FROM sessions WHERE sid_hash = ? AND expires_at > ?",
  )
    .bind(await sha256Hex(sid), now.toISOString())
    .first<Session>();
}

/** Hono env for routes behind requireSession. */
export interface SignedIn extends WithEnv {
  Variables: { githubId: number; signedInAt: Date };
}

/** Sends the person to sign in, coming back to `next` (this path by default) afterwards. */
export function toSignIn<E extends WithEnv>(c: Context<E>, next = c.req.path): Response {
  return c.redirect(`${PATHS.login}?next=${next}`, c.req.method === "GET" ? 302 : 303);
}

/**
 * Lets signed-in requests through with their GitHub id in `c.var.githubId` and the
 * time they signed in in `c.var.signedInAt`, and sends everyone else to sign in first.
 */
export const requireSession = createMiddleware<SignedIn>(async (c, next) => {
  const session = await currentSession(c, new Date());
  if (session === null) return toSignIn(c);
  c.set("githubId", session.github_id);
  c.set("signedInAt", new Date(session.created_at));
  await next();
});

/** Deletes sessions expired at `now`, which still hold a GitHub id (plan 3.20). */
export function purgeSessions(db: D1Database, now: string): Promise<D1Result> {
  return db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now).run();
}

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
