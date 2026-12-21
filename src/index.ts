import { Hono } from "hono";
import { csrf } from "hono/csrf";
import { secureHeaders } from "hono/secure-headers";
import { copy } from "./copy";
import { scheduled } from "./cron";
import type { Env } from "./env";
import { admin } from "./routes/admin";
import { auth } from "./routes/auth";
import { join } from "./routes/join";
import { pages } from "./routes/pages";
import { selfService } from "./routes/self-service";
import { gateWebhook } from "./routes/webhooks/gate";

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
// Refuses form posts that come from another site, which is also why PyCal Gate's
// webhook must send JSON (plan 3.19 b).
app.use(csrf());

app.route("/", pages);
app.route("/", join);
app.route("/", selfService);
app.route("/", auth);
app.route("/", admin);
app.route("/", gateWebhook);

// Cheap rejection: unknown paths never touch D1 or GitHub.
app.notFound((c) => c.text(copy.notFound, 404));

export default {
  fetch: app.fetch,
  scheduled,
} satisfies ExportedHandler<Env>;
