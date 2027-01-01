// The pieces pages are built from. Their looks are in join.css.
import type { Child } from "hono/jsx";
import { copy } from "../copy";

/**
 * A button that sends its form. The page's one main thing to do is `primary`, or `danger`
 * when it takes something away.
 */
export function Submit({
  children,
  primary = false,
  danger = false,
}: {
  children?: Child;
  primary?: boolean;
  danger?: boolean;
}) {
  const look = danger ? "btn-danger" : primary ? "btn-primary" : "btn-secondary";
  return (
    <button type="submit" class={`btn ${look}`}>
      {children}
    </button>
  );
}

/** A link that looks like a button, for going somewhere to do something. */
export function ButtonLink({
  href,
  children,
  primary = false,
}: {
  href: string;
  children?: Child;
  primary?: boolean;
}) {
  return (
    <a class={`btn ${primary ? "btn-primary" : "btn-secondary"}`} href={href}>
      {children}
    </a>
  );
}

/** Buttons side by side, wrapping on a small screen. */
export function Actions({ children }: { children?: Child }) {
  return <div class="actions">{children}</div>;
}

/** A band across the page, as pycal.org's sections are; `alt` shades it. */
export function Band({ alt = false, children }: { alt?: boolean; children?: Child }) {
  return (
    <section class={alt ? "section section-alt" : "section"}>
      <div class="container">{children}</div>
    </section>
  );
}

/** A heading people can link to. The mark before it is for the mouse: the keyboard and screen readers skip it. */
export function Heading({ id, children }: { id: string; children?: Child }) {
  return (
    <h2 id={id} class="section-title">
      {/* biome-ignore lint/a11y/noAriaHiddenOnFocusable: tabindex -1 keeps it out of the tab order */}
      {/* biome-ignore lint/a11y/useAnchorContent: the heading itself is what's read out */}
      <a href={`#${id}`} class="heading-anchor" aria-hidden="true" tabindex={-1}>
        #
      </a>
      {children}
    </h2>
  );
}

/** A word or two about the thing beside it. `tone` picks one of pycal.org's badges. */
export function Badge({ tone, children }: { tone?: "stable" | "planned"; children?: Child }) {
  return <span class={tone ? `badge badge--${tone}` : "badge"}>{children}</span>;
}

/** Things side by side in one frame, as pycal.org shows its packages. */
export function Grid({ two = false, children }: { two?: boolean; children?: Child }) {
  return <div class={two ? "package-grid package-grid--two" : "package-grid"}>{children}</div>;
}

/** One thing in a grid, all of it a link: its name, and a badge or a sentence when it has one. */
export function Tile({
  href,
  name,
  doc = false,
  badge,
  children,
}: {
  href: string;
  name: Child;
  /** Whether it's a document, whose name isn't code as a package's is. */
  doc?: boolean;
  badge?: Child;
  children?: Child;
}) {
  return (
    <a class="package" href={href}>
      <span class="package-top">
        <span class={doc ? "doc-name" : "pkg-name"}>{name}</span>
        {badge}
      </span>
      {children && <span class="tile-text">{children}</span>}
    </a>
  );
}

/** Things one below the other in one frame, as pycal.org shows its team. */
export function Rows({ children }: { children?: Child }) {
  return <div class="team-list">{children}</div>;
}

/** One thing in a list of rows: its name, a badge, and what's known or can be done. */
export function Row({ name, badge, children }: { name: Child; badge?: Child; children?: Child }) {
  return (
    <section class="row">
      <div class="package-top">
        <h2>{name}</h2>
        {badge}
      </div>
      {children}
    </section>
  );
}

/** One thing in a list of rows, folded to its name and a short note until it's opened. */
export function Fold({
  id,
  title,
  note,
  open = false,
  children,
}: {
  id?: string;
  title: Child;
  note?: Child;
  open?: boolean;
  children?: Child;
}) {
  return (
    <details class="row" id={id} open={open}>
      <summary>
        {title}
        {note && <span class="tile-text">{note}</span>}
      </summary>
      {children}
    </details>
  );
}

/** Values a form sends without showing them. */
export function Hidden({ fields }: { fields: Record<string, string | number> }) {
  return (
    <>
      {Object.entries(fields).map(([name, value]) => (
        <input type="hidden" name={name} value={String(value)} />
      ))}
    </>
  );
}

/** Words or labels, each with what it means or holds. */
export function Terms({ items }: { items: [term: Child, meaning: Child][] }) {
  return (
    <dl class="terms">
      {items.map(([term, meaning]) => (
        <>
          <dt>{term}</dt>
          <dd>{meaning}</dd>
        </>
      ))}
    </dl>
  );
}

/** Something to notice before the rest of the page. */
export function Notice({ children, role }: { children?: Child; role?: "status" | "note" }) {
  return (
    <div class="notice" role={role}>
      <p>{children}</p>
    </div>
  );
}

/** The id of a field's hint, for the control's `aria-describedby`. */
export const hintId = (field: string) => `${field}-hint`;

/** A form field: its label, an optional hint, then the control itself. */
export function Field({
  id,
  label,
  hint,
  children,
}: {
  id: string;
  label: string;
  hint?: Child;
  children?: Child;
}) {
  return (
    <div class="field">
      <label for={id}>{label}</label>
      {hint && (
        <p class="tile-text" id={hintId(id)}>
          {hint}
        </p>
      )}
      {children}
    </div>
  );
}

/**
 * A table, with a `name` no other table on the page has. It scrolls sideways when the
 * screen is too narrow for it, which the keyboard can do because it takes focus.
 */
export function Table({
  name,
  head,
  caption,
  children,
}: {
  name: string;
  head: Child[];
  caption?: Child;
  children?: Child;
}) {
  return (
    <section class="table-wrap" aria-label={name} tabindex={0}>
      <table class="data-table">
        {caption && <caption>{caption}</caption>}
        <thead>
          <tr>
            {head.map((cell) => (
              <th scope="col">{cell}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </section>
  );
}

/** The id of a field's own error, which the field points to. */
const errorId = (field: string) => `${field}-error`;

/** A tick box with its label beside it, and its error above when it was missed. */
export function Tick({
  id,
  name = id,
  label,
  required = false,
  checked = false,
  error,
}: {
  id: string;
  name?: string;
  label: Child;
  required?: boolean;
  checked?: boolean;
  error?: Child;
}) {
  return (
    <div class="tick">
      {error !== undefined && (
        <p class="field-error" id={errorId(id)}>
          <span class="visually-hidden">{copy.titles.errorWord} </span>
          {error}
        </p>
      )}
      <div class="tick-row">
        <input
          type="checkbox"
          id={id}
          name={name}
          value="yes"
          required={required}
          checked={checked}
          aria-describedby={error === undefined ? undefined : errorId(id)}
          aria-invalid={error === undefined ? undefined : "true"}
        />
        <label for={id}>{label}</label>
      </div>
    </div>
  );
}

/** One part of a long page, which other pages can link to. */
export interface Section {
  id: string;
  title: Child;
  body: Child;
}

/** The parts of a long page, each under its heading. */
export function Sections({ sections }: { sections: Section[] }) {
  return (
    <>
      {sections.map((s) => (
        <section>
          <Heading id={s.id}>{s.title}</Heading>
          {s.body}
        </section>
      ))}
    </>
  );
}

/** A document's stored text, already sanitized. */
export function DocText({ html }: { html: string }) {
  return <div class="doc-text" dangerouslySetInnerHTML={{ __html: html }} />;
}
