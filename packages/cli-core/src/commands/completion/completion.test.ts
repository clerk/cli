import { describe, expect, it, test } from "@effect/vitest";
import { Cause, Effect, Exit, Option } from "effect";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { UsageError } from "../../lib/errors.ts";
import { generate as generateBash } from "./shells/bash.ts";
import { generate as generateZsh } from "./shells/zsh.ts";
import { generate as generateFish } from "./shells/fish.ts";
import { generate as generatePowershell } from "./shells/powershell.ts";
import { completionProgram } from "./completion.ts";

const BINARY = "clerk";

const SHELLS = [
  { name: "bash", generate: generateBash, hint: "Append the same line to ~/.bashrc" },
  { name: "zsh", generate: generateZsh, hint: "Append the same line to ~/.zshrc" },
  { name: "fish", generate: generateFish, hint: "$__fish_config_dir/completions/clerk.fish" },
  {
    name: "powershell",
    generate: generatePowershell,
    hint: "Append the same line to your PowerShell profile",
  },
];

const failure = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();

function runCompletion(shell: string | undefined, mode: "human" | "agent" = "human") {
  const platform = fakePlatform();
  return runCommand(completionProgram(shell), platform.layer, mode);
}

describe("completion (Effect)", () => {
  describe.each(SHELLS)("$name", ({ name, generate, hint }) => {
    it.effect("prints the generated script to stdout unchanged", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        expect(Exit.isSuccess(yield* runCompletion(name))).toBe(true);

        // The capture drops the final newline the stdout write ends with.
        expect(captured.stdout).toStrictEqual([generate(BINARY).replace(/\n$/, "")]);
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

        expect(captured.stdout).toStrictEqual([generate(BINARY).replace(/\n$/, "")]);
        expect(captured.err).toBe("");
      }),
    );
  });

  it.effect("fails with a usage error naming the shells when none is given", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const exit = yield* runCompletion(undefined);

      expect(failure(exit)).toStrictEqual(
        Option.some(
          new UsageError({
            message: `Missing required shell argument. Supported shells: bash, zsh, fish, powershell

Usage:
  $ clerk completion <shell>

Examples:
  $ clerk completion bash              Output bash completion script
  $ clerk completion zsh               Output zsh completion script
  $ eval "$(clerk completion bash)"    Enable completions in current session

Run 'clerk completion --help' for full setup instructions.`,
          }),
        ),
      );
      expect(captured.out).toBe("");
    }),
  );

  it.effect("fails with a usage error for an unsupported shell", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const exit = yield* runCompletion("nushell");

      expect(failure(exit)).toStrictEqual(
        Option.some(
          new UsageError({
            message: "Unsupported shell: nushell. Supported: bash, zsh, fish, powershell",
          }),
        ),
      );
      expect(captured.out).toBe("");
    }),
  );
});

describe("shell script generators", () => {
  describe.each(SHELLS)("$name", ({ generate }) => {
    const script = generate(BINARY);

    test("generates non-empty script", () => {
      expect(script.length).toBeGreaterThan(0);
    });

    test("references the binary name", () => {
      expect(script).toContain(BINARY);
    });

    test("calls __complete", () => {
      expect(script).toContain("__complete");
    });
  });

  test("bash uses complete builtin", () => {
    expect(generateBash(BINARY)).toContain(
      `complete -o default -F _${BINARY}_completions ${BINARY}`,
    );
  });

  test("zsh has compdef header", () => {
    expect(generateZsh(BINARY)).toMatch(new RegExp(`^#compdef ${BINARY}`));
  });

  test("zsh registers via compdef", () => {
    expect(generateZsh(BINARY)).toContain(`compdef _${BINARY} ${BINARY}`);
  });

  test("zsh uses _describe", () => {
    expect(generateZsh(BINARY)).toContain("_describe");
  });

  test("zsh banner instructs users to mkdir ~/.zfunc before writing", () => {
    const script = generateZsh(BINARY);
    const mkdirIdx = script.indexOf("mkdir -p ~/.zfunc");
    const writeIdx = script.indexOf(`${BINARY} completion zsh > ~/.zfunc/_${BINARY}`);
    expect(mkdirIdx).toBeGreaterThan(-1);
    expect(writeIdx).toBeGreaterThan(-1);
    expect(mkdirIdx).toBeLessThan(writeIdx);
  });

  test("fish uses complete command", () => {
    expect(generateFish(BINARY)).toContain(`complete -c ${BINARY}`);
  });

  test("fish reads the directive, and turns off files only when the candidates apply", () => {
    const script = generateFish(BINARY);
    // An unconditional -f would turn off file completion for every command.
    expect(script).not.toContain(`complete -c ${BINARY} -f -a`);
    expect(script).toContain(
      `complete -c ${BINARY} -n '__${BINARY}_prepare_completions' -f -a '$__${BINARY}_comp_results'`,
    );
    // Bit 4 is NO_FILE_COMP.
    expect(script).toContain("math --scale 0 $directive / 4 % 2");
  });

  test("fish banner instructs users to mkdir ~/.config/fish/completions before writing", () => {
    const script = generateFish(BINARY);
    const mkdirIdx = script.indexOf("mkdir -p ~/.config/fish/completions");
    const writeIdx = script.indexOf(
      `${BINARY} completion fish > ~/.config/fish/completions/${BINARY}.fish`,
    );
    expect(mkdirIdx).toBeGreaterThan(-1);
    expect(writeIdx).toBeGreaterThan(-1);
    expect(mkdirIdx).toBeLessThan(writeIdx);
  });

  test("powershell uses Register-ArgumentCompleter", () => {
    expect(generatePowershell(BINARY)).toContain("Register-ArgumentCompleter");
  });

  test("powershell emits CompletionResult objects", () => {
    expect(generatePowershell(BINARY)).toContain("CompletionResult");
  });
});
