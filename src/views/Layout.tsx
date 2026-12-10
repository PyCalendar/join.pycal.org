import { html } from "hono/html";
import type { Child } from "hono/jsx";
import { agreementPath, CONTACT_EMAIL, type DocId, PATHS } from "../config";
import { copy, fillParts } from "../copy";
import type { AlertsTrouble } from "../lib/matrix";
import type { SecurityTrouble } from "../lib/security";
import { utcDateTime, utcDay } from "../lib/time";

/** `items` on one line, with a dot between each. */
export function withDots(items: Child[]): Child[] {
  return items.flatMap((item, i) => (i === 0 ? [item] : [" · ", item]));
}

/** The address to write to, as a link. */
export const emailLink = <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>;

const FOOTER_PAGES = Object.keys(copy.footer) as (keyof typeof copy.footer)[];

/** A whole page. Minimal until the design slice brings the pycal.org layout. */
export function page(title: string, body: Child) {
  return html`<!DOCTYPE html>${(
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{withDots([title, copy.site])}</title>
        <link rel="stylesheet" href={PATHS.stylesheet} />
      </head>
      <body>
        <main>{body}</main>
        <footer>
          {withDots([
            ...FOOTER_PAGES.map((p) => <a href={PATHS[p]}>{copy.footer[p]}</a>),
            emailLink,
          ])}
        </footer>
      </body>
    </html>
  )}`;
}

/** A link to `doc`, or to its `version`, named for it unless `text` says otherwise. */
export function docLink(doc: DocId, version?: number, text: Child = copy.docNames[doc]) {
  return <a href={agreementPath(doc, version)}>{text}</a>;
}

/** A page whose heading is its `title`. */
export function titledPage(title: string, body: Child) {
  return page(
    title,
    <>
      <h1>{title}</h1>
      {body}
    </>,
  );
}

/** An admin section's page saying what it couldn't do, with a link back to its first page, `home`. */
export function problemPage(title: string, home: string, message: string) {
  return page(
    title,
    <>
      <Problem message={message} />
      <p>
        <a href={home}>{title}</a>
      </p>
    </>,
  );
}

/** A page that says only `message`, under `title`. */
export function messagePage(title: string, message: Child) {
  return page(title, <p>{message}</p>);
}

/** The link to agree, for pages that tell someone they haven't. */
export const agreeLink = <a href={PATHS.join}>{copy.status.agreeLink}</a>;

/** "Version 2, published 2026-12-09" for a published document version. */
export function versionLine(v: { version: number; published_at: string }): Child[] {
  return fillParts(copy.version, { version: v.version, date: utcDay(v.published_at) });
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
  return lines.map((line) => <p role="status">{line}</p>);
}

export interface ProblemProps {
  message: string;
  /** The id of the field the message links to. */
  field?: string;
}

/** The alert at the top of a page that couldn't do what was asked. It takes focus. */
export function Problem({ message, field }: ProblemProps) {
  return (
    <div role="alert" tabindex={-1} autofocus>
      <h2>{copy.problem}</h2>
      <p>{field ? <a href={`#${field}`}>{message}</a> : message}</p>
    </div>
  );
}
