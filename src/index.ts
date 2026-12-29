import { Hono } from "hono";
import { csrf } from "hono/csrf";
import { secureHeaders } from "hono/secure-headers";
import { scheduled } from "./cron";
import type { Env } from "./env";
import { admin } from "./routes/admin";
import { auth } from "./routes/auth";
import { join } from "./routes/join";
import { pages } from "./routes/pages";
import { selfService } from "./routes/self-service";
import { gateWebhook } from "./routes/webhooks/gate";
import { notFoundPage, serverErrorPage } from "./views/Layout";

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
app.notFound((c) => c.html(notFoundPage(), 404));

// A bug: logged for the owner, with nothing about it on the page.
app.onError((err, c) => {
  // csrf() refuses a cross-site post by throwing its own answer.
  if ("getResponse" in err) return err.getResponse();
  console.error(err);
  return c.html(serverErrorPage(), 500);
});

export default {
  fetch: app.fetch,
  scheduled,
} satisfies ExportedHandler<Env>;
