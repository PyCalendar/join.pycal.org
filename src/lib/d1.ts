/** The rows of a D1 result, typed as `T`, or none when the result is missing. */
export function rowsOf<T>(result: D1Result | undefined): T[] {
  return (result?.results ?? []) as unknown as T[];
}

/** The first row of a D1 result, or undefined when it has none. */
export function firstOf<T>(result: D1Result | undefined): T | undefined {
  return rowsOf<T>(result)[0];
}

/** Whether a D1 result has any row. */
export function hasRows(result: D1Result | undefined): boolean {
  return rowsOf(result).length > 0;
}

/** The one row an aggregate query always returns. */
export function rowOf<T>(result: D1Result | undefined): T {
  const row = firstOf<T>(result);
  if (row === undefined) throw new Error("an aggregate query returned no row");
  return row;
}
