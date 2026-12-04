import { afterEach, describe, expect, test } from "bun:test";
import { type Effect, Exit } from "effect";
import type { MainServices } from "./runtime.ts";
import { _resetMode } from "../startup/mode.ts";
import { runCommandEffect } from "../test/lib/command.ts";
import { fakePlatform } from "../test/lib/platform.ts";
import { useCaptureLog } from "../test/lib/stubs.ts";
import { classifyUnlinkedFolder, notLinkedMessage } from "./unlinked-advice.ts";

const FOLDER = "/projects/my-app";
const BREADCRUMB_PATH = `${FOLDER}/.clerk/keyless.json`;
const SDK_FILE_PATH = `${FOLDER}/.clerk/.tmp/keyless.json`;

const INIT_BREADCRUMB = JSON.stringify({
  claimToken: "tok_init",
  createdAt: "2026-11-02T00:00:00.000Z",
});

const SDK_FILE = JSON.stringify({
  claimUrl: "https://dashboard.clerk.com/apps/claim?token=tok_sdk",
  publishableKey: "pk_test_sdk",
  secretKey: "sk_test_sdk",
});

/**
 * Run `program` over a folder holding `files`, returning its value and the files afterwards.
 */
async function run<A>(
  program: Effect.Effect<A, never, MainServices>,
  files: Record<string, string> = {},
) {
  const platform = fakePlatform({ files });
  const exit = await runCommandEffect(program, platform.layer, "agent");
  if (!Exit.isSuccess(exit)) throw new Error(`failed: ${String(exit.cause)}`);
  return { value: exit.value, files: platform.files };
}

const classify = (files: Record<string, string> = {}) => run(classifyUnlinkedFolder(FOLDER), files);

afterEach(() => {
  _resetMode();
});

describe("classifyUnlinkedFolder", () => {
  useCaptureLog();

  test("a folder with neither keyless file is plain", async () => {
    expect((await classify()).value).toBe("plain");
  });

  test("a clerk init breadcrumb with a claim token is init_app", async () => {
    expect((await classify({ [BREADCRUMB_PATH]: INIT_BREADCRUMB })).value).toBe("init_app");
  });

  test("an SDK keyless file with an https claim link and no breadcrumb is sdk_app", async () => {
    expect((await classify({ [SDK_FILE_PATH]: SDK_FILE })).value).toBe("sdk_app");
  });

  test.each([
    ["no claim link", "{}"],
    ["a non-https claim link", JSON.stringify({ claimUrl: "javascript:alert(1)" })],
    ["malformed JSON", '{"claimUrl": "https://dash'],
  ])(
    "an SDK keyless file with %s is plain, because clerk open has nothing to open",
    async (_label, content) => {
      const { value, files } = await classify({ [SDK_FILE_PATH]: content });

      expect(value).toBe("plain");
      expect(files[SDK_FILE_PATH]).toBe(content);
    },
  );

  test("the breadcrumb wins when both files exist, because clerk link can claim it", async () => {
    const { value } = await classify({
      [BREADCRUMB_PATH]: INIT_BREADCRUMB,
      [SDK_FILE_PATH]: SDK_FILE,
    });

    expect(value).toBe("init_app");
  });

  test("a malformed breadcrumb is left on disk and does not count as init_app", async () => {
    const malformed = JSON.stringify({ unexpected: true });
    const { value, files } = await classify({ [BREADCRUMB_PATH]: malformed });

    expect(value).toBe("plain");
    expect(files[BREADCRUMB_PATH]).toBe(malformed);
  });
});

describe("notLinkedMessage", () => {
  useCaptureLog();

  test("plain keeps today's text with the caller's rerun command", async () => {
    expect((await run(notLinkedMessage(FOLDER, "clerk deploy status"))).value).toBe(
      "No Clerk project linked to this directory. Run `clerk link`, then rerun `clerk deploy status`.",
    );
  });

  test("init_app says clerk link claims the app", async () => {
    const { value } = await run(notLinkedMessage(FOLDER, "clerk deploy"), {
      [BREADCRUMB_PATH]: INIT_BREADCRUMB,
    });

    expect(value).toBe(
      "This folder holds a claim token a signed-out `clerk init` wrote to `.clerk/keyless.json`. " +
        "If no account owns that application yet, `clerk link` claims it into your account. " +
        "Run `clerk link` to link this folder, then rerun `clerk deploy`.",
    );
  });

  test("sdk_app says a person claims it with clerk open first", async () => {
    const { value } = await run(notLinkedMessage(FOLDER, "clerk deploy"), {
      [SDK_FILE_PATH]: SDK_FILE,
    });

    expect(value).toBe(
      "This folder holds a claim link a Clerk SDK wrote to `.clerk/.tmp/keyless.json`. " +
        "If no account owns that application yet, a person must run `clerk open` to claim it in the Dashboard. " +
        "Then run `clerk link` and choose it (agents: `clerk auth login` if needed, then `clerk apps list --json` and `clerk link --app <app_id>`), " +
        "then rerun `clerk deploy`.",
    );
  });
});
