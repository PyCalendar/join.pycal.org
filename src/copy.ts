import type { BanClause, Clause, Kind, SignedDocId } from "./config";
import { copy } from "./generated/copy";
import type { CancelReason, ReopenSkip } from "./lib/enforce";
import type { InstallAction, InstallStatus, Mode, Outcome } from "./lib/gate";
import type { RoomFlag } from "./lib/matrix";

// Every user-facing string lives in content/, as YAML. scripts/build.mjs
// checks it and builds src/generated/copy.ts; content/README.md says how to change it.
export { copy };

/** A `{name}` placeholder in a copy string. */
export const PLACEHOLDER = /\{([a-z-]+)\}/g;

/**
 * The `{name}` placeholders in a copy string's type, so a fill that misses one, or fills
 * one the text doesn't have, fails tsc. A text whose wording isn't known
 * when compiling takes any names.
 */
export type Slots<S extends string> = string extends S
  ? string
  : S extends `${string}{${infer Name}}${infer Rest}`
    ? Name | Slots<Rest>
    : never;

/** The values for a copy string's placeholders. */
type Fill<S extends string, T> = string extends S ? Record<string, T> : { [K in Slots<S>]: T };

/**
 * A copy string split around its `{name}` placeholders, each filled from `slots`, so
 * values and links can sit inside a sentence that lives in content/. A name with no value
 * stays as `{name}`, so a missing one shows instead of leaving a gap.
 */
export function fillParts<T = string, S extends string = string>(
  template: S,
  slots: Fill<S, T | null | undefined>,
): (string | T)[] {
  const values = slots as Record<string, T | null | undefined>;
  return template.split(PLACEHOLDER).map((part, i) => {
    if (i % 2 === 0) return part;
    return (Object.hasOwn(values, part) ? values[part] : null) ?? `{${part}}`;
  });
}

/** `items` as a sentence lists them: "a, b, and c". */
export function inSentence<T>(items: T[]): (T | string)[] {
  const parts = new Intl.ListFormat("en").formatToParts(items.map((_, i) => String(i)));
  return parts.map((p) => (p.type === "element" ? (items[Number(p.value)] as T) : p.value));
}

/** The same, for items that are text. */
export function listed(items: string[]): string {
  return inSentence(items).join("");
}

/** A copy string with its `{name}` placeholders filled, as text. */
export function fillText<S extends string>(template: S, slots: Fill<S, string | number>): string {
  return fillParts<string | number, S>(template, slots).join("");
}

/**
 * Checks when compiling that a list in content/ has exactly the keys `K`, so a kind, mode
 * or reason added in code can't go without its wording.
 */
function keyed<K extends PropertyKey>() {
  return <T extends Record<K, string>>(value: T & Record<Exclude<keyof T, K>, never>) => value;
}
keyed<SignedDocId>()(copy.docNames);
keyed<Kind>()(copy.kinds);
keyed<Clause>()(copy.rules.clauses);
keyed<Kind>()(copy.gateComment.items);
keyed<Kind>()(copy.gateComment.kinds);
keyed<Kind>()(copy.gateComment.new);
keyed<ReopenSkip>()(copy.status.reopenSkipped);
keyed<InstallAction>()(copy.alerts.actions);
keyed<InstallStatus>()(copy.gate.status);
keyed<Mode>()(copy.gate.modes);
keyed<Outcome>()(copy.gate.outcomes);
keyed<CancelReason>()(copy.gate.cancelReasons);
keyed<RoomFlag>()(copy.security.roomFlags);
keyed<Kind>()(copy.data.itemKinds);
keyed<BanClause>()(copy.banClauses);
