import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { GITHUB_WEB, PATHS } from "../src/config";
import { sha256Base64url, sha256Hex } from "../src/lib/crypto";
import { API_BASE } from "../src/lib/github";
import { LIFETIME_SECONDS, COOKIE as SESSION_COOKIE } from "../src/lib/session";
import { OAUTH_COOKIE } from "../src/routes/auth";
import {
  calledUrls,
  count,
  type FetchSpy,
  get,
  hostCookie,
  LONG_AGO,
  mockFetch,
  ORIGIN,
  post,
  redirectOf,
  signInUrl,
  status,
} from "./helpers";

const GITHUB_ID = 1001;
const TOKEN = "test-user-token";
const OAUTH = `${GITHUB_WEB}/login/oauth`;
const TOKEN_URL = `${OAUTH}/access_token`;
const REVOKE_URL = `${API_BASE}/applications/${env.SIGN_IN_CLIENT_ID}/token`;

/** The `__Host-` cookie `name` from a response's Set-Cookie headers: its value and the whole line. */
function setCookie(res: Response, name: string) {
  const start = hostCookie(name, "");
  const line = res.headers.getSetCookie().find((h) => h.startsWith(start));
  if (line === undefined) throw new Error(`no ${name} cookie was set`);
  return { value: line.slice(start.length).split(";")[0] ?? "", line };
}

// The PKCE challenge of the last /login, which the mocked token endpoint checks like GitHub does.
let challenge = "";

/** Answers GitHub's token, user and revoke endpoints as for the user GITHUB_ID. */
function mockGitHub({ tokenOk = true, userOk = true } = {}) {
  return mockFetch({
    [`POST ${TOKEN_URL}`]: async (req) => {
      const verifier = new URLSearchParams(await req.text()).get("code_verifier") ?? "";
      if ((await sha256Base64url(verifier)) !== challenge) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json(tokenOk ? { access_token: TOKEN } : { error: "bad_verification_code" });
    },
    [`GET ${API_BASE}/user`]: () =>
      userOk
        ? Response.json({ id: GITHUB_ID, type: "User", login: "example-contributor" })
        : new Response(null, { status: 500 }),
    [`DELETE ${REVOKE_URL}`]: status(204),
  });
}

/** The revoke runs in waitUntil, after the response, so it is awaited separately. */
function expectRevoked(spy: FetchSpy) {
  return vi.waitFor(() => expect(calledUrls(spy)).toContain(REVOKE_URL));
}

/** Runs /login and returns the oauth cookie and the state GitHub would echo back. */
async function startLogin(path: string = PATHS.login) {
  const res = await get(path);
  const oauth = setCookie(res, OAUTH_COOKIE);
  const location = new URL(res.headers.get("location") ?? "");
  challenge = location.searchParams.get("code_challenge") ?? "";
  return { res, oauth, location, state: location.searchParams.get("state") ?? "" };
}

async function finishLogin(code = "test-code", path: string = PATHS.login, cookie = "") {
  const { oauth, state } = await startLogin(path);
  return get(
    `${PATHS.callback}?code=${code}&state=${state}`,
    [hostCookie(OAUTH_COOKIE, oauth.value), cookie].filter(Boolean).join("; "),
  );
}

describe("login", () => {
  it("sends the user to GitHub with PKCE and no scopes", async () => {
    const { res, oauth, location } = await startLogin();
    expect(res.status).toBe(302);
    expect(location.origin + location.pathname).toBe(`${OAUTH}/authorize`);
    expect(location.searchParams.get("client_id")).toBe(env.SIGN_IN_CLIENT_ID);
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}${PATHS.callback}`);
    expect(location.searchParams.has("scope")).toBe(false);
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    const [state, verifier] = oauth.value.split(".");
    expect(location.searchParams.get("state")).toBe(state);
    expect(location.searchParams.get("code_challenge")).toBe(await sha256Base64url(verifier ?? ""));
    expect(oauth.line).toMatch(/Path=\/; .*HttpOnly; Secure; SameSite=Lax/);
  });

  it("sends GitHub back to the public origin whatever host the request used", async () => {
    const res = await exports.default.fetch(`https://other.example${PATHS.login}`, {
      redirect: "manual",
    });
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}${PATHS.callback}`);
  });

  it("starts a session, keeps only the id, and revokes the token", async () => {
    const github = mockGitHub();
    const res = await finishLogin();
    expect(redirectOf(res)).toEqual([302, PATHS.status]);
    const session = setCookie(res, SESSION_COOKIE);
    expect(session.line).toMatch(/HttpOnly; Secure; SameSite=Lax/);
    const row = await env.DB.prepare("SELECT sid_hash, github_id FROM sessions").first();
    expect(row).toEqual({ sid_hash: await sha256Hex(session.value), github_id: GITHUB_ID });
    await expectRevoked(github);
  });

  it.each([
    [PATHS.join, PATHS.join],
    ["//evil.example", PATHS.status],
    ["//evil", PATHS.status],
    ["https://evil.example", PATHS.status],
    ["/a.b", PATHS.status],
    ["/Join", PATHS.status],
  ])("returns to next=%s as %s after sign-in", async (next, back) => {
    mockGitHub();
    const res = await finishLogin("test-code", signInUrl(encodeURIComponent(next)));
    expect(res.headers.get("location")).toBe(back);
  });

  // Each case gets the state GitHub echoes and the oauth cookie's value, and returns the
  // callback's query and the cookie it sends, if any.
  it.each<[string, (state: string, value: string) => [string, string | null]]>([
    ["the state doesn't match", (_, value) => ["?code=c&state=wrong", value]],
    ["there is no oauth cookie", () => ["?code=c&state=x", null]],
    ["there is no code", (_, value) => ["?state=x", value]],
    [
      "the cookie has no return path",
      (state, value) => [`?code=c&state=${state}`, value.split(".").slice(0, 2).join(".")],
    ],
  ])("refuses the callback when %s", async (_why, callback) => {
    const github = mockGitHub();
    const { oauth, state } = await startLogin();
    const [query, value] = callback(state, oauth.value);
    const res = await get(
      `${PATHS.callback}${query}`,
      value === null ? "" : hostCookie(OAUTH_COOKIE, value),
    );
    expect(res.status).toBe(400);
    expect(github).not.toHaveBeenCalled();
    expect(await count("sessions")).toBe(0);
  });

  it("goes back home when the person cancels on GitHub", async () => {
    const github = mockGitHub();
    const { oauth, state } = await startLogin();
    const res = await get(
      `${PATHS.callback}?error=access_denied&state=${state}`,
      hostCookie(OAUTH_COOKIE, oauth.value),
    );
    expect(redirectOf(res)).toEqual([302, "/"]);
    expect(setCookie(res, OAUTH_COOKIE).line).toMatch(/Max-Age=0/);
    expect(github).not.toHaveBeenCalled();
  });

  it("answers 502 when GitHub can't be reached", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("network error"));
    expect((await finishLogin()).status).toBe(502);
    expect(await count("sessions")).toBe(0);
  });

  it("starts no session when GitHub refuses the code", async () => {
    const github = mockGitHub({ tokenOk: false });
    expect((await finishLogin()).status).toBe(502);
    expect(calledUrls(github)).toEqual([TOKEN_URL]);
    expect(await count("sessions")).toBe(0);
  });

  it("still revokes the token when reading the user fails", async () => {
    const github = mockGitHub({ userOk: false });
    expect((await finishLogin()).status).toBe(502);
    expect(await count("sessions")).toBe(0);
    await expectRevoked(github);
  });
});

describe("session", () => {
  async function signedIn() {
    mockGitHub();
    return hostCookie(SESSION_COOKIE, setCookie(await finishLogin(), SESSION_COOKIE).value);
  }

  it("replaces this browser's sign-in when they sign in again, and leaves other browsers' alone", async () => {
    const other = await signedIn();
    const old = await signedIn();
    expect(await count("sessions")).toBe(2);
    mockGitHub();
    const again = await finishLogin(undefined, undefined, old);
    expect(redirectOf(again)).toEqual([302, PATHS.status]);
    expect(await count("sessions")).toBe(2);
    expect((await get(PATHS.status, other)).status).toBe(200);
    expect(redirectOf(await get(PATHS.status, old))).toEqual([302, signInUrl(PATHS.status)]);
  });

  it("lets a signed-in person through and sends others to sign in", async () => {
    expect((await get(PATHS.status, await signedIn())).status).toBe(200);
    expect(redirectOf(await get(PATHS.status))).toEqual([302, signInUrl(PATHS.status)]);
  });

  it("gives everyone the same session, without asking who owns the org", async () => {
    const github = mockGitHub();
    const res = await finishLogin();
    expect(calledUrls(github).some((url) => url.includes("/orgs/"))).toBe(false);
    expect(setCookie(res, SESSION_COOKIE).line).toContain(`Max-Age=${LIFETIME_SECONDS}`);
    const row = await env.DB.prepare("SELECT created_at, expires_at FROM sessions").first<{
      created_at: string;
      expires_at: string;
    }>();
    expect(Date.parse(row?.expires_at ?? "") - Date.parse(row?.created_at ?? "")).toBe(
      LIFETIME_SECONDS * 1000,
    );
  });

  it("ignores an expired session", async () => {
    const cookie = await signedIn();
    await env.DB.prepare("UPDATE sessions SET expires_at = ?").bind(LONG_AGO).run();
    expect(redirectOf(await get(PATHS.status, cookie))).toEqual([302, signInUrl(PATHS.status)]);
  });

  it("signs out on a same-site post", async () => {
    const res = await post(PATHS.logout, [], await signedIn());
    expect(redirectOf(res)).toEqual([302, "/"]);
    expect(setCookie(res, SESSION_COOKIE).line).toMatch(/Max-Age=0/);
    expect(await count("sessions")).toBe(0);
  });
});
