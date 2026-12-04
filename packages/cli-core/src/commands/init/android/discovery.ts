import { join, relative, sep } from "node:path";
import { Effect, FileSystem } from "effect";
import { AndroidSelectionRequiredError } from "../../../lib/errors.ts";
import type { PromptError } from "../../../lib/prompts.ts";
import { SafeFiles } from "../../../lib/safe-files.ts";
import { safeFilesAsInitStepError } from "../native/files.ts";
import { containedPath, snapshotFile } from "./files.ts";
import { catalogAccessor, maskCode, parseCatalog, usesAccessor, type Catalog } from "./gradle.ts";
import { parse, unsupported } from "./types.ts";

export interface ModuleChoice {
  /** The module directory, relative to the project root (`.` for a single-module root). */
  module: string;
  buildPath: string;
}
export type ChooseModule = (choices: ModuleChoice[]) => Effect.Effect<ModuleChoice, PromptError>;

/** No single application module was found or chosen; `choices` lists what was found, for `--json`. */
const selectionNeeded = (choices: ModuleChoice[]) =>
  new AndroidSelectionRequiredError({
    message: `Choose an Android application module with --android-module: ${choices.map((choice) => choice.module).join(", ")}.`,
    choices,
  });

const SKIPPED_DIRECTORIES = new Set([
  ".git",
  ".gradle",
  ".idea",
  ".clerk",
  "build",
  "node_modules",
]);
const MANIFEST = join("src", "main", "AndroidManifest.xml");

/** `module/path`, without a leading `./` for the root module. */
export function modulePath(module: string, path: string): string {
  return module === "." ? path : join(module, path);
}

/** Whether a build script applies `com.android.application`, literally or through a catalog alias. */
export function appliesApplicationPlugin(build: string, catalog?: Catalog): boolean {
  if (/["']com\.android\.application["']/.test(maskCode(build, false))) return true;
  return Object.entries(catalog?.plugins ?? {}).some(
    ([alias, plugin]) =>
      plugin.id === "com.android.application" &&
      usesAccessor(build, catalogAccessor(alias, "plugins")),
  );
}

/** Whether `path` is a regular file, following symbolic links; anything unreadable is not. */
export const isFile = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.stat(path).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    ),
  );

/** The module's one build script, or undefined when it has none. Two scripts are unsupported. */
const buildScriptPath = Effect.fnUntraced(function* (root: string, module: string) {
  const candidates: string[] = [];
  for (const name of ["build.gradle.kts", "build.gradle"]) {
    const path = modulePath(module, name);
    if (yield* isFile(join(root, path))) candidates.push(path);
  }
  if (candidates.length > 1)
    return yield* unsupported(`${module} has both build.gradle.kts and build.gradle.`);
  return candidates[0];
});

/**
 * Android application modules under the root: directories with `src/main/AndroidManifest.xml`
 * whose build script applies the application plugin. Library modules and build output are skipped.
 */
export const findApplicationModules = Effect.fn("android.findApplicationModules")(function* (
  root: string,
  catalog?: Catalog,
) {
  const files = yield* SafeFiles;
  if (!catalog && (yield* isFile(join(root, "gradle/libs.versions.toml")))) {
    const { source } = yield* snapshotFile(root, "gradle/libs.versions.toml");
    catalog = yield* parse(() => parseCatalog(source));
  }
  const found: ModuleChoice[] = [];
  const visit = Effect.fnUntraced(function* (
    dir: string,
    depth: number,
  ): Effect.fn.Return<
    void,
    | Effect.Error<ReturnType<typeof buildScriptPath>>
    | Effect.Error<ReturnType<typeof snapshotFile>>,
    FileSystem.FileSystem | SafeFiles
  > {
    const module = relative(root, dir) || ".";
    if (yield* isFile(join(dir, MANIFEST))) {
      const buildPath = yield* buildScriptPath(root, module);
      if (buildPath) {
        const build = (yield* snapshotFile(root, buildPath)).source;
        if (appliesApplicationPlugin(build, catalog)) found.push({ module, buildPath });
      }
    }
    if (depth >= 3) return;
    const entries = yield* safeFilesAsInitStepError(files.readDirectory(dir));
    for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      // Symbolic links are never followed; the files module refuses to edit through them.
      if (!entry.directory || SKIPPED_DIRECTORIES.has(entry.name) || entry.name === "src") continue;
      yield* visit(join(dir, entry.name), depth + 1);
    }
  });
  yield* visit(root, 0);
  return found;
});

export const selectModule = Effect.fn("android.selectModule")(function* (
  root: string,
  catalog: Catalog | undefined,
  supplied?: string,
  choose?: ChooseModule,
) {
  let choice: ModuleChoice;
  if (supplied) {
    const contained =
      supplied === "."
        ? yield* containedPath(root, ".").pipe(Effect.orElseSucceed(() => root))
        : yield* containedPath(root, supplied);
    const module = relative(root, contained).split(sep).join("/") || ".";
    if (!(yield* isFile(join(root, modulePath(module, MANIFEST)))))
      return yield* unsupported(
        `--android-module ${supplied} has no src/main/AndroidManifest.xml.`,
      );
    const buildPath = yield* buildScriptPath(root, module);
    if (!buildPath)
      return yield* unsupported(`--android-module ${supplied} has no Gradle build script.`);
    choice = { module, buildPath };
  } else {
    const candidates = yield* findApplicationModules(root, catalog);
    // Nothing to choose between, and --android-module would be refused for the same reason, so
    // this is a layout to hand to the manual steps rather than a selection to ask for.
    if (!candidates.length)
      return yield* unsupported(
        "No Android application module was found: nothing applies com.android.application directly or through the version catalog (a convention plugin may apply it).",
      );
    if (candidates.length === 1) choice = candidates[0]!;
    else {
      if (!choose) return yield* selectionNeeded(candidates);
      const picked = yield* choose(candidates);
      const match = candidates.find((item) => item.module === picked.module);
      if (!match) return yield* selectionNeeded(candidates);
      choice = match;
    }
  }
  const build = yield* snapshotFile(root, choice.buildPath);
  if (!appliesApplicationPlugin(build.source, catalog))
    return yield* unsupported(
      `${choice.buildPath} doesn't apply com.android.application; select an application module.`,
    );
  return { ...choice, build };
});
