import { describe, expect, it } from "vitest";
import { PATHS } from "../src/config";
import { count, get, post, signIn } from "./helpers";

describe("worker", () => {
  it("serves the home page with security headers", async () => {
    const res = await get("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("script-src 'none'");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("answers unknown paths with a plain 404", async () => {
    const res = await get("/wp-login.php");
    expect(res.status).toBe(404);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it.each([PATHS.logout, PATHS.join])("refuses a cross-site post to %s", async (path) => {
    const res = await post(path, [["agree", "yes"]], await signIn(1), "https://evil.example");
    expect(res.status).toBe(403);
    expect(await count("sessions")).toBe(1);
  });
});
