/**
 * `value` without control characters (C0, DEL and C1), so text read from a
 * server or an API can't smuggle terminal escape sequences into output.
 */
export function stripControlCharacters(value: string): string {
  return value.replace(/\p{Cc}/gu, "");
}
