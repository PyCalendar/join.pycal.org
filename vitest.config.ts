import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  // A throwaway App key per run, so no key ever sits in the repo.
  const key = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            GITHUB_CLIENT_ID: "test-client-id",
            GITHUB_CLIENT_SECRET: "test-client-secret",
            ADMIN_GITHUB_IDS: "7001",
            JOIN_APP_CLIENT_ID: "test-join-client-id",
            JOIN_INSTALLATION_ID: "77",
            JOIN_APP_PRIVATE_KEY: key.privateKey,
            TEST_JOIN_APP_PUBLIC_KEY: key.publicKey,
          },
        },
      }),
    ],
    // `css: true` lets tests read join.css; Vitest otherwise imports CSS as an empty string.
    test: { setupFiles: ["./test/apply-migrations.ts"], css: true },
  };
});
