import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse } from "@bacons/xcode/json";
import { Effect, FileSystem } from "effect";
import { SafeFiles } from "../../../lib/safe-files.ts";
import { parseXCProjSource } from "./xcproj.ts";
import type { Inspection } from "./xcode.ts";

/**
 * The Swift files the selected app target compiles, read from the project the way Xcode
 * assigns them: compile-sources build files and synchronized folders (minus their membership
 * exceptions) in a `.pbxproj`, and target-membership entries in a `.xcproj`. Anything the
 * project expresses another way is reported with the reason, never guessed from the folder
 * layout, since other targets' sources often sit next to the app's.
 */

export type TargetSources = { files: string[] } | { reason: string };

const MAX_FILES = 2000;
const unknown = (what: string): TargetSources => ({
  reason: `the project ${what}, so which Swift files the target compiles couldn't be determined`,
});

/** Every `.swift` file under a synchronized folder, skipping nested bundles Xcode treats as opaque. */
const swiftFilesUnder = Effect.fnUntraced(function* (
  folder: string,
  files: string[],
): Effect.fn.Return<void, unknown, SafeFiles> {
  for (const entry of yield* (yield* SafeFiles).readDirectory(folder)) {
    if (entry.name.startsWith(".")) continue;
    const path = join(folder, entry.name);
    if (entry.directory) {
      if (/\.(?:xcodeproj|xcworkspace|bundle|app|framework|xcassets)$/.test(entry.name)) continue;
      yield* swiftFilesUnder(path, files);
    } else if (entry.name.endsWith(".swift")) files.push(path);
  }
});

/**
 * Resolves where a `.pbxproj` group or file reference lives, following its parent groups the way
 * Xcode does: an absolute path, a path under `sourceRoot`, or undefined when Xcode would need a
 * build setting to resolve it.
 */
export function pbxprojLocations(objects: Record<string, any>, sourceRoot: string) {
  const parents = new Map<string, string>();
  for (const [id, object] of Object.entries(objects))
    for (const child of Array.isArray(object?.children) ? object.children : [])
      parents.set(child, id);
  const location = (id: string, depth = 0): string | undefined => {
    const object = objects[id];
    if (!object || depth > 64) return undefined;
    const path = typeof object.path === "string" ? object.path : "";
    switch (object.sourceTree) {
      case "<absolute>":
        return path;
      case "SOURCE_ROOT":
        return join(sourceRoot, path);
      case "<group>": {
        const parent = parents.get(id);
        const base = parent ? location(parent, depth + 1) : sourceRoot;
        return base === undefined ? undefined : join(base, path);
      }
      default:
        return undefined;
    }
  };
  return (id: string) => location(id);
}

const pbxprojSources = Effect.fnUntraced(function* (
  inspection: Inspection,
  sourceRoot: string,
): Effect.fn.Return<TargetSources, unknown, SafeFiles> {
  const objects = parse(inspection.document.source).objects as Record<string, any>;
  const target = objects[inspection.input.selection.targetId];
  if (!target) return unknown("doesn't list the selected target");
  const location = pbxprojLocations(objects, sourceRoot);
  const files: string[] = [];
  for (const phaseId of target.buildPhases ?? []) {
    const phase = objects[phaseId];
    if (phase?.isa !== "PBXSourcesBuildPhase") continue;
    for (const buildFileId of phase.files ?? []) {
      const reference = objects[objects[buildFileId]?.fileRef];
      if (typeof reference?.path !== "string" || !reference.path.endsWith(".swift")) continue;
      const path = location(objects[buildFileId].fileRef);
      if (!path) return unknown("places a Swift source outside the project's ordinary paths");
      files.push(path);
    }
  }
  // Another target's synchronized folder can share files into this one: its exception set names
  // this target, and there `membershipExceptions` lists files included, not excluded.
  const owned = new Set<string>(target.fileSystemSynchronizedGroups ?? []);
  for (const [id, object] of Object.entries(objects))
    if (
      object?.isa === "PBXFileSystemSynchronizedRootGroup" &&
      !owned.has(id) &&
      (object.exceptions ?? []).some(
        (exceptionId: string) =>
          objects[exceptionId]?.target === inspection.input.selection.targetId,
      )
    )
      return unknown("shares files into the target from another target's synchronized folder");
  for (const groupId of target.fileSystemSynchronizedGroups ?? []) {
    const folder = location(groupId);
    if (!folder)
      return unknown("places a synchronized folder outside the project's ordinary paths");
    const excluded = new Set<string>();
    for (const exceptionId of objects[groupId]?.exceptions ?? []) {
      const exception = objects[exceptionId];
      if (exception?.target !== inspection.input.selection.targetId) continue;
      if (exception.isa !== "PBXFileSystemSynchronizedBuildFileExceptionSet")
        return unknown("customizes a synchronized folder's build phases for the target");
      for (const path of exception.membershipExceptions ?? []) excluded.add(join(folder, path));
    }
    const found: string[] = [];
    yield* swiftFilesUnder(folder, found);
    // An exception names a file or a folder relative to the synchronized folder.
    const within = (file: string) =>
      [...excluded].some((path) => !relative(path, file).startsWith(".."));
    files.push(...found.filter((file) => !within(file)));
  }
  return { files };
});

const XCPROJ_KEYS = new Set([
  "kind",
  "path",
  "name",
  "id",
  "type",
  "index",
  "children",
  "target-membership",
]);

const xcprojSources = Effect.fnUntraced(function* (
  inspection: Inspection,
  sourceRoot: string,
): Effect.fn.Return<TargetSources, unknown, SafeFiles> {
  const { root } = parseXCProjSource(inspection.document.source);
  const name = inspection.input.selection.targetName;
  const files: string[] = [];
  const visit = Effect.fnUntraced(function* (
    entries: unknown,
    base: string,
  ): Effect.fn.Return<TargetSources | undefined, unknown, SafeFiles> {
    if (!Array.isArray(entries)) return unknown("lists its files in an unexpected shape");
    for (const entry of entries as Record<string, unknown>[]) {
      const path = typeof entry.path === "string" ? entry.path : "";
      const location = isAbsolute(path) ? path : join(base, path);
      if (entry.kind === "group") {
        const nested = yield* visit(entry.children ?? [], location);
        if (nested) return nested;
        continue;
      }
      const relevant = entry.kind === "folder" || path.endsWith(".swift");
      if (!relevant) continue;
      if (Object.keys(entry).some((key) => !XCPROJ_KEYS.has(key)))
        return unknown("sets file options this check doesn't read");
      const members = entry["target-membership"];
      if (!Array.isArray(members) || !members.includes(name)) continue;
      if (entry.kind === "folder") yield* swiftFilesUnder(location, files);
      else files.push(location);
    }
    return undefined;
  });
  return (yield* visit(root.files ?? [], sourceRoot)) ?? { files };
});

/** Whether `path` is a regular file itself, not a symbolic link or a folder. */
const regularFile = (path: string) =>
  Effect.gen(function* () {
    if (yield* (yield* SafeFiles).isSymbolicLink(path)) return false;
    return (yield* (yield* FileSystem.FileSystem).stat(path)).type === "File";
  }).pipe(Effect.orElseSucceed(() => false));

export const targetSwiftSources = Effect.fn("ios.targetSwiftSources")(function* (
  inspection: Inspection,
) {
  const { selection, settings } = inspection.contexts[0]!;
  const sourceRoot = settings.SRCROOT ?? resolve(selection.root, dirname(selection.project));
  const fallback = () =>
    Effect.succeed<TargetSources>({
      reason: "the target's Swift sources could not be read from the project",
    });
  const sources = yield* (
    inspection.input.projectFormat === "xcproj"
      ? xcprojSources(inspection, sourceRoot)
      : pbxprojSources(inspection, sourceRoot)
  ).pipe(Effect.catch(fallback), Effect.catchDefect(fallback));
  if ("reason" in sources) return sources;
  const files = [...new Set(sources.files)];
  if (files.length > MAX_FILES)
    return { reason: `the target compiles more than ${MAX_FILES} Swift files` } as TargetSources;
  for (const file of files)
    if (!(yield* regularFile(file)))
      return {
        reason: `a Swift source the project lists (${relative(selection.root, file)}) isn't readable`,
      } as TargetSources;
  return { files } as TargetSources;
});

/** An fnmatch-style pattern as Xcode applies it to source paths, where `*` also crosses `/`. */
function pattern(glob: string): RegExp {
  let source = "";
  for (const char of glob)
    source += char === "*" ? ".*" : char === "?" ? "." : char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${source}$`);
}

/** Whether a configuration's EXCLUDED_SOURCE_FILE_NAMES (less INCLUDED_SOURCE_FILE_NAMES) leaves a file out. */
export function excludedFromConfiguration(file: string, settings: Record<string, string>): boolean {
  const matches = (patterns: string | undefined) =>
    (patterns ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map(pattern)
      .some((regex) => regex.test(file) || regex.test(file.split("/").pop()!));
  return (
    matches(settings.EXCLUDED_SOURCE_FILE_NAMES) && !matches(settings.INCLUDED_SOURCE_FILE_NAMES)
  );
}
