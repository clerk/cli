import { build, parse } from "@bacons/xcode/json";
import { IOS_FIXTURE_IDS as ids } from "./test-helpers.ts";
import { starterApp, STARTER_VIEW } from "./starter.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { applyXCProjValue } from "./xcproj.ts";
import { diskFiles, type FixtureFiles } from "./native-project-test-helpers.ts";

// Converts only disposable fixtures, using the repository's Xcode JSON example.
export async function convertFixtureToXCProj(
  root: string,
  platform: "ios" | "macos",
  files: FixtureFiles = diskFiles,
) {
  let source = await readFile(
    join(
      import.meta.dirname,
      "../../../../../../test/e2e/fixtures/ios-json/MyApp.xcodeproj/project.xcproj",
    ),
    "utf8",
  );
  if (platform === "macos") {
    for (const [key, value] of Object.entries({
      MACOSX_DEPLOYMENT_TARGET: "14.0",
      SUPPORTED_PLATFORMS: "macosx",
      ENABLE_APP_SANDBOX: "YES",
    }))
      source = applyXCProjValue(source, ["targets", 0, "build-settings", key], value);
    source = applyXCProjValue(source, ["build-settings", "SDKROOT"], "macosx");
  }
  await files.write(join(root, "MyApp.xcodeproj/project.xcproj"), source);
  await files.remove(join(root, "MyApp.xcodeproj/project.pbxproj"));
}

export async function useStarterSources(root: string, files: FixtureFiles = diskFiles) {
  const path = join(root, "MyApp.xcodeproj/project.pbxproj");
  const graph = parse(await files.read(path)),
    objects = graph.objects as Record<string, any>;
  objects["515151515151515151515151"] = {
    isa: "PBXFileReference",
    lastKnownFileType: "sourcecode.swift",
    path: "ContentView.swift",
    sourceTree: "<group>",
  };
  objects["525252525252525252525252"] = {
    isa: "PBXBuildFile",
    fileRef: "515151515151515151515151",
  };
  objects[ids.appGroup].children.push("515151515151515151515151");
  objects[ids.sourcesPhase].files.push("525252525252525252525252");
  for (const id of [ids.targetDebug, ids.targetRelease])
    Object.assign(objects[id].buildSettings, {
      SWIFT_VERSION: "6.0",
      PRODUCT_NAME: "$(TARGET_NAME)",
      ALWAYS_SEARCH_USER_PATHS: "NO",
    });
  await files.write(path, build(graph));
  await files.write(
    join(root, "MyApp/MyAppApp.swift"),
    "// Preserve the project header\n" + starterApp("MyApp"),
  );
  await files.write(join(root, "MyApp/ContentView.swift"), STARTER_VIEW);
}

/** Moves the fixture's app sources into a synchronized folder, as Xcode 16+ templates have them. */
export async function useSynchronizedFolder(root: string, files: FixtureFiles = diskFiles) {
  const path = join(root, "MyApp.xcodeproj/project.pbxproj");
  const graph = parse(await files.read(path)),
    objects = graph.objects as Record<string, any>;
  graph.objectVersion = 77;
  objects[ids.appGroup] = {
    isa: "PBXFileSystemSynchronizedRootGroup",
    path: "MyApp",
    sourceTree: "<group>",
  };
  objects[ids.appTarget].fileSystemSynchronizedGroups = [ids.appGroup];
  objects[ids.sourcesPhase].files = [];
  objects[ids.mainGroup].children = objects[ids.mainGroup].children.filter(
    (id: string) => id !== ids.entitlementsFile,
  );
  for (const id of [ids.appFile, ids.sourceBuildFile, ids.entitlementsFile]) delete objects[id];
  await files.write(path, build(graph));
}
