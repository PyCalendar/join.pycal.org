import type { Child } from "hono/jsx";
import { agreementPath, CONTACT_EMAIL, type DocId, PATHS } from "../config";
import { copy, fillParts } from "../copy";
import type { AlertsTrouble } from "../lib/matrix";
import type { SecurityTrouble } from "../lib/security";
import { utcDateTime, utcDay } from "../lib/time";
import { Actions, ButtonLink, Notice } from "./Parts";
import { type ShellOptions, shell } from "./Shell";

/** `items` on one line, with a dot between each. */
export function withDots(items: Child[]): Child[] {
  return items.flatMap((item, i) => (i === 0 ? [item] : [" · ", item]));
}

/** The address to write to, as a link. */
export const emailLink = <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>;

export interface PageOptions extends Pick<ShellOptions, "viewer" | "at"> {
  /** The page's heading, when it isn't its title. */
  heading?: Child;
  /** A few words above the heading. */
  eyebrow?: string;
  /** A sentence below the heading. */
  lead?: Child;
  /** What went wrong, at the top of the page. */
  problem?: ProblemProps | undefined;
  /** Uses the width of the site, for pages with tables. */
  wide?: boolean;
}

/** A page: its title band, then `body`. */
export function page(title: string, body: Child, options: PageOptions = {}) {
  const { viewer, at, heading = title, eyebrow, lead, problem, wide = false } = options;
  return shell(title, {
    ...(viewer && { viewer }),
    ...(at && { at }),
    error: problem !== undefined,
    header: (
      <header class="header--slim">
        <div class="container">
          {eyebrow && <p class="eyebrow">{eyebrow}</p>}
          <h1>{heading}</h1>
          {lead && <p class="hero-sub">{lead}</p>}
        </div>
      </header>
    ),
    body: (
      <div class={`container page-body prose${wide ? " page-body--wide" : ""}`}>
        {problem && <Problem {...problem} />}
        {body}
      </div>
    ),
  });
}

/** A page that is one heading, one sentence and what to do next, filling the screen. */
export function heroPage(
  title: string,
  actions: Child,
  { viewer, at, heading = title, eyebrow, lead }: Omit<PageOptions, "problem" | "wide">,
  body?: Child,
) {
  return shell(title, {
    ...(viewer && { viewer }),
    ...(at && { at }),
    header: (
      <header class={body === undefined ? "header--fill" : "header--slim"}>
        <div class="container">
          {eyebrow && <p class="eyebrow">{eyebrow}</p>}
          <h1>{heading}</h1>
          {lead && <p class="hero-sub">{lead}</p>}
          <div class="hero-actions">{actions}</div>
        </div>
      </header>
    ),
    body: body !== undefined && <div class="container page-body prose">{body}</div>,
  });
}

/** What every path without a page answers, admin pages included (plan 3.26, 2). */
export function notFoundPage() {
  const t = copy.errors;
  return heroPage(
    t.notFoundTitle,
    <>
      <ButtonLink href="/" primary>
        {t.home}
      </ButtonLink>
      <ButtonLink href={PATHS.rules}>{copy.home.rules}</ButtonLink>
    </>,
    { lead: t.notFoundText },
  );
}

/** What a page that broke answers. */
export function serverErrorPage() {
  const t = copy.errors;
  return heroPage(
    t.serverTitle,
    <ButtonLink href="/" primary>
      {t.home}
    </ButtonLink>,
    { lead: fillParts(t.serverText, { email: emailLink }) },
  );
}

/** A link to `doc`, or to its `version`, named for it unless `text` says otherwise. */
export function docLink(doc: DocId, version?: number, text: Child = copy.docNames[doc]) {
  return <a href={agreementPath(doc, version)}>{text}</a>;
}

/** An admin section's page saying what it couldn't do, with a link back to its first page, `home`. */
export function problemPage(title: string, home: string, message: string, options: PageOptions) {
  return page(
    title,
    <p>
      <a href={home}>{title}</a>
    </p>,
    { ...options, problem: { message } },
  );
}

/** A page that says only `message`, under `title`, then what to do next, if anything. */
export function messagePage(title: string, message: Child, options?: PageOptions, action?: Child) {
  return page(
    title,
    <>
      <Notice>{message}</Notice>
      {action && <Actions>{action}</Actions>}
    </>,
    options,
  );
}

/** The link to agree, for pages that tell someone they haven't. */
export const agreeLink = <a href={PATHS.join}>{copy.status.agreeLink}</a>;

/** "Version 2, published 2026-12-09" for a published document version. */
export function versionLine(v: { version: number; published_at: string }): Child[] {
  return fillParts(copy.version, { version: v.version, date: utcDay(v.published_at) });
}

/** How an admin section's pages look: for an owner, `at` that section, and wide. */
export function adminPage(at: NonNullable<PageOptions["at"]>): PageOptions {
  return { viewer: { owner: true }, at, wide: true };
}

/**
 * At the top of an admin section's page: why alerts aren't reaching the room (plan 3.23
 * c), which security checks aren't set up, and how the alert room drifted (plan 3.25).
 */
export function AdminBanners({
  alerts,
  security,
}: {
  alerts: AlertsTrouble;
  security: SecurityTrouble;
}) {
  const t = copy.security;
  const lines: Child[] = [];
  if (alerts !== null) {
    lines.push(
      alerts.kind === "unset"
        ? copy.alerts.unset
        : fillParts(copy.alerts.broken, { date: utcDateTime(alerts.since) }),
    );
  }
  if (security.unset.length > 0) {
    lines.push(fillParts(t.unset, { names: security.unset.join(", ") }));
  }
  if (security.malformed.length > 0) {
    lines.push(fillParts(t.malformed, { names: security.malformed.join(", ") }));
  }
  const drift = security.drift;
  if (drift !== null) {
    lines.push(
      fillParts(t.roomDrift, {
        date: utcDateTime(drift.since),
        flags: drift.flags.map((f) => t.roomFlags[f]).join(", "),
      }),
    );
  }
  return lines.map((line) => <Notice role="status">{line}</Notice>);
}

export interface ProblemProps {
  message: string;
  /** The id of the field the message links to. */
  field?: string;
}

/** The alert at the top of a page that couldn't do what was asked. It takes focus. */
function Problem({ message, field }: ProblemProps) {
  return (
    <div class="problem" role="alert" tabindex={-1} autofocus>
      <h2>{copy.problem}</h2>
      <p>{field ? <a href={`#${field}`}>{message}</a> : message}</p>
    </div>
  );
}
