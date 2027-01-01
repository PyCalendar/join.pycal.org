// Posts the preview's comment on a pull request, and hides the ones from earlier pushes.
// .github/workflows/preview.yml runs it, in a job that has nothing installed.
const { GITHUB_GRAPHQL_URL, GITHUB_REPOSITORY, GH_TOKEN, PR, COMMIT, RUN_URL, ZIP_URL, FOUND } =
  process.env;

/** How the comments are told apart from any others. It doesn't show on GitHub. */
const MARKER = "<!-- preview -->";
/** How many pages with a problem the comment lists before it leaves the rest to the run. */
const LISTED = 20;

async function graphql(query, variables) {
  const res = await fetch(GITHUB_GRAPHQL_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${GH_TOKEN}`, "user-agent": "join-preview" },
    body: JSON.stringify({ query, variables }),
  });
  const answer = await res.json();
  if (!res.ok || answer.errors) throw new Error(JSON.stringify(answer.errors ?? answer));
  return answer.data;
}

/** `text` as it can go in a table's cell. */
function cell(text) {
  return text.replaceAll("|", "\\|").replaceAll("<", "&lt;").replaceAll(/\s+/g, " ");
}

/** What the comment says, from what the screenshot run found. */
function comment({ pages, problems }) {
  const lines = [
    MARKER,
    "### Preview",
    "",
    `**[Download the screenshots](${ZIP_URL})**, unzip the file, and open \`index.html\`.`,
    "",
    "| | |",
    "| --- | --- |",
    `| **Pages** | ${pages}, each on a phone and a desktop |`,
    `| **Problems** | ${problems.length === 0 ? "None" : `On ${problems.length} of ${pages} pages`} |`,
    `| **Commit** | ${COMMIT} |`,
  ];
  if (problems.length > 0) {
    lines.push("", "#### What needs fixing", "", "| Page | Problem |", "| --- | --- |");
    for (const p of problems.slice(0, LISTED))
      lines.push(`| ${cell(p.shows)} | ${p.found.map(cell).join("<br>")} |`);
    if (problems.length > LISTED) lines.push("", `[See the rest](${RUN_URL}).`);
  }
  return lines.join("\n");
}

const [owner, name] = GITHUB_REPOSITORY.split("/");
const { repository } = await graphql(
  `query($owner: String!, $name: String!, $pr: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $pr) {
        id
        comments(last: 100) { nodes { id body isMinimized viewerDidAuthor } }
      }
    }
  }`,
  { owner, name, pr: Number(PR) },
);
const { id, comments } = repository.pullRequest;
await graphql(
  "mutation($id: ID!, $body: String!) { addComment(input: {subjectId: $id, body: $body}) { clientMutationId } }",
  { id, body: comment(JSON.parse(FOUND)) },
);
// Only once the new one is there, so a failure never leaves the pull request without one.
for (const old of comments.nodes)
  if (old.viewerDidAuthor && !old.isMinimized && old.body.startsWith(MARKER))
    await graphql(
      "mutation($id: ID!) { minimizeComment(input: {subjectId: $id, classifier: OUTDATED}) { clientMutationId } }",
      { id: old.id },
    );
