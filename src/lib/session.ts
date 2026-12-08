import type { Context } from "hono";
import type { Env } from "../env";
import { deleteHostCookie, getHostCookie, setHostCookie } from "./cookies";
import { randomToken, sha256Hex } from "./crypto";

const COOKIE = "session";
const LIFETIME_SECONDS = 8 * 60 * 60;

type Ctx = Context<{ Bindings: Env }>;

/** Starts a session for a GitHub user and sets its cookie. D1 keeps only a hash of the session id. */
export async function startSession(c: Ctx, githubId: number, now: Date): Promise<void> {
  const sid = randomToken();
  const expires = new Date(now.getTime() + LIFETIME_SECONDS * 1000);
  await c.env.DB.prepare(
    "INSERT INTO sessions (sid_hash, github_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
  )
    .bind(await sha256Hex(sid), githubId, now.toISOString(), expires.toISOString())
    .run();
  setHostCookie(c, COOKIE, sid, LIFETIME_SECONDS);
}

/** The GitHub id behind the request's session cookie, or null when there is none or it expired. */
export async function sessionUser(c: Ctx, now: Date): Promise<number | null> {
  const sid = getHostCookie(c, COOKIE);
  if (!sid) return null;
  return c.env.DB.prepare("SELECT github_id FROM sessions WHERE sid_hash = ? AND expires_at > ?")
    .bind(await sha256Hex(sid), now.toISOString())
    .first<number>("github_id");
}

/** Deletes the request's session, if any, and clears its cookie. */
export async function endSession(c: Ctx): Promise<void> {
  const sid = getHostCookie(c, COOKIE);
  if (sid) {
    await c.env.DB.prepare("DELETE FROM sessions WHERE sid_hash = ?")
      .bind(await sha256Hex(sid))
      .run();
  }
  deleteHostCookie(c, COOKIE);
}
