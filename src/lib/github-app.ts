import { DOCS, ORG, REQUIRED_DOCS } from "../config";
import type { Env } from "../env";
import { fromBase64, toBase64url } from "./crypto";
import { API_BASE, apiHeaders, call, GitHubError } from "./github";

/** PyCal Join, the private App that reads org membership and the document sources. */
export interface JoinApp {
  clientId: string;
  installationId: string;
  privateKeyPem: string;
}

const JOIN_SETTINGS = [
  "JOIN_APP_CLIENT_ID",
  "JOIN_INSTALLATION_ID",
  "JOIN_APP_PRIVATE_KEY",
] as const;

/** PyCal Join's settings. Throws, naming what's missing, when any of them isn't set. */
export function joinApp(env: Env): JoinApp {
  const missing = JOIN_SETTINGS.filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`PyCal Join isn't set up: set ${missing.join(", ")}`);
  return {
    clientId: env.JOIN_APP_CLIENT_ID,
    installationId: env.JOIN_INSTALLATION_ID,
    privateKeyPem: env.JOIN_APP_PRIVATE_KEY,
  };
}

/** What an installation token may do. Each job asks only for what it needs (plan 3.9). */
export interface Scope {
  /** Repo names without the owner; omitted for org-only permissions. */
  repositories?: string[];
  permissions: Record<string, "read" | "write">;
}

/** Reading org membership: the admin owner check. */
export const MEMBERSHIP_READS: Scope = { permissions: { members: "read" } };

/** Reading the repos the documents come from. */
export const AGREEMENT_SOURCES: Scope = {
  repositories: [
    ...new Set(REQUIRED_DOCS.map((doc) => DOCS[doc].source.repo.slice(ORG.length + 1))),
  ],
  permissions: { contents: "read" },
};

// GitHub accepts a JWT up to 10 minutes ahead and recommends backdating iat by 60 seconds.
const JWT_BACKDATE_SECONDS = 60;
const JWT_LIFETIME_SECONDS = 9 * 60;
// A cached token is replaced this long before GitHub expires it.
const TOKEN_MARGIN_MS = 5 * 60 * 1000;
const PKCS8 = /^-----BEGIN PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END PRIVATE KEY-----\s*$/;

/** How long a "not an owner" answer is reused (plan 3.16). */
export const NOT_OWNER_MS = 10 * 60 * 1000;
/** How many "not an owner" answers one isolate keeps (plan 3.16). */
export const NOT_OWNER_MAX = 1000;

/**
 * What one isolate remembers: the imported key, the installation tokens, and recent
 * "not an owner" answers by GitHub id, with when each expires. The Worker keeps one
 * for its lifetime; tests make a fresh one so nothing carries over between them.
 */
export class IsolateCache {
  key: Promise<CryptoKey> | undefined;
  readonly tokens = new Map<string, { token: string; expiresAt: number }>();
  readonly notOwner = new Map<number, number>();
}

/** The cache the Worker uses. */
export const isolateCache = new IsolateCache();

function importKey(pem: string): Promise<CryptoKey> {
  const body = PKCS8.exec(pem.trim())?.[1];
  if (body === undefined) {
    throw new Error(
      "JOIN_APP_PRIVATE_KEY must be a PKCS#8 PEM; convert GitHub's key with `openssl pkcs8 -topk8 -nocrypt`",
    );
  }
  return crypto.subtle.importKey(
    "pkcs8",
    fromBase64(body),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

function base64urlJson(value: object): string {
  return toBase64url(new TextEncoder().encode(JSON.stringify(value)));
}

/** The JSON Web Token that authenticates as the App itself, signed RS256 with its private key. */
export async function appJwt(app: JoinApp, now: Date, cache: IsolateCache): Promise<string> {
  cache.key ??= importKey(app.privateKeyPem);
  const seconds = Math.floor(now.getTime() / 1000);
  const unsigned = `${base64urlJson({ alg: "RS256", typ: "JWT" })}.${base64urlJson({
    iat: seconds - JWT_BACKDATE_SECONDS,
    exp: seconds + JWT_LIFETIME_SECONDS,
    iss: app.clientId,
  })}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    await cache.key,
    new TextEncoder().encode(unsigned),
  );
  return `${unsigned}.${toBase64url(signature)}`;
}

export interface Clock {
  now: Date;
  cache: IsolateCache;
}

/**
 * An installation token limited to `scope`, from the cache while it has more than five
 * minutes left. The token is opaque: GitHub is changing its format, so nothing reads into it.
 */
export async function installationToken(
  app: JoinApp,
  scope: Scope,
  { now, cache }: Clock,
): Promise<string> {
  const key = `${app.installationId} ${JSON.stringify(scope)}`;
  const cached = cache.tokens.get(key);
  if (cached && cached.expiresAt - TOKEN_MARGIN_MS > now.getTime()) return cached.token;
  const res = await call(
    "app-token",
    `${API_BASE}/app/installations/${app.installationId}/access_tokens`,
    {
      method: "POST",
      headers: apiHeaders(`Bearer ${await appJwt(app, now, cache)}`),
      body: JSON.stringify(scope),
    },
  );
  const { token, expires_at } = await res.json<{ token: string; expires_at: string }>();
  cache.tokens.set(key, { token, expiresAt: Date.parse(expires_at) });
  return token;
}

/** GETs a GitHub API path for `step`; a 404 gives null, any other failure throws GitHubError. */
async function getOrNull<T>(step: "owner", path: string, token: string): Promise<T | null> {
  try {
    return await (
      await call(step, `${API_BASE}${path}`, { headers: apiHeaders(`Bearer ${token}`) })
    ).json<T>();
  } catch (err) {
    if (err instanceof GitHubError && err.status === 404) return null;
    throw err;
  }
}

async function askGitHub(app: JoinApp, githubId: number, clock: Clock): Promise<boolean> {
  const token = await installationToken(app, MEMBERSHIP_READS, clock);
  const user = await getOrNull<{ login: string }>("owner", `/user/${githubId}`, token);
  if (user === null) return false;
  const membership = await getOrNull<{ state: string; role: string }>(
    "owner",
    `/orgs/${ORG}/memberships/${encodeURIComponent(user.login)}`,
    token,
  );
  return membership?.state === "active" && membership.role === "admin";
}

/**
 * Whether GitHub says `githubId` is an active owner of ORG. A yes is asked live every
 * time, so a demotion counts at once; a no is reused for NOT_OWNER_MS, so people who
 * aren't owners can't spend the App's rate limit. Looks up the login first, since the
 * membership endpoint takes a login. Throws GitHubError when GitHub can't answer, so
 * an outage never reads as "not an owner" and is never remembered.
 */
export async function isOrgOwner(app: JoinApp, githubId: number, clock: Clock): Promise<boolean> {
  const { notOwner } = clock.cache;
  const now = clock.now.getTime();
  if ((notOwner.get(githubId) ?? 0) > now) return false;
  if (await askGitHub(app, githubId, clock)) return true;
  notOwner.delete(githubId);
  // A Map keeps insertion order, so the first key is the oldest answer.
  if (notOwner.size >= NOT_OWNER_MAX) notOwner.delete(notOwner.keys().next().value ?? githubId);
  notOwner.set(githubId, now + NOT_OWNER_MS);
  return false;
}
