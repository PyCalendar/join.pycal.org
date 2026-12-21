import type { Clause, Kind, SignedDocId } from "./config";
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
    left: "You withdrew your agreement on {date}. Agree to the rules again to contribute.",
    guides: "Contributing guides for each project",
    dataTitle: "Your data",
    seeData: "See your data",
    exportData: "Download my data",
    exportWait: "You downloaded your data a moment ago. Please try again in an hour.",
    erase: "Delete my data",
    withdraw: "Withdraw my agreement",
    signOut: "Sign out",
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
    adminRule:
      "If you've used join.pycal.org's admin pages, we keep the link between your GitHub account's ID number and that code for {years} years after the last thing you did there, so we can show which admin did what.",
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
      removed_reason: { lapsed: "You didn't agree to the new versions in time." },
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
        "gate.repo_changed": "PyCal Gate found that a repository changed on GitHub.",
        "gate.installation_changed": "PyCal Gate found that where it's installed changed.",
        "gate.package_missing": "PyCal Gate found a repository pycal.org doesn't list yet.",
        "matrix.test": "An admin sent a test notice to the maintainers' alert room.",
        "security.baseline_accepted": "An admin accepted who can write to a repository.",
        "security.room_drift_fixed": "An admin marked the alert room's settings as fixed.",
        "admin.code_claimed": "An admin said that an old code of theirs was theirs.",
      },
      status: {
        queued: "PyCal Gate will try to close it soon.",
        failed: "PyCal Gate couldn't close it, or stopped trying.",
      },
      kind: { issue: "An issue.", pr: "A pull request.", discussion: "A discussion." },
      by: { self: "You did it yourself.", admin: "An admin did it, for a request by email." },
      form: { page: "A page to read. No form means this file." },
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
