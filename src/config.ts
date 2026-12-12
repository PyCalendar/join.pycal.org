/** GitHub's web pages, as opposed to its API. */
export const GITHUB_WEB = "https://github.com";

/** The GitHub organization whose owners run this site and whose repos hold the sources. */
export const ORG = "PyCalendar";

/** Where people write about anything this site does: reports, questions, their data. */
export const CONTACT_EMAIL = "team@pycal.org";

/**
 * The documents everyone signs, in the order pages list them (plan 3.26, 3.3). The schema
 * CHECK lists one more, retired: 0001 is frozen.
 */
export const REQUIRED_DOCS = ["coc", "ai-policy"] as const;

export type DocId = (typeof REQUIRED_DOCS)[number];

export function isDocId(value: string): value is DocId {
  return (REQUIRED_DOCS as readonly string[]).includes(value);
}

/** Pages that other pages link or redirect to. */
export const PATHS = {
  join: "/join",
  thanks: "/thanks",
  status: "/status",
  rules: "/rules",
  projects: "/projects",
  contact: "/contact",
  privacy: "/privacy",
  admin: "/admin/agreements",
  gate: "/admin/gate",
  security: "/admin/security",
  gateWebhook: "/webhooks/gate",
  login: "/login",
  logout: "/logout",
  callback: "/auth/callback",
  stylesheet: "/assets/css/join.css",
} as const;

/** The public page of a document: its newest version, or the version given. */
export function agreementPath(doc: string, version?: number | string): string {
  return version === undefined ? `/agreements/${doc}` : `/agreements/${doc}/v/${version}`;
}

/**
 * Where a document's text comes from when an admin publishes a version: a built page on
 * pycal.org at `url`, whose `<main>` is what people sign. `path` is its source in `repo`,
 * whose last commit is recorded with the version.
 */
export interface Source {
  url: string;
  repo: string;
  path: string;
}

export interface Doc {
  /** The current, readable version on pycal.org. */
  link: string;
  source: Source;
}

/** The website, which holds the documents and the package list. */
const PYCAL_ORIGIN = "https://pycal.org";
/** The website's repo: write access to it publishes pycal.org. */
const SITE_REPO = `${ORG}/pycal.org`;
/** This Worker's repo: write access to it deploys join.pycal.org. */
const JOIN_REPO = `${ORG}/join.pycal.org`;

/**
 * Repos whose collaborators the hourly checks watch even when PyCal Gate doesn't register
 * them, with PyCal Join's token, since write access to them is power over the rules
 * (plan 3.25, 3.1; 3.26, 4.3).
 */
export const SITE_REPOS: readonly string[] = [SITE_REPO, JOIN_REPO];

function pycalPage(slug: string): Doc {
  const url = `${PYCAL_ORIGIN}/${slug}/`;
  return { link: url, source: { url, repo: SITE_REPO, path: `${slug}/index.html` } };
}

export const DOCS: Record<DocId, Doc> = {
  coc: pycalPage("code-of-conduct"),
  "ai-policy": pycalPage("ai-policy"),
};

/**
 * pycal.org's package data, where each package's repo and contributing guide come from
 * (plan 3.26, 4.2). It's public, so it's read without a token.
 */
export const PACKAGES_URL = `${PYCAL_ORIGIN}/packages.json`;

/** The Code of Conduct's section on how reports are handled and what can follow. */
export const COC_ENFORCEMENT = `${DOCS.coc.link}#addressing-and-repairing-harm`;

/**
 * PyCalendar's privacy policy: who is responsible, the legal basis, transfers and people's
 * rights, for every service. /privacy covers only what this site and PyCal Gate keep.
 */
export const PYCAL_PRIVACY = `${PYCAL_ORIGIN}/privacy/`;

/** When /privacy last changed in substance; it shows this at the top. */
export const PRIVACY_UPDATED = "2026-12-12";

/** How far back D1 Time Travel restores on Workers Free, so how long deleted data lingers. */
export const BACKUP_DAYS = 7;

/** GitHub's minimum age for an account, which signing in here needs. */
export const GITHUB_MIN_AGE = 13;

/** Under this age in India, a parent or guardian agrees for the child (DPDP Act, s. 9). */
export const INDIA_ADULT_AGE = 18;

/**
 * The day each rule applies from: conduct before it can't be acted on under that rule
 * (plan 3.10). /rules shows these, and the bans slice checks against them.
 */
export const CLAUSE_STARTS = {
  "coc.*": "2026-04-16",
  "coc.other.5-ai-policy": "2026-12-01",
  "ai-policy.*": "2026-12-01",
} as const;

export type Clause = keyof typeof CLAUSE_STARTS;

/** What the gate watches. The schema CHECKs repeat this list. */
export const KINDS = ["issue", "pr", "discussion"] as const;

export type Kind = (typeof KINDS)[number];

export function isKind(value: string): value is Kind {
  return (KINDS as readonly string[]).includes(value);
}

/** A repo of ORG, `owner/name`, as GitHub allows names. */
const ORG_REPO = new RegExp(`^${ORG}/[\\w.-]+$`);

/**
 * Whether `fullName` names a repo of ORG. A repo GitHub renamed away holds a placeholder
 * until GitHub names it again, which this refuses (plan 3.26, 4.1).
 */
export function isOrgRepo(fullName: string): boolean {
  return ORG_REPO.test(fullName);
}

/** A repo on GitHub, from its `owner/name`. */
export function repoUrl(fullName: string): string {
  return `${GITHUB_WEB}/${fullName}`;
}

/** Where GitHub shows an item of each kind. */
const ITEM_PATHS = {
  issue: "issues",
  pr: "pull",
  discussion: "discussions",
} as const satisfies Record<Kind, string>;

export function itemUrl(fullName: string, kind: Kind, number: number): string {
  return `${repoUrl(fullName)}/${ITEM_PATHS[kind]}/${number}`;
}

export interface Bot {
  id: number;
  login: string;
}

/**
 * Bots whose new items the gate lets through, matched by numeric id only; the login is
 * for people reading this (plan 3.12). Each id comes from `gh api "users/<login>" --jq .id`.
 * A repo's list is `default` plus its `perRepo` entry. PyCal Gate always skips `self`.
 */
export const BOTS: { default: Bot[]; perRepo: Record<string, Bot[]>; self: Bot } = {
  default: [
    { id: 49699333, login: "dependabot[bot]" },
    { id: 29139614, login: "renovate[bot]" },
    { id: 66853113, login: "pre-commit-ci[bot]" },
    { id: 41898282, login: "github-actions[bot]" },
  ],
  perRepo: {},
  self: { id: 366838657, login: "pycal-gate[bot]" },
};
