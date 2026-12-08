/** The documents everyone signs, in the order pages list them. The schema CHECK repeats this list. */
export const REQUIRED_DOCS = ["coc", "ai-policy", "contributor-terms"] as const;

export type DocId = (typeof REQUIRED_DOCS)[number];

export function isDocId(value: string): value is DocId {
  return (REQUIRED_DOCS as readonly string[]).includes(value);
}

/** Pages that other pages link or redirect to. */
export const PATHS = { join: "/join", status: "/status" } as const;

/** Where the agree checkbox links each document: its current, readable version. */
export const DOC_LINKS: Record<DocId, string> = {
  coc: "https://pycal.org/code-of-conduct/",
  "ai-policy": "https://pycal.org/ai-policy/",
  "contributor-terms": "/agreements/contributor-terms",
};
