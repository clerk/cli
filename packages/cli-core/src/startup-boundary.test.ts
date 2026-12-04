/**
 * The startup boundary is closed: a module inside it (see
 * `test/lib/startup-boundary.ts`) statically imports only other modules
 * inside it, and never `effect` or an `@effect/*` package. A dynamic
 * `import()` is how an action reaches past the boundary, so it is allowed;
 * type-only imports are erased, so they are too.
 *
 * `cli-program.subprocess.test.ts` checks what actually loads at runtime; this
 * catches the import that put it there, including one on a branch the
 * subprocess never takes.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  CLI_CORE_SRC,
  REGISTRATION_HELPERS,
  inStartupBoundary,
  isEffectPackage,
} from "./test/lib/startup-boundary.ts";

const transpiler = new Bun.Transpiler({ loader: "ts" });

const boundaryModules = [...new Bun.Glob("**/*.ts").scanSync(CLI_CORE_SRC)]
  .map((file) => file.split(path.sep).join("/"))
  .filter((file) => !file.endsWith(".test.ts") && !file.endsWith(".d.ts"))
  .filter(inStartupBoundary)
  .sort();

/** Each static import in `file` that leaves the boundary, as `file -> specifier`. */
function escapes(file: string): string[] {
  const absolute = CLI_CORE_SRC + file;
  return (
    transpiler
      // The scanner rejects `cli.ts`'s shebang line.
      .scanImports(readFileSync(absolute, "utf8").replace(/^#!.*/, ""))
      .filter(({ kind }) => kind !== "dynamic-import")
      .map(({ path: specifier }) => specifier)
      .filter((specifier) => {
        if (isEffectPackage(specifier)) return true;
        if (!specifier.startsWith(".")) return false;
        const resolved = Bun.resolveSync(specifier, path.dirname(absolute));
        // JSON is data with no imports of its own (the version macro reads the
        // CLI's package.json).
        if (resolved.endsWith(".json")) return false;
        return (
          !resolved.startsWith(CLI_CORE_SRC) ||
          !inStartupBoundary(resolved.slice(CLI_CORE_SRC.length))
        );
      })
      .map((specifier) => `${file} -> ${specifier}`)
  );
}

test("every registration helper still exists", () => {
  expect(REGISTRATION_HELPERS.filter((file) => !existsSync(CLI_CORE_SRC + file))).toEqual([]);
});

test("startup modules and registration files import nothing outside the boundary", () => {
  // Guards against a vacuous pass if the scan stops finding modules.
  expect(boundaryModules).toContain("cli-program.ts");
  expect(boundaryModules).toContain("startup/log.ts");
  expect(boundaryModules).toContain("commands/auth/index.ts");

  expect(boundaryModules.flatMap(escapes)).toEqual([]);
});
