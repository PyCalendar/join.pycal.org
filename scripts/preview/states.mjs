// Every page, in each state someone can see it in (plan 3.33, D). `who` signs that person
// in; `form` posts instead of reading, with its fields or a function of the page the form
// is on. `status` is what the page should answer with, and `shows` says in plain words
// what someone looking at the screenshots sees.
import { agreementPath, fromPath, PATHS } from "../../src/config.ts";
import { CLOSED, PEOPLE, REPO } from "./site.mjs";

const fromGate = fromPath(REPO.id, "pr", CLOSED);
const { newcomer, agreed, owner } = PEOPLE;

/** The fields a page's forms carry, as a browser would send them. */
function fields(html, name) {
  return [...html.matchAll(/<input[^>]*>/g)]
    .map(([tag]) =>
      Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]])),
    )
    .filter((input) => input.name === name)
    .map((input) => [input.name, input.value]);
}

/** The agreement form's versions, and with `trap`, the field only bots fill in. */
const joinForm = (html, trap = false) => [
  ...fields(html, "version"),
  ...(trap ? [[/visually-gone[\s\S]*?name="([^"]+)"/.exec(html)[1], "x"]] : []),
];

/** Shown before any document is published. */
export const EMPTY_STATES = [
  {
    name: "join-not-open",
    shows: "Agreeing, before any document is published",
    path: PATHS.join,
    who: newcomer,
    status: 503,
  },
];

export const STATES = [
  { name: "home", shows: "The home page", path: "/" },
  { name: "home-owner", shows: "The home page, for an owner", path: "/", who: owner },
  { name: "rules", shows: "How it works", path: PATHS.rules },
  { name: "projects", shows: "The list of projects", path: PATHS.projects },
  { name: "not-found", shows: "A page that doesn't exist", path: "/nothing-here", status: 404 },
  { name: "sign-in-expired", shows: "Signing in took too long", path: PATHS.callback, status: 400 },
  {
    name: "agreement",
    shows: "A document people agree to, on its own page",
    path: agreementPath("coc"),
  },
  {
    name: "agreement-retired",
    shows: "A document that's no longer part of the rules",
    path: agreementPath("contributor-terms", 1),
  },
  { name: "thanks", shows: "Just after agreeing", path: PATHS.thanks },
  {
    name: "thanks-reopen",
    shows: "Just after asking for a closed item to be reopened",
    path: `${PATHS.thanks}${fromGate}`,
  },
  { name: "erased", shows: "Just after deleting your data", path: PATHS.erased },
  {
    name: "erased-admin",
    shows: "Just after an admin deletes their data",
    path: `${PATHS.erased}?kept=1`,
  },

  {
    name: "join",
    shows: "Reading and agreeing for the first time",
    path: PATHS.join,
    who: newcomer,
  },
  {
    name: "join-unticked",
    shows: "Sent the form without ticking a box",
    path: PATHS.join,
    who: newcomer,
    form: (html) => joinForm(html),
    status: 400,
  },
  {
    name: "join-changed",
    shows: "The documents changed while someone was reading",
    path: PATHS.join,
    who: newcomer,
    form: [],
    status: 409,
  },
  {
    name: "join-trap",
    shows: "A bot filled in the hidden field",
    path: PATHS.join,
    who: newcomer,
    form: (html) => joinForm(html, true),
  },
  {
    name: "join-again",
    shows: "Agreeing again after one document changed",
    path: PATHS.join,
    who: PEOPLE.renewing,
  },
  {
    name: "join-banned",
    shows: "A banned account tries to agree",
    path: PATHS.join,
    who: PEOPLE.banned,
    status: 403,
  },
  {
    name: "from-landing",
    shows: "Followed the link in a closed item, not signed in",
    path: fromGate,
  },
  {
    name: "from-form",
    shows: "Followed the link in a closed item, hasn't agreed yet",
    path: fromGate,
    who: newcomer,
  },
  {
    name: "from-reopen",
    shows: "Followed the link in a closed item, has agreed",
    path: fromGate,
    who: agreed,
  },

  { name: "status-none", shows: "Hasn't agreed yet", path: PATHS.status, who: newcomer },
  { name: "status-agreed", shows: "Has agreed", path: PATHS.status, who: agreed },
  {
    name: "status-renew",
    shows: "The rules changed, still time to agree again",
    path: PATHS.status,
    who: PEOPLE.renewing,
  },
  {
    name: "status-grace",
    shows: "The rules changed, in the last days to agree again",
    path: PATHS.status,
    who: PEOPLE.grace,
  },
  {
    name: "status-lapsed",
    shows: "Didn't agree again in time",
    path: PATHS.status,
    who: PEOPLE.lapsed,
  },
  { name: "status-left", shows: "Withdrew their agreement", path: PATHS.status, who: PEOPLE.left },
  { name: "status-suspended", shows: "Suspended", path: PATHS.status, who: PEOPLE.suspended },
  { name: "status-banned", shows: "Banned", path: PATHS.status, who: PEOPLE.banned },
  {
    name: "status-proposed",
    shows: "A suspension is proposed but not confirmed",
    path: PATHS.status,
    who: PEOPLE.proposed,
  },
  {
    name: "status-reopening",
    shows: "Waiting for an item to be reopened",
    path: PATHS.status,
    who: PEOPLE.reopening,
  },
  {
    name: "status-not-reopened",
    shows: "An item couldn't be reopened",
    path: PATHS.status,
    who: PEOPLE.notReopened,
  },
  { name: "data", shows: "All the data we keep about someone", path: PATHS.data, who: agreed },
  {
    name: "data-new",
    shows: "The same, for someone who hasn't agreed",
    path: PATHS.data,
    who: newcomer,
  },
  {
    name: "data-suspended",
    shows: "The same, for someone suspended",
    path: PATHS.data,
    who: PEOPLE.suspended,
  },
  {
    name: "data-wait",
    shows: "The same, after downloading twice in an hour",
    path: `${PATHS.data}?wait=1`,
    who: agreed,
  },
  {
    name: "withdraw",
    shows: "Confirming to withdraw an agreement",
    path: PATHS.withdraw,
    who: agreed,
  },
  { name: "erase", shows: "Confirming to delete your data", path: PATHS.erase, who: agreed },
  {
    name: "erase-unticked",
    shows: "Tried to delete without ticking the box",
    path: PATHS.erase,
    who: agreed,
    form: [],
    status: 400,
  },

  {
    name: "admin-home",
    shows: "Where the admin pages start",
    path: PATHS.adminHome,
    who: owner,
  },
  {
    name: "admin-agreements",
    shows: "The documents and their versions",
    path: PATHS.admin,
    who: owner,
  },
  {
    name: "admin-check",
    shows: "Checking a document before publishing it",
    path: `${PATHS.admin}/coc/check`,
    who: owner,
  },
  {
    name: "admin-gate",
    shows: "What PyCal Gate does in each repository",
    path: PATHS.gate,
    who: owner,
  },
  {
    name: "admin-gate-saved",
    shows: "One repository, just saved, with the others filtered out",
    path: `${PATHS.gate}?mode=enforce&saved=1`,
    who: owner,
  },
  { name: "admin-security", shows: "The security checks", path: PATHS.security, who: owner },
  {
    name: "admin-security-run",
    shows: "The security checks, just run",
    path: `${PATHS.security}/run`,
    who: owner,
    form: [],
  },
  { name: "admin-people", shows: "Looking someone up", path: PATHS.people, who: owner },
  {
    name: "admin-person",
    shows: "Someone who was found",
    path: `${PATHS.people}?who=${agreed}`,
    who: owner,
  },
  { name: "admin-bans", shows: "Suspensions and bans", path: PATHS.bans, who: owner },
  {
    name: "admin-ban-new",
    shows: "Proposing a suspension or ban",
    path: `${PATHS.bans}/new`,
    who: owner,
  },
  {
    name: "admin-ban-check",
    shows: "Checking a proposal before it's recorded",
    path: `${PATHS.bans}/check`,
    who: owner,
    form: [
      ["for", "propose"],
      ["account", "example-person"],
      ["clause", "coc.restricted.1-harassment"],
      ["level", "3"],
      ["days", "30"],
      ["conduct_date", "2026-12-20"],
      ["case_ref", "CASE-2026-004"],
    ],
  },
  {
    name: "admin-ban-problems",
    shows: "A proposal with things to fix",
    path: `${PATHS.bans}/check`,
    who: owner,
    form: [
      ["for", "propose"],
      ["account", "example-person"],
      ["clause", "coc.other.5-ai-policy"],
      ["level", "3"],
      ["conduct_date", "2026-11-20"],
    ],
    status: 400,
  },
  {
    name: "admin-ban-refused",
    shows: "An admin tries to ban themselves",
    path: `${PATHS.bans}/check`,
    who: owner,
    form: [
      ["for", "propose"],
      ["account", String(owner)],
    ],
    status: 403,
  },
];

/** The gallery's sections: a heading, and how the names of the states in it start. */
export const GROUPS = [
  ["Agreeing to the rules", /^(join|from|thanks)/],
  ["Someone's own agreement (/status)", /^status/],
  ["Someone's own data", /^(data|withdraw|erase)/],
  ["Pages anyone can read", /^(home|rules|projects|agreement)/],
  ["When something goes wrong", /^(not-found|sign-in)/],
  ["Admin pages, for the owners", /^admin/],
];
