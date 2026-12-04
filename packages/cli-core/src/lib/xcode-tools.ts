import { readdirSync } from "node:fs";

// The live answer behind `HostCapability.xcode`; programs ask the service.
let xcodeInstalled: boolean | undefined;
/** Native setup drives Xcode; without it (off macOS, or with only the Command Line Tools) init prints the manual steps. */
export function canSetUpXcode(): boolean {
  if (process.platform !== "darwin") return false;
  xcodeInstalled ??= (() => {
    try {
      const { exitCode } = Bun.spawnSync(["xcodebuild", "-version"], {
        stdout: "ignore",
        stderr: "ignore",
        timeout: 10_000,
      });
      // A JSON project can use an Xcode in /Applications that xcode-select doesn't point at.
      return (
        exitCode === 0 || readdirSync("/Applications").some((name) => /^Xcode.*\.app$/.test(name))
      );
    } catch {
      return false;
    }
  })();
  return xcodeInstalled;
}
