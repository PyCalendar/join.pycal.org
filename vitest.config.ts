import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/** A throwaway App key, so no key ever sits in the repo. */
function appKey() {
  return generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
}

export default defineConfig(async () => {
  // The wording in content/, checked and built into src/generated/ (plan 3.33, C.2).
  execFileSync(process.execPath, ["scripts/build.mjs"], { stdio: "inherit" });
  const migrations = await readD1Migrations("./migrations");
  // One key per App, so a test can tell if one App signs with the other's key.
  const join = appKey();
  const gate = appKey();
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            PUBLIC_ORIGIN: "https://join.pycal.org",
            SIGN_IN_CLIENT_ID: "test-client-id",
            SIGN_IN_CLIENT_SECRET: "test-client-secret",
            JOIN_APP_CLIENT_ID: "test-join-client-id",
            JOIN_INSTALLATION_ID: "77",
            JOIN_APP_PRIVATE_KEY: join.privateKey,
            TEST_JOIN_APP_PUBLIC_KEY: join.publicKey,
            GATE_APP_CLIENT_ID: "test-gate-client-id",
            GATE_WEBHOOK_SECRET: "test-gate-webhook-secret",
            GATE_APP_PRIVATE_KEY: gate.privateKey,
            TEST_GATE_APP_PUBLIC_KEY: gate.publicKey,
            BAN_PEPPER: "test-ban-pepper-at-least-thirty-two-characters",
          },
        },
      }),
    ],
    // `css: true` lets tests read join.css; Vitest otherwise imports CSS as an empty string.
    test: { setupFiles: ["./test/apply-migrations.ts"], css: true },
  };
});
