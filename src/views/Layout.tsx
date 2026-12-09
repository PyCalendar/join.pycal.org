import { html } from "hono/html";
import type { Child } from "hono/jsx";
import { CONTACT_EMAIL, PATHS } from "../config";
import { copy } from "../copy";
import { utcDay } from "../lib/time";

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

/** A `{name}` placeholder in a copy string. */
export const PLACEHOLDER = /\{([a-z-]+)\}/g;

/**
 * Renders a copy string with its `{name}` placeholders filled, so values and links
 * can sit inside a sentence that lives in copy.ts.
 */
export function fill(template: string, slots: Record<string, Child>): Child[] {
  return template
    .split(PLACEHOLDER)
    .map((part, i) => (i % 2 === 1 ? (slots[part] ?? `{${part}}`) : part));
}

/** The link to agree, for pages that tell someone they haven't. */
export const agreeLink = <a href={PATHS.join}>{copy.status.agreeLink}</a>;

/** "Version 2, published 2026-12-09" for a published document version. */
export function versionLine(v: { version: number; published_at: string }): Child[] {
  return fill(copy.version, { version: v.version, date: utcDay(v.published_at) });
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
