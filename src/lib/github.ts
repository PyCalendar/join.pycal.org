import { GITHUB_WEB } from "../config";

const OAUTH_BASE = `${GITHUB_WEB}/login/oauth`;
export const API_BASE = "https://api.github.com";
const API_VERSION = "2026-03-10";
// GitHub refuses API requests without a User-Agent.
export const USER_AGENT = "join.pycal.org";

export interface OAuthApp {
  clientId: string;
  clientSecret: string;
}

/**
 * Which request failed: sign-in steps, an App's installation token, PyCal Join's owner
 * check and source reads, PyCal Gate's reads, then the security checks' reads.
 */
export type Step = "token" | "user" | "app-token" | "owner" | "source" | "gate" | "security";

export class GitHubError extends Error {
  /** The HTTP status GitHub answered with, or undefined when it couldn't be reached. */
  readonly status: number | undefined;
  /** Why, in a few words: `HTTP 422`, `unreachable` or a GraphQL error type. Holds no personal data. */
  readonly reason: string;

  constructor(step: Step, reason: string, status?: number) {
    super(`GitHub ${step} request failed: ${reason}`);
    this.name = "GitHubError";
    this.status = status;
    this.reason = reason;
  }
}

/** Fetches from GitHub; an unreachable GitHub or a non-2xx answer throws a GitHubError. */
export async function call(step: Step, url: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new GitHubError(step, "unreachable");
  }
  if (!res.ok) throw new GitHubError(step, `HTTP ${res.status}`, res.status);
  return res;
}

function apiHeaders(authorization: string): Record<string, string> {
  return {
    accept: "application/vnd.github+json",
    authorization,
    "user-agent": USER_AGENT,
    "x-github-api-version": API_VERSION,
  };
}

/** Options for `apiCall`: a plain request init whose headers add to or replace the API's. */
type ApiInit = Omit<RequestInit, "headers"> & { headers?: Record<string, string> };

/** Calls the GitHub API at `path` for `step` with a bearer token, as `call` does. */
export function apiCall(
  step: Step,
  path: string,
  bearer: string,
  init: ApiInit = {},
): Promise<Response> {
  return call(step, `${API_BASE}${path}`, {
    ...init,
    headers: { ...apiHeaders(`Bearer ${bearer}`), ...init.headers },
  });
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
  return (await (await apiCall("user", "/user", token)).json<{ id: number }>()).id;
}

/** Revokes a user access token, which also kills its refresh token. */
export async function revokeToken(app: OAuthApp, token: string): Promise<void> {
  await fetch(`${API_BASE}/applications/${app.clientId}/token`, {
    method: "DELETE",
    headers: apiHeaders(`Basic ${btoa(`${app.clientId}:${app.clientSecret}`)}`),
    body: JSON.stringify({ access_token: token }),
  });
}
