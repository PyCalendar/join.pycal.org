import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { REQUIRED_DOCS } from "../src/config";
import { copy } from "../src/copy";
import { utcDateTime, utcDay } from "../src/lib/time";
import {
  addMembership,
  addSubject,
  agree,
  agreeForm,
  escaped,
  filled,
  get,
  NOW,
  PERSON_ID,
  post,
  publishAll,
  publishVersion,
  signIn,
} from "./helpers";

describe("home", () => {
  it("is public, sets no cookie and ignores a session", async () => {
    const plain = await get("/");
    expect(plain.status).toBe(200);
    expect(plain.headers.getSetCookie()).toEqual([]);
    const body = await plain.text();
    expect(body).toMatch(/^<!DOCTYPE html><html lang="en">/);
    expect(body).toContain(escaped(copy.home.headline));
    expect(body).toContain('href="/join"');
    expect(await (await get("/", await signIn(1))).text()).toBe(body);
  });
});

describe("status", () => {
  it("shows whether the person has agreed, and sign out", async () => {
    const ids = await publishAll();
    const cookie = await signIn(1);
    const before = await (await get("/status", cookie)).text();
    expect(before).toContain(escaped(copy.status.notAgreed));
    expect(before).toContain('action="/logout"');
    await post("/join", agreeForm(ids), cookie);
    expect(await (await get("/status", cookie)).text()).toContain(escaped(copy.status.agreed));
  });

  it("lists the version of each document the person agreed to, linking it", async () => {
    const { cookie } = await agree(PERSON_ID);
    const signedAt = await env.DB.prepare("SELECT signed_at FROM signatures LIMIT 1").first<string>(
      "signed_at",
    );
    const body = await (await get("/status", cookie)).text();
    for (const doc of REQUIRED_DOCS) {
      const line = filled(copy.status.signed, {
        doc: copy.docNames[doc],
        version: 1,
        date: utcDateTime(signedAt ?? ""),
      });
      expect(body).toContain(`<a href="/agreements/${doc}/v/1">${escaped(line)}</a>`);
    }
  });

  it.each([
    ["left", null],
    ["removed", "conduct"],
  ])("asks a person in state %s to agree again", async (state, reason) => {
    await publishAll();
    await env.DB.batch([addSubject(PERSON_ID), addMembership(1, state, reason)]);
    const body = await (await get("/status", await signIn(PERSON_ID))).text();
    expect(body).toContain(escaped(copy.status.lapsed));
    expect(body).toContain('href="/join"');
  });
});

describe("agreement pages", () => {
  it("serve the stored snapshot of the newest or a given version", async () => {
    await publishVersion("coc", 1);
    await publishVersion("coc", 2);
    const latest = await get("/agreements/coc");
    expect(latest.headers.getSetCookie()).toEqual([]);
    const body = await latest.text();
    expect(body).toContain("<p>coc v2</p>");
    expect(body).toContain(filled(copy.version, { version: 2, date: utcDay(NOW) }));
    expect(await (await get("/agreements/coc/v/1")).text()).toContain("<p>coc v1</p>");
  });

  it.each([
    "/agreements/coc",
    "/agreements/membership-terms",
    "/agreements/ai-policy/v/2",
    "/agreements/ai-policy/v/0",
    "/agreements/ai-policy/v/01",
  ])("answer 404 for %s", async (path) => {
    await publishVersion("ai-policy");
    expect((await get(path)).status).toBe(404);
  });
});
