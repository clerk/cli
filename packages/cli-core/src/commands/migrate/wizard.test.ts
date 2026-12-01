import { describe, expect, it } from "@effect/vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Exit } from "effect";
import type { SelectOptions, TextOptions } from "../../lib/prompts.ts";
import { captureLog } from "../../test/lib/effect.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { drive } from "./test-helpers.ts";
import { promptForFile, promptForFirebaseHashConfig, promptForSource } from "./wizard.ts";

// The file's own TMPDIR (see src/test/setup.ts), removed after its tests.
const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-wizard-")));
fs.writeFileSync(path.join(workDir, "users.json"), "[]");
fs.writeFileSync(path.join(workDir, "other.csv"), "");
fs.writeFileSync(path.join(workDir, "notes.txt"), "");

describe("promptForSource", () => {
  const ask = (answer: string) =>
    Effect.gen(function* () {
      const asked: SelectOptions<unknown>[] = [];
      const platform = fakePlatform({
        select: async (options) => {
          asked.push(options);
          return answer;
        },
      });
      return { exit: yield* drive(promptForSource(undefined), platform.layer), asked };
    });

  it.effect("is built from the registry, so every platform appears", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { exit, asked } = yield* ask("auth0");

      expect(exit).toEqual(Exit.succeed("auth0"));
      expect(asked[0]?.choices.map((choice) => choice.value)).toEqual([
        "clerk",
        "auth0",
        "authjs",
        "betterauth",
        "firebase",
        "supabase",
        "workos",
      ]);
    }),
  );

  it.effect("labels each choice with the source's display name", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { asked } = yield* ask("clerk");
      expect(asked[0]?.choices.map((choice) => choice.name)).toContain("Better Auth");
    }),
  );

  it.effect("a source already named answers it without asking", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const asked: SelectOptions<unknown>[] = [];
      const platform = fakePlatform({
        select: async (options) => {
          asked.push(options);
          return "auth0";
        },
      });
      const exit = yield* drive(promptForSource("supabase"), platform.layer);

      expect(exit).toEqual(Exit.succeed("supabase"));
      expect(asked).toEqual([]);
    }),
  );
});

describe("promptForFile", () => {
  const ask = (answer: string) =>
    Effect.gen(function* () {
      const asked: TextOptions[] = [];
      const platform = fakePlatform({
        text: async (options) => {
          asked.push(options);
          return answer;
        },
      });
      return { exit: yield* drive(promptForFile(workDir), platform.layer), asked };
    });

  const validate = Effect.gen(function* () {
    const { asked } = yield* ask("users.json");
    return asked[0]?.validate as (value?: string) => string | undefined;
  });

  it.effect("returns the trimmed path", () =>
    Effect.gen(function* () {
      yield* captureLog;
      expect((yield* ask("  users.json  ")).exit).toEqual(Exit.succeed("users.json"));
    }),
  );

  it.effect("accepts an existing JSON or CSV file, relative to the command's directory", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const check = yield* validate;
      expect(check("users.json")).toBeUndefined();
      expect(check("other.csv")).toBeUndefined();
    }),
  );

  it.effect.each([
    ["", /required/],
    ["nope.json", /File not found/],
    ["notes.txt", /\.json or \.csv/],
  ] as const)("rejects %o", ([value, message]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const check = yield* validate;
      expect(check(value)).toMatch(message);
    }),
  );
});

describe("promptForFirebaseHashConfig", () => {
  const ask = (password: string, texts: string[] = []) =>
    Effect.gen(function* () {
      const asked: TextOptions[] = [];
      const masked: TextOptions[] = [];
      const answers = [...texts];
      const platform = fakePlatform({
        password: async (options) => {
          masked.push(options);
          return password;
        },
        text: async (options) => {
          asked.push(options);
          return answers.shift() ?? "";
        },
      });
      return {
        exit: yield* drive(promptForFirebaseHashConfig(), platform.layer),
        asked,
        masked,
      };
    });

  it.effect("collects all four parameters as a set, the signer key masked", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { exit, masked } = yield* ask("SIGNER", ["Bw==", "8", "14"]);

      expect(exit).toEqual(
        Exit.succeed({
          base64_signer_key: "SIGNER",
          base64_salt_separator: "Bw==",
          rounds: 8,
          mem_cost: 14,
        }),
      );
      expect(masked).toHaveLength(1);
    }),
  );

  // An export with no password hashes needs none of them.
  it.effect("stops when the signer key is left blank", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { exit, asked } = yield* ask("");

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(asked).toHaveLength(0);
    }),
  );

  // Clerk refuses a cost above 16: the prompt says so, not the run afterwards.
  it.effect.each([
    ["17", "from 1 to 16"],
    ["0", "from 1 to 16"],
    ["16", undefined],
  ] as const)("a cost of %s is checked at its prompt", ([value, message]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const { asked } = yield* ask("SIGNER", ["Bw==", "8", "14"]);
      const rounds = asked.find((config) => config.message === "rounds");
      const result = rounds?.validate?.(value);
      if (message) expect(result).toContain(message);
      else expect(result).toBeUndefined();
    }),
  );
});
