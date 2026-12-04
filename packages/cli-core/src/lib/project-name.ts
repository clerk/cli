import { basename } from "node:path";

const APP_NAME_MAX_CHARS = 50;

function truncateToChars(str: string, max: number): string {
  const segments = [...new Intl.Segmenter().segment(str)];
  return segments.length <= max
    ? str
    : segments
        .slice(0, max)
        .map((s) => s.segment)
        .join("");
}

/**
 * The application name for the project in `cwd` whose `package.json#name` is
 * `packageName` (unchecked, as parsed): the trimmed name when it is a
 * non-empty string, else the directory basename. Truncated to a length safe
 * for the PLAPI app-name field.
 */
export function projectNameFrom(cwd: string, packageName: unknown): string {
  if (typeof packageName === "string" && packageName.trim()) {
    return truncateToChars(packageName.trim(), APP_NAME_MAX_CHARS);
  }
  return truncateToChars(basename(cwd), APP_NAME_MAX_CHARS);
}
