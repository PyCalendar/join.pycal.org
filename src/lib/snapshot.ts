import { DOCS, type DocId } from "../config";
import { sha256Hex } from "./crypto";
import { API_BASE, apiHeaders, call, GitHubError, USER_AGENT } from "./github";
import {
  AGREEMENT_SOURCES,
  type AppInstallation,
  type Clock,
  installationToken,
} from "./github-app";
import { projectListHtml, projectsSha256 } from "./projects";
import { sanitize, wordCount } from "./sanitize";

/** What a new version of a document would store. */
export interface Snapshot {
  commit: string;
  /**
   * When `commit` landed, ISO 8601. Shown on the check page, not stored: a page's text
   * comes from the live site, which may not be deployed yet (plan 3.15 B9).
   */
  committedAt: string;
  html: string;
  /** SHA-256 of `html`: what people see and sign. */
  sha256: string;
  minReadSeconds: number;
  /** Set for the contributor terms only, as the schema requires. */
  projectsSha256: string | null;
}

const WORDS_PER_MINUTE = 250;

// Cloudflare's Email Address Obfuscation swaps each address for a link to this path with a
// code that changes on every read, so the text would never match what an admin checked.
const HIDDEN_EMAIL = "/cdn-cgi/l/email-protection";

/** A source whose email addresses Cloudflare has hidden; publishing it would store scrambled text. */
export class HiddenEmailError extends Error {
  constructor(repo: string, path: string) {
    super(`Cloudflare hid the email addresses in ${repo}/${path}`);
    this.name = "HiddenEmailError";
  }
}

// The one document that lists the projects below its text (plan 3.7 addendum).
const LISTS_PROJECTS: DocId = "contributor-terms";

interface Commit {
  sha: string;
  commit: { committer: { date: string } };
}

async function lastCommit(repo: string, path: string, token: string) {
  const url = `${API_BASE}/repos/${repo}/commits?${new URLSearchParams({ path, per_page: "1" })}`;
  const commits = await (
    await call("source", url, { headers: apiHeaders(`Bearer ${token}`) })
  ).json<Commit[]>();
  const last = commits[0];
  if (last === undefined) throw new GitHubError("source", `no commit touches ${repo}/${path}`);
  return { sha: last.sha, committedAt: last.commit.committer.date };
}

/**
 * Reads a document's source as it is now and builds the version it would publish.
 * Calls GitHub (and pycal.org for pages) and touches no D1. Throws GitHubError when
 * a source can't be read, and HiddenEmailError when Cloudflare scrambled its addresses.
 */
export async function takeSnapshot(
  app: AppInstallation,
  doc: DocId,
  clock: Clock,
): Promise<Snapshot> {
  const source = DOCS[doc].source;
  const token = await installationToken(app, AGREEMENT_SOURCES, clock);
  const { sha: commit, committedAt } = await lastCommit(source.repo, source.path, token);
  const res =
    source.kind === "page"
      ? await call("source", source.url, { headers: { "user-agent": USER_AGENT } })
      : await call(
          "source",
          `${API_BASE}/repos/${source.repo}/contents/${source.path}?ref=${commit}`,
          {
            headers: {
              ...apiHeaders(`Bearer ${token}`),
              accept: "application/vnd.github.raw+json",
            },
          },
        );
  const raw = await res.text();
  // Checked before sanitizing, which may drop the scrambled link and keep only its text.
  if (raw.includes(HIDDEN_EMAIL)) throw new HiddenEmailError(source.repo, source.path);
  let html = await sanitize(raw, source.kind === "page" ? { page: new URL(source.url) } : {});
  if (html === "") throw new GitHubError("source", `no text in ${source.repo}/${source.path}`);
  const lists = doc === LISTS_PROJECTS;
  if (lists) html = `${html}\n${projectListHtml()}`;
  return {
    commit,
    committedAt,
    html,
    sha256: await sha256Hex(html),
    minReadSeconds: Math.ceil(((await wordCount(html)) * 60) / WORDS_PER_MINUTE),
    projectsSha256: lists ? await projectsSha256() : null,
  };
}
