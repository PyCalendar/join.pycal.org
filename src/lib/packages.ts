import { CATEGORIES_SOURCE_PATH, PACKAGES_URL, repoUrl } from "../config";
import { copy, fillText } from "../copy";
import { readCapped } from "./body";
import { USER_AGENT } from "./github";

/**
 * How long and how much pycal.org gets: it's read inside a webhook, which GitHub gives
 * 10 seconds (F150), and its package data is a few KB.
 */
const FETCH_TIMEOUT_MS = 3000;
export const MAX_PACKAGES_BYTES = 256 * 1024;

/** A repo as pycal.org's package data names it: `owner/name`. */
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

/** A package entry as pycal.org publishes it; only the fields read here. */
interface PackageEntry {
  repo?: unknown;
  contributing?: unknown;
}

/** `value` as a normalised https URL, otherwise null. The CHECK on `guide_url` wants `https://`. */
function httpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Every repo pycal.org's package data lists, by `owner/name` in lower case (GitHub names
 * are case-insensitive), with its https guide or null (plan 3.26, 4.2; 3.27, 2.1). Null
 * when the data can't be read, or names no valid repo at all, so a failure or a broken
 * deploy leaves what's stored as it is and never stops a repo from being registered.
 */
export async function packageListing(): Promise<Map<string, string | null> | null> {
  let entries: unknown;
  try {
    const res = await fetch(PACKAGES_URL, {
      headers: { "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = await readCapped(res, MAX_PACKAGES_BYTES);
    if (body === null) return null;
    entries = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
  if (!Array.isArray(entries)) return null;
  const listing = new Map<string, string | null>();
  for (const entry of entries as PackageEntry[]) {
    if (typeof entry?.repo === "string" && REPO_NAME.test(entry.repo)) {
      listing.set(entry.repo.toLowerCase(), httpsUrl(entry.contributing));
    }
  }
  return listing.size === 0 ? null : listing;
}

/**
 * The badge a new entry starts with. It must match a `badge--<badge>` rule in pycal.org's
 * stylesheet (plan 3.27, 2.6; F181).
 */
export const PLANNED_BADGE = { badge: "planned", badge_label: "Planned" } as const;

/** An entry's fields, in the order pycal.org's existing entries use (F180). */
export const PACKAGE_FIELDS = [
  "name",
  "url",
  "repo",
  "contributing",
  "badge",
  "badge_label",
  "description",
  "categories",
] as const;

/**
 * An entry for `fullName` to paste into pycal.org's package data (plan 3.27, 2.6). Every
 * string is JSON-quoted, which YAML reads as a double-quoted string, so any repo name
 * stays a string. The guide is left empty: a repo pycal.org doesn't list has none known.
 */
export function packageStub(fullName: string): string {
  const q = JSON.stringify;
  const value: Record<(typeof PACKAGE_FIELDS)[number], string> = {
    name: ` ${q(fullName.slice(fullName.indexOf("/") + 1))}`,
    url: ` ${q(repoUrl(fullName))}`,
    repo: ` ${q(fullName)}`,
    contributing: "",
    badge: ` ${q(PLANNED_BADGE.badge)}`,
    badge_label: ` ${q(PLANNED_BADGE.badge_label)}`,
    description: ` ${q(copy.gate.stub.description)}`,
    categories: `\n    - ${q(fillText(copy.gate.stub.category, { file: CATEGORIES_SOURCE_PATH }))}`,
  };
  return PACKAGE_FIELDS.map((f, i) => `${i === 0 ? "- " : "  "}${f}:${value[f]}`).join("\n");
}
