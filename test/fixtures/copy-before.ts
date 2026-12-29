import type { BanClause, Clause, Kind, SignedDocId } from "../../src/config";
import type { CancelReason, ReopenSkip } from "../../src/lib/enforce";
import type { InstallAction, InstallStatus, Mode, Outcome } from "../../src/lib/gate";
import type { RoomFlag } from "../../src/lib/matrix";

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
    "contributor-terms": "Contributor terms",
  } satisfies Record<SignedDocId, string>,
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
      "New issues, pull requests and discussions from people who haven't agreed are closed and locked, with a comment explaining why. Some repositories reopen them once their author agrees: the comment says so and has the link to use. A reopened item is held to the rules like a new one. Elsewhere they stay closed: after agreeing, open a new one. A maintainer who reopens one by hand also has to unlock it.",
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
    // Plan 3.31: the Code of Conduct gains its appeals section first.
    appeal:
      "You can appeal a decision about you under the Code of Conduct within {days} days, by writing to {email}, as its {appeals} section says.",
    appealsLink: "Appeals",
    bans: "If the Code of Conduct's moderators suspend or ban an account, PyCal Gate closes new issues, pull requests and discussions from it in repositories that close new items, and it can't agree to the rules until the suspension ends. A suspension or ban takes effect here only once two admins have recorded it.",
    keepTitle: "What we keep",
    keep: "The {privacy} says what we keep, why, and for how long.",
    privacyLink: "privacy policy",
  },
  contact: {
    title: "Contact",
    text: "Write to {email}. That's the address for reports under the Code of Conduct, questions about these rules, requests about your data, and anything about an item PyCal Gate closed. Closed items are locked, so you can't reply there.",
  },
  projectsPage: {
    title: "Projects",
    guide: "Contributing guide",
    ours: "PyCalendar project",
    outside: "Outside project",
    reopens: "Reopens a closed item once its author agrees to the rules.",
  },
  // What PyCal Gate writes on an item it closes (plan 3.22, 2.5). `why` is the docs lead's
  // paragraph, word for word, and goes only with `first`.
  gateComment: {
    first:
      "Hi @{login}, this repository only accepts {kind} from people who have agreed to the PyCalendar rules. You can agree to them at {link}. Once you have, you're welcome to {new}.",
    why: "GitHub has not provided adequate tools to protect open source software contributors from automated bots and AI slop. The PyCalendar Team has taken steps to remedy that problem with this attestation process. Together we'll maintain a safe and welcoming community, free of bot and AI slop, to learn, develop, and grow.",
    // For an account suspended or banned under the Code of Conduct (plan 3.2, 3.31).
    banned: "This account can't currently contribute here. Questions or an appeal: {email}.",
    // For a repo that reopens items once their author agrees (plan 3.32, 2.1).
    firstReopen:
      "Hi @{login}, this repository only accepts {kind} from people who have agreed to the PyCalendar rules. You can agree to them at {link}. Once you have, you can ask for this {item} to be reopened there, if it follows the rules.",
    lapsedReopen:
      "Hi @{login}, the PyCalendar rules have changed since you last agreed to them. Please agree to the current versions at {link}. Once you have, you can ask for this {item} to be reopened there, if it follows the rules.",
    items: { issue: "issue", pr: "pull request", discussion: "discussion" } satisfies Record<
      Kind,
      string
    >,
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
    // For someone who has agreed already and follows a gate comment's link (plan 3.32).
    reopenTitle: "Reopen your item",
    reopenIntro:
      "You've agreed to the rules. If PyCal Gate closed the {item} you opened, numbered {number}, it can reopen it within the hour.",
    reopenRules:
      "Ask only if it follows the rules you agreed to. A reopened item is held to them like a new one, and one that doesn't can be closed again and handled under our Code of Conduct.",
    reopenButton: "Reopen it",
    reopenNo: "Not now, go to your agreement",
    // One box per document (plan 3.26, 3.2).
    agreeDoc: "I agree to follow the {doc} of the PyCalendar organization.",
    alreadyAgreed: "You've already agreed to version {version} of the {doc}.",
    submit: "Agree and continue",
    honeypotLabel: "Website",
    unticked: "Tick the box for the {doc} to agree to it.",
    changed: "These documents changed while you were reading. Please read the new versions.",
    notOpen: "Agreeing isn't open yet. Please check back soon.",
    refused: "We couldn't complete this. If you think that's wrong, write to {email}.",
    banned:
      "This account can't agree to the rules at the moment, because of a decision under the Code of Conduct. Questions or an appeal: {email}.",
  },
  // After agreeing (plan 3.26, 3.4).
  thanks: {
    title: "Thank you",
    text: "Thank you for agreeing to the PyCalendar rules. You can contribute to every PCE project.",
    guides: "Before you contribute to a project, read its contributing guide:",
    reopen:
      "If you opened {item} and PyCal Gate closed it, it will reopen it within the hour. {status} shows when it has. Make sure it follows the rules you agreed to: a reopened item is held to them like a new one.",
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
    left: "You withdrew your agreement on {date}. Agree to the rules again to contribute.",
    guides: "Contributing guides for each project",
    dataTitle: "Your data",
    seeData: "See your data",
    exportData: "Download my data",
    exportWait: "You downloaded your data a moment ago. Please try again in an hour.",
    erase: "Delete my data",
    withdraw: "Withdraw my agreement",
    signOut: "Sign out",
    // A reopen asked for by agreeing (plan 3.32, 2.5).
    itemName: "{kind} {number} in {repo}",
    reopenQueued: "PyCal Gate will reopen {item} within the hour.",
    reopened: "PyCal Gate reopened {item}.",
    reopenSkipped: {
      "cannot-reopen":
        "We couldn't reopen {item}. This usually means its branch no longer exists. You're welcome to open a new one.",
      gone: "{item} isn't on GitHub any more.",
      "not-closed": "{item} is already open.",
      "not-author": "We didn't reopen {item}, because you didn't open it.",
      "not-gate-closed":
        "We didn't reopen {item}, because PyCal Gate didn't close it. A maintainer can reopen it.",
      "reopen-off": "{repo} no longer reopens items. You're welcome to open a new one.",
      "not-agreed": "We didn't reopen {item}, because you no longer agree to the rules.",
    } satisfies Record<ReopenSkip, string>,
    reopenFailed:
      "We couldn't reopen {item}. You're welcome to open a new one, or write to {email}.",
    // A suspension or ban under the Code of Conduct (plan 3.31, 2.4). Steve rewrites these later.
    banTitle: "Your suspension or ban",
    suspended:
      "This account is suspended under the Code of Conduct until {date}. Until then it can't agree to the rules, and repositories that close new items close new ones from it.",
    banned:
      "This account is banned under the Code of Conduct. It can't agree to the rules, and repositories that close new items close new ones from it. It can be appealed at any time, once per calendar quarter.",
    proposed:
      "An admin has proposed a suspension or ban of this account under the Code of Conduct. It takes effect only if a second admin confirms it by {date}. Until then nothing changes.",
    banEnded: "A suspension or ban of this account under the Code of Conduct is over.",
    banRule: "The rule: {rule}. The conduct was on {date}. Reference: {case}.",
    banAppeal:
      "You can appeal until {date} by writing to {email}. Admins who weren't part of the decision review it.",
    banAppealReceived: "Your appeal was received on {date} and is waiting for a decision.",
    banAppealDecided: "Your appeal was decided: {outcome}.",
    banEvidence:
      "join.pycal.org doesn't keep what happened. The moderators tell you about that in private.",
  },
  // Withdrawing an agreement, and deleting your data (plan 3.28).
  withdraw: {
    title: "Withdraw my agreement",
    intro:
      "If you withdraw, new issues, pull requests and discussions you open in repositories that close new items will be closed. What you've already opened stays as it is. We keep the record of what you agreed to. You can agree again at any time.",
    confirm: "Withdraw my agreement",
  },
  erase: {
    title: "Delete my data",
    intro:
      "This deletes your GitHub account's ID number, what you agreed to and your sign-ins from join.pycal.org. The log of what happened stays, under a random code that nothing links to you any more. Closes PyCal Gate still has to send for items you opened are kept for their own short time. Backups keep deleted data for up to {days} days. You can agree to the rules again later, as a new person.",
    banNote:
      "If this account is suspended or banned under the Code of Conduct, deleting your data doesn't end that. We keep a keyed fingerprint of your GitHub account's ID number until it ends.",
    confirmLabel: "I understand that this can't be undone.",
    confirm: "Delete my data",
    unconfirmed: "Tick the box to confirm.",
    doneTitle: "Your data is deleted",
    done: "We deleted your data from join.pycal.org and signed you out. You can agree to the rules again at any time.",
    doneKept:
      "You had used the admin pages, so we kept the link between your GitHub account's ID number and your old code, for {years} years after the last thing you did there. If you disagree, write to team@pycal.org. You can also complain to a data protection authority, as our privacy policy explains.",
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
    // Alerts that name repos: the line before them, then the repos (inline when there's one,
    // a bullet list when there are more), then the line after them.
    installationLost: {
      lead: "PyCal Gate was {action}, so the gate is off on these repos ({count}):",
      after: "{link}",
    },
    installationAdded: {
      lead: "PyCal Gate was {action} on these repos ({count}):",
      after:
        "It's off for their issues, pull requests and discussions until you turn it on. {link}",
    },
    repoLost: "{repo} was {action}, so PyCal Gate stopped closing items there. {link}",
    // What happened to a repo that was closing items, for repoLost.
    repoActions: {
      privatized: "made private",
      deleted: "deleted",
      transferred: "moved out of PyCalendar",
    },
    installationUnknown: {
      lead: "PyCal Gate was installed on repos it doesn't register, because they're private or outside PyCalendar:",
      after: "",
    },
    packageMissing: {
      lead: "Registered with PyCal Gate, but not on pycal.org yet:",
      after: "The gate page has an entry to paste into {file}. {link}",
    },
    ownersChanged:
      "The PyCalendar org's owners changed. Owners not expected: {unexpected}. Expected owners missing: {missing}. {link}",
    writeAccessChanged:
      "Who can write to {repo} changed: {before} could when it was last accepted, {after} can now. {link}",
    invitationsChanged:
      "Pending invitations to the PyCalendar org changed: {owners} would make an owner, {others} other. {link}",
    test: "A test notice from join.pycal.org.",
    banProposed:
      "A suspension or ban was proposed. A second admin needs to confirm it within {days} days, or it lapses. {link}",
    banConfirmed:
      "A suspension or ban was confirmed. An owner may block the account on GitHub, by hand, for the same time. {link}",
    banReduced:
      "A suspension or ban was reduced. Change the account's block on GitHub by hand, if it has one. {link}",
    banLifted:
      "A suspension or ban was lifted. Lift the account's block on GitHub by hand, if it has one. {link}",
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
      bans: "Suspensions and bans: {proposals} waiting for a second admin, {appeals} appeals waiting, {ending} ending within a week.",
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
      reopened_on_join: "Reopened after agreeing",
      reopen_skipped: "Not reopened",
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
    // Reopen-on-join for one repo (plan 3.32, 3).
    reopenOn:
      "When someone agrees through the link in a closing comment, PyCal Gate reopens the item they opened.",
    reopenOff: "Items PyCal Gate closes here stay closed after their author agrees.",
    reopenTurnOn: "Reopen closed items when their author agrees",
    reopenTurnOff: "Stop reopening closed items",
    reopenRefused: "PyCal Gate can't write to this repository.",
    count: "{outcome}: {today} today, {week} in the last {days} days",
    deliveries: "Deliveries in the last {days} days: {events}. The largest was {bytes} bytes.",
    modeRefused: "That isn't a mode PyCal Gate has.",
    private: "This repo is private, so the gate stays off.",
    noGuide: "pycal.org lists this repo, but without a contributing guide.",
    // What pycal.org's package data says about a repo, as of the last refresh (plan 3.27, 2.5).
    notPackage: "This repo is part of the website, not a package, so pycal.org doesn't list it.",
    packagesUnchecked:
      "pycal.org's package list hasn't been checked for this repo yet. Refresh from GitHub to check it.",
    notOnSite:
      "pycal.org doesn't list this repo yet. Add this entry to {file}, fill in the description and categories, and refresh from GitHub once it's merged:",
    // The placeholders in that entry, for a person to replace.
    stub: {
      description: "TODO: say what it does in a sentence or two.",
      category: "TODO: an id from {file}",
    },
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
  // A person's data in plain words (plan 3.29). Steve rewrites these in the docs pass.
  data: {
    title: "Your data",
    intro:
      "This is everything join.pycal.org keeps about you, in plain words. The download below has the same data in a file that computer programs can read.",
    accountTitle: "Your GitHub account",
    account:
      "Your GitHub account's ID number is {id}. GitHub gives every account one, and it stays the same if you change your username.",
    accountKept: "We've kept it with your agreement since {date}.",
    accountSessionOnly:
      "We keep it only with your sign-ins below, because you haven't agreed to the rules.",
    agreementTitle: "Your agreement",
    since: "This has been so since {date}.",
    signedTitle: "What you agreed to",
    signedLine: "{doc}, version {version}: you agreed on {date}.",
    retired: "This document is no longer part of the rules.",
    retiredBanner:
      "This document is no longer part of the rules. It stays here because people agreed to it.",
    method: "Each time, you agreed by ticking a box next to the document's text on join.pycal.org.",
    sessionsTitle: "Your sign-ins",
    session: "Signed in on {date}. This sign-in ends on {end}.",
    thisSession: "This is the sign-in you're using now.",
    sessionsKept: "We delete each sign-in when you sign out, and after {hours} hours at most.",
    noSessions: "None.",
    closesTitle: "Items PyCal Gate is closing",
    closeQueued:
      "{item}: PyCal Gate is closing it, because you hadn't agreed to the rules when you opened it.",
    closeFailed: "{item}: PyCal Gate couldn't close it.",
    closeCancelled: "{item}: PyCal Gate won't close it after all, because {reason}.",
    item: "{kind} {number} in {repo}",
    itemKinds: { issue: "Issue", pr: "Pull request", discussion: "Discussion" } satisfies Record<
      Kind,
      string
    >,
    cancelReasons: {
      overridden: "a maintainer reopened it",
      agreed: "you agreed to the rules",
      "not-enforced": "the repository stopped closing new items",
    },
    closesKept:
      "To do this, PyCal Gate keeps your GitHub username, {login}, with each item, for up to {days} days.",
    reopensTitle: "Items you asked PyCal Gate to reopen",
    reopensKept: "We keep which item it was for up to {days} days.",
    logTitle: "What happened",
    logIntro:
      "join.pycal.org keeps a log of what happens, so it can be checked later. Entries can't be changed or removed. The log doesn't name you. It uses a random code, and only the record of your GitHub account's ID number links that code to you. Deleting your data deletes that link. Your code is {pid}.",
    logEntry: "{date}: {says}",
    noLog: "Nothing yet.",
    logLimited:
      "You've looked at this page many times today, so the log is hidden until tomorrow. The download still has it.",
    adminTitle: "Things you did as an admin",
    adminIntro:
      "These entries record what you did on the admin pages. They name you by your code, so they're part of your data.",
    adminMore: "The download has {count} earlier entries.",
    adminKept:
      "If you delete your data, we keep the link between your GitHub account's ID number and your code until {years} years after the last of these.",
    keptTitle: "Codes you used as an admin",
    keptIntro:
      "You deleted your data after using the admin pages. We keep the link between your GitHub account's ID number and these codes, so we can show which admin did what. We delete each link on the date shown.",
    keptLine: "{pid}: kept until {date}.",
    downloadTitle: "Download or delete",
  },
  // One sentence for each log entry that can be about a person (plan 3.29, Section 3).
  log: {
    signed: "You agreed to the {doc}, version {version}.",
    joinedFirst: "You finished agreeing to the rules. From then on you could contribute.",
    joinedAgain: "You agreed to the rules again. From then on you could contribute again.",
    renewed: "You agreed to the new versions in time, so you could keep contributing.",
    left: "You withdrew your agreement.",
    resignRequired: "The rules changed: {docs}. You had until {date} to agree to the new versions.",
    docVersion: "the {doc}, version {version}",
    grace:
      "The date to agree to the new versions passed. You could keep contributing until {date}.",
    removedLapsed:
      "You hadn't agreed to the new versions in time, so repositories that close new items would close new ones from you.",
    removedOther: "Your agreement ended.",
    exportedSelf: "You downloaded your data.",
    exportedForYou: "An admin downloaded your data, to answer a request you sent by email.",
    exportedByYou: "You downloaded someone's data, to answer a request by email.",
    erasedByYou: "You deleted someone's data, at their request.",
    publishedFirst: "You published the first version of the {doc}.",
    publishedMaterial:
      "You published version {version} of the {doc}. Everyone who had agreed had to agree to it again.",
    publishedMinor:
      "You published version {version} of the {doc}, a small fix nobody had to agree to again.",
    modeChanged: "You changed what {repo} does with new {kind} from “{from}” to “{to}”.",
    opRetried: "You asked PyCal Gate to try again to close an item it couldn't close.",
    reopenQueued:
      "You asked PyCal Gate to reopen {item}, by agreeing through the link in its comment.",
    reopenChanged: "You turned reopening after agreeing {state} for {repo}.",
    reopenStates: { on: "on", off: "off" },
    repoChanged: "When you refreshed from GitHub, PyCal Gate found that {repo} had been {action}.",
    repoActions: {
      privatized: "made private",
      publicized: "made public",
      renamed: "renamed",
      transferred: "moved",
      deleted: "deleted",
    },
    installationChanged:
      "When you refreshed from GitHub, PyCal Gate found it had been {action} on {repos}.",
    packageMissing:
      "When you refreshed from GitHub, PyCal Gate found that pycal.org doesn't list {repos} yet.",
    matrixTest: "You sent a test notice to the maintainers' alert room.",
    baselineAccepted: "You accepted who can write to {repo} as expected: {writers} accounts.",
    roomFixed: "You marked the alert room's settings as fixed.",
    claimedByYou: "You said that the code {pid} was yours, from before you deleted your data.",
    removedConduct:
      "Your agreement ended because of a suspension or ban under the Code of Conduct.",
    removedRevoked: "An admin ended your agreement.",
    banProposedAbout:
      "An admin proposed a {level} under the rule on {rule}, about conduct on {date}. It needed a second admin to confirm it within {days} days.",
    banProposedByYou: "You proposed a {level} under the rule on {rule}, in case {case}.",
    banConfirmedAbout: "A second admin confirmed it. {ends} You could appeal until {date}.",
    banConfirmedByYou: "You confirmed the suspension or ban in case {case}.",
    banEnds: "It ends on {date}.",
    banNoEnd: "It has no end date.",
    appealReceivedByYou: "You recorded an appeal in case {case}.",
    appealDecidedByYou: "You decided the appeal in case {case}: {outcome}.",
    rekeyedByYou: "You moved the record in case {case} to a new key.",
    unknownDoc: "a document ({doc})",
    unknownRepo: "a repository that's no longer registered",
    unknownAbout:
      "Something was recorded about you that this page can't describe yet ({code}). The download has the details.",
    unknownBy:
      "You did something this page can't describe yet ({code}). The download has the details.",
  },
  // What the downloaded file says about itself, in its `about` field (plan 3.29, Section 4).
  dataFile: {
    fields: {
      format:
        "The name of this file's layout. It changes only if a field changes meaning or is removed.",
      generated_at: "When this file was made, in UTC.",
      policy: "PyCalendar's privacy policy, which says why we keep each thing and for how long.",
      about: "This explanation of every field and code in the file.",
      person:
        "Who this file is about. It's empty if join.pycal.org keeps no record of your agreement.",
      "person.github_id":
        "Your GitHub account's ID number. It stays the same if you change your username.",
      "person.pid":
        "A random code that stands for you in the log. Only this record links it to your GitHub account, and deleting your data deletes that link.",
      "person.created_at":
        "When we first kept a record of you: when you first agreed, or first acted as an admin.",
      agreement: "Where you stand with the rules. It's empty if you've never agreed.",
      "agreement.state": "Where you stood when it was last stored. See codes.state.",
      "agreement.state_since": "When that was stored.",
      "agreement.removed_reason":
        "Why your agreement ended, when state is removed. See codes.removed_reason.",
      "agreement.derived":
        "Where you stand right now, worked out from the stored state and today's date. See codes.state.",
      "agreement.deadline": "The date to agree to new versions by, when the rules have changed.",
      "agreement.lapse_at":
        "The last moment you could still contribute without agreeing to the new versions.",
      signatures: "Each version of a document you agreed to.",
      "signatures.doc_id": "Which document. See codes.doc_id.",
      "signatures.name": "The document's name.",
      "signatures.retired": "Whether the document is no longer part of the rules.",
      "signatures.version": "Which version of the document.",
      "signatures.content_sha256":
        "A fingerprint of the exact text you saw. It shows the stored text hasn't changed since.",
      "signatures.source_commit": "The change in the website's history the text was taken from.",
      "signatures.published_at": "When this version was published.",
      "signatures.material":
        "Whether this version asked everyone to agree again: one means yes, zero means no.",
      "signatures.signed_at": "When you agreed to it, the last time you did.",
      "signatures.method": "How you agreed. See codes.method.",
      "signatures.text": "Where to read the exact text you agreed to.",
      sessions:
        "Your sign-ins that haven't been deleted yet. Each is kept for {hours} hours at most.",
      "sessions.github_id": "The GitHub account that signed in.",
      "sessions.created_at": "When the sign-in started.",
      "sessions.expires_at": "When the sign-in ends.",
      gate_closes:
        "Items you opened that PyCal Gate is closing, or couldn't close, because you hadn't agreed. Each is deleted within {days} days.",
      "gate_closes.repo": "The repository.",
      "gate_closes.kind": "The kind of item. See codes.kind.",
      "gate_closes.number": "The item's number on GitHub.",
      "gate_closes.login":
        "Your GitHub username, which PyCal Gate uses to greet you in its comment.",
      "gate_closes.status": "Where the close is. See codes.status.",
      "gate_closes.cancelled": "Why PyCal Gate stopped trying, if it did. See codes.cancelled.",
      "gate_closes.created_at": "When PyCal Gate decided to close it.",
      gate_reopens:
        "Items PyCal Gate closed that you asked it to reopen, by agreeing through the link in its comment.",
      "gate_reopens.repo": "The repository.",
      "gate_reopens.kind": "The kind of item. See codes.kind.",
      "gate_reopens.number": "The item's number on GitHub.",
      "gate_reopens.status": "Where the reopen is. See codes.reopen_status.",
      "gate_reopens.skipped": "Why PyCal Gate didn't reopen it, if it didn't. See codes.skipped.",
      "gate_reopens.created_at": "When you asked.",
      audit:
        "Every log entry about you, or made by you. The log can't be changed, and each entry is linked to the one before. The entry recording this download is written once the file is made, so it shows in your next one.",
      "audit.seq": "The entry's place in the whole log.",
      "audit.ts": "When it happened, in UTC.",
      "audit.actor": "Who did it. See codes.actor.",
      "audit.action": "What happened. See codes.action.",
      "audit.subject": "Whom it's about, by their random code.",
      "audit.data": "The details, such as which document and version.",
      "audit.says": "What the entry means, in a sentence.",
      "audit.prev_hash": "The fingerprint of the entry before this one in the whole log.",
      "audit.hash":
        "This entry's fingerprint. It covers the entry and the one before, so any change would show.",
      kept_admin_codes:
        "Codes you used on the admin pages before you deleted your data, which we still link to your GitHub account.",
      "kept_admin_codes.pid": "The code.",
      "kept_admin_codes.last_admin_at": "The last thing you did on the admin pages with it.",
      "kept_admin_codes.keep_until": "When we delete the link.",
      bans: "Suspensions and bans of your account under the Code of Conduct, proposed ones too.",
      "bans.id_mac":
        "The keyed fingerprint of your GitHub account's ID number the record is kept under.",
      "bans.basis": "Which document the rule is in. See codes.basis.",
      "bans.clause": "The rule, by its short name in our records.",
      "bans.level": "What was decided. See codes.level.",
      "bans.case_ref": "The moderators' reference for the case.",
      "bans.conduct_date": "When the conduct happened.",
      "bans.proposed_at": "When an admin proposed it.",
      "bans.confirmed_at": "When a second admin confirmed it, if they have.",
      "bans.ends": "When a suspension ends. Empty for a permanent ban.",
      "bans.appeal_until": "The last day to appeal.",
      "bans.appeal_received_at": "When your appeal was received, if it was.",
      "bans.appeal_outcome": "How your appeal was decided. See codes.appeal_outcome.",
      "bans.state": "Where it stands now. See codes.ban_state.",
    },
    codes: {
      state: {
        active: "You've agreed and can contribute.",
        resign_required:
          "The rules changed. You can contribute until the deadline, and need to agree to the new versions.",
        grace: "The deadline passed. You can still contribute for a short time.",
        lapsed: "You didn't agree to the new versions in time.",
        removed: "Your agreement ended. removed_reason says why.",
        left: "You withdrew your agreement.",
      },
      removed_reason: {
        lapsed: "You didn't agree to the new versions in time.",
        conduct: "A suspension or ban under the Code of Conduct.",
        revoked: "An admin ended it.",
      },
      retiredNote: "No longer part of the rules.",
      method: {
        "clickwrap-v1":
          "You ticked a box next to the document's text on join.pycal.org, then sent the form.",
      },
      actor: {
        "pid:": "A person, by their random code after pid:. Your own code means you.",
        "system:timers": "join.pycal.org itself, when a date passed.",
        github: "GitHub, telling us something changed.",
      },
      action: {
        "agreement.signed": "You agreed to a version of a document.",
        "member.joined": "You finished agreeing to the rules.",
        "member.renewed": "You agreed to new versions of the rules in time.",
        "member.left": "You withdrew your agreement.",
        "member.resign_required": "The rules changed, and you had to agree to the new versions.",
        "member.grace": "The date to agree to the new versions passed.",
        "member.removed": "Your agreement ended.",
        "subject.exported": "Someone's data was downloaded.",
        "subject.erased": "Someone's data was deleted.",
        "doc.published": "An admin published a version of a document.",
        "gate.mode_changed": "An admin changed what a repository does with new items.",
        "gate.op_retried": "An admin asked PyCal Gate to try again to close an item.",
        "gate.reopen_queued": "You asked PyCal Gate to reopen an item it closed.",
        "gate.reopen_changed":
          "An admin turned reopening after agreeing on or off for a repository.",
        "gate.repo_changed": "PyCal Gate found that a repository changed on GitHub.",
        "gate.installation_changed": "PyCal Gate found that where it's installed changed.",
        "gate.package_missing": "PyCal Gate found a repository pycal.org doesn't list yet.",
        "matrix.test": "An admin sent a test notice to the maintainers' alert room.",
        "security.baseline_accepted": "An admin accepted who can write to a repository.",
        "security.room_drift_fixed": "An admin marked the alert room's settings as fixed.",
        "admin.code_claimed": "An admin said that an old code of theirs was theirs.",
        "ban.proposed": "An admin proposed a suspension or ban under the Code of Conduct.",
        "ban.confirmed": "A second admin confirmed a suspension or ban.",
        "ban.appeal_received": "An admin recorded that an appeal was received.",
        "ban.appeal_decided": "An admin recorded how an appeal was decided.",
        "ban.rekeyed": "An admin moved a suspension or ban to a new key.",
      },
      status: {
        queued: "PyCal Gate will try to close it soon.",
        failed: "PyCal Gate couldn't close it, or stopped trying.",
      },
      reopen_status: {
        queued: "PyCal Gate will try to reopen it within the hour.",
        confirmed: "PyCal Gate reopened it.",
        failed: "PyCal Gate didn't reopen it. skipped says why, when it knows.",
      },
      skipped: {
        "reopen-off": "The repository stopped reopening items.",
        "not-gate-closed": "PyCal Gate hadn't closed it, or a maintainer had reopened it.",
        "not-agreed": "You no longer agreed to the rules.",
        "not-author": "You didn't open it.",
        "not-closed": "It was already open.",
        "cannot-reopen": "GitHub wouldn't reopen it, usually because its branch no longer exists.",
        gone: "It isn't on GitHub any more.",
      },
      kind: { issue: "An issue.", pr: "A pull request.", discussion: "A discussion." },
      by: { self: "You did it yourself.", admin: "An admin did it, for a request by email." },
      form: { page: "A page to read. No form means this file." },
      basis: { coc: "The Code of Conduct.", ai_policy: "The AI policy." },
      level: { "3": "A suspension, for a set time.", "4": "A permanent ban." },
      appeal_outcome: {
        upheld: "The decision stays.",
        reduced: "It was reduced.",
        lifted: "It was lifted.",
      },
      ban_state: {
        proposed: "Proposed, waiting for a second admin. It changes nothing until then.",
        active: "In force.",
        ended: "Over, kept until the time to appeal has passed.",
      },
    },
  },
  // The rules a suspension or ban can be under, as admins and the person see them (plan 3.31, 2.3).
  banClauses: {
    "coc.restricted.1-harassment": "harassment, in the Code of Conduct",
    "coc.restricted.2-character-attacks": "character attacks, in the Code of Conduct",
    "coc.restricted.3-stereotyping": "stereotyping or discrimination, in the Code of Conduct",
    "coc.restricted.4-sexualization": "sexualization, in the Code of Conduct",
    "coc.restricted.5-confidentiality": "violating confidentiality, in the Code of Conduct",
    "coc.restricted.6-endangerment": "endangerment, in the Code of Conduct",
    "coc.restricted.7-well-being": "threatening the community's well-being, in the Code of Conduct",
    "coc.other.1-misleading-identity": "misleading identity, in the Code of Conduct",
    "coc.other.2-attribution": "failing to credit sources, in the Code of Conduct",
    "coc.other.3-promotion": "promotional materials, in the Code of Conduct",
    "coc.other.4-communication": "irresponsible communication, in the Code of Conduct",
    "coc.other.5-ai-policy": "breaking the AI policy, in the Code of Conduct",
    "ai-policy.read-only": "read-only use, in the AI policy",
    "ai-policy.not-allowed": "what you may not use GenAI for, in the AI policy",
    "ai-policy.no-agent-accounts": "accounts run by an AI agent, in the AI policy",
    "ai-policy.disclosure": "disclosure, in the AI policy",
    "ai-policy.responsibility": "your responsibility, in the AI policy",
  } satisfies Record<BanClause, string>,
  banLevels: { 3: "suspension", 4: "permanent ban" },
  // Admin-only: suspensions and bans under the Code of Conduct (plan 3.31, 2.2).
  bans: {
    title: "Suspensions and bans",
    intro:
      "Record a suspension or ban the Community Moderators decided under the Code of Conduct. One admin proposes it, and it takes effect only once a second admin confirms it. Nobody acts on their own case. What happened stays with the moderators: only the case reference goes here.",
    pepperUnset:
      "BAN_PEPPER isn't set, or is too short, so bans can't be recorded and none is applied.",
    pending: "Waiting for a second admin: {count}.",
    oldKey: "Kept under an old key, to move to the new one: {count}.",
    none: "No suspensions or bans are recorded.",
    row: "{case}: a {level} under the rule on {rule}, for conduct on {date}.",
    proposedBy:
      "Proposed by {who} on {date}. It lapses on {lapses} unless a second admin confirms it.",
    activeUntil: "Confirmed by {who} on {date}. In force until {end}.",
    activePermanent: "Confirmed by {who} on {date}. Permanent, until an appeal changes it.",
    appealAnyTime: "A permanent ban can be appealed at any time, once per calendar quarter.",
    ended: "Over. It's kept until the appeal window closes on {date}.",
    appealOpen: "Appeals are open until {date}.",
    appealReceived: "An appeal was received on {date} and waits for a decision.",
    appealDecided: "The appeal was decided: {outcome}.",
    you: "you",
    another: "another admin",
    accountLabel: "The account: a GitHub login, or its ID number",
    propose: "Propose a suspension or ban",
    confirm: "Confirm",
    check: "Check the account",
    isThisIt: "Is this the account? {login}, ID number {id}.",
    idOnly: "The account with ID number {id}.",
    clauseLabel: "The rule",
    levelLabel: "What was decided",
    daysLabel: "For a suspension, how many days",
    conductLabel: "When the conduct happened",
    caseLabel: "Case reference, like CASE-YYYY-NNN",
    attest: "I didn't report this, and it isn't about me.",
    fallback: "Not enough admins are left who weren't part of the decision.",
    appealReceive: "Record that an appeal was received",
    decideLabel: "The appeal's outcome",
    decide: "Record the decision",
    outcomes: {
      upheld: "the decision stays",
      reduced: "reduced",
      lifted: "lifted",
    },
    rekey: "Move to the new key",
    unverified:
      "I can't check this against the old key, and I've confirmed the account from the case file.",
    done: "Recorded.",
    refused: {
      noAccount: "GitHub has no such account. Check the login, or use its ID number.",
      notUser: "Only a person's account can be suspended or banned.",
      own: "Nobody acts on their own case.",
      clause: "Choose one of the rules.",
      conductDate:
        "The conduct date has to be a real day, not in the future, and on or after the day the rule started.",
      days: "A suspension needs a number of days, at most {max}.",
      caseRef: "The case reference has to look like CASE-YYYY-NNN.",
      attest: "Tick the box to confirm you didn't report this and it isn't about you.",
      taken: "This account already has a suspension, a ban or a proposal.",
      gone: "That proposal or ban isn't there any more.",
      wrongAccount: "That isn't the account this proposal is about.",
      proposer: "The admin who proposed it can't confirm it.",
      lapsed: "This proposal lapsed: nobody confirmed it in time.",
      involved:
        "An admin who proposed or confirmed it can't decide on it, unless not enough others are left.",
      longer: "A reduction can't make it last longer.",
      oldKey: "That account doesn't match under the old key.",
      pepper: "BAN_PEPPER isn't set, or is too short.",
    },
  },
  // Admin-only: data requests that come by email (plan 3.28, 2.4.7).
  people: {
    title: "People",
    intro:
      "For data requests that come by email, from people who can't sign in to download or delete their data themselves. Look someone up by their GitHub account's ID number, or by their pid to delete again after a restore.",
    lookup: "GitHub account ID number or pid",
    find: "Find",
    invalid: "Enter a GitHub account ID number or a pid.",
    none: "join.pycal.org keeps nothing about this person.",
    found: "join.pycal.org keeps data about this person. Their agreement is stored as: {state}.",
    noState: "none",
    exportData: "Download their data",
    confirmLabel: "I've checked this request and understand that this can't be undone.",
    erase: "Delete their data",
    erased: "Their data is deleted.",
    page: "Download their data as a page",
    kept: "join.pycal.org keeps only the link to codes this person used as an admin, until {date}.",
    erasedKept:
      "Their data is deleted. They had used the admin pages, so the link between their GitHub account's ID number and their old code is kept until {date}. Tell them so in your reply, and that they can object.",
    claimLabel: "A code you used before you deleted your data",
    claim: "This code was mine",
    claimed: "join.pycal.org links that code to your GitHub account again, until {date}.",
    claimRefused:
      "That code can't be claimed. It still belongs to someone, is already linked, has no admin entries, or was deleted too recently.",
  },
} as const;
