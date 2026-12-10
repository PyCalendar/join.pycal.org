import { PACKAGES_URL } from "../config";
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
 * Each repo's contributing guide, by `owner/name`, from pycal.org's package data (plan
 * 3.26, 4.2). Entries without a repo or an https guide are left out. Null when the data
 * can't be read, so a failure leaves the stored guides as they are and never stops a
 * repo from being registered.
 */
export async function contributingGuides(): Promise<Map<string, string> | null> {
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
  const guides = new Map<string, string>();
  for (const entry of entries as PackageEntry[]) {
    const guide = httpsUrl(entry?.contributing);
    if (typeof entry?.repo === "string" && REPO_NAME.test(entry.repo) && guide !== null) {
      guides.set(entry.repo, guide);
    }
  }
  return guides;
}
