// Types for content-rules.mjs, so the tests can use it from TypeScript.
export interface Problem {
  file: string;
  line: number;
  key: string;
  message: string;
}
export interface Checks {
  bannedWords?: string[];
  exceptions?: { key: string; rule: string; reason?: string }[];
}
export type Copy = { [key: string]: string | Copy };
export function placeholders(text: string): string[];
export function readChecks(root: string): Checks;
export function readContent(root: string): {
  copy: Copy;
  lines: Map<string, { file: string; line: number }>;
  problems: Problem[];
};
export function mergeContent(files: { file: string; text: string }[]): {
  copy: Copy;
  lines: Map<string, { file: string; line: number }>;
  problems: Problem[];
};
export function checkContent(
  copy: Copy,
  contract: Record<string, string[]>,
  checks: Checks,
  where: (key: string) => { file: string; line: number },
): Problem[];
export function contractOf(copy: Copy): Record<string, string[]>;
export function formatProblem(problem: Problem, annotate?: boolean): string;

export declare const MEMBER_WORDING: RegExp;
