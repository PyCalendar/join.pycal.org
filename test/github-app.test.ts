import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fromBase64 } from "../src/lib/crypto";
import { API_BASE, GitHubError } from "../src/lib/github";
import {
  AGREEMENT_SOURCES,
  appJwt,
  IsolateCache,
  installationToken,
  isOrgOwner,
  joinApp,
  MEMBERSHIP_READS,
  NOT_OWNER_MAX,
  NOT_OWNER_MS,
  type Scope,
} from "../src/lib/github-app";
import {
  APP_TOKEN_URL,
  appToken,
  calledUrls,
  mockFetch,
  notFound,
  ownerCheck,
  type Route,
} from "./helpers";

const app = joinApp(env);
const NOW = new Date("2026-12-09T00:00:00Z");

function jwtPart(text: string) {
  return JSON.parse(new TextDecoder().decode(fromBase64(text)));
}

afterEach(() => vi.restoreAllMocks());

describe("PyCal Join authentication", () => {
  it("signs an RS256 JWT that the App's public key verifies", async () => {
    const [header = "", claims = "", signature = ""] = (
      await appJwt(app, NOW, new IsolateCache())
    ).split(".");
    const spki = env.TEST_JOIN_APP_PUBLIC_KEY.replace(/-----[A-Z ]+-----/g, "");
    const key = await crypto.subtle.importKey(
      "spki",
      fromBase64(spki),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const signed = new TextEncoder().encode(`${header}.${claims}`);
    expect(
      await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromBase64(signature), signed),
    ).toBe(true);
    expect(jwtPart(header)).toEqual({ alg: "RS256", typ: "JWT" });
    const seconds = NOW.getTime() / 1000;
    expect(jwtPart(claims)).toEqual({
      iat: seconds - 60,
      exp: seconds + 540,
      iss: env.JOIN_APP_CLIENT_ID,
    });
  });

  it("refuses a key GitHub hands out before converting it to PKCS#8", async () => {
    const pkcs1 = {
      ...app,
      privateKeyPem: env.JOIN_APP_PRIVATE_KEY.replace(/ PRIVATE/g, " RSA PRIVATE"),
    };
    await expect(appJwt(pkcs1, NOW, new IsolateCache())).rejects.toThrow(
      "openssl pkcs8 -topk8 -nocrypt",
    );
  });

  it("names the settings that are missing", () => {
    expect(() => joinApp({ ...env, JOIN_APP_CLIENT_ID: "", JOIN_APP_PRIVATE_KEY: "" })).toThrow(
      "PyCal Join isn't set up: set JOIN_APP_CLIENT_ID, JOIN_APP_PRIVATE_KEY",
    );
  });

  it("asks only for what each job needs", () => {
    expect(AGREEMENT_SOURCES).toEqual({
      repositories: ["pycal.org", "join.pycal.org"],
      permissions: { contents: "read" },
    });
    expect(MEMBERSHIP_READS).toEqual({ permissions: { members: "read" } });
  });

  it("keeps a token per scope until five minutes before it expires", async () => {
    const asked: [Scope, string][] = [];
    mockFetch({
      [`POST ${APP_TOKEN_URL}`]: async (req) => {
        asked.push([await req.json(), req.headers.get("authorization") ?? ""]);
        return Response.json(
          { token: `t${asked.length}`, expires_at: "2026-12-09T01:00:00Z" },
          { status: 201 },
        );
      },
    });
    const cache = new IsolateCache();
    const at = (time: string) => ({ now: new Date(`2026-12-09T${time}Z`), cache });
    expect(await installationToken(app, AGREEMENT_SOURCES, at("00:00:00"))).toBe("t1");
    expect(await installationToken(app, AGREEMENT_SOURCES, at("00:54:59"))).toBe("t1");
    expect(await installationToken(app, MEMBERSHIP_READS, at("00:00:00"))).toBe("t2");
    expect(await installationToken(app, AGREEMENT_SOURCES, at("00:55:00"))).toBe("t3");
    expect(asked.map(([scope]) => scope)).toEqual([
      AGREEMENT_SOURCES,
      MEMBERSHIP_READS,
      AGREEMENT_SOURCES,
    ]);
    for (const [, authorization] of asked)
      expect(authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  });
});

describe("owner check", () => {
  const ID = 7001;
  const clock = () => ({ now: NOW, cache: new IsolateCache() });
  const membership =
    (state: string, role: string): Route =>
    () =>
      Response.json({ state, role });

  it.each([
    ["an active owner", membership("active", "admin"), true],
    ["an invited owner", membership("pending", "admin"), false],
    ["a member", membership("active", "member"), false],
    ["a billing manager", membership("active", "billing_manager"), false],
    ["outside the org", notFound, false],
  ])("answers for %s", async (_, answer, owner) => {
    mockFetch({ [`POST ${APP_TOKEN_URL}`]: appToken, ...ownerCheck(ID, answer) });
    expect(await isOrgOwner(app, ID, clock())).toBe(owner);
  });

  it("says no to an account GitHub doesn't know, without asking about the org", async () => {
    const github = mockFetch({
      [`POST ${APP_TOKEN_URL}`]: appToken,
      [`GET ${API_BASE}/user/${ID}`]: notFound,
    });
    expect(await isOrgOwner(app, ID, clock())).toBe(false);
    expect(calledUrls(github)).toEqual([APP_TOKEN_URL, `${API_BASE}/user/${ID}`]);
  });

  it("throws when GitHub can't answer, so an outage never reads as no", async () => {
    mockFetch({
      [`POST ${APP_TOKEN_URL}`]: appToken,
      ...ownerCheck(ID, () => new Response(null, { status: 503 })),
    });
    const { cache } = clock();
    await expect(isOrgOwner(app, ID, { now: NOW, cache })).rejects.toBeInstanceOf(GitHubError);
    expect(cache.notOwner.size).toBe(0);
  });

  /** Asks about ID at each time, milliseconds after NOW, and returns how often GitHub was asked. */
  async function membershipLookups(answer: Route, offsets: number[]) {
    const github = mockFetch({ [`POST ${APP_TOKEN_URL}`]: appToken, ...ownerCheck(ID, answer) });
    const { cache } = clock();
    for (const ms of offsets) {
      await isOrgOwner(app, ID, { now: new Date(NOW.getTime() + ms), cache });
    }
    return calledUrls(github).filter((url) => url.includes("/memberships/")).length;
  }

  it("reuses a no for a while, then asks again", async () => {
    expect(await membershipLookups(notFound, [0, NOT_OWNER_MS - 1, NOT_OWNER_MS])).toBe(2);
  });

  it("asks again for every yes, so a demotion counts at once", async () => {
    expect(await membershipLookups(membership("active", "admin"), [0, 1])).toBe(2);
  });

  it("forgets the oldest no once it is full", async () => {
    mockFetch({
      [`POST ${APP_TOKEN_URL}`]: appToken,
      ...ownerCheck(ID, membership("active", "member")),
    });
    const { cache } = clock();
    const later = NOW.getTime() + NOT_OWNER_MS;
    for (let id = 1; id <= NOT_OWNER_MAX; id++) cache.notOwner.set(id, later);
    expect(await isOrgOwner(app, ID, { now: NOW, cache })).toBe(false);
    expect([cache.notOwner.size, cache.notOwner.has(1), cache.notOwner.has(ID)]).toEqual([
      NOT_OWNER_MAX,
      false,
      true,
    ]);
  });
});
