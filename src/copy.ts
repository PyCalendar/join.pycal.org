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
    problem: "There is a problem",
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
} as const;
