/**
 * What `clerk init` learns about the project before it changes anything: the
 * framework, its layout, package manager, dependencies, and env file.
 */

import { join } from "node:path";
import { Effect, FileSystem, Option } from "effect";
import { ENV_FILE_CANDIDATES } from "../../lib/dotenv.ts";
import type { FrameworkInfo } from "../../startup/framework.ts";
import { PackageManagers } from "../../lib/package-manager.ts";
import type { PackageManager } from "../../startup/package-manager.ts";
import { ProjectFiles } from "../../lib/project-files.ts";
import type { ProjectContext } from "./frameworks/types.ts";

const isType = (path: string, type: FileSystem.File.Type) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.stat(path).pipe(
      Effect.map((info) => info.type === type),
      Effect.orElseSucceed(() => false),
    ),
  );

/**
 * Whether `cwd` has a `package.json`, the sign of an existing JavaScript
 * project.
 */
export const hasPackageJson = (cwd: string) => isType(join(cwd, "package.json"), "File");

const isTypeScriptSource = (name: string) => /\.tsx?$/.test(name) && !name.endsWith(".d.ts");

/**
 * Whether `path` is a symbolic link: its real path isn't `expected`, the one
 * its parent resolves to, or it has none (dangling or unreadable).
 */
const isLink = (path: string, expected: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.realPath(path).pipe(
      Effect.map((resolved) => resolved !== expected),
      Effect.orElseSucceed(() => true),
    ),
  );

/**
 * Whether `dir` (whose real path is `realDir`) holds a `.ts`/`.tsx` source
 * below it, skipping `.d.ts` files, `node_modules`, hidden entries, and
 * symbolic links, which main's glob didn't follow either. An unreadable
 * folder counts as none.
 */
const hasTypeScriptSourceIn = Effect.fn("init.hasTypeScriptSourceIn")(function* (
  dir: string,
  realDir: string,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed((): string[] => []));
  for (const name of names.toSorted()) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const path = join(dir, name);
    const realPath = join(realDir, name);
    if (yield* isLink(path, realPath)) continue;
    const info = yield* fs.stat(path).pipe(Effect.option);
    if (Option.isNone(info)) continue;
    if (info.value.type === "File" && isTypeScriptSource(name)) return true;
    if (info.value.type === "Directory" && (yield* hasTypeScriptSourceIn(path, realPath))) {
      return true;
    }
  }
  return false;
});

// Next.js also treats .ts/.tsx sources as TypeScript and only writes tsconfig.json on its first run.
const hasTypeScriptSource = Effect.fn("init.hasTypeScriptSource")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const realCwd = yield* fs.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
  for (const dir of ["app", "pages", "src"]) {
    const path = join(cwd, dir);
    const realPath = join(realCwd, dir);
    if (yield* isLink(path, realPath)) continue;
    if (yield* hasTypeScriptSourceIn(path, realPath)) return true;
  }
  return false;
});

/**
 * The project in `cwd`, `None` when no framework is detected there. A
 * `frameworkOverride` skips detection; a `pmOverride` skips the lockfile
 * check.
 */
export const gatherContext = Effect.fn("init.gatherContext")(function* (
  cwd: string,
  frameworkOverride?: FrameworkInfo,
  pmOverride?: PackageManager,
) {
  const files = yield* ProjectFiles;
  const framework = frameworkOverride ?? Option.getOrUndefined(yield* files.detectFramework(cwd));
  if (!framework) return Option.none<ProjectContext>();

  const typescript =
    (yield* isType(join(cwd, "tsconfig.json"), "File")) || (yield* hasTypeScriptSource(cwd));

  const [rootAppDir, rootPagesDir, srcDirExists] = yield* Effect.all(
    [
      isType(join(cwd, "app"), "Directory"),
      isType(join(cwd, "pages"), "Directory"),
      isType(join(cwd, "src"), "Directory"),
    ],
    { concurrency: "unbounded" },
  );

  // Use src/ convention when a src/ directory exists and no root-level app/pages dirs are present.
  // Works for both Next.js-style (src/app, src/pages) and React/Vite-style (bare src/) projects
  // because src/app or src/pages existing implies src/ exists.
  const hasRootStructure = rootAppDir || rootPagesDir;
  const srcDir = srcDirExists && !hasRootStructure;

  const packageManager = pmOverride ?? (yield* (yield* PackageManagers).detect(cwd));

  const deps = yield* files.dependencies(cwd);
  const existingClerk = Option.exists(deps, (d) => framework.sdk in d);

  const envFile = Option.getOrElse(
    yield* files.findEnvFile(cwd, ENV_FILE_CANDIDATES),
    () => framework.envFile,
  );

  return Option.some<ProjectContext>({
    cwd,
    framework,
    typescript,
    srcDir,
    packageManager,
    existingClerk,
    deps: Option.getOrElse(deps, () => ({})),
    envFile,
  });
});
