import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { completionProgram, completionScript } from "./completion.ts";
import { SUPPORTED_SHELLS, type SupportedShell } from "./scripts.ts";

const SCRIPT = "# completion script\ncomplete -F _clerk clerk";

const SHELLS: { name: SupportedShell; hint: string }[] = [
  { name: "bash", hint: "Append the same line to ~/.bashrc" },
  { name: "zsh", hint: "Append the same line to ~/.zshrc" },
  { name: "fish", hint: "$__fish_config_dir/completions/clerk.fish" },
  { name: "powershell", hint: "Append the same line to your PowerShell profile" },
];

function runCompletion(shell: SupportedShell, mode: "human" | "agent" = "human") {
  return runCommand(completionProgram(shell, SCRIPT), fakePlatform().layer, mode);
}

describe("completion (Effect)", () => {
  describe.each(SHELLS)("$name", ({ name, hint }) => {
    it.effect("prints the script to stdout unchanged", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        expect(Exit.isSuccess(yield* runCompletion(name))).toBe(true);
        expect(captured.stdout).toStrictEqual([SCRIPT]);
      }),
    );

    it.effect("follows the script with install hints on stderr for a human", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* runCompletion(name);
        expect(captured.err).toContain(hint);
        expect(captured.out).not.toContain(hint);
      }),
    );

    it.effect("prints only the script in agent mode", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        expect(Exit.isSuccess(yield* runCompletion(name, "agent"))).toBe(true);
        expect(captured.stdout).toStrictEqual([SCRIPT]);
        expect(captured.err).toBe("");
      }),
    );
  });
});

describe("completionScript", () => {
  test.each(SUPPORTED_SHELLS)("%s names the clerk binary and its commands", async (shell) => {
    const script = await completionScript(shell);
    expect(script).toContain("clerk");
    expect(script).toContain("users");
    expect(script).toContain("deploy");
  });

  test.each(SUPPORTED_SHELLS)("%s is static: it never calls back into the CLI", async (shell) => {
    expect(await completionScript(shell)).not.toContain("__complete");
  });

  test("zsh starts with a compdef header", async () => {
    expect(await completionScript("zsh")).toMatch(/^#compdef clerk/);
  });

  test("leaves unlisted commands out", async () => {
    // `mcp run` is unlisted; `mcp install` is not.
    const script = await completionScript("fish");
    expect(script).toContain("install");
    expect(script).not.toMatch(/\brun\b.*Removed/);
  });
});
