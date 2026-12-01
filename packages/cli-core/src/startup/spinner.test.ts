import { Writable } from "node:stream";
import { test, expect, beforeEach, afterEach } from "vitest";
import { isInsideGutter } from "./log.ts";
import { setMode } from "./mode.ts";
import { setUiOutput } from "./ui.ts";

// Spinners only render for humans; the mode is process state, and this file runs in its own process.
setMode("human");

// ── UI capture ───────────────────────────────────────────────────────────────

let chunks: string[] = [];

beforeEach(() => {
  chunks = [];
  setUiOutput(
    new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
        callback();
      },
    }),
  );
});

afterEach(() => setUiOutput(undefined));

const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";

const SGR = new RegExp(String.raw`\x1b\[[0-9:;]*m`, "g");

/** What was drawn, without color. */
const drawn = () => chunks.join("").replace(SGR, "");

const { intro, outro, pausedOutro, bar, createSpinner } = await import("./spinner.ts");
const { UserAbortError } = await import("./errors.ts");

/**
 * Run `fn` under a spinner its owner ends, the way `Output.withSpinner` does.
 */
async function withSpinner<T>(
  message: string,
  fn: (controls: { update(message: string): void }) => Promise<T>,
  doneMessage?: string | null,
): Promise<T> {
  const s = createSpinner(message, doneMessage);
  try {
    const result = await fn({ update: s.update });
    s.stop();
    return result;
  } catch (error) {
    s.fail(error);
    throw error;
  }
}

test("intro draws the title after the opening bracket and pushes the gutter prefix", async () => {
  expect(isInsideGutter()).toBe(false);
  intro("Welcome");
  expect(drawn()).toBe("┌  Welcome\n");
  expect(isInsideGutter()).toBe(true);
  // Cleanup so other tests don't see prefix leak
  await outro("Done");
  expect(isInsideGutter()).toBe(false);
});

test("outro draws the label after the closing bracket and pops the gutter prefix", async () => {
  intro("Hello");
  expect(isInsideGutter()).toBe(true);
  chunks = [];
  await outro("All done");
  expect(drawn()).toBe("│\n└  All done\n\n");
  expect(isInsideGutter()).toBe(false);
});

test("outro without a label closes with Done", async () => {
  intro("Hello");
  chunks = [];
  await outro();
  expect(drawn()).toBe("│\n└  Done\n\n");
});

test("outro with string[] renders a Next steps block instead of a label", async () => {
  intro("Hello");
  await outro(["Run `clerk dev`", "Open the dashboard"]);

  expect(isInsideGutter()).toBe(false);
  const output = drawn();
  expect(output).toContain("Next steps");
  expect(output).toContain("Run `clerk dev`");
  expect(output).toContain("Open the dashboard");
  expect(output).not.toContain("Done");
});

test("pausedOutro renders Paused with resume instructions and pops the gutter prefix", () => {
  intro("Hello");
  pausedOutro("Run this command again to continue.");

  expect(isInsideGutter()).toBe(false);
  const output = drawn();
  expect(output).toContain("└  Paused");
  expect(output).toContain("Run this command again to continue.");
});

test("bar() writes a single │ line", () => {
  bar();
  expect(drawn()).toBe("│\n");
});

test("createSpinner draws under a bar, runs fn, and stops with a done line", async () => {
  const result = await withSpinner("Loading...", async () => 42);

  expect(result).toBe(42);
  const output = drawn();
  expect(output.startsWith(`${HIDE_CURSOR}│\n`)).toBe(true);
  // Default doneMessage trims trailing "..."
  expect(output.endsWith(`◇  Loading\n${SHOW_CURSOR}`)).toBe(true);
});

test("createSpinner uses an explicit doneMessage when provided", async () => {
  await withSpinner("Fetching...", async () => undefined, "Fetched");

  expect(drawn().endsWith(`◇  Fetched\n${SHOW_CURSOR}`)).toBe(true);
});

test("createSpinner lets callbacks update the active spinner message", async () => {
  await withSpinner("Checking status...", async ({ update }) => {
    update("Checking status... Retrying in 5");
    await Bun.sleep(120);
  });

  expect(drawn()).toContain("Checking status... Retrying in 5");
});

test("createSpinner stops as Failed and rethrows when fn throws", async () => {
  const boom = new Error("kaboom");
  await expect(
    withSpinner("Working...", async () => {
      throw boom;
    }),
  ).rejects.toBe(boom);

  expect(drawn().endsWith(`▲  Failed\n${SHOW_CURSOR}`)).toBe(true);
});

test("createSpinner keeps the step's message when a prompt under it is cancelled", async () => {
  await expect(
    withSpinner("Working...", async () => {
      throw new UserAbortError();
    }),
  ).rejects.toBeInstanceOf(UserAbortError);

  expect(drawn().endsWith(`◇  Working\n${SHOW_CURSOR}`)).toBe(true);
});

test.each([
  { outcome: "success", error: undefined },
  { outcome: "failure", error: new Error("check failed") },
  { outcome: "cancellation", error: new UserAbortError() },
])(
  "fast transient checks settle without flashing or leaving a pending spinner on $outcome",
  async ({ error }) => {
    const result = withSpinner(
      "Checking...",
      async ({ update }) => {
        update("Checking another detail...");
        if (error) throw error;
        return 42;
      },
      null,
    );
    if (error) await expect(result).rejects.toBe(error);
    else expect(await result).toBe(42);
    expect(drawn()).toBe("");
    await Bun.sleep(300);
    expect(drawn()).toBe("");
  },
);

test("slower transient checks show the latest message without a bar, and clear on completion", async () => {
  const result = await withSpinner(
    "Checking...",
    async ({ update }) => {
      update("Waiting for the server...");
      expect(drawn()).toBe("");
      await Bun.sleep(400);
      expect(drawn()).toContain("Waiting for the server");
      expect(drawn()).not.toContain("│");
      update("Reading the response...");
      return 42;
    },
    null,
  );
  expect(result).toBe(42);
  // Cleared: no done line, just the cursor back.
  expect(drawn()).not.toContain("◇");
  expect(drawn().endsWith(`\x1b[1G\x1b[J${SHOW_CURSOR}`)).toBe(true);
});

test.each([
  { outcome: "failure", error: new Error("check failed"), completion: /▲ {2}Failed\n/ },
  { outcome: "cancellation", error: new UserAbortError(), completion: /◇ {2}Checking\n/ },
])("visible transient checks clean up and propagate $outcome", async ({ error, completion }) => {
  await expect(
    withSpinner(
      "Checking...",
      async () => {
        await Bun.sleep(400);
        throw error;
      },
      null,
    ),
  ).rejects.toBe(error);
  expect(drawn()).toContain("Checking");
  expect(drawn()).toMatch(completion);
});

test("interrupt stops a drawn spinner as Canceled", () => {
  const s = createSpinner("Uploading...");
  s.interrupt();
  expect(drawn().endsWith(`■  Canceled\n${SHOW_CURSOR}`)).toBe(true);
});
