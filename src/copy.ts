import type { DocId, Kind } from "./config";
import type { InstallStatus, Outcome, SettableMode } from "./lib/gate";

// Every user-facing string. Public copy says "agree to the rules to contribute"
// and never calls people members (plan 3.14); test/wording.test.ts checks it.

export const copy = {
  site: "join.pycal.org",
  docNames: {
    coc: "Code of Conduct",
    "ai-policy": "AI Policy",
    "contributor-terms": "contributor terms",
  } satisfies Record<DocId, string>,
  version: "Version {version}, published {date}",
  notFound: "Not found",
  problem: "There is a problem",
  signIn: {
    expired: "This sign-in link has expired. Please start again.",
    failed: "GitHub didn't let us sign you in. Please try again.",
  },
  home: {
    title: "Contribute to the Python Calendaring Ecosystem",
    headline: "Agree to the PyCalendar rules to contribute to the Python Calendaring Ecosystem.",
    start: "Get started",
  },
  join: {
    title: "Agree to the rules",
    intro:
      "New issues, pull requests and discussions in PCE repositories are open to people who have agreed to these rules. Ticking the box signs the versions listed here.",
    // `{coc}`, `{ai-policy}` and `{contributor-terms}` become links to the documents.
    agree:
      "I agree to follow the {coc}, {ai-policy} and {contributor-terms} of the PyCalendar organization.",
    submit: "Agree and continue",
    honeypotLabel: "Website",
    unticked: "Tick the box to agree to the rules.",
    changed: "These documents changed while you were reading. Please read the new versions.",
    notOpen: "Agreeing isn't open yet. Please check back soon.",
    refused: "We couldn't complete this. If you think that's wrong, write to team@pycal.org.",
  },
  status: {
    title: "Your agreement",
    agreed: "You've agreed to the rules. You can contribute to every PCE project.",
    resign:
      "The rules have changed. Please agree to the new versions by {date} to keep contributing.",
    grace:
      "The date to agree to the new versions has passed. Please agree by {date} to keep contributing.",
    notAgreed: "You haven't agreed to the current rules yet.",
    lapsed: "You haven't agreed to the current rules. Agree to them to contribute again.",
    agreeLink: "Agree to the rules",
    newVersion: "{doc}, version {version}",
    signedTitle: "What you agreed to",
    signed: "{doc}: you agreed to version {version} on {date}.",
    signOut: "Sign out",
  },
  projects: {
    external: "outside PyCalendar",
  },
  // Admin-only pages.
  admin: {
    title: "Agreements",
    notAdmin: "This page is for owners of the PyCalendar organization on GitHub.",
    notAgreed: "Admins agree to the current rules like everyone else.",
    githubFailed: "GitHub didn't answer. Please try again in a minute.",
    emailHidden:
      "Cloudflare is hiding the email addresses in this source, so it can't be published. Turn off Email Address Obfuscation for pycal.org in Cloudflare, then check the source again.",
    intro:
      "Each document is published from its source. Check a source to see its text as it is now, then publish it as a new version.",
    notPublished: "Not published yet",
    check: "Check the source",
    projectsChanged:
      "The project list changed since the contributor terms were last published. Publish a new version of them.",
    source: "Source: {repo} at commit {commit}, committed {date}",
    compare: "See what changed on GitHub",
    unchanged: "This is the same text as version {version}, so there's nothing to publish.",
    moved: "The source changed after you checked it. This is its text now.",
    readingTime: "About {minutes} min to read.",
    kind: "What kind of change is this?",
    minor: "Minor: people who agreed to an earlier version don't need to agree again",
    material: "Material: everyone agrees to this version again",
    materialMoves:
      "Publishing it as material starts the window to agree again for {count} of the people who have agreed.",
    publish: "Publish version {version}",
  },
  // Admin-only: the gate's page.
  gate: {
    title: "Gate",
    intro:
      "PyCal Gate watches new issues, pull requests and discussions in the project repos it's installed on. In observe mode it counts what it would close and changes nothing on GitHub.",
    none: "PyCal Gate isn't watching any project repo yet. Install it on one, then refresh from GitHub if the repo doesn't show up here.",
    notInstalled: "PyCal Gate isn't installed on the PyCalendar organization.",
    refresh: "Refresh from GitHub",
    installationChanged:
      "PyCal Gate was removed or suspended on some repos, so they're off. Once it's back, set their modes again.",
    status: { installed: "installed", suspended: "suspended", removed: "removed" } satisfies Record<
      InstallStatus,
      string
    >,
    kinds: { issue: "Issues", pr: "Pull requests", discussion: "Discussions" } satisfies Record<
      Kind,
      string
    >,
    modes: { off: "Off", observe: "Observe" } satisfies Record<SettableMode, string>,
    save: "Save",
    outcomes: {
      compliant: "Let through",
      observed: "Would close",
      skipped_transfer: "Transferred, skipped",
    } satisfies Record<Outcome, string>,
    count: "{outcome}: {today} today, {week} in the last {days} days",
    deliveries: "Deliveries in the last {days} days: {events}. The largest was {bytes} bytes.",
    modeRefused: "That mode can't be set yet.",
    notGateable: "This repo isn't one of the PyCalendar projects, so it stays off.",
  },
} as const;
