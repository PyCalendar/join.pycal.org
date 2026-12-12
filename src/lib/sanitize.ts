// Turns a source document into the HTML people sign: an allowlist of tags and
// attributes, so the stored snapshot can be served as is. The CSP's
// `script-src 'none'` stays as a second line of defense.

const KEPT = new Set([
  "h2",
  "h3",
  "h4",
  "p",
  "ul",
  "ol",
  "li",
  "a",
  "strong",
  "em",
  "code",
  "blockquote",
  "br",
]);
const HEADINGS = new Set(["h2", "h3", "h4"]);
/**
 * A span with this class marks where pycal.org's Code of Conduct differs from the
 * Contributor Covenant, which its text says are underlined, so the snapshot keeps it.
 * Any other span is unwrapped.
 */
export const ADAPTATION = "adaptation";
// Removed together with everything inside them; any other element is unwrapped.
const DROPPED =
  "script, style, template, iframe, object, embed, svg, math, form, input, button, select, textarea, noscript, img";
// A heading's link to its own anchor is decoration.
const SELF_LINKS = "h2 > a[href^='#'], h3 > a[href^='#'], h4 > a[href^='#']";
const SCHEMES = new Set(["https:", "mailto:"]);
// HTMLRewriter can't remove a doctype.
const DOCTYPE = /^\s*<!DOCTYPE[^>]*>/i;

/**
 * A safe `href`: a same-page fragment, or an https or mailto URL. A relative link is
 * resolved against `base`, the page the text came from. Anything else gives null.
 */
function safeHref(href: string, base: URL | undefined): string | null {
  if (href.startsWith("#")) return href;
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    return null;
  }
  return SCHEMES.has(url.protocol) ? url.href : null;
}

function rewrite(rewriter: HTMLRewriter, html: string): Promise<string> {
  return rewriter.transform(new Response(html)).text();
}

export interface SanitizeOptions {
  /** The page the HTML is: only its `<main>` is kept, and relative links resolve against it. */
  page?: URL;
}

/** Pure apart from HTMLRewriter: the same input always gives the same output. */
export async function sanitize(html: string, { page }: SanitizeOptions = {}): Promise<string> {
  const rewriter = new HTMLRewriter();
  if (page) {
    rewriter.on("head, body > :not(main)", { element: (e) => void e.remove() });
  }
  rewriter
    .on(DROPPED, { element: (e) => void e.remove() })
    .on(SELF_LINKS, { element: (e) => void e.remove() })
    .on("*", {
      element(e) {
        if (e.removed) return;
        const tag = e.tagName;
        if (tag === "span") {
          const classes = (e.getAttribute("class") ?? "").split(/\s+/);
          if (!classes.includes(ADAPTATION)) {
            e.removeAndKeepContent();
            return;
          }
          for (const [name = ""] of [...e.attributes]) e.removeAttribute(name);
          e.setAttribute("class", ADAPTATION);
          return;
        }
        if (!KEPT.has(tag)) {
          e.removeAndKeepContent();
          return;
        }
        // Typed as string[], though each entry is a [name, value] pair.
        for (const [name = "", value = ""] of [...e.attributes]) {
          const href = tag === "a" && name === "href" ? safeHref(value, page) : null;
          if (href !== null) e.setAttribute("href", href);
          else if (!(name === "id" && HEADINGS.has(tag))) e.removeAttribute(name);
        }
      },
    })
    .onDocument({ comments: (c) => void c.remove() });
  // No kept tag preserves whitespace, so collapsing it changes nothing people see,
  // and re-indenting a source doesn't make a new version.
  return (await rewrite(rewriter, html)).replace(DOCTYPE, "").replace(/\s+/g, " ").trim();
}

/** The number of words in the text of `html`. */
export async function wordCount(html: string): Promise<number> {
  let text = "";
  await rewrite(
    new HTMLRewriter().onDocument({
      text(t) {
        // A tag ends a text node, and separates words even without whitespace around it.
        text += t.lastInTextNode ? `${t.text} ` : t.text;
      },
    }),
    html,
  );
  return text.split(/\s+/).filter(Boolean).length;
}

/**
 * `html` with every heading id and every same-page link prefixed with `prefix`, so
 * several documents on one page can't clash (plan 3.26, 3.2). The stored text is untouched.
 */
export function prefixIds(html: string, prefix: string): Promise<string> {
  const rewriter = new HTMLRewriter()
    .on("[id]", { element: (e) => void e.setAttribute("id", `${prefix}${e.getAttribute("id")}`) })
    .on("a[href^='#']", {
      element: (e) => void e.setAttribute("href", `#${prefix}${e.getAttribute("href")?.slice(1)}`),
    });
  return rewrite(rewriter, html);
}
