import { Hono } from "hono";
import { csrf } from "hono/csrf";
import { secureHeaders } from "hono/secure-headers";
import type { Env } from "./env";
import { sessionUser } from "./lib/session";
import { auth } from "./routes/auth";

const SELF = ["'self'"];

const app = new Hono<{ Bindings: Env }>();

// Hono's defaults already send no-referrer, nosniff and same-origin opener and resource policies.
app.use(
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: SELF,
      scriptSrc: ["'none'"],
      imgSrc: SELF,
      styleSrc: SELF,
      fontSrc: SELF,
      formAction: SELF,
      frameAncestors: ["'none'"],
      baseUri: ["'none'"],
    },
    strictTransportSecurity: "max-age=31536000; includeSubDomains",
    permissionsPolicy: { camera: [], microphone: [], geolocation: [] },
  }),
);
// Refuses form posts that come from another site.
app.use(csrf());

app.get("/", async (c) => {
  if ((await sessionUser(c, new Date())) === null) {
    return c.html('<p><a href="/login">Sign in with GitHub</a></p>');
  }
  return c.html('<form method="post" action="/logout"><button>Sign out</button></form>');
});

app.route("/", auth);

// Cheap rejection: unknown paths never touch D1 or GitHub.
app.notFound((c) => c.text("Not found", 404));

export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;
