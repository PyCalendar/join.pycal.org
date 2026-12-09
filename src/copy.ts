import type { DocId } from "./config";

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
    notAgreed: "You haven't agreed to the current rules yet.",
    agreeLink: "Agree to the rules",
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
    source: "Source: {repo} at commit {commit}, committed {date} UTC",
    compare: "See what changed on GitHub",
    unchanged: "This is the same text as version {version}, so there's nothing to publish.",
    moved: "The source changed after you checked it. This is its text now.",
    readingTime: "About {minutes} min to read.",
    kind: "What kind of change is this?",
    minor: "Minor: people who agreed to an earlier version don't need to agree again",
    material: "Material: everyone agrees to this version again",
    publish: "Publish version {version}",
  },
} as const;
