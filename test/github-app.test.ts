import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ORG } from "../src/config";
import { fromBase64 } from "../src/lib/crypto";
import { API_BASE, GitHubError } from "../src/lib/github";
import {
  AGREEMENT_SOURCES,
  appJwt,
  gateApp,
  INSTALLED_REPOS,
  IsolateCache,
  installationToken,
  isOrgOwner,
  joinApp,
  MEMBERSHIP_READS,
  NOT_OWNER_MAX,
  NOT_OWNER_MS,
  repoMetadata,
  type Scope,
} from "../src/lib/github-app";
import {
  ADMIN_ID,
  APP_TOKEN_URL,
  activeOwner,
  appToken,
  calledUrls,
  mockFetch,
  notFound,
  ownerCheck,
  type Route,
} from "./helpers";

const app = joinApp(env);
const AT = new Date("2026-12-09T00:00:00Z");

function jwtPart(text: string) {
  return JSON.parse(new TextDecoder().decode(fromBase64(text)));
}

/** Checks `jwt` is signed by the key whose public half is `publicKeyPem`, and returns its claims. */
async function verifiedClaims(jwt: string, publicKeyPem: string) {
  const [header = "", claims = "", signature = ""] = jwt.split(".");
  const key = await crypto.subtle.importKey(
    "spki",
    fromBase64(publicKeyPem.replace(/-----[A-Z ]+-----/g, "")),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const signed = new TextEncoder().encode(`${header}.${claims}`);
  expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromBase64(signature), signed)).toBe(
    true,
  );
  expect(jwtPart(header)).toEqual({ alg: "RS256", typ: "JWT" });
  return jwtPart(claims);
}

describe("App authentication", () => {
  it("signs an RS256 JWT that the App's public key verifies", async () => {
    const seconds = AT.getTime() / 1000;
    const jwt = await appJwt(app, AT, new IsolateCache());
    expect(await verifiedClaims(jwt, env.TEST_JOIN_APP_PUBLIC_KEY)).toEqual({
      iat: seconds - 60,
      exp: seconds + 540,
      iss: env.JOIN_APP_CLIENT_ID,
    });
  });

  it("keeps each App's key apart in one cache", async () => {
    const cache = new IsolateCache();
    await appJwt(app, AT, cache);
    const jwt = await appJwt(gateApp(env), AT, cache);
    expect(await verifiedClaims(jwt, env.TEST_GATE_APP_PUBLIC_KEY)).toMatchObject({
      iss: env.GATE_APP_CLIENT_ID,
    });
  });

  it.each([
    ["JOIN_APP_PRIVATE_KEY", app],
    ["GATE_APP_PRIVATE_KEY", gateApp(env)],
  ])("refuses %s as GitHub hands it out, before it's converted to PKCS#8", async (name, key) => {
    const pkcs1 = { ...key, privateKeyPem: key.privateKeyPem.replace(/ PRIVATE/g, " RSA PRIVATE") };
    await expect(appJwt(pkcs1, AT, new IsolateCache())).rejects.toThrow(
      `${name} must be a PKCS#8 PEM; convert GitHub's key with \`openssl pkcs8 -topk8 -nocrypt\``,
    );
  });

  it("names the settings that are missing", () => {
    expect(() => joinApp({ ...env, JOIN_APP_CLIENT_ID: "", JOIN_APP_PRIVATE_KEY: "" })).toThrow(
      "PyCal Join isn't set up: set JOIN_APP_CLIENT_ID, JOIN_APP_PRIVATE_KEY",
    );
    expect(() => gateApp({ ...env, GATE_APP_PRIVATE_KEY: "" })).toThrow(
      "PyCal Gate isn't set up: set GATE_APP_PRIVATE_KEY",
    );
  });

  it("asks only for what each job needs", () => {
    expect(AGREEMENT_SOURCES).toEqual({
      repositories: ["pycal.org", "join.pycal.org"],
      permissions: { contents: "read" },
    });
    expect(MEMBERSHIP_READS).toEqual({ permissions: { members: "read" } });
    expect(INSTALLED_REPOS).toEqual({ permissions: { metadata: "read" } });
    expect(repoMetadata(`${ORG}/icalendar`)).toEqual({
      repositories: ["icalendar"],
      permissions: { metadata: "read" },
    });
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
  const clock = () => ({ now: AT, cache: new IsolateCache() });
  const membership =
    (state: string, role: string): Route =>
    () =>
      Response.json({ state, role });

  it.each([
    ["an active owner", activeOwner, true],
    ["an invited owner", membership("pending", "admin"), false],
    ["a member", membership("active", "member"), false],
    ["a billing manager", membership("active", "billing_manager"), false],
    ["outside the org", notFound, false],
  ])("answers for %s", async (_, answer, owner) => {
    mockFetch({ [`POST ${APP_TOKEN_URL}`]: appToken, ...ownerCheck(ADMIN_ID, answer) });
    expect(await isOrgOwner(app, ADMIN_ID, clock())).toBe(owner);
  });

  it("says no to an account GitHub doesn't know, without asking about the org", async () => {
    const github = mockFetch({
      [`POST ${APP_TOKEN_URL}`]: appToken,
      [`GET ${API_BASE}/user/${ADMIN_ID}`]: notFound,
    });
    expect(await isOrgOwner(app, ADMIN_ID, clock())).toBe(false);
    expect(calledUrls(github)).toEqual([APP_TOKEN_URL, `${API_BASE}/user/${ADMIN_ID}`]);
  });

  it("throws when GitHub can't answer, so an outage never reads as no", async () => {
    mockFetch({
      [`POST ${APP_TOKEN_URL}`]: appToken,
      ...ownerCheck(ADMIN_ID, () => new Response(null, { status: 503 })),
    });
    const { cache } = clock();
    await expect(isOrgOwner(app, ADMIN_ID, { now: AT, cache })).rejects.toBeInstanceOf(GitHubError);
    expect(cache.notOwner.size).toBe(0);
  });

  /** Asks about ADMIN_ID at each time, milliseconds after AT, and returns how often GitHub was asked. */
  async function membershipLookups(answer: Route, offsets: number[]) {
    const github = mockFetch({
      [`POST ${APP_TOKEN_URL}`]: appToken,
      ...ownerCheck(ADMIN_ID, answer),
    });
    const { cache } = clock();
    for (const ms of offsets) {
      await isOrgOwner(app, ADMIN_ID, { now: new Date(AT.getTime() + ms), cache });
    }
    return calledUrls(github).filter((url) => url.includes("/memberships/")).length;
  }

  it("reuses a no for a while, then asks again", async () => {
    expect(await membershipLookups(notFound, [0, NOT_OWNER_MS - 1, NOT_OWNER_MS])).toBe(2);
  });

  it("asks again for every yes, so a demotion counts at once", async () => {
    expect(await membershipLookups(activeOwner, [0, 1])).toBe(2);
  });

  it("forgets the oldest no once it is full", async () => {
    mockFetch({
      [`POST ${APP_TOKEN_URL}`]: appToken,
      ...ownerCheck(ADMIN_ID, membership("active", "member")),
    });
    const { cache } = clock();
    const later = AT.getTime() + NOT_OWNER_MS;
    for (let id = 1; id <= NOT_OWNER_MAX; id++) cache.notOwner.set(id, later);
    expect(await isOrgOwner(app, ADMIN_ID, { now: AT, cache })).toBe(false);
    expect([cache.notOwner.size, cache.notOwner.has(1), cache.notOwner.has(ADMIN_ID)]).toEqual([
      NOT_OWNER_MAX,
      false,
      true,
    ]);
  });
});
