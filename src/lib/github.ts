const OAUTH_BASE = "https://github.com/login/oauth";
const API_BASE = "https://api.github.com";
const API_VERSION = "2026-03-10";
// GitHub refuses API requests without a User-Agent.
const USER_AGENT = "join.pycal.org";

export interface OAuthApp {
  clientId: string;
  clientSecret: string;
}

type Step = "token" | "user";

export class GitHubError extends Error {
  constructor(step: Step, reason: string) {
    super(`GitHub ${step} request failed: ${reason}`);
    this.name = "GitHubError";
  }
}

/** Fetches from GitHub; an unreachable GitHub or a non-2xx answer throws a GitHubError. */
async function call(step: Step, url: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new GitHubError(step, "unreachable");
  }
  if (!res.ok) throw new GitHubError(step, `HTTP ${res.status}`);
  return res;
}

function apiHeaders(authorization: string): HeadersInit {
  return {
    accept: "application/vnd.github+json",
    authorization,
    "user-agent": USER_AGENT,
    "x-github-api-version": API_VERSION,
  };
}

/** The authorize URL for a GitHub App user login: no scopes, PKCE with S256. */
export function authorizeUrl(
  app: OAuthApp,
  redirectUri: string,
  state: string,
  codeChallenge: string,
): string {
  const url = new URL(`${OAUTH_BASE}/authorize`);
  url.search = new URLSearchParams({
    client_id: app.clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  }).toString();
  return url.toString();
}

/** Exchanges an authorization code for a user access token. */
export async function exchangeCode(
  app: OAuthApp,
  code: string,
  redirectUri: string,
  codeVerifier: string,
): Promise<string> {
  const res = await call("token", `${OAUTH_BASE}/access_token`, {
    method: "POST",
    headers: { accept: "application/json", "user-agent": USER_AGENT },
    body: new URLSearchParams({
      client_id: app.clientId,
      client_secret: app.clientSecret,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }),
  });
  // GitHub answers a refused code with HTTP 200 and an `error` field.
  const body = await res.json<{ access_token?: string; error?: string }>();
  if (!body.access_token) throw new GitHubError("token", body.error ?? "no access token");
  return body.access_token;
}

/** The numeric id of the token's user. Join reads nothing else from GitHub's user record. */
export async function fetchUserId(token: string): Promise<number> {
  const res = await call("user", `${API_BASE}/user`, { headers: apiHeaders(`Bearer ${token}`) });
  return (await res.json<{ id: number }>()).id;
}

/** Revokes a user access token, which also kills its refresh token. */
export async function revokeToken(app: OAuthApp, token: string): Promise<void> {
  await fetch(`${API_BASE}/applications/${app.clientId}/token`, {
    method: "DELETE",
    headers: apiHeaders(`Basic ${btoa(`${app.clientId}:${app.clientSecret}`)}`),
    body: JSON.stringify({ access_token: token }),
  });
}
