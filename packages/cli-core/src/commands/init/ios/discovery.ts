import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DOMParser } from "@xmldom/xmldom";
import { parse as parsePBXProj } from "@bacons/xcode/json";
import { Effect, Exit } from "effect";
import { IOSSelectionRequiredError } from "../../../lib/errors.ts";
import type { PromptError } from "../../../lib/prompts.ts";
import { SafeFiles } from "../../../lib/safe-files.ts";
import { parseXCProjSource, xcprojTargets } from "./xcproj.ts";
import {
  containedPath,
  safeFilesAsInitStepError,
  snapshotFile,
  type FileSnapshot,
  type FileStepError,
} from "./files.ts";
import { parse, setupError } from "./types.ts";

interface AppChoice {
  project: string;
  targetId: string;
  targetName: string;
}
export type ChooseApp = (choices: AppChoice[]) => Effect.Effect<AppChoice, PromptError>;

/** No single app was found or chosen; `choices` lists what was found, for `--json`. */
const selectionNeeded = (choices: AppChoice[]) =>
  new IOSSelectionRequiredError({
    message: `Choose an app with --xcode-project / --xcode-target: ${choices.map((choice) => `${choice.targetName} (${choice.project})`).join(", ") || "none found"}.`,
    choices,
  });

const workspaceProjects = Effect.fn("ios.workspaceProjects")(function* (
  root: string,
  workspace: string,
) {
  const { source } = yield* snapshotFile(root, join(workspace, "contents.xcworkspacedata"));
  if (source.length > 2_000_000 || /<!ENTITY|<!DOCTYPE/i.test(source))
    return yield* setupError("Unsupported workspace XML.");
  const xml = yield* parse(() =>
    new DOMParser({
      errorHandler: () => {
        throw setupError("Invalid workspace XML.");
      },
    }).parseFromString(source, "text/xml"),
  );
  if (xml.documentElement.tagName !== "Workspace")
    return yield* setupError("Unsupported workspace document.");
  const base = resolve(root, dirname(workspace));
  const result: string[] = [];
  const visit = Effect.fnUntraced(function* (
    node: typeof xml.documentElement,
    group: string,
  ): Effect.fn.Return<void, FileStepError, SafeFiles> {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType !== 1) continue;
      const element = child as typeof node;
      if (!["FileRef", "Group"].includes(element.tagName))
        return yield* setupError(
          "Unsupported workspace reference; select --xcode-project explicitly.",
        );
      const location = element.getAttribute("location") || "group:";
      const colon = location.indexOf(":");
      const kind = location.slice(0, colon),
        path = location.slice(colon + 1);
      if (!["group", "container", "absolute"].includes(kind))
        return yield* setupError(
          "Unsupported workspace location; select --xcode-project explicitly.",
        );
      const destination = resolve(kind === "container" ? base : group, path);
      if (kind === "absolute" && !isAbsolute(path))
        return yield* setupError("Invalid absolute workspace reference.");
      const exit = yield* Effect.exit(
        element.tagName === "Group" && destination === root
          ? Effect.succeed(root)
          : containedPath(root, destination),
      );
      // Missing, outside-the-root, or symlinked projects can't be edited here; skip them.
      if (Exit.isFailure(exit) && element.tagName === "FileRef") continue;
      const contained = yield* exit;
      if (element.tagName === "Group") yield* visit(element, contained);
      else if (contained.endsWith(".xcodeproj")) result.push(relative(root, contained));
      else if (contained.endsWith(".xcworkspace"))
        return yield* setupError(
          "Nested workspaces require an explicit --xcode-project selection.",
        );
    }
  });
  yield* visit(xml.documentElement, base);
  return result;
});

// The application targets of the selected project, or of every project in `root`.
const appCandidates = Effect.fn("ios.appCandidates")(function* (
  root: string,
  supplied?: string,
  target?: string,
) {
  const files = yield* SafeFiles;
  let projects: string[];
  if (supplied?.endsWith(".xcworkspace"))
    projects = yield* workspaceProjects(root, relative(root, yield* containedPath(root, supplied)));
  else if (supplied?.endsWith(".xcodeproj"))
    projects = [relative(root, yield* containedPath(root, supplied))];
  else if (supplied) return yield* setupError("Select an .xcodeproj or .xcworkspace directory.");
  else {
    const entries = yield* safeFilesAsInitStepError(files.readDirectory(root));
    projects = entries
      .filter((entry) => entry.directory && entry.name.endsWith(".xcodeproj"))
      .map((entry) => entry.name);
    // A workspace that can't be read must not hide the projects found beside it.
    for (const workspace of entries.filter(
      (entry) => entry.directory && entry.name.endsWith(".xcworkspace"),
    ))
      projects.push(
        ...(yield* workspaceProjects(root, workspace.name).pipe(Effect.orElseSucceed(() => []))),
      );
  }
  const candidates: (AppChoice & { document: FileSnapshot; format: "pbxproj" | "xcproj" })[] = [];
  for (const project of new Set(projects)) {
    const documents = (yield* safeFilesAsInitStepError(files.readDirectory(join(root, project))))
      .map((entry) => entry.name)
      .filter((name) => ["project.pbxproj", "project.xcproj"].includes(name));
    if (documents.length !== 1)
      return yield* setupError(
        `Select --xcode-project explicitly; ${project} has no unambiguous project document.`,
      );
    const document = yield* snapshotFile(root, join(project, documents[0]!));
    const format = documents[0] === "project.pbxproj" ? "pbxproj" : "xcproj";
    const targets = yield* parse((): { id: string; name: string }[] => {
      if (format === "xcproj")
        return xcprojTargets(parseXCProjSource(document.source).root).filter((item) =>
          ["application", "com.apple.product-type.application"].includes(item.productType ?? ""),
        );
      const graph = parsePBXProj(document.source),
        objects = graph.objects as Record<string, any>;
      return (objects[graph.rootObject!]?.targets ?? []).flatMap((id: string) => {
        const item = objects[id];
        return item?.isa === "PBXNativeTarget" &&
          item.productType === "com.apple.product-type.application" &&
          typeof item.name === "string"
          ? [{ id, name: item.name }]
          : [];
      });
    });
    for (const item of targets)
      if (!target || item.id === target || item.name === target)
        candidates.push({ project, targetId: item.id, targetName: item.name, document, format });
  }
  return candidates;
});

export const selectApplication = Effect.fn("ios.selectApplication")(function* (
  root: string,
  supplied?: string,
  target?: string,
  choose?: ChooseApp,
) {
  const candidates = yield* appCandidates(root, supplied, target);
  if (candidates.length === 1) return candidates[0]!;
  const choices = candidates.map(({ project, targetId, targetName }) => ({
    project,
    targetId,
    targetName,
  }));
  if (!choose || !choices.length) return yield* selectionNeeded(choices);
  const picked = yield* choose(choices);
  const matches = candidates.filter(
    (item) => item.project === picked.project && item.targetId === picked.targetId,
  );
  if (matches.length !== 1) return yield* selectionNeeded(choices);
  return matches[0]!;
});
