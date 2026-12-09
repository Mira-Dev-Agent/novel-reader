/** Joins class names, skipping falsy entries, so state classes can be written as `cond && styles.x`. */
export function cx(...classes: readonly (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(" ");
}
