import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, beforeEach, vi } from "vitest";
import { isolateCache } from "../src/lib/github-app";

// Every test starts from an empty database with the real migrations applied, and from an
// empty isolate cache; mocks never outlive their test.
beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  isolateCache.tokens.clear();
  isolateCache.notOwner.clear();
});

afterEach(() => vi.restoreAllMocks());
