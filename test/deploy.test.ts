import { describe, expect, it } from "vitest";
import ci from "../.github/workflows/ci.yml?raw";
import migration0001 from "../migrations/0001_init.sql?raw";
import envSource from "../src/env.ts?raw";
import { sha256Hex } from "../src/lib/crypto";
import wranglerToml from "../wrangler.toml?raw";
import { CRON_MINUTE } from "./helpers";

// The only Cloudflare account this Worker may ever deploy to.
const ACCOUNT_ID = "98fbc2df186a095859480b23d4475153";
// 0001 is applied to the production database by the first deploy and never changes after that.
const MIGRATION_0001_SHA256 = "2219ef1b455d9e1d535ccc06b14e6fac5ca2fcbe669cd3e0e12a92802856312b";

const workflows = import.meta.glob<string>("../.github/workflows/*.yml", {
  query: "?raw",
  import: "default",
  eager: true,
});

// Commands that change or remove things beyond a migration and a deploy, run only by hand.
const FORBIDDEN = [
  /d1\s+(create|delete|execute)/,
  /time-travel\s+restore/,
  /secret\s+(put|delete|bulk)/,
  /wrangler\s+(rollback|delete)/,
  /versions\s+deploy/,
  /\s(--yes|-y)\b/,
];

const migrations = import.meta.glob<string>("../migrations/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
});

// Statements that remove or rename something, which the code already running may still use.
const REMOVES = [/\bDROP\s+\w+/i, /\bDELETE\s+FROM\b/i, /\bALTER\s+TABLE\s+\S+\s+(DROP|RENAME)\b/i];
// A migration that removes something says why, on a line like `-- destructive-ok: <reason>`.
const DESTRUCTIVE_OK = /^-- destructive-ok: \S/m;
// The append-only record and its guards, which no migration may ever remove or rename.
const PERMANENT = /\b(audit_\w+|anchors\w*|document_versions\w*)\b/i;

/** The text of the deploy job: everything from its key to the end of the file. */
function deployJob(): string {
  const start = ci.indexOf("\n  deploy:\n");
  if (start < 0) throw new Error("ci.yml has no deploy job");
  return ci.slice(start);
}

/** The property names of an interface in src/env.ts. */
function envNames(name: string): string[] {
  const body = new RegExp(`interface ${name} \\{([^}]*)\\}`).exec(envSource)?.[1] ?? "";
  return [...body.matchAll(/^\s*([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1] ?? "");
}

/** The value of a `key = "value"` line in wrangler.toml. */
function tomlValue(key: string): string | undefined {
  return new RegExp(`^${key} = "([^"]*)"`, "m").exec(wranglerToml)?.[1];
}

describe("workflows", () => {
  it.each(Object.entries(workflows))("%s runs no destructive command", (_, text) => {
    for (const pattern of FORBIDDEN) expect(text).not.toMatch(pattern);
  });

  it.each(Object.entries(workflows))("%s pins every action to a commit", (_, text) => {
    for (const [, ref] of text.matchAll(/uses:\s*\S+@(\S+)/g)) {
      expect(ref).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  it("deploys only from main, after the checks, through the production environment", () => {
    const job = deployJob();
    expect(job).toContain("if: github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(job).toContain("needs: check");
    expect(job).toContain("environment: production");
    expect(job).toMatch(/permissions:\n\s+contents: read\n/);
    expect(job).toMatch(/concurrency:\n\s+group: deploy-production\n\s+cancel-in-progress: false/);
  });

  it("migrates before it deploys, and checks the site afterwards", () => {
    const job = deployJob();
    const order = ["d1 migrations apply join --remote", "wrangler deploy", "smoke-test.mjs"];
    const at = order.map((step) => job.indexOf(step));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("gives the Cloudflare token only to the steps that need it", () => {
    const token = `CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}`;
    const [header = "", ...steps] = deployJob().split(/\n {6}- /);
    expect(header).not.toContain(token);
    const holders = steps.filter((step) => step.includes(token));
    expect(holders.map((step) => /^name: (.+)$/m.exec(step)?.[1])).toEqual([
      "Check the token and variables are set",
      "Apply database migrations",
      "Deploy",
    ]);
  });

  it("passes every variable and no secret", () => {
    const job = deployJob();
    const vars = envNames("Vars");
    expect(vars.length).toBeGreaterThan(0);
    for (const name of vars) {
      expect(job).toContain(`${name}: \${{ vars.${name} }}`);
      expect(job).toContain(`--var "${name}:$${name}"`);
      expect(job).toMatch(new RegExp(`for name in [^\\n]*\\b${name}\\b`));
    }
    const secrets = envNames("Secrets");
    expect(secrets.length).toBeGreaterThan(0);
    for (const name of secrets) expect(ci).not.toContain(name);
  });
});

describe("wrangler.toml", () => {
  it("keeps settings out of the repo", () => {
    expect(wranglerToml).not.toMatch(/^\[vars\]/m);
    expect(wranglerToml).not.toMatch(/^keep_vars\s*=\s*true/m);
  });

  it("has exactly one cron, the hourly one every job shares", () => {
    expect([...wranglerToml.matchAll(/^crons = (.*)$/gm)].map((m) => m[1])).toEqual([
      `["${CRON_MINUTE} * * * *"]`,
    ]);
  });

  it("is pinned to our account and a real database", () => {
    expect(tomlValue("account_id")).toBe(ACCOUNT_ID);
    const databaseId = tomlValue("database_id") ?? "";
    expect(databaseId).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(databaseId).not.toMatch(/^[0-]+$/);
  });
});

describe("migrations", () => {
  it("never changes 0001 after its first remote apply", async () => {
    expect(await sha256Hex(migration0001)).toBe(MIGRATION_0001_SHA256);
  });

  it.each(Object.entries(migrations))("%s only adds things, unless it says why", (_, sql) => {
    const removing = sql.split(";").filter((statement) => REMOVES.some((r) => r.test(statement)));
    if (removing.length > 0) expect(sql).toMatch(DESTRUCTIVE_OK);
    for (const statement of removing) expect(statement).not.toMatch(PERMANENT);
  });
});
