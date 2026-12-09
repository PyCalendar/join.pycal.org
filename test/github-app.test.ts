import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adminIds } from "../src/lib/admin";
import { fromBase64 } from "../src/lib/crypto";
import { API_BASE, GitHubError } from "../src/lib/github";
import {
  AGREEMENT_SOURCES,
  appJwt,
  installationToken,
  isOrgOwner,
  joinApp,
  MEMBERSHIP_READS,
  type Scope,
  TokenCache,
} from "../src/lib/github-app";
import { APP_TOKEN_URL, appToken, calledUrls, mockFetch, ownerCheck, type Route } from "./helpers";

const app = joinApp(env);
const NOW = new Date("2026-12-09T00:00:00Z");

function jwtPart(text: string) {
  return JSON.parse(new TextDecoder().decode(fromBase64(text)));
}

afterEach(() => vi.restoreAllMocks());

describe("PyCal Join authentication", () => {
  it("signs an RS256 JWT that the App's public key verifies", async () => {
    const [header = "", claims = "", signature = ""] = (
      await appJwt(app, NOW, new TokenCache())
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
    await expect(appJwt(pkcs1, NOW, new TokenCache())).rejects.toThrow(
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
    const cache = new TokenCache();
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
  const clock = () => ({ now: NOW, cache: new TokenCache() });
  const membership =
    (state: string, role: string): Route =>
    () =>
      Response.json({ state, role });

  it.each([
    ["an active owner", membership("active", "admin"), true],
    ["an invited owner", membership("pending", "admin"), false],
    ["a member", membership("active", "member"), false],
    ["a billing manager", membership("active", "billing_manager"), false],
    ["outside the org", () => new Response(null, { status: 404 }), false],
  ])("answers for %s", async (_, answer, owner) => {
    mockFetch({ [`POST ${APP_TOKEN_URL}`]: appToken, ...ownerCheck(ID, answer) });
    expect(await isOrgOwner(app, ID, clock())).toBe(owner);
  });

  it("says no to an account GitHub doesn't know, without asking about the org", async () => {
    const github = mockFetch({
      [`POST ${APP_TOKEN_URL}`]: appToken,
      [`GET ${API_BASE}/user/${ID}`]: () => new Response(null, { status: 404 }),
    });
    expect(await isOrgOwner(app, ID, clock())).toBe(false);
    expect(calledUrls(github)).toEqual([APP_TOKEN_URL, `${API_BASE}/user/${ID}`]);
  });

  it("throws when GitHub can't answer, so an outage never reads as no", async () => {
    mockFetch({
      [`POST ${APP_TOKEN_URL}`]: appToken,
      ...ownerCheck(ID, () => new Response(null, { status: 503 })),
    });
    await expect(isOrgOwner(app, ID, clock())).rejects.toBeInstanceOf(GitHubError);
  });
});

describe("admin list", () => {
  const ids = (raw: string) => adminIds({ ...env, ADMIN_GITHUB_IDS: raw });

  it.each([
    ["", []],
    ["7001", [7001]],
    [" 1, 22 ,333 ", [1, 22, 333]],
  ])("reads %j", (raw, expected) => {
    expect([...ids(raw)]).toEqual(expected);
  });

  it.each(["0", "1,,2", "1;2", "x", "-1", "1,"])("refuses %j", (raw) => {
    expect(() => ids(raw)).toThrow("ADMIN_GITHUB_IDS");
  });
});
