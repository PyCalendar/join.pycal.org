// Checks a fresh deploy from the outside, with no secrets: the deploy job runs it right
// after `wrangler deploy`, and tries again while the new version reaches every location.
// Needs PUBLIC_ORIGIN and SIGN_IN_CLIENT_ID, the same variables the deploy passes.
import { PATHS, PRIVACY_POLICY } from "../src/config.ts";
// Straight from the build: Node needs the extension that src/copy.ts leaves out.
import { assets } from "../src/generated/assets.ts";
import { copy } from "../src/generated/copy.ts";

const ATTEMPTS = 5;
const WAIT_MS = 10_000;
const AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const MISSING_PATH = "/smoke-test-missing";

const { PUBLIC_ORIGIN: origin, SIGN_IN_CLIENT_ID: clientId } = process.env;
if (!origin || !clientId) throw new Error("PUBLIC_ORIGIN and SIGN_IN_CLIENT_ID must be set");

function get(path) {
  return fetch(new URL(path, origin), { redirect: "manual" });
}

/** Each check returns what's wrong, or nothing when the site answers as it should. */
const checks = {
  async home() {
    const res = await get("/");
    if (res.status !== 200) return `answered ${res.status}`;
    if (!(await res.text()).includes(copy.site)) return "has no site title";
  },
  async assets() {
    for (const path of [...assets.stylesheets, ...assets.fonts, assets.icon]) {
      const res = await get(path);
      if (res.status !== 200) return `${path} answered ${res.status}`;
      if (!res.headers.get("cache-control")?.includes("immutable")) return `${path} isn't cached`;
    }
  },
  async login() {
    const res = await get(PATHS.login);
    const location = res.headers.get("location") ?? "";
    if (res.status !== 302 || !location.startsWith(`${AUTHORIZE_URL}?`)) {
      return `answered ${res.status}, not a redirect to GitHub`;
    }
    const params = new URL(location).searchParams;
    if (params.get("client_id") !== clientId) return "sends the wrong client id";
    if (params.get("redirect_uri") !== new URL(PATHS.callback, origin).href) {
      return "sends the wrong redirect_uri";
    }
    if (params.get("code_challenge_method") !== "S256") return "doesn't use PKCE S256";
    if (params.has("scope")) return "asks for a scope";
  },
  // Without a session, an admin page answers exactly as a path that doesn't exist (plan 3.26, A).
  async admin() {
    const [admin, missing] = await Promise.all([get(PATHS.admin), get(MISSING_PATH)]);
    if (admin.status !== 404) return `answered ${admin.status}, not 404`;
    if ((await admin.text()) !== (await missing.text())) return "differs from a missing page";
  },
  async privacy() {
    const res = await get(PATHS.privacy);
    if (res.status !== 302 || res.headers.get("location") !== PRIVACY_POLICY) {
      return `answered ${res.status}, not a redirect to the privacy policy`;
    }
  },
  async gateWebhook() {
    const res = await get(PATHS.gateWebhook);
    if (res.status !== 405) return `answered ${res.status}, not 405 to a GET`;
  },
  async missing() {
    const res = await get(MISSING_PATH);
    if (res.status !== 404) return `answered ${res.status}`;
  },
};

async function problems() {
  const found = [];
  for (const [name, check] of Object.entries(checks)) {
    const problem = await check().catch((error) => `failed: ${error.message}`);
    if (problem) found.push(`${name}: ${problem}`);
  }
  return found;
}

for (let attempt = 1; ; attempt++) {
  const found = await problems();
  if (found.length === 0) {
    console.log(`${origin} passed every check`);
    break;
  }
  if (attempt === ATTEMPTS) {
    for (const problem of found) console.error(problem);
    process.exit(1);
  }
  await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
}
