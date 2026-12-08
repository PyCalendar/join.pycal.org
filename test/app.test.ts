import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("worker", () => {
  it("serves the home page with security headers", async () => {
    const res = await exports.default.fetch("https://join.pycal.org/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("script-src 'none'");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("answers unknown paths with a plain 404", async () => {
    const res = await exports.default.fetch("https://join.pycal.org/wp-login.php");
    expect(res.status).toBe(404);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });
});
