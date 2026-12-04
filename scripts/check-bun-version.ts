/**
 * Verify the running Bun satisfies the workspace's `engines.bun` range
 * before the test suite starts.
 *
 * The suite runs on vitest under this Bun (`bun --bun vitest`), and tests
 * call Bun's own APIs (`Bun.spawn`, `Bun.file`, `Bun.$`, `bun:sqlite`), so an
 * older Bun fails in ways that look like test bugs. Bun does not enforce
 * `engines.bun` at install time, so this preflight fails loudly instead.
 *
 * A second, lower constraint rides along: the DB-backed `clerk migrate export`
 * commands read MySQL through `Bun.sql` rather than `mysql2`. Verified against
 * MySQL 8.4 -- the adapter landed in Bun 1.2.21, but VARBINARY/BLOB columns
 * came back as lossily decoded strings until 1.3.6, which would silently
 * corrupt exported password hashes. The `engines.bun` floor, 1.3.13, predates
 * vitest (`bun test --parallel` needed it) and is kept because the suite has not
 * been tried on anything older; do not drop below 1.3.6 when lowering it.
 *
 * Usage:
 *   bun run scripts/check-bun-version.ts
 */

import { join } from "node:path";
import semver from "semver";

export interface CheckBunVersionResult {
  ok: boolean;
  message?: string;
}

export function checkBunVersion(current: string, range: string): CheckBunVersionResult {
  // includePrerelease so canary builds of a satisfying version pass.
  if (semver.satisfies(current, range, { includePrerelease: true })) {
    return { ok: true };
  }
  return {
    ok: false,
    message: [
      `error: this workspace requires Bun ${range}, but found ${current}.`,
      "",
      "The test suite runs on vitest under Bun and calls Bun's own APIs;",
      "older Bun versions fail it in ways that look like test bugs.",
      "",
      "Upgrade with: bun upgrade",
    ].join("\n"),
  };
}

if (import.meta.main) {
  const pkg = await Bun.file(join(import.meta.dirname, "../package.json")).json();
  const range: string | undefined = pkg.engines?.bun;
  if (!range) {
    console.error("error: no `engines.bun` range found in the root package.json.");
    process.exit(1);
  }
  const result = checkBunVersion(Bun.version, range);
  if (!result.ok) {
    console.error(result.message);
    process.exit(1);
  }
}
