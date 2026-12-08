import { Hono } from "hono";
import type { Env } from "./env";

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'self'; script-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "cross-origin-opener-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

const app = new Hono<{ Bindings: Env }>();

app.use("*", async (c, next) => {
  await next();
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.res.headers.set(k, v);
});

app.get("/", (c) => c.text("join.pycal.org is being built."));

// Cheap rejection: unknown paths never touch D1 or GitHub.
app.notFound((c) => c.text("Not found", 404));

export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;
