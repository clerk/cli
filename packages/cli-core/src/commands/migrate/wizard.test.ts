import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Exit } from "effect";
import type { SelectOptions, TextOptions } from "../../lib/prompts.ts";
import { _resetMode } from "../../startup/mode.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import { driveEffect } from "./test-helpers.ts";
import { promptForFile, promptForFirebaseHashConfig, promptForSource } from "./wizard.ts";

useCaptureLog();

let workDir: string;

beforeAll(() => {
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-wizard-")));
  fs.writeFileSync(path.join(workDir, "users.json"), "[]");
  fs.writeFileSync(path.join(workDir, "other.csv"), "");
  fs.writeFileSync(path.join(workDir, "notes.txt"), "");
});

afterAll(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

afterEach(() => {
  _resetMode();
});

describe("promptForSource", () => {
  const ask = async (answer: string) => {
    const asked: SelectOptions<unknown>[] = [];
    const platform = fakePlatform({
      select: async (options) => {
        asked.push(options);
        return answer;
      },
    });
    return { exit: await driveEffect(promptForSource(undefined), platform.layer), asked };
  };

  test("is built from the registry, so every platform appears", async () => {
    const { exit, asked } = await ask("auth0");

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
  });

  test("labels each choice with the source's display name", async () => {
    const { asked } = await ask("clerk");
    expect(asked[0]?.choices.map((choice) => choice.name)).toContain("Better Auth");
  });

  test("a source already named answers it without asking", async () => {
    const asked: SelectOptions<unknown>[] = [];
    const platform = fakePlatform({
      select: async (options) => {
        asked.push(options);
        return "auth0";
      },
    });
    const exit = await driveEffect(promptForSource("supabase"), platform.layer);

    expect(exit).toEqual(Exit.succeed("supabase"));
    expect(asked).toEqual([]);
  });
});

describe("promptForFile", () => {
  const ask = async (answer: string) => {
    const asked: TextOptions[] = [];
    const platform = fakePlatform({
      text: async (options) => {
        asked.push(options);
        return answer;
      },
    });
    return { exit: await driveEffect(promptForFile(workDir), platform.layer), asked };
  };

  const validate = async () => {
    const { asked } = await ask("users.json");
    return asked[0]?.validate as (value?: string) => string | undefined;
  };

  test("returns the trimmed path", async () => {
    expect((await ask("  users.json  ")).exit).toEqual(Exit.succeed("users.json"));
  });

  test("accepts an existing JSON or CSV file, relative to the command's directory", async () => {
    const check = await validate();
    expect(check("users.json")).toBeUndefined();
    expect(check("other.csv")).toBeUndefined();
  });

  test.each([
    ["", /required/],
    ["nope.json", /File not found/],
    ["notes.txt", /\.json or \.csv/],
  ])("rejects %p", async (value, message) => {
    const check = await validate();
    expect(check(value)).toMatch(message);
  });
});

describe("promptForFirebaseHashConfig", () => {
  const ask = async (password: string, texts: string[] = []) => {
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
      exit: await driveEffect(promptForFirebaseHashConfig(), platform.layer),
      asked,
      masked,
    };
  };

  test("collects all four parameters as a set, the signer key masked", async () => {
    const { exit, masked } = await ask("SIGNER", ["Bw==", "8", "14"]);

    expect(exit).toEqual(
      Exit.succeed({
        base64_signer_key: "SIGNER",
        base64_salt_separator: "Bw==",
        rounds: 8,
        mem_cost: 14,
      }),
    );
    expect(masked).toHaveLength(1);
  });

  // An export with no password hashes needs none of them.
  test("stops when the signer key is left blank", async () => {
    const { exit, asked } = await ask("");

    expect(exit).toEqual(Exit.succeed(undefined));
    expect(asked).toHaveLength(0);
  });

  // Clerk refuses a cost above 16: the prompt says so, not the run afterwards.
  test.each([
    ["17", "from 1 to 16"],
    ["0", "from 1 to 16"],
    ["16", undefined],
  ])("a cost of %s is checked at its prompt", async (value, message) => {
    const { asked } = await ask("SIGNER", ["Bw==", "8", "14"]);
    const rounds = asked.find((config) => config.message === "rounds");
    const result = rounds?.validate?.(value);
    if (message) expect(result).toContain(message);
    else expect(result).toBeUndefined();
  });
});
