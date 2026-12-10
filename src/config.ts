/** GitHub's web pages, as opposed to its API. */
export const GITHUB_WEB = "https://github.com";

/** The GitHub organization whose owners run this site and whose repos hold the sources. */
export const ORG = "PyCalendar";

/** Where people write about anything this site does: reports, questions, their data. */
export const CONTACT_EMAIL = "team@pycal.org";

/** The documents everyone signs, in the order pages list them. The schema CHECK repeats this list. */
export const REQUIRED_DOCS = ["coc", "ai-policy", "contributor-terms"] as const;

export type DocId = (typeof REQUIRED_DOCS)[number];

export function isDocId(value: string): value is DocId {
  return (REQUIRED_DOCS as readonly string[]).includes(value);
}

/** Pages that other pages link or redirect to. */
export const PATHS = {
  join: "/join",
  status: "/status",
  rules: "/rules",
  projects: "/projects",
  contact: "/contact",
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
 * Where a document's text comes from when an admin publishes a version.
 * A `page` is a built page on pycal.org, and its `<main>` is what people sign;
 * `path` is its source in `repo`, whose last commit is recorded with the version.
 * A `file` is HTML in `repo`, read at the commit that last changed it.
 */
export type Source =
  | { kind: "page"; url: string; repo: string; path: string }
  | { kind: "file"; repo: string; path: string };

export interface Doc {
  /** Where the agree checkbox links: the current, readable version. */
  link: string;
  source: Source;
}

/** The website's repo: write access to it publishes pycal.org. */
const SITE_REPO = `${ORG}/pycal.org`;
/** This Worker's repo: write access to it deploys join.pycal.org. */
const JOIN_REPO = `${ORG}/join.pycal.org`;

/**
 * Repos that aren't projects but whose collaborators the hourly checks watch, with PyCal
 * Join's token, since write access to them is power over the rules (plan 3.25, 3.1).
 */
export const SITE_REPOS: readonly string[] = [SITE_REPO, JOIN_REPO];

function pycalPage(slug: string): Doc {
  const url = `https://pycal.org/${slug}/`;
  return {
    link: url,
    source: { kind: "page", url, repo: SITE_REPO, path: `${slug}/index.html` },
  };
}

export const DOCS: Record<DocId, Doc> = {
  coc: pycalPage("code-of-conduct"),
  "ai-policy": pycalPage("ai-policy"),
  "contributor-terms": {
    link: agreementPath("contributor-terms"),
    source: { kind: "file", repo: JOIN_REPO, path: "content/contributor-terms.html" },
  },
};

/** The Code of Conduct's section on how reports are handled and what can follow. */
export const COC_ENFORCEMENT = `${DOCS.coc.link}#addressing-and-repairing-harm`;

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

export interface Project {
  name: string;
  /** `owner/name` of every repo the project covers. */
  repos: string[];
  /** The project's contributing guide. Linked, never stored (plan 3.7). */
  guide: string;
  /** True exactly when the repos belong to someone other than ORG. */
  external: boolean;
}

/** A project of ORG with one repo of the same name and its CONTRIBUTING.md as the guide. */
function orgProject(name: string, branch = "main"): Project {
  return {
    name,
    repos: [`${ORG}/${name}`],
    guide: `${repoUrl(`${ORG}/${name}`)}/blob/${branch}/CONTRIBUTING.md`,
    external: false,
  };
}

/**
 * The projects the contributor terms cover. Publishing the terms snapshots this list,
 * so a change here needs a new contributor-terms version (plan 3.7 addendum).
 */
export const PROJECTS: Project[] = [
  orgProject("calendar-cli", "master"),
  orgProject("calendaring"),
  orgProject("calendaring-jmap"),
  orgProject("calendaring-sync"),
  orgProject("django-icalendar"),
  orgProject("ical2jcal"),
  orgProject("icalendar"),
  orgProject("icalendar-anonymizer"),
  orgProject("icalendar_compatibility"),
  orgProject("ics-query"),
  orgProject("plann", "master"),
  {
    name: "recurring-ical-events",
    repos: [`${ORG}/recurring-ical-events`],
    guide: "https://recurring-ical-events.readthedocs.io/en/latest/community/index.html",
    external: false,
  },
  orgProject("sphinx-icalendar"),
  orgProject("x-wr-timezone"),
];

/** What the gate watches. The schema CHECKs repeat this list. */
export const KINDS = ["issue", "pr", "discussion"] as const;

export type Kind = (typeof KINDS)[number];

export function isKind(value: string): value is Kind {
  return (KINDS as readonly string[]).includes(value);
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
