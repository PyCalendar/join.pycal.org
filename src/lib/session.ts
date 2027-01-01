import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { PATHS } from "../config";
import type { Env } from "../env";
import { deleteHostCookie, getHostCookie, setHostCookie } from "./cookies";
import { randomToken, sha256Hex } from "./crypto";
import { HOUR_MS, SECOND_MS, shiftIso } from "./time";

/** The session cookie's name, before its `__Host-` prefix. */
export const COOKIE = "session";
/** What the browser may keep of a page that's someone's own: nothing. */
export const OWN_PAGE = "private, no-store";
/** How long every session lasts. */
const LIFETIME_MS = 8 * HOUR_MS;
export const LIFETIME_SECONDS = LIFETIME_MS / SECOND_MS;

// The helpers take any route context whose bindings are Env, with or without variables.
export type WithEnv = { Bindings: Env };

/**
 * Stores a new session for a GitHub user and returns its id. D1 keeps only a hash of the id.
 * `replaces` is the hash of the session it takes the place of, if any.
 */
export async function createSession(
  db: D1Database,
  githubId: number,
  now: Date,
  replaces: string | null = null,
): Promise<string> {
  const sid = randomToken();
  const created = now.toISOString();
  await db.batch([
    db.prepare("DELETE FROM sessions WHERE sid_hash = ?").bind(replaces),
    db
      .prepare(
        "INSERT INTO sessions (sid_hash, github_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      )
      .bind(await sha256Hex(sid), githubId, created, shiftIso(created, LIFETIME_MS)),
  ]);
  return sid;
}

/** Starts a session for a GitHub user and sets its cookie, ending the one this browser had. */
export async function startSession<E extends WithEnv>(
  c: Context<E>,
  githubId: number,
  now: Date,
): Promise<void> {
  const sid = await createSession(c.env.DB, githubId, now, await cookieHash(c));
  setHostCookie(c, COOKIE, sid, LIFETIME_SECONDS);
}

interface Session {
  github_id: number;
  created_at: string;
}

/** The hash D1 keeps of the request's session id, or null when it has no session cookie. */
async function cookieHash<E extends WithEnv>(c: Context<E>): Promise<string | null> {
  const sid = getHostCookie(c, COOKIE);
  return sid ? sha256Hex(sid) : null;
}

/** The request's session, or null when there is none or it expired. */
async function currentSession<E extends WithEnv>(
  c: Context<E>,
  now: Date,
): Promise<Session | null> {
  const hash = await cookieHash(c);
  if (hash === null) return null;
  return c.env.DB.prepare(
    "SELECT github_id, created_at FROM sessions WHERE sid_hash = ? AND expires_at > ?",
  )
    .bind(hash, now.toISOString())
    .first<Session>();
}

/** Hono env for routes behind requireSession. */
export interface SignedIn extends WithEnv {
  Variables: { githubId: number; signedInAt: Date };
}

/** Hono env for a public page that notes who's signed in. */
export interface MaybeSignedIn extends WithEnv {
  Variables: { githubId?: number };
}

/** Where signing in starts, coming back to `next` afterwards. */
export function toLogin(next: string): string {
  return `${PATHS.login}?next=${next}`;
}

/** Sends the person to sign in, coming back to `next` (this path by default) afterwards. */
export function toSignIn<E extends WithEnv>(c: Context<E>, next = c.req.path): Response {
  return c.redirect(toLogin(next), c.req.method === "GET" ? 302 : 303);
}

/**
 * Lets signed-in requests through with their GitHub id in `c.var.githubId` and the
 * time they signed in in `c.var.signedInAt`, and answers everyone else with `signedOut`.
 */
export function sessionGuard(signedOut: (c: Context<SignedIn>) => Response | Promise<Response>) {
  return createMiddleware<SignedIn>(async (c, next) => {
    const session = await currentSession(c, new Date());
    if (session === null) return signedOut(c);
    c.set("githubId", session.github_id);
    c.set("signedInAt", new Date(session.created_at));
    await next();
    // Someone's own page mustn't stay in the browser after they sign out. A 404 stays
    // exactly what anyone gets, so it doesn't say that an admin page exists.
    if (c.res.status !== 404) c.header("Cache-Control", OWN_PAGE);
  });
}

/** Notes who's signed in, if anyone, for a public page whose menu depends on it. */
export const noteSession = createMiddleware<MaybeSignedIn>(async (c, next) => {
  const session = await currentSession(c, new Date());
  if (session !== null) c.set("githubId", session.github_id);
  await next();
});

/** Sends people who aren't signed in to sign in first. */
export const requireSession = sessionGuard((c) => toSignIn(c));

/**
 * For the admin pages: people who aren't signed in get the plain 404 of an unknown path,
 * so nothing says the page exists. Owners sign in with `/login?next=`.
 */
export const sessionOrNotFound = sessionGuard((c) => c.notFound());

/** Deletes sessions expired at `now`, which still hold a GitHub id. */
export function purgeSessions(db: D1Database, now: string): Promise<D1Result> {
  return db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now).run();
}

/** Clears the session cookie, for a session that's already been deleted. */
export function clearSessionCookie<E extends WithEnv>(c: Context<E>): void {
  deleteHostCookie(c, COOKIE);
}

/** Deletes the request's session, if any, and clears its cookie. */
export async function endSession<E extends WithEnv>(c: Context<E>): Promise<void> {
  const hash = await cookieHash(c);
  if (hash !== null) {
    await c.env.DB.prepare("DELETE FROM sessions WHERE sid_hash = ?").bind(hash).run();
  }
  deleteHostCookie(c, COOKIE);
}
