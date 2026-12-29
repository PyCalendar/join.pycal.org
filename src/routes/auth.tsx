import { Hono } from "hono";
import { PATHS } from "../config";
import { copy } from "../copy";
import type { Env } from "../env";
import { deleteHostCookie, getHostCookie, setHostCookie } from "../lib/cookies";
import { randomToken, sha256Base64url } from "../lib/crypto";
import {
  authorizeUrl,
  exchangeCode,
  fetchUserId,
  GitHubError,
  type OAuthApp,
  revokeToken,
} from "../lib/github";
import { endSession, startSession } from "../lib/session";
import { MINUTE_MS, SECOND_MS } from "../lib/time";
import { messagePage } from "../views/Layout";
import { ButtonLink } from "../views/Parts";

// Holds the state and PKCE verifier between /login and the callback.
export const OAUTH_COOKIE = "oauth";
const OAUTH_LIFETIME_SECONDS = (10 * MINUTE_MS) / SECOND_MS;
// Where sign-in returns to: a path on this site only, never `//host` or a full URL.
const NEXT_PATH = /^\/(?!\/)[a-z0-9/-]*$/;
const DEFAULT_NEXT = PATHS.status;

/** A page saying why signing in didn't work, with a button to start again. */
function signInProblem(message: string) {
  return messagePage(
    copy.signIn.title,
    message,
    {},
    <ButtonLink href={PATHS.login} primary>
      {copy.signIn.retry}
    </ButtonLink>,
  );
}

function oauthApp(env: Env): OAuthApp {
  return { clientId: env.SIGN_IN_CLIENT_ID, clientSecret: env.SIGN_IN_CLIENT_SECRET };
}

// Fixed, so GitHub's redirect never depends on the Host the request came in on.
function callbackUrl(env: Env): string {
  return new URL(PATHS.callback, env.PUBLIC_ORIGIN).toString();
}

export const auth = new Hono<{ Bindings: Env }>();

auth.get(PATHS.login, async (c) => {
  const state = randomToken();
  const verifier = randomToken();
  const asked = c.req.query("next") ?? "";
  const next = NEXT_PATH.test(asked) ? asked : DEFAULT_NEXT;
  setHostCookie(c, OAUTH_COOKIE, `${state}.${verifier}.${next}`, OAUTH_LIFETIME_SECONDS);
  const url = authorizeUrl(
    oauthApp(c.env),
    callbackUrl(c.env),
    state,
    await sha256Base64url(verifier),
  );
  return c.redirect(url);
});

auth.get(PATHS.callback, async (c) => {
  const saved = getHostCookie(c, OAUTH_COOKIE);
  deleteHostCookie(c, OAUTH_COOKIE);
  // GitHub sends `error=access_denied` when the person clicks Cancel.
  if (c.req.query("error")) return c.redirect("/");
  const [state, verifier, next] = saved?.split(".") ?? [];
  const code = c.req.query("code");
  if (!state || !verifier || !next || !code || c.req.query("state") !== state) {
    return c.html(signInProblem(copy.signIn.expired), 400);
  }
  const app = oauthApp(c.env);
  try {
    const token = await exchangeCode(app, code, callbackUrl(c.env), verifier);
    try {
      await startSession(c, await fetchUserId(token), new Date());
    } finally {
      c.executionCtx.waitUntil(revokeToken(app, token));
    }
  } catch (err) {
    if (!(err instanceof GitHubError)) throw err;
    return c.html(signInProblem(copy.signIn.failed), 502);
  }
  return c.redirect(next);
});

auth.post(PATHS.logout, async (c) => {
  await endSession(c);
  return c.redirect("/");
});
