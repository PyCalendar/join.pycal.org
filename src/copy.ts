import type { Clause, DocId, Kind } from "./config";
import type { CancelReason } from "./lib/enforce";
import type { InstallAction, InstallStatus, Mode, Outcome } from "./lib/gate";
import type { RoomFlag } from "./lib/matrix";

/** A `{name}` placeholder in a copy string. */
export const PLACEHOLDER = /\{([a-z-]+)\}/g;

/**
 * A copy string split around its `{name}` placeholders, each filled from `slots`, so
 * values and links can sit inside a sentence that lives here. A name with no value
 * stays as `{name}`, so a missing one shows instead of leaving a gap.
 */
export function fillParts<T>(
  template: string,
  slots: Record<string, T | null | undefined>,
): (string | T)[] {
  return template.split(PLACEHOLDER).map((part, i) => {
    if (i % 2 === 0) return part;
    return (Object.hasOwn(slots, part) ? slots[part] : null) ?? `{${part}}`;
  });
}

/** A copy string with its `{name}` placeholders filled, as text. */
export function fillText(template: string, slots: Record<string, string | number>): string {
  return fillParts(template, slots).join("");
}

// Every user-facing string. Public copy says "agree to the rules to contribute"
// and never calls people members (plan 3.14); test/wording.test.ts checks it.

export const copy = {
  site: "join.pycal.org",
  docNames: {
    coc: "Code of Conduct",
    "ai-policy": "AI Policy",
  } satisfies Record<DocId, string>,
  version: "Version {version}, published {date}",
  notFound: "Not found",
  footer: { rules: "Rules", projects: "Projects", contact: "Contact", privacy: "Privacy" },
  kinds: { issue: "Issues", pr: "Pull requests", discussion: "Discussions" } satisfies Record<
    Kind,
    string
  >,
  // What a repo does with new items of a kind, for everyone to read (plan 3.21).
  modes: {
    off: "Open to everyone",
    observe: "Open to everyone. PyCal Gate is watching, but closes nothing.",
    enforce: "Only from people who have agreed to the rules",
  } satisfies Record<Mode, string>,
  rules: {
    title: "The rules",
    whoTitle: "Who agrees",
    who: "Everyone who opens issues, pull requests or discussions in a PyCalendar project agrees to the same rules, maintainers included:",
    changeTitle: "When the rules change",
    change:
      "When a document changes in a way that matters, everyone who agreed to an earlier version has {resign} days to agree to the new one, and {grace} more days after that. Until then, nothing changes for them. Small fixes don't need a new agreement.",
    reposTitle: "Repositories",
    repos:
      "{projects} lists each repository and whether it closes new items from people who haven't agreed.",
    reposLink: "The projects page",
    closingTitle: "Once a repository closes new items",
    closing:
      "New issues, pull requests and discussions from people who haven't agreed are closed and locked, with a comment explaining why. They stay closed: after agreeing, open a new one. A maintainer who reopens one also has to unlock it.",
    comments: "Anyone can comment on existing issues, pull requests and discussions.",
    botsTitle: "Bots",
    bots: "These bots can open items without agreeing:",
    botsRepo: "In {repo}, also:",
    otherBots:
      "Other bots and AI agents, including Copilot, are treated like anyone who hasn't agreed. A maintainer can reopen an item if they want it reviewed.",
    brokenTitle: "When rules are broken",
    broken:
      "Reports go to {email}. The {coc} describes how reports are handled and the possible consequences, from a warning to a permanent ban.",
    starts: "Rules apply from these dates:",
    clauses: {
      "coc.*": "The Code of Conduct",
      "coc.other.5-ai-policy": "The Code of Conduct's rule on following the AI Policy",
      "ai-policy.*": "The AI Policy",
    } satisfies Record<Clause, string>,
    clause: "{rule}: from {date}",
    appeal: "If you think a decision about you is wrong, write to {email}.",
    keepTitle: "What we keep",
    keep: "The {privacy} says what we keep, why, and for how long.",
  },
  contact: {
    title: "Contact",
    text: "Write to {email}. That's the address for reports under the Code of Conduct, questions about these rules, requests about your data, and anything about an item PyCal Gate closed. Closed items are locked, so you can't reply there.",
  },
  // What this site and PyCal Gate keep. The rest of the policy, which every PyCalendar service
  // shares, is on pycal.org and linked from the intro.
  privacy: {
    title: "Privacy",
    link: "privacy page",
    updated: "Last updated: {date}",
    intro:
      "This page covers join.pycal.org and PyCal Gate. Who is responsible, the legal basis, transfers outside the European Union, and your rights are in the {policy}, which applies here too.",
    policy: "PyCalendar privacy policy",
    collectTitle: "What we collect",
    signIn:
      "You sign in with your GitHub account. GitHub sends us your public profile, but we keep only your GitHub account's ID number. We revoke the temporary access that GitHub gives us as soon as we have read your ID.",
    agreement:
      "When you agree to the rules, we record which versions of the Code of Conduct and the AI Policy you agreed to, and when.",
    gate: "PyCal Gate is an app that checks new issues, pull requests, and discussions in our repositories. When someone opens or reopens one, PyCal Gate receives from GitHub the item's repository and number, and the GitHub username and ID number of the person who opened or reopened it. It checks whether that person has agreed to the rules or can make changes to the repository, records which item it checked, and, if it closes the item, keeps the author's username and ID until it has closed it. We receive this information from GitHub, not from you, whether or not you have used join.pycal.org.",
    whyTitle: "Why we use it",
    why: "We use it only to:",
    purposes: {
      open: "let people who have agreed to the rules open issues, pull requests, and discussions",
      protect: "protect our projects from spam, bots, and AI-generated contributions",
      record:
        "keep a record of who agreed to which rules and of what PyCal Gate did, so that we can check our tools, correct mistakes, and show what happened in a dispute",
    },
    decisionsTitle: "Automated decisions",
    decisions:
      "PyCal Gate decides automatically, without a person reviewing each case. If you think it closed your issue, pull request, or discussion by mistake, write to {email}.",
    cookiesTitle: "Cookies",
    cookies: "join.pycal.org uses cookies only for signing in.",
    shareTitle: "Who we share it with",
    share:
      "We do not sell your personal data or share it for anyone else's purposes. These services receive it:",
    cloudflare:
      "Cloudflare hosts join.pycal.org and stores its data in the European Union. See the {link}.",
    cloudflareLink: "Cloudflare Privacy Policy",
    github: "GitHub provides the sign-in and hosts our repositories. See the {link}.",
    githubLink: "GitHub General Privacy Statement",
    keepTitle: "How long we keep it",
    kept: {
      agreement:
        "Your agreement: your GitHub account's ID number and the versions you agreed to, until you ask us to delete them. We keep them to show which rules applied when you contributed.",
      signIn:
        "Sign-in: your GitHub account's ID number, until you sign out, and for no longer than {hours} hours.",
      checks:
        "PyCal Gate checks: which issues, pull requests, and discussions PyCal Gate checked and what it decided, for {days} days.",
      closing:
        "Closing an item: the author's GitHub username and ID, until the item is closed, which usually takes seconds. If closing keeps failing, for up to {days} days, or longer if a maintainer retries.",
      comments:
        "PyCal Gate comments: which items PyCal Gate has commented on, permanently, so that it never comments on the same item twice.",
      record:
        "Activity record: a permanent record of what happened, such as a person agreeing to the rules or PyCal Gate closing an item. It refers to each person by a random code, and once we delete your data, we hold nothing that links that code to you.",
    },
    backups: "Deleted data may remain in our database backups for up to {days} days.",
    childrenTitle: "Children",
    children:
      "Signing in needs a GitHub account, and {terms} require users to be at least {age} years old. We do not knowingly collect personal data from anyone younger.",
    terms: "GitHub's terms",
    india:
      "If you live in India and are under {age}, a parent or guardian must agree to the rules on your behalf before you sign in. Your parent or guardian can ask us to delete your data at any time.",
    noDataTitle: "If you don't provide personal data",
    noData:
      "You don't have to. Without agreeing to the rules, you can still read and comment in our repositories, but where PyCal Gate closes new items, you can't open new issues, pull requests, or discussions. If we delete your agreement, the same applies until you agree again.",
    changes: "When we change this page, we update the date at the top.",
  },
  projectsPage: {
    title: "Projects",
    guide: "Contributing guide",
    ours: "PyCalendar project",
    outside: "Outside project",
  },
  // What PyCal Gate writes on an item it closes (plan 3.22, 2.5). `why` is the docs lead's
  // paragraph, word for word, and goes only with `first`.
  gateComment: {
    first:
      "Hi @{login}, this repository only accepts {kind} from people who have agreed to the PyCalendar rules. You can agree to them at {link}. Once you have, you're welcome to {new}.",
    why: "GitHub has not provided adequate tools to protect open source software contributors from automated bots and AI slop. The PyCalendar Team has taken steps to remedy that problem with this attestation process. Together we'll maintain a safe and welcoming community, free of bot and AI slop, to learn, develop, and grow.",
    lapsed:
      "Hi @{login}, the PyCalendar rules have changed since you last agreed to them. Please agree to the current versions at {link}. Once you have, you're welcome to {new}.",
    kinds: { issue: "issues", pr: "pull requests", discussion: "discussions" } satisfies Record<
      Kind,
      string
    >,
    new: {
      issue: "open a new issue",
      pr: "open a new pull request",
      discussion: "start a new discussion",
    } satisfies Record<Kind, string>,
  },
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
      "New issues, pull requests and discussions in PCE repositories are open to people who have agreed to these rules. Read each document, then tick the box below it to sign the version shown.",
    // One box per document (plan 3.26, 3.2).
    agreeDoc: "I agree to follow the {doc} of the PyCalendar organization.",
    alreadyAgreed: "You've already agreed to version {version} of the {doc}.",
    submit: "Agree and continue",
    honeypotLabel: "Website",
    unticked: "Tick the box for the {doc} to agree to it.",
    changed: "These documents changed while you were reading. Please read the new versions.",
    notOpen: "Agreeing isn't open yet. Please check back soon.",
    refused: "We couldn't complete this. If you think that's wrong, write to {email}.",
  },
  // After agreeing (plan 3.26, 3.4).
  thanks: {
    title: "Thank you",
    text: "Thank you for agreeing to the PyCalendar rules. You can contribute to every PCE project.",
    guides: "Before you contribute to a project, read its contributing guide:",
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
  // Admin-only pages.
  admin: {
    title: "Agreements",
    notAgreed: "Admins agree to the current rules like everyone else.",
    githubFailed: "GitHub didn't answer. Please try again in a minute.",
    emailHidden:
      "Cloudflare is hiding the email addresses in this source, so it can't be published. Turn off Email Address Obfuscation for pycal.org in Cloudflare, then check the source again.",
    intro:
      "Each document is published from its source. Check a source to see its text as it is now, then publish it as a new version.",
    notPublished: "Not published yet",
    check: "Check the source",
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
  // Admin-only: what the alert bot posts in the maintainers' room (plan 3.23), and the admin
  // pages' notes about it.
  alerts: {
    closeFailed: "PyCal Gate couldn't close {item} after {attempts} tries. {link}",
    override: "A maintainer reopened {item}, which PyCal Gate had closed.",
    installationLost:
      "PyCal Gate was {action}, so the gate is off on these repos ({count}): {repos}. {link}",
    installationAdded:
      "PyCal Gate was {action} on these repos ({count}): {repos}. They start with every kind off. {link}",
    repoLost: "{repo} was {action}, so PyCal Gate stopped closing items there. {link}",
    // What happened to a repo that was closing items, for repoLost.
    repoActions: {
      privatized: "made private",
      deleted: "deleted",
      transferred: "moved out of PyCalendar",
    },
    installationUnknown:
      "PyCal Gate was installed on repos it doesn't register, because they're private or outside PyCalendar: {repos}.",
    ownersChanged:
      "The PyCalendar org's owners changed. Owners not expected: {unexpected}. Expected owners missing: {missing}. {link}",
    writeAccessChanged:
      "Who can write to {repo} changed: {before} could when it was last accepted, {after} can now. {link}",
    invitationsChanged:
      "Pending invitations to the PyCalendar org changed: {owners} would make an owner, {others} other. {link}",
    test: "A test notice from join.pycal.org.",
    actions: {
      created: "installed",
      added: "installed",
      unsuspend: "unsuspended",
      suspend: "suspended",
      deleted: "removed",
      removed: "removed",
    } satisfies Record<InstallAction, string>,
    digest: {
      title: "Daily summary from join.pycal.org for {date} (UTC)",
      // Counts use the gate page's outcome names, and this for overrides.
      gate: "PyCal Gate yesterday:",
      nothingNew: "nothing new.",
      overridden: "Reopened by a maintainer",
      agreements:
        "Agreements to renew: {resign} in their window, {grace} in grace. Lapsed in the last day: {lapsed}.",
      ops: "Closes that failed in the last day: {failed}. Waiting to be sent: {queued}.",
      honeypot: "Bot traps on the agree form yesterday: {hits}.",
    },
    unset: "Matrix isn't set up, so alerts aren't sent.",
    broken:
      "Matrix alerts have been failing since {date}. Give the bot a new token, then send a test notice.",
    testButton: "Send a test notice",
  },
  // Admin-only: the gate's page.
  gate: {
    title: "Gate",
    intro:
      "PyCal Gate watches new issues, pull requests and discussions in the public PyCalendar repos it's installed on. In observe mode it counts what it would close and changes nothing on GitHub. In enforce mode it closes and locks them, with a comment.",
    none: "PyCal Gate isn't watching any repo yet. Install it on one, then refresh from GitHub if the repo doesn't show up here.",
    notInstalled: "PyCal Gate isn't installed on the PyCalendar organization.",
    refresh: "Refresh from GitHub",
    installationChanged:
      "PyCal Gate was removed or suspended on some repos, so they're off. Once it's back, set their modes again.",
    status: { installed: "installed", suspended: "suspended", removed: "removed" } satisfies Record<
      InstallStatus,
      string
    >,
    modes: { off: "Off", observe: "Observe", enforce: "Enforce" } satisfies Record<Mode, string>,
    since: "Enforcing since {date}",
    save: "Save",
    outcomes: {
      compliant: "Let through",
      observed: "Would close",
      closed: "Closed",
      missed_caught: "Closed by the hourly check",
      skipped_transfer: "Transferred, skipped",
    } satisfies Record<Outcome, string>,
    overridden: "Reopened by a maintainer in the last {days} days: {count}",
    opsTitle: "Closing on GitHub",
    queued: "Waiting to be sent: {count}. The oldest is due {date}.",
    noneQueued: "Nothing is waiting to be sent.",
    failedTitle: "Failed",
    failedRecently: "Some closes failed in the last day. Check them below.",
    failed: "{item}: {attempts} tries, the last error was {error}",
    retry: "Retry now",
    cancelledTitle: "Cancelled",
    cancelled: "{item}: cancelled because {reason}",
    cancelReasons: {
      overridden: "a maintainer reopened it",
      agreed: "the author agreed to the rules",
      "not-enforced": "the repo stopped enforcing",
    } satisfies Record<CancelReason, string>,
    noneFailed: "None.",
    enforceRefused: "Approve PyCal Gate's write permissions first.",
    count: "{outcome}: {today} today, {week} in the last {days} days",
    deliveries: "Deliveries in the last {days} days: {events}. The largest was {bytes} bytes.",
    modeRefused: "That isn't a mode PyCal Gate has.",
    private: "This repo is private, so the gate stays off.",
    noGuide: "No contributing guide is listed on pycal.org for this repo.",
  },
  // Admin-only: the security checks' page (plan 3.25), and the admin pages' notes about them.
  security: {
    title: "Security",
    intro:
      "Every hour, the checks compare the org's owners with the expected list, and who can write to one watched repo, directly or through a team, with the baseline accepted here. Every day they also check pending invitations and the alert room. Changes to owners, write access and owner invitations ping the room. Changes to the room only show here.",
    unset: "Security checks aren't fully set up: {names}. Those checks are skipped.",
    malformed:
      "Security settings that aren't valid: {names}. List numeric GitHub ids, comma separated. Those checks are skipped.",
    roomDrift: "The alert room's settings changed, since {date}: {flags}.",
    roomFlags: {
      join_rule: "who can join",
      history: "who can read its history",
      encryption: "encryption is on",
      power: "the bot can't ping the room",
      people: "who is in it",
    } satisfies Record<RoomFlag, string>,
    markFixed: "Mark fixed",
    reposTitle: "Watched repos",
    notDaily:
      "The checks watch {count} repos and take one each hour, so some aren't checked every day.",
    baseline: "{repo}: {writers} can write, as last accepted.",
    noBaseline: "{repo}: no baseline yet. The next check of it records one.",
    run: "Run checks now",
    runIntro:
      "These are GitHub's and the room's answers right now. Nothing here is stored unless you accept a baseline.",
    ownersTitle: "Owners",
    unexpectedOwner: "{login}: not expected",
    missing: "Expected owners GitHub doesn't list: {count}",
    writers: "{repo}: who can write",
    writer: "{login}, {role}",
    matches: "This matches the accepted baseline.",
    differs: "This differs from the accepted baseline.",
    accept: "Accept as expected",
    invitationsTitle: "Invitations",
    invitations: "Pending invitations: {owners} would make an owner, {others} other.",
    roomTitle: "Alert room",
    roomOk: "As it should be.",
    roomFailed: "The room didn't answer.",
    githubFailed: "GitHub didn't answer.",
    skipped: "Skipped, because it isn't set up.",
    moved: "Who can write to this repo changed after you ran the checks. Run them again.",
  },
} as const;
