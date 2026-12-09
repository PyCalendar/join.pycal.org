import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Base64url, sha256Hex } from "../src/lib/crypto";
import { API_BASE } from "../src/lib/github";
import { LIFETIME_SECONDS } from "../src/lib/session";
import { calledUrls, count, type FetchSpy, get, mockFetch, ORIGIN, post } from "./helpers";

const GITHUB_ID = 1001;
const TOKEN = "test-user-token";
const TOKEN_URL = "https://github.com/login/oauth/access_token";
const REVOKE_URL = `${API_BASE}/applications/${env.SIGN_IN_CLIENT_ID}/token`;

/** One cookie from a response's Set-Cookie headers: its value and the whole line. */
function setCookie(res: Response, name: string) {
  const line = res.headers.getSetCookie().find((h) => h.startsWith(`${name}=`));
  if (line === undefined) throw new Error(`no ${name} cookie was set`);
  return { value: line.slice(name.length + 1).split(";")[0] ?? "", line };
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
    [`DELETE ${REVOKE_URL}`]: () => new Response(null, { status: 204 }),
  });
}

/** The revoke runs in waitUntil, after the response, so it is awaited separately. */
function expectRevoked(spy: FetchSpy) {
  return vi.waitFor(() => expect(calledUrls(spy)).toContain(REVOKE_URL));
}

/** Runs /login and returns the oauth cookie and the state GitHub would echo back. */
async function startLogin(path = "/login") {
  const res = await get(path);
  const oauth = setCookie(res, "__Host-oauth");
  const location = new URL(res.headers.get("location") ?? "");
  challenge = location.searchParams.get("code_challenge") ?? "";
  return { res, oauth, location, state: location.searchParams.get("state") ?? "" };
}

async function finishLogin(code = "test-code", path = "/login") {
  const { oauth, state } = await startLogin(path);
  return get(`/auth/callback?code=${code}&state=${state}`, `__Host-oauth=${oauth.value}`);
}

afterEach(() => vi.restoreAllMocks());

describe("login", () => {
  it("sends the user to GitHub with PKCE and no scopes", async () => {
    const { res, oauth, location } = await startLogin();
    expect(res.status).toBe(302);
    expect(location.origin + location.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(location.searchParams.get("client_id")).toBe(env.SIGN_IN_CLIENT_ID);
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
    expect(location.searchParams.has("scope")).toBe(false);
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    const [state, verifier] = oauth.value.split(".");
    expect(location.searchParams.get("state")).toBe(state);
    expect(location.searchParams.get("code_challenge")).toBe(await sha256Base64url(verifier ?? ""));
    expect(oauth.line).toMatch(/Path=\/; .*HttpOnly; Secure; SameSite=Lax/);
  });

  it("sends GitHub back to the public origin whatever host the request used", async () => {
    const res = await exports.default.fetch("https://other.example/login", { redirect: "manual" });
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
  });

  it("starts a session, keeps only the id, and revokes the token", async () => {
    const github = mockGitHub();
    const res = await finishLogin();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/status");
    const session = setCookie(res, "__Host-session");
    expect(session.line).toMatch(/HttpOnly; Secure; SameSite=Lax/);
    const row = await env.DB.prepare("SELECT sid_hash, github_id FROM sessions").first();
    expect(row).toEqual({ sid_hash: await sha256Hex(session.value), github_id: GITHUB_ID });
    await expectRevoked(github);
  });

  it.each([
    ["/join", "/join"],
    ["//evil.example", "/status"],
    ["//evil", "/status"],
    ["https://evil.example", "/status"],
    ["/a.b", "/status"],
    ["/Join", "/status"],
  ])("returns to next=%s as %s after sign-in", async (next, back) => {
    mockGitHub();
    const res = await finishLogin("test-code", `/login?next=${encodeURIComponent(next)}`);
    expect(res.headers.get("location")).toBe(back);
  });

  it.each([
    ["the state doesn't match", "?code=c&state=wrong", true],
    ["there is no oauth cookie", "?code=c&state=x", false],
    ["there is no code", "?state=x", true],
  ])("refuses the callback when %s", async (_why, query, withCookie) => {
    const github = mockGitHub();
    const { oauth } = await startLogin();
    const res = await get(
      `/auth/callback${query}`,
      withCookie ? `__Host-oauth=${oauth.value}` : "",
    );
    expect(res.status).toBe(400);
    expect(github).not.toHaveBeenCalled();
    expect(await count("sessions")).toBe(0);
  });

  it("refuses a sign-in cookie without a return path", async () => {
    const github = mockGitHub();
    const { oauth, state } = await startLogin();
    const withoutNext = oauth.value.split(".").slice(0, 2).join(".");
    const res = await get(`/auth/callback?code=c&state=${state}`, `__Host-oauth=${withoutNext}`);
    expect(res.status).toBe(400);
    expect(github).not.toHaveBeenCalled();
  });

  it("goes back home when the person cancels on GitHub", async () => {
    const github = mockGitHub();
    const { oauth, state } = await startLogin();
    const res = await get(
      `/auth/callback?error=access_denied&state=${state}`,
      `__Host-oauth=${oauth.value}`,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    expect(setCookie(res, "__Host-oauth").line).toMatch(/Max-Age=0/);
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
    const session = setCookie(await finishLogin(), "__Host-session");
    return `__Host-session=${session.value}`;
  }

  it("lets a signed-in person through and sends others to sign in", async () => {
    expect((await get("/status", await signedIn())).status).toBe(200);
    expect((await get("/status")).headers.get("location")).toBe("/login?next=/status");
  });

  it("gives everyone the same session, without asking who owns the org", async () => {
    const github = mockGitHub();
    const res = await finishLogin();
    expect(calledUrls(github).some((url) => url.includes("/orgs/"))).toBe(false);
    expect(setCookie(res, "__Host-session").line).toContain(`Max-Age=${LIFETIME_SECONDS}`);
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
    await env.DB.prepare("UPDATE sessions SET expires_at = '2000-01-01T00:00:00Z'").run();
    expect((await get("/status", cookie)).headers.get("location")).toBe("/login?next=/status");
  });

  it("signs out on a same-site post", async () => {
    const res = await post("/logout", [], await signedIn());
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    expect(setCookie(res, "__Host-session").line).toMatch(/Max-Age=0/);
    expect(await count("sessions")).toBe(0);
  });
});
