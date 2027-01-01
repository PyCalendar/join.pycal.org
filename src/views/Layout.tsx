import type { Child } from "hono/jsx";
import { agreementPath, CONTACT_EMAIL, type DocId, PATHS } from "../config";
import { copy, fillParts } from "../copy";
import type { AlertsTrouble } from "../lib/matrix";
import type { SecurityTrouble } from "../lib/security";
import { utcDate, utcDateTime } from "../lib/time";
import { Band, ButtonLink, Notice } from "./Parts";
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
  /** A few words above the heading; the ecosystem's name unless said otherwise. */
  eyebrow?: Child;
  /** What the page is about or says, below the heading. */
  lead?: Child;
  /** The buttons for what to do here, below the lead. */
  actions?: Child;
  /** What went wrong, at the top of the page. */
  problem?: ProblemProps | ProblemProps[] | undefined;
  /** Whether `body` is a page's own bands, rather than text to put in one. */
  bands?: boolean;
}

/**
 * A page the way pycal.org lays them out: a band with the heading, what the page says and
 * its buttons, then `body` across the site's width. Without a body the band fills the
 * screen, for pages that say one thing.
 */
export function page(title: string, body: Child | null, options: PageOptions = {}) {
  const { viewer, at, heading = title, eyebrow = copy.ecosystem, lead, actions } = options;
  const { problem, bands = false } = options;
  return shell(title, {
    ...(viewer && { viewer }),
    ...(at && { at }),
    error: problem !== undefined,
    header: (
      <header class={body === null ? "header--fill" : "header--slim"}>
        <div class="container">
          <p class="eyebrow">{eyebrow}</p>
          <h1>{heading}</h1>
          {lead && <p class="hero-sub">{lead}</p>}
          {actions && <div class="hero-actions">{actions}</div>}
        </div>
      </header>
    ),
    body: body !== null && (
      <>
        {problem && (
          <div class="container">
            <Problem problems={[problem].flat()} />
          </div>
        )}
        {bands ? (
          body
        ) : (
          <Band>
            <div class="prose">{body}</div>
          </Band>
        )}
      </>
    ),
  });
}

/** What every path without a page answers, admin pages included (plan 3.26, 2). */
export function notFoundPage() {
  const t = copy.errors;
  return page(t.notFoundTitle, null, {
    eyebrow: t.notFoundEyebrow,
    lead: t.notFoundText,
    actions: (
      <>
        <ButtonLink href="/" primary>
          {t.home}
        </ButtonLink>
        <ButtonLink href={PATHS.rules}>{copy.home.rules}</ButtonLink>
      </>
    ),
  });
}

/** What a page that broke answers. */
export function serverErrorPage() {
  const t = copy.errors;
  return page(t.serverTitle, null, {
    lead: fillParts(t.serverText, { email: emailLink }),
    actions: (
      <ButtonLink href="/" primary>
        {t.home}
      </ButtonLink>
    ),
  });
}

/** A link to `doc`, or to its `version`, named for it unless `text` says otherwise. */
export function docLink(doc: DocId, version?: number, text: Child = copy.docNames[doc]) {
  return <a href={agreementPath(doc, version)}>{text}</a>;
}

/** An admin section's page saying what it couldn't do, with a link back to its first page, `home`. */
export function problemPage(title: string, home: string, message: Child, options: PageOptions) {
  return page(
    title,
    <p>
      <a href={home}>{title}</a>
    </p>,
    { ...options, problem: { message } },
  );
}

/** A page that says only `message`, under `title`, then what to do next, if anything. */
export function messagePage(title: string, message: Child, options?: PageOptions, actions?: Child) {
  return page(title, null, { ...options, lead: message, actions });
}

/** The link to agree, for pages that tell someone they haven't. */
export const agreeLink = <a href={PATHS.join}>{copy.status.agreeLink}</a>;

/** "Version 2, published 9 December 2026" for a published document version. */
export function versionLine(v: { version: number; published_at: string }): Child[] {
  return fillParts(copy.version, { version: v.version, date: utcDate(v.published_at) });
}

/** How an admin section's pages look: for an owner, `at` that section. */
export function adminPage(at: NonNullable<PageOptions["at"]>): PageOptions {
  return { viewer: { owner: true }, at, eyebrow: copy.menu.admin };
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
        flags: drift.flags.map((f) => t.roomFlags[f]).join(", "),
        fix: <a href={PATHS.security}>{t.roomFixLink}</a>,
      }),
    );
  }
  return lines.map((line) => <Notice role="status">{line}</Notice>);
}

export interface ProblemProps {
  message: Child;
  /** The id of the field the message links to. */
  field?: string;
}

/** The alert at the top of a page that couldn't do what was asked. It takes focus. */
function Problem({ problems }: { problems: ProblemProps[] }) {
  const lines = problems.map(({ message, field }) =>
    field ? <a href={`#${field}`}>{message}</a> : message,
  );
  return (
    <div class="problem" role="alert" tabindex={-1} autofocus>
      <h2>{copy.problem}</h2>
      {lines.length === 1 ? (
        <p>{lines}</p>
      ) : (
        <ul>
          {lines.map((line) => (
            <li>{line}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
