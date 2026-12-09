import { PROJECTS, type Project } from "../config";
import { copy } from "../copy";
import { canonicalJson } from "./audit";
import { sha256Hex } from "./crypto";

/** Projects sorted by name, each with sorted repos, so reordering config changes nothing. */
function canonical(projects: Project[]) {
  return projects
    .map(({ name, repos, guide, external }) => ({
      name,
      repos: [...repos].sort(),
      guide,
      external,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * The hash stored with each contributor-terms version as `projects_sha256`:
 * SHA-256 of the canonical JSON of the list (plan 3.7 addendum).
 */
export function projectsSha256(projects: Project[] = PROJECTS): Promise<string> {
  return sha256Hex(canonicalJson(canonical(projects)));
}

/**
 * Whether the list in config differs from `stored`, the hash the newest contributor-terms
 * version carries, so a new version should be published (plan 3.7 addendum). Nothing
 * published yet means nothing to compare.
 */
export async function projectsChanged(stored: string | null): Promise<boolean> {
  return stored !== null && stored !== (await projectsSha256());
}

/** The project list as it's shown below the contributor terms and stored with them. */
export function projectListHtml(projects: Project[] = PROJECTS): string {
  return String(
    <ul>
      {canonical(projects).map((p) => (
        <li>
          <a href={p.guide}>{p.name}</a>: {p.repos.join(", ")}
          {p.external && ` (${copy.projects.external})`}
        </li>
      ))}
    </ul>,
  );
}
