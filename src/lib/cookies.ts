import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

// Every cookie is `__Host-`: HTTPS only, this host only, path `/`.

/** Sets a cookie that scripts can't read and that lives `maxAge` seconds. */
export function setHostCookie(c: Context, name: string, value: string, maxAge: number): void {
  setCookie(c, name, value, { prefix: "host", httpOnly: true, sameSite: "Lax", maxAge });
}

export function getHostCookie(c: Context, name: string): string | undefined {
  return getCookie(c, name, "host");
}

export function deleteHostCookie(c: Context, name: string): void {
  deleteCookie(c, name, { prefix: "host" });
}
