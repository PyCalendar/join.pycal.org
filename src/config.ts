/** GitHub's web pages, as opposed to its API. */
export const GITHUB_WEB = "https://github.com";

/** Where GitHub's sign-in pages and token requests are. */
export const OAUTH_BASE = `${GITHUB_WEB}/login/oauth`;

/** The GitHub organization whose owners run this site and whose repos hold the sources. */
export const ORG = "PyCalendar";

/** Where people write about anything this site does: reports, questions, their data. */
export const CONTACT_EMAIL = "team@pycal.org";

/**
 * The documents everyone signs, in the order pages list them. The schema
 * CHECK lists one more, retired: 0001 is frozen.
 */
export const REQUIRED_DOCS = ["coc", "ai-policy"] as const;

export type DocId = (typeof REQUIRED_DOCS)[number];

export function isDocId(value: string): value is DocId {
  return (REQUIRED_DOCS as readonly string[]).includes(value);
}

/**
 * Documents that are no longer part of the rules, but that people agreed to. Their versions
 * stay readable at their versioned path.
 */
export const RETIRED_DOCS = ["contributor-terms"] as const;
export type RetiredDocId = (typeof RETIRED_DOCS)[number];

/**
 * Codes deleted before this time can be claimed back by the admin who used them: every later
 * admin deletion keeps the link by itself.
 */
export const CLAIMS_BEFORE = "2026-12-22T00:00:00.000Z";

/** Any document someone may have agreed to: a current one or a retired one. */
export type SignedDocId = DocId | RetiredDocId;

export function isSignedDocId(value: string): value is SignedDocId {
  return isDocId(value) || (RETIRED_DOCS as readonly string[]).includes(value);
}

/** Pages that other pages link or redirect to. */
export const PATHS = {
  join: "/join",
  thanks: "/thanks",
  status: "/status",
  data: "/status/data",
  withdraw: "/status/withdraw",
  exportData: "/status/export",
  erase: "/status/erase",
  erased: "/erased",
  rules: "/rules",
  projects: "/projects",
  contact: "/contact",
  privacy: "/privacy",
  adminHome: "/admin",
  admin: "/admin/agreements",
  gate: "/admin/gate",
  security: "/admin/security",
  people: "/admin/people",
  bans: "/admin/bans",
  from: "/from",
  gateWebhook: "/webhooks/gate",
  login: "/login",
  logout: "/logout",
  callback: "/auth/callback",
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

/** What pycal.org's footer links about its community. */
export const COMMUNITY_PAGES = {
  nlnet: "https://nlnet.nl",
  funding: "https://opencollective.com/python-icalendar",
} as const;
/** The website, which holds the documents and the package list. */
const PYCAL_ORIGIN = "https://pycal.org";
/** The website this one belongs to. */
export const SITE_URL = `${PYCAL_ORIGIN}/`;
/** Its pages the footer links, by their name in content/site.yml. */
export const PYCAL_PAGES = {
  about: `${PYCAL_ORIGIN}/about/`,
  software: `${PYCAL_ORIGIN}/software/`,
  team: `${PYCAL_ORIGIN}/team/`,
  contributing: `${PYCAL_ORIGIN}/contributing/`,
} as const;
/** Where people find each package with its issues and contributing guide. */
export const PACKAGES_LIST = `${PYCAL_PAGES.contributing}#packages`;
/** The website's repo: write access to it publishes pycal.org. */
export const SITE_REPO = `${ORG}/pycal.org`;
/** This Worker's repo: write access to it deploys join.pycal.org. */
export const JOIN_REPO = `${ORG}/join.pycal.org`;

/**
 * Repos whose collaborators the hourly checks watch even when PyCal Gate doesn't register
 * them, with PyCal Join's token, since write access to them is power over the rules. They're
 * the website, not packages, so pycal.org's package data never lists them.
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
 * pycal.org's package data, where each package's repo and contributing guide come from. It's
 * public, so it's read without a token.
 */
export const PACKAGES_URL = `${PYCAL_ORIGIN}/packages.json`;

/** Where pycal.org keeps its package data and the category ids it may use. */
export const PACKAGES_SOURCE_PATH = "_data/packages.yml";
export const CATEGORIES_SOURCE_PATH = "_data/categories.yml";

/** Whether `fullName` is one of SITE_REPOS, whatever its case. */
export function isSiteRepo(fullName: string): boolean {
  return SITE_REPOS.some((r) => r.toLowerCase() === fullName.toLowerCase());
}

/** The Code of Conduct's section on how reports are handled and what can follow. */
export const COC_ENFORCEMENT = `${DOCS.coc.link}#addressing-and-repairing-harm`;

/** The Code of Conduct's appeals section. */
export const COC_APPEALS = `${DOCS.coc.link}#appeals`;

/**
 * PyCalendar's privacy policy, at its section on this site and PyCal Gate. It's the only
 * copy, so /privacy sends people there.
 */
export const PRIVACY_POLICY = `${PYCAL_ORIGIN}/privacy/#join-pycal-org`;

/**
 * The day each rule applies from: conduct before it can't be acted on under that rule. /rules
 * shows these, and proposing a ban checks against them. They aren't the documents' version
 * dates: a new rule, or a stricter one, gets its own entry, and no other edit changes them.
 */
export const CLAUSE_STARTS = {
  "coc.*": "2026-04-16",
  "coc.other.5-ai-policy": "2026-12-01",
  "ai-policy.*": "2026-12-01",
} as const;

export type Clause = keyof typeof CLAUSE_STARTS;

/**
 * The rules a suspension or ban can be under, from the Code of Conduct's
 * restricted behaviors and other restrictions, and the AI policy. Each starts on the
 * date of the longest CLAUSE_STARTS key that matches it.
 */
export const BAN_CLAUSES = [
  "coc.restricted.1-harassment",
  "coc.restricted.2-character-attacks",
  "coc.restricted.3-stereotyping",
  "coc.restricted.4-sexualization",
  "coc.restricted.5-confidentiality",
  "coc.restricted.6-endangerment",
  "coc.restricted.7-well-being",
  "coc.other.1-misleading-identity",
  "coc.other.2-attribution",
  "coc.other.3-promotion",
  "coc.other.4-communication",
  "coc.other.5-ai-policy",
  "ai-policy.read-only",
  "ai-policy.not-allowed",
  "ai-policy.no-agent-accounts",
  "ai-policy.disclosure",
  "ai-policy.responsibility",
] as const;

export type BanClause = (typeof BAN_CLAUSES)[number];

export function isBanClause(value: unknown): value is BanClause {
  return (BAN_CLAUSES as readonly unknown[]).includes(value);
}

/** The day a clause started to apply: conduct before it can't be the reason for a ban. */
export function clauseStart(clause: BanClause): string {
  const keys = Object.keys(CLAUSE_STARTS) as Clause[];
  const matching = keys.filter((k) =>
    k.endsWith(".*") ? clause.startsWith(k.slice(0, -1)) : clause === k,
  );
  const longest = matching.sort((a, b) => b.length - a.length)[0];
  if (longest === undefined) throw new Error(`no start date for ${clause}`);
  return CLAUSE_STARTS[longest];
}

/** How the Code of Conduct process runs here. */
export const BANS = {
  /** A proposal lapses unless a second admin confirms it within this many days. */
  confirmDays: 7,
  /** The longest suspension, in days. */
  maxSuspensionDays: 730,
  /** How long someone has to appeal, from the confirmation. */
  appealDays: 7,
} as const;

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
 * until GitHub names it again, which this refuses.
 */
export function isOrgRepo(fullName: string): boolean {
  return ORG_REPO.test(fullName);
}

/** A repo on GitHub, from its `owner/name`. */
export function repoUrl(fullName: string): string {
  return `${GITHUB_WEB}/${fullName}`;
}

/** An account on GitHub. */
export function accountUrl(login: string): string {
  return `${GITHUB_WEB}/${login}`;
}

/** Where an owner approves what the org's GitHub Apps ask for. */
export const ORG_APPS_URL = `${GITHUB_WEB}/organizations/${ORG}/settings/installations`;

/** Where an owner picks the repos one of the org's Apps is installed on. */
export function appReposUrl(installationId: number): string {
  return `${ORG_APPS_URL}/${installationId}`;
}

/** Where CLAUSE_STARTS is, for admins publishing a version with a new rule. */
export const RULE_DATES_PATH = "src/config.ts";
export const RULE_DATES_URL = `${repoUrl(JOIN_REPO)}/blob/HEAD/${RULE_DATES_PATH}`;

/** pycal.org's package data on GitHub, on its default branch, for admins to edit. */
export const PACKAGES_SOURCE_URL = `${repoUrl(SITE_REPO)}/blob/HEAD/${PACKAGES_SOURCE_PATH}`;

/** Where GitHub shows an item of each kind. */
const ITEM_PATHS = {
  issue: "issues",
  pr: "pull",
  discussion: "discussions",
} as const satisfies Record<Kind, string>;

export function itemUrl(fullName: string, kind: Kind, number: number): string {
  return `${repoUrl(fullName)}/${ITEM_PATHS[kind]}/${number}`;
}

/**
 * The link a gate comment gives to reopen an item once its author agrees. It names the repo by
 * id, which survives renames, and its path passes NEXT_PATH, so it survives signing in.
 */
export function fromPath(repoId: number, kind: Kind, number: number): string {
  return `${PATHS.from}/${repoId}/${kind}/${number}`;
}

/** The route fromPath's links match. */
export const FROM_ROUTE = `${PATHS.from}/:repo{[0-9]{1,12}}/:kind{${KINDS.join("|")}}/:number{[1-9][0-9]{0,9}}`;

export interface Bot {
  id: number;
  login: string;
}

/**
 * Bots whose new items the gate lets through, matched by numeric id only; the login is
 * for people reading this. Each id comes from `gh api "users/<login>" --jq .id`.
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
