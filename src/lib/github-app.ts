import { DOCS, ORG, REQUIRED_DOCS } from "../config";
import type { Env } from "../env";
import { fromBase64, toBase64url } from "./crypto";
import { apiCall, GitHubError, type Step } from "./github";
import { MINUTE_MS, SECOND_MS } from "./time";

/** A GitHub App the Worker authenticates as, with its private key. */
export interface GitHubApp {
  clientId: string;
  privateKeyPem: string;
  /** The setting that holds the key, named when the key is in the wrong form. */
  keySetting: string;
}

/** One installation of an App, which installation tokens are minted for. */
export interface AppInstallation extends GitHubApp {
  installationId: string;
}

/** Reads an App's settings, throwing with the names of any that aren't set. */
function settings<const N extends keyof Env>(env: Env, app: string, names: readonly N[]) {
  const missing = names.filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`${app} isn't set up: set ${missing.join(", ")}`);
  return env as Pick<Env, N>;
}

/** PyCal Join, the private App that reads org membership and the document sources. */
export function joinApp(env: Env): AppInstallation {
  const s = settings(env, "PyCal Join", [
    "JOIN_APP_CLIENT_ID",
    "JOIN_INSTALLATION_ID",
    "JOIN_APP_PRIVATE_KEY",
  ]);
  return {
    clientId: s.JOIN_APP_CLIENT_ID,
    installationId: s.JOIN_INSTALLATION_ID,
    privateKeyPem: s.JOIN_APP_PRIVATE_KEY,
    keySetting: "JOIN_APP_PRIVATE_KEY",
  };
}

/** PyCal Gate, the private, read-only App that watches new items (plan 3.19). */
export function gateApp(env: Env): GitHubApp {
  const s = settings(env, "PyCal Gate", ["GATE_APP_CLIENT_ID", "GATE_APP_PRIVATE_KEY"]);
  return {
    clientId: s.GATE_APP_CLIENT_ID,
    privateKeyPem: s.GATE_APP_PRIVATE_KEY,
    keySetting: "GATE_APP_PRIVATE_KEY",
  };
}

/** PyCal Gate acting on `installationId`, which comes with each of its events. */
export function gateInstallation(env: Env, installationId: number): AppInstallation {
  return { ...gateApp(env), installationId: String(installationId) };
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

/** Listing the repos an installation covers. */
export const INSTALLED_REPOS: Scope = { permissions: { metadata: "read" } };

/** A repo's name without its owner, as token scopes take it. */
function repoName(fullName: string): string {
  return fullName.slice(fullName.indexOf("/") + 1);
}

/** Reading people's permission on one repo, `owner/name`. */
export function repoMetadata(fullName: string): Scope {
  return { repositories: [repoName(fullName)], ...INSTALLED_REPOS };
}

/** The permissions PyCal Gate needs to close and lock each kind (plan 3.22, 2.1). */
export const ITEM_PERMISSIONS = ["issues", "pull_requests", "discussions"] as const;

/**
 * Reading (the hourly safety pass) or writing (commenting on, closing and locking)
 * the items of `fullNames`.
 */
export function itemScope(fullNames: string[], level: "read" | "write"): Scope {
  return {
    repositories: fullNames.map(repoName),
    permissions: Object.fromEntries(ITEM_PERMISSIONS.map((p) => [p, level])),
  };
}

// GitHub accepts a JWT up to 10 minutes ahead and recommends backdating iat by 60 seconds.
export const JWT_BACKDATE_SECONDS = MINUTE_MS / SECOND_MS;
export const JWT_LIFETIME_SECONDS = (9 * MINUTE_MS) / SECOND_MS;
// A cached token is replaced this long before GitHub expires it.
export const TOKEN_MARGIN_MS = 5 * MINUTE_MS;
const PKCS8 = /^-----BEGIN PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END PRIVATE KEY-----\s*$/;

/** The role GitHub gives an org owner, in memberships, owner lists and invitations. */
const OWNER_ROLE = "admin";

/** How long a "not an owner" answer is reused (plan 3.16). */
export const NOT_OWNER_MS = 10 * MINUTE_MS;
/** How many "not an owner" answers one isolate keeps (plan 3.16). */
export const NOT_OWNER_MAX = 1000;

/**
 * What one isolate remembers: each App's imported key by client id, the installation
 * tokens, and recent "not an owner" answers by GitHub id, with when each expires. The
 * Worker keeps one for its lifetime; tests make a fresh one so nothing carries over.
 */
export class IsolateCache {
  readonly keys = new Map<string, Promise<CryptoKey>>();
  readonly tokens = new Map<string, { token: string; expiresAt: number }>();
  readonly notOwner = new Map<number, number>();
}

/** The cache the Worker uses. */
export const isolateCache = new IsolateCache();

function importKey(app: GitHubApp): Promise<CryptoKey> {
  const body = PKCS8.exec(app.privateKeyPem.trim())?.[1];
  if (body === undefined) {
    throw new Error(
      `${app.keySetting} must be a PKCS#8 PEM; convert GitHub's key with \`openssl pkcs8 -topk8 -nocrypt\``,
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
export async function appJwt(app: GitHubApp, { now, cache }: Clock): Promise<string> {
  let key = cache.keys.get(app.clientId);
  if (key === undefined) {
    key = importKey(app);
    cache.keys.set(app.clientId, key);
  }
  const seconds = Math.floor(now.getTime() / SECOND_MS);
  const unsigned = `${base64urlJson({ alg: "RS256", typ: "JWT" })}.${base64urlJson({
    iat: seconds - JWT_BACKDATE_SECONDS,
    exp: seconds + JWT_LIFETIME_SECONDS,
    iss: app.clientId,
  })}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    await key,
    new TextEncoder().encode(unsigned),
  );
  return `${unsigned}.${toBase64url(signature)}`;
}

export interface Clock {
  now: Date;
  cache: IsolateCache;
}

/** The Worker's clock at `now`, a date or an ISO timestamp, with the isolate's cache. */
export function clockAt(now: Date | string = new Date()): Clock {
  return { now: new Date(now), cache: isolateCache };
}

/**
 * An installation token limited to `scope`, from the cache while it has more than five
 * minutes left. The token is opaque: GitHub is changing its format, so nothing reads into it.
 */
export async function installationToken(
  app: AppInstallation,
  scope: Scope,
  { now, cache }: Clock,
): Promise<string> {
  const key = `${app.installationId} ${JSON.stringify(scope)}`;
  const cached = cache.tokens.get(key);
  if (cached && cached.expiresAt - TOKEN_MARGIN_MS > now.getTime()) return cached.token;
  const res = await apiCall(
    "app-token",
    `/app/installations/${app.installationId}/access_tokens`,
    await appJwt(app, { now, cache }),
    { method: "POST", body: JSON.stringify(scope) },
  );
  const { token, expires_at } = await res.json<{ token: string; expires_at: string }>();
  cache.tokens.set(key, { token, expiresAt: Date.parse(expires_at) });
  return token;
}

/** A PyCal Gate token for `installationId`, limited to `scope`. */
export function gateToken(
  env: Env,
  installationId: number,
  scope: Scope,
  clock: Clock,
): Promise<string> {
  return installationToken(gateInstallation(env, installationId), scope, clock);
}

/** GETs a GitHub API path for `step`; a 404 gives null, any other failure throws GitHubError. */
async function getOrNull<T>(step: Step, path: string, bearer: string): Promise<T | null> {
  try {
    return await (await apiCall(step, path, bearer)).json<T>();
  } catch (err) {
    if (err instanceof GitHubError && err.status === 404) return null;
    throw err;
  }
}

async function askGitHub(app: AppInstallation, githubId: number, clock: Clock): Promise<boolean> {
  const token = await installationToken(app, MEMBERSHIP_READS, clock);
  const user = await getOrNull<{ login: string }>("owner", `/user/${githubId}`, token);
  if (user === null) return false;
  const membership = await getOrNull<{ state: string; role: string }>(
    "owner",
    `/orgs/${ORG}/memberships/${encodeURIComponent(user.login)}`,
    token,
  );
  return membership?.state === "active" && membership.role === OWNER_ROLE;
}

/** A GitHub account as a lookup returns it: its id, login and kind (`User`, `Organization`, `Bot`). */
export interface FoundAccount {
  id: number;
  login: string;
  type: string;
}

/**
 * Looks up an account by login with PyCal Join's token (plan 3.31, 2.2; GitHub lists
 * `GET /users/{username}` for installation tokens, F221). Null when GitHub has no such
 * account; throws GitHubError when it can't answer.
 */
export async function findAccount(
  app: AppInstallation,
  login: string,
  clock: Clock,
): Promise<FoundAccount | null> {
  const token = await installationToken(app, MEMBERSHIP_READS, clock);
  const user = await getOrNull<FoundAccount>("owner", `/users/${encodeURIComponent(login)}`, token);
  return user === null ? null : { id: user.id, login: user.login, type: user.type };
}

const LOGIN = /^[A-Za-z0-9-]{1,39}$/;

/** `value` as a GitHub account's ID number, or null when it isn't one. */
export function accountId(value: string): number | null {
  return /^[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value))
    ? Number(value)
    : null;
}

/** The account with username `value`, or null when it can't be one or GitHub has none. */
export async function accountNamed(env: Env, value: string): Promise<FoundAccount | null> {
  return LOGIN.test(value) ? findAccount(joinApp(env), value, clockAt()) : null;
}

/**
 * Whether GitHub says `githubId` is an active owner of ORG. A yes is asked live every
 * time, so a demotion counts at once; a no is reused for NOT_OWNER_MS, so people who
 * aren't owners can't spend the App's rate limit. Looks up the login first, since the
 * membership endpoint takes a login. Throws GitHubError when GitHub can't answer, so
 * an outage never reads as "not an owner" and is never remembered.
 */
export async function isOrgOwner(
  app: AppInstallation,
  githubId: number,
  clock: Clock,
): Promise<boolean> {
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

// GitHub's base roles: maintain reads as write and triage as read, so custom roles count by their base.
const CAN_WRITE = new Set(["admin", "write"]);

/**
 * Whether `login` can write to `fullName`, asked live (plan 3.19 step 4). An account
 * GitHub doesn't know can't. Throws GitHubError when GitHub can't answer.
 */
export async function canWrite(
  app: AppInstallation,
  fullName: string,
  login: string,
  clock: Clock,
): Promise<boolean> {
  const token = await installationToken(app, repoMetadata(fullName), clock);
  const answer = await getOrNull<{ permission: string }>(
    "gate",
    `/repos/${fullName}/collaborators/${encodeURIComponent(login)}/permission`,
    token,
  );
  return answer !== null && CAN_WRITE.has(answer.permission);
}

export interface Repo {
  id: number;
  full_name: string;
}

/** A repo as installation events and the installation's repo list bring it (F169). */
export interface ListedRepo extends Repo {
  private?: boolean;
}

/**
 * Whether `installationId` has accepted write on every item permission, asked with the
 * App's own token (plan 3.22, 2.1). Throws GitHubError when GitHub can't answer.
 */
export async function canAct(env: Env, installationId: number, clock: Clock): Promise<boolean> {
  const jwt = await appJwt(gateApp(env), clock);
  const installation = await getOrNull<{ permissions: Record<string, string> }>(
    "gate",
    `/app/installations/${installationId}`,
    jwt,
  );
  return ITEM_PERMISSIONS.every((p) => installation?.permissions[p] === "write");
}

// The most repos one page lists. PyCal Gate is installed on PyCalendar's repos, far fewer.
export const PER_PAGE = 100;

/** PyCal Gate's installation on ORG as GitHub has it now. */
export interface InstallationState {
  installationId: number;
  suspended: boolean;
  /** The repos it covers; none while it's suspended. */
  repos: ListedRepo[];
}

/**
 * PyCal Gate's installation on ORG, or null when it isn't installed. A suspended one
 * gets no token, so its repos aren't listed. Throws GitHubError when GitHub can't
 * answer or lists more than one page, since a partial list would make the refresh
 * turn off repos that are still installed.
 */
export async function gateRepos(env: Env, clock: Clock): Promise<InstallationState | null> {
  const jwt = await appJwt(gateApp(env), clock);
  const installation = await getOrNull<{ id: number; suspended_at: string | null }>(
    "gate",
    `/orgs/${ORG}/installation`,
    jwt,
  );
  if (installation === null) return null;
  if (installation.suspended_at) {
    return { installationId: installation.id, suspended: true, repos: [] };
  }
  const token = await gateToken(env, installation.id, INSTALLED_REPOS, clock);
  const listed = await (
    await apiCall("gate", `/installation/repositories?per_page=${PER_PAGE}`, token)
  ).json<{ total_count: number; repositories: ListedRepo[] }>();
  if (listed.total_count > listed.repositories.length) {
    throw new GitHubError("gate", `${listed.total_count} repos don't fit one page`);
  }
  const repos = listed.repositories.map((r) => ({
    id: r.id,
    full_name: r.full_name,
    // A repo whose visibility isn't given counts as private.
    private: r.private !== false,
  }));
  return { installationId: installation.id, suspended: false, repos };
}

/**
 * GETs a list for the security checks, all on one page. Throws GitHubError when GitHub
 * can't answer or has a next page, since a partial list could hide someone who can write.
 */
async function listOf<T>(
  path: string,
  token: string,
  query: Record<string, string> = {},
): Promise<T[]> {
  const search = new URLSearchParams({ ...query, per_page: String(PER_PAGE) });
  const res = await apiCall("security", `${path}?${search}`, token);
  if (res.headers.get("link")?.includes('rel="next"')) {
    throw new GitHubError("security", "more than one page");
  }
  return res.json<T[]>();
}

/** A GitHub account. */
export interface Account {
  id: number;
  login: string;
}

/** What someone may do in a repo, as GitHub lists it. */
interface RepoPermissions {
  admin?: boolean;
  maintain?: boolean;
  push?: boolean;
}

/**
 * Whether `p` reaches write. Listed permissions that are missing count as write, so a
 * gap in GitHub's answer never hides a grant (plan 3.9).
 */
export function mayWrite(p: RepoPermissions | undefined): boolean {
  return p === undefined || p.admin === true || p.maintain === true || p.push === true;
}

/** ORG's owners as GitHub lists them to PyCal Join, read with org Members: read (plan 3.25, F164). */
export async function orgOwners(env: Env, clock: Clock): Promise<Account[]> {
  const token = await installationToken(joinApp(env), MEMBERSHIP_READS, clock);
  const owners = await listOf<Account>(`/orgs/${ORG}/members`, token, { role: OWNER_ROLE });
  return owners.map(({ id, login }) => ({ id, login }));
}

/**
 * A repo the security checks watch: a repo PyCal Gate registered and is installed on,
 * under its installation, or one of SITE_REPOS it doesn't, read by PyCal Join (null)
 * (plan 3.25, 3.1; 3.26, 4.3).
 */
export interface WatchedRepo {
  full_name: string;
  installation_id: number | null;
}

/** Someone with access to a repo as GitHub lists them. */
export interface Collaborator extends Account {
  role_name: string;
  permissions?: RepoPermissions | undefined;
}

/**
 * Everyone with access to `repo`, directly or through a team, read with Metadata: read
 * only, with a token for that repo alone, so one renamed or removed repo can't fail
 * another's read. GitHub leaves org owners out of an App's list (F81); the owner check
 * covers them.
 */
export async function repoCollaborators(
  env: Env,
  repo: WatchedRepo,
  clock: Clock,
): Promise<Collaborator[]> {
  const id = repo.installation_id;
  const app = id === null ? joinApp(env) : gateInstallation(env, id);
  const token = await installationToken(app, repoMetadata(repo.full_name), clock);
  const listed = await listOf<Collaborator>(`/repos/${repo.full_name}/collaborators`, token, {
    affiliation: "all",
  });
  return listed.map(({ id, login, role_name, permissions }) => ({
    id,
    login,
    role_name,
    permissions,
  }));
}

/** ORG's pending invitations by id: those that would make an owner, and the others. */
export interface Invitations {
  owners: number[];
  others: number[];
}

export async function orgInvitations(env: Env, clock: Clock): Promise<Invitations> {
  const token = await installationToken(joinApp(env), MEMBERSHIP_READS, clock);
  const invitations = await listOf<{ id: number; role: string }>(`/orgs/${ORG}/invitations`, token);
  const ids = (owner: boolean) =>
    invitations
      .filter((i) => (i.role === OWNER_ROLE) === owner)
      .map((i) => i.id)
      .sort((a, b) => a - b);
  return { owners: ids(true), others: ids(false) };
}
