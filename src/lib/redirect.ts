import type { Context } from "hono";

/** Sends someone to `path` after a form, so reloading the page they land on doesn't send it again. */
export function seeOther(c: Context, path: string) {
  return c.redirect(path, 303);
}
