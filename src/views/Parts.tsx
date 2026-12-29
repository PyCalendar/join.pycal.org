// The pieces pages are built from (plan 3.33, components). Their looks are in join.css.
import type { Child } from "hono/jsx";
import { copy } from "../copy";

/** A button that sends its form. The page's one main thing to do is `primary`. */
export function Submit({ children, primary = false }: { children?: Child; primary?: boolean }) {
  return (
    <button type="submit" class={`btn ${primary ? "btn-primary" : "btn-secondary"}`}>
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

/** A box around one thing, with its state in words as a tag. */
export function Card({
  tag,
  danger = false,
  children,
}: {
  tag?: Child;
  danger?: boolean;
  children?: Child;
}) {
  return (
    <div class={danger ? "card card--danger" : "card"}>
      {tag !== undefined && (
        <p>
          <strong class="tag">{tag}</strong>
        </p>
      )}
      {children}
    </div>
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

/** A form field: its label, an optional hint, then the control itself. */
export function Field({ id, label, children }: { id: string; label: string; children?: Child }) {
  return (
    <div class="field">
      <label for={id}>{label}</label>
      {children}
    </div>
  );
}

/** A table under its caption, with a `name` no other table on the page has. It scrolls sideways when the screen is
 *  too narrow for it, which the keyboard can do because it takes focus. */
export function Table({
  name,
  caption,
  children,
}: {
  name: string;
  caption: Child;
  children?: Child;
}) {
  return (
    <section class="table-wrap" aria-label={name} tabindex={0}>
      <table class="data-table">
        <caption>{caption}</caption>
        {children}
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
  error?: string | undefined;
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

/** One part of a long page, which its contents list links to. */
export interface Section {
  id: string;
  title: Child;
  body: Child;
}

/** A list of links to the parts of a page. */
export function Contents({ title, sections }: { title: string; sections: Section[] }) {
  return (
    <nav class="contents" aria-label={title}>
      <h2>{title}</h2>
      <ol>
        {sections.map((s) => (
          <li>
            <a href={`#${s.id}`}>{s.title}</a>
          </li>
        ))}
      </ol>
    </nav>
  );
}

/** The parts of a long page, each under its heading. */
export function Sections({ sections }: { sections: Section[] }) {
  return (
    <>
      {sections.map((s) => (
        <section>
          <h2 id={s.id}>{s.title}</h2>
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
