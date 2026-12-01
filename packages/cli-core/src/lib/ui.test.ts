import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Exit, Fiber, Layer } from "effect";
import { captureUi, frameClose, useCaptureLog } from "../test/lib/stubs.ts";
import { isInsideGutter } from "../startup/log.ts";
import { _resetMode, setMode } from "../startup/mode.ts";
import { Mode } from "./mode.ts";
import { UserAbortError } from "./errors.ts";
import { Log } from "./log.ts";
import { Output } from "./ui.ts";

function layerFor(mode: "human" | "agent") {
  // The legacy intro/outro helpers this delegates to read the global mode,
  // so it has to agree with the Mode service under test.
  setMode(mode);
  return Output.layer.pipe(Layer.provide(Layer.mergeAll(Mode.layer, Log.layer)));
}

const runExit = <A, E>(mode: "human" | "agent", program: Effect.Effect<A, E, Output>) =>
  Effect.runPromiseExit(program.pipe(Effect.provide(layerFor(mode))));

describe("Output", () => {
  const captured = useCaptureLog();
  let ui: ReturnType<typeof captureUi>;

  beforeEach(() => {
    ui = captureUi();
    ui.install();
  });

  afterEach(() => {
    ui.teardown();
    _resetMode();
  });

  describe("printJson", () => {
    test("prints pretty JSON to stdout when --json is set", async () => {
      const exit = await runExit(
        "human",
        Effect.gen(function* () {
          return yield* (yield* Output).printJson([{ a: 1 }], { json: true });
        }),
      );

      expect(exit).toEqual(Exit.succeed(true));
      expect(captured.out).toBe('[\n  {\n    "a": 1\n  }\n]');
    });

    test("prints JSON in agent mode without --json", async () => {
      const exit = await runExit(
        "agent",
        Effect.gen(function* () {
          return yield* (yield* Output).printJson([], { json: undefined });
        }),
      );

      expect(exit).toEqual(Exit.succeed(true));
      expect(captured.out).toBe("[]");
    });

    test("prints nothing for a human without --json", async () => {
      const exit = await runExit(
        "human",
        Effect.gen(function* () {
          return yield* (yield* Output).printJson([], { json: undefined });
        }),
      );

      expect(exit).toEqual(Exit.succeed(false));
      expect(captured.out).toBe("");
    });
  });

  describe("message and warn", () => {
    test("render through the terminal UI", async () => {
      await runExit(
        "human",
        Effect.gen(function* () {
          const output = yield* Output;
          yield* output.message(["line one", "line two"]);
          yield* output.warn("watch out");
        }),
      );

      expect(ui.out).toContain("line one");
      expect(ui.out).toContain("line two");
      expect(ui.out).toContain("watch out");
    });
  });

  describe("blank and info", () => {
    test("write a blank line and an info line to stderr", async () => {
      await runExit(
        "human",
        Effect.gen(function* () {
          const output = yield* Output;
          yield* output.blank;
          yield* output.info("Created My App");
        }),
      );

      expect(captured.err).toBe("\nCreated My App");
    });

    test("keep the gutter prefix inside a frame", async () => {
      await runExit(
        "human",
        Effect.gen(function* () {
          const output = yield* Output;
          yield* output.withGutter("Creating application", output.blank);
        }),
      );

      expect(captured.err).toContain("│");
    });
  });

  describe("nextStepsOutro", () => {
    const steps = Effect.gen(function* () {
      yield* (yield* Output).nextStepsOutro(["Run `clerk env pull`"]);
    });

    test("draws a Next steps block without an intro", async () => {
      await runExit("human", steps);

      expect(ui.out).toContain("Next steps");
      expect(ui.out).toContain("Run `clerk env pull`");
      expect(ui.out).not.toContain("Done");
    });

    test("draws nothing in agent mode", async () => {
      await runExit("agent", steps);

      expect(ui.out).toBe("");
      expect(captured.err).toBe("");
    });
  });

  describe("nextStepsHeader", () => {
    test("draws a Next steps header over the body inside the open frame", async () => {
      await runExit(
        "human",
        Effect.gen(function* () {
          const output = yield* Output;
          yield* output.withGutter(
            "clerk deploy",
            output.nextStepsHeader("  1. Run `clerk env pull`"),
            { outro: () => "Success" },
          );
        }),
      );

      expect(Bun.stripANSI(captured.err)).toContain("│  Next steps\n│    1. Run `clerk env pull`");
      expect(ui.out).toContain("Success");
    });

    test("draws nothing in agent mode", async () => {
      await runExit(
        "agent",
        Effect.gen(function* () {
          yield* (yield* Output).nextStepsHeader("  1. Run `clerk env pull`");
        }),
      );

      expect(captured.err).toBe("");
    });
  });

  describe("printDocument", () => {
    test.each([["human" as const], ["agent" as const]])(
      "writes the document to stdout unchanged (%s mode)",
      async (mode) => {
        await runExit(
          mode,
          Effect.gen(function* () {
            yield* (yield* Output).printDocument("line one\n  line two\n");
          }),
        );

        // The capture stores each write without the newline `log.data` adds.
        expect(captured.stdout).toStrictEqual(["line one\n  line two"]);
        expect(captured.err).toBe("");
      },
    );
  });

  describe("nextSteps", () => {
    test("lists the steps on stderr for a human", async () => {
      await runExit(
        "human",
        Effect.gen(function* () {
          yield* (yield* Output).nextSteps(["Run `clerk doctor`"]);
        }),
      );

      expect(captured.err).toContain("Run");
      expect(captured.err).toContain("clerk doctor");
      expect(captured.out).toBe("");
    });

    test("prints nothing in agent mode", async () => {
      await runExit(
        "agent",
        Effect.gen(function* () {
          yield* (yield* Output).nextSteps(["Run `clerk doctor`"]);
        }),
      );

      expect(captured.err).toBe("");
    });
  });

  describe("withGutter", () => {
    const gutter = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        return yield* (yield* Output).withGutter("Listing applications", effect);
      });

    test("closes with Done on success", async () => {
      await runExit("human", gutter(Effect.succeed(1)));

      expect(ui.out).toContain("Listing applications");
      expect(ui.out).toContain("Done");
    });

    test("closes with next steps built from the result on success", async () => {
      const exit = await runExit(
        "human",
        Effect.gen(function* () {
          return yield* (yield* Output).withGutter(
            "Creating application",
            Effect.succeed("app_1"),
            {
              nextSteps: (id) => [`Run \`clerk link --app ${id}\``],
            },
          );
        }),
      );

      expect(exit).toEqual(Exit.succeed("app_1"));
      expect(ui.out).toContain("Next steps");
      expect(ui.out).toContain("Run `clerk link --app app_1`");
      expect(ui.out).not.toContain("Done");
    });

    test("closes with a message built from the result on success", async () => {
      await runExit(
        "human",
        Effect.gen(function* () {
          return yield* (yield* Output).withGutter(
            "Checking for updates",
            Effect.succeed("2.0.0"),
            {
              outro: (version) => `Successfully updated to ${version}`,
            },
          );
        }),
      );

      expect(ui.out).toContain("Successfully updated to 2.0.0");
      expect(ui.out).not.toContain("Done");
    });

    test.each([
      ["Failed on failure", Effect.fail("boom"), "Failed"],
      ["paused on interruption", Effect.interrupt, "Paused"],
    ])("with next steps, still closes as %s", async (_label, effect, expected) => {
      await runExit(
        "human",
        Effect.gen(function* () {
          return yield* (yield* Output).withGutter("Creating application", effect, {
            nextSteps: () => ["Run `clerk env pull`"],
          });
        }),
      );

      expect(ui.out).toContain(expected);
      expect(ui.out).not.toContain("Next steps");
    });

    test("closes with Failed on failure and keeps the error", async () => {
      const exit = await runExit("human", gutter(Effect.fail("boom")));

      expect(exit).toEqual(Exit.fail("boom"));
      expect(ui.out).toContain("Failed");
    });

    test("closes as paused when interrupted", async () => {
      const exit = await runExit("human", gutter(Effect.interrupt));

      expect(Exit.isFailure(exit)).toBe(true);
      expect(ui.out).toContain("Paused");
      expect(ui.out).not.toContain("Failed");
    });

    test("closes as paused when the user aborts a prompt, and keeps the error", async () => {
      const exit = await runExit("human", gutter(Effect.fail(new UserAbortError())));

      expect(exit).toEqual(Exit.fail(new UserAbortError()));
      expect(ui.out).toContain("Paused");
      expect(ui.out).not.toContain("Failed");
    });

    test.each([
      ["interrupted", Effect.interrupt],
      ["aborted", Effect.fail(new UserAbortError())],
    ])("closes as paused with the given instruction when %s", async (_label, effect) => {
      await runExit(
        "human",
        Effect.gen(function* () {
          return yield* (yield* Output).withGutter("clerk deploy", effect, {
            paused: "Run `clerk deploy` again to continue.",
          });
        }),
      );

      expect(ui.out).toContain("Paused");
      expect(ui.out).toContain("Run `clerk deploy` again to continue.");
      expect(ui.out).not.toContain("Run this command again to continue.");
    });

    test("closes a failure with the word built from its error", async () => {
      const exit = await runExit(
        "human",
        Effect.gen(function* () {
          return yield* (yield* Output).withGutter("clerk deploy", Effect.fail("paused"), {
            failed: (error) => (error === "paused" ? "Paused" : undefined),
          });
        }),
      );

      expect(exit).toEqual(Exit.fail("paused"));
      expect(ui.out).toContain("Paused");
      expect(ui.out).not.toContain("Failed");
    });

    test("closes a failure the word builder declines with Failed", async () => {
      await runExit(
        "human",
        Effect.gen(function* () {
          return yield* (yield* Output).withGutter("clerk deploy", Effect.fail("boom"), {
            failed: () => undefined,
          });
        }),
      );

      expect(ui.out).toContain("Failed");
    });

    test.each<[string, Effect.Effect<never, string | UserAbortError>]>([
      ["fails", Effect.fail("boom")],
      ["is interrupted", Effect.interrupt],
      ["aborts", Effect.fail(new UserAbortError())],
    ])("with leaveOpen, leaves the frame open when the effect %s", async (_label, effect) => {
      await runExit(
        "human",
        Effect.gen(function* () {
          return yield* (yield* Output).withGutter("Signing in", effect, { leaveOpen: true });
        }),
      );

      expect(ui.out).toContain("Signing in");
      expect(frameClose(ui.out)).toBeUndefined();
      // The error that follows prints inside the gutter.
      expect(isInsideGutter()).toBe(true);
    });

    test("with leaveOpen, still closes on success", async () => {
      await runExit(
        "human",
        Effect.gen(function* () {
          return yield* (yield* Output).withGutter("Signing in", Effect.succeed(1), {
            leaveOpen: true,
          });
        }),
      );

      expect(frameClose(ui.out)).toBe("Done");
      expect(isInsideGutter()).toBe(false);
    });

    test("draws nothing in agent mode", async () => {
      await runExit("agent", gutter(Effect.succeed(1)));

      expect(ui.out).toBe("");
    });

    test("draws nothing for a human with --json", async () => {
      const exit = await runExit(
        "human",
        Effect.gen(function* () {
          return yield* (yield* Output).withGutter("Listing applications", Effect.succeed(1), {
            json: true,
          });
        }),
      );

      expect(exit).toEqual(Exit.succeed(1));
      expect(ui.out).toBe("");
    });

    test("runs inside an enclosing frame without opening another", async () => {
      const exit = await runExit(
        "human",
        Effect.gen(function* () {
          const output = yield* Output;
          return yield* output.withGutter(
            "Outer frame",
            output.withGutter("Inner frame", Effect.succeed("app_1"), {
              nextSteps: () => ["Run `clerk env pull`"],
            }),
          );
        }),
      );

      expect(exit).toEqual(Exit.succeed("app_1"));
      expect(ui.out).toContain("Outer frame");
      expect(ui.out).not.toContain("Inner frame");
      expect(ui.out).not.toContain("Next steps");
      expect(ui.out.match(/Done/g)).toHaveLength(1);
    });

    test("with nested, draws its own frame inside an enclosing one", async () => {
      await runExit(
        "human",
        Effect.gen(function* () {
          const output = yield* Output;
          return yield* output.withGutter(
            "Outer frame",
            output.withGutter("Inner frame", Effect.succeed(1), { nested: true }),
            { outro: () => "Outer done" },
          );
        }),
      );

      const out = Bun.stripANSI(ui.out);
      expect(out).toContain("Outer frame");
      expect(out).toContain("Inner frame");
      expect(out.match(/^└ {2}.*$/gm)).toStrictEqual(["└  Done", "└  Outer done"]);
      expect(isInsideGutter()).toBe(false);
    });

    const inner = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Output.use((output) => output.withGutter("Inner frame", effect, { nested: true }));

    test.each<[string, Effect.Effect<void, never, Output>, string[]]>([
      ["nothing follows the nested frame", inner(Effect.void), ["└  Done"]],
      ["nothing follows two levels of nesting", inner(inner(Effect.void)), ["└  Done"]],
      [
        "a line follows the nested frame",
        Effect.andThen(
          inner(Effect.void),
          Output.use((output) => output.info("after")),
        ),
        ["└  Done", "└  Done"],
      ],
      [
        "the nested frame failed and was recovered",
        Effect.ignore(inner(Effect.fail("boom"))),
        ["└  Failed", "└  Done"],
      ],
    ])("closes the enclosing frame as needed when %s", async (_, body, closes) => {
      await runExit(
        "human",
        Output.use((output) => output.withGutter("Outer frame", body)),
      );

      // Frames and log lines go to separate buffers here; the frames are in this one.
      expect(Array.from(Bun.stripANSI(ui.out).match(/^└ {2}.*$/gm) ?? [])).toStrictEqual(closes);
      expect(isInsideGutter()).toBe(false);
    });
  });

  describe("intro and outro", () => {
    test("open a frame that gutter-prefixes lines until it is closed", async () => {
      await runExit(
        "human",
        Effect.gen(function* () {
          const output = yield* Output;
          yield* output.intro("Setting up Clerk");
          yield* output.info("inside");
          yield* output.outro("Done");
          yield* output.info("outside");
        }),
      );

      expect(ui.out).toContain("Setting up Clerk");
      expect(ui.out).toContain("Done");
      expect(captured.err).toBe("\u001b[2m│\u001b[0m  inside\noutside");
    });

    test("draw nothing in agent mode", async () => {
      await runExit(
        "agent",
        Effect.gen(function* () {
          const output = yield* Output;
          yield* output.intro("Setting up Clerk");
          yield* output.outro("Done");
        }),
      );

      expect(ui.out).toBe("");
    });
  });

  describe("withSpinner", () => {
    const spin = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        return yield* (yield* Output).withSpinner("Fetching applications...", effect);
      });

    test("stops with the message minus its ellipsis on success", async () => {
      const exit = await runExit("human", spin(Effect.succeed(42)));

      expect(exit).toEqual(Exit.succeed(42));
      expect(ui.out).toContain("Fetching applications");
      expect(ui.out).not.toContain("Failed");
    });

    test("shows Failed when the effect fails", async () => {
      const exit = await runExit("human", spin(Effect.fail("boom")));

      expect(exit).toEqual(Exit.fail("boom"));
      expect(ui.out).toContain("Failed");
    });

    test("stops as Canceled, not Failed, when interrupted, as clack's SIGINT handler does", async () => {
      const exit = await runExit(
        "human",
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(spin(Effect.never));
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(fiber);
        }),
      );

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(ui.out).toMatch(/■\S*\s+Canceled\n/);
      expect(ui.out).not.toContain("◇");
      expect(ui.out).not.toContain("Failed");
    });

    test("stops with the message, not Failed or Canceled, when the user aborts", async () => {
      const abort = new UserAbortError();
      const exit = await runExit("human", spin(Effect.fail(abort)));

      expect(exit).toEqual(Exit.fail(abort));
      expect(ui.out).toMatch(/◇\S*\s+Fetching applications\n/);
      expect(ui.out).not.toContain("Canceled");
      expect(ui.out).not.toContain("Failed");
    });

    test("stops with doneMessage on success when given", async () => {
      await runExit(
        "human",
        Effect.gen(function* () {
          return yield* (yield* Output).withSpinner("Installing clerk@2.0.0...", Effect.void, {
            doneMessage: "Updated npm: /usr/local/bin/clerk",
          });
        }),
      );

      expect(ui.out).toContain("Updated npm: /usr/local/bin/clerk");
    });

    test("stops as Canceled, not with doneMessage, when interrupted", async () => {
      await runExit(
        "human",
        Effect.gen(function* () {
          const output = yield* Output;
          const fiber = yield* Effect.forkChild(
            output.withSpinner("Installing clerk@2.0.0...", Effect.never, {
              doneMessage: "Updated npm: /usr/local/bin/clerk",
            }),
          );
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(fiber);
        }),
      );

      expect(ui.out).toMatch(/■\S*\s+Canceled\n/);
      expect(ui.out).not.toContain("Updated npm");
    });

    test("draws nothing in agent mode", async () => {
      await runExit("agent", spin(Effect.succeed(1)));

      expect(ui.out).toBe("");
    });

    test("draws on the UI stream for a human with --json, leaving stdout pure JSON", async () => {
      const exit = await runExit(
        "human",
        Effect.gen(function* () {
          const output = yield* Output;
          const apps = yield* output.withSpinner("Fetching applications...", Effect.succeed([1]));
          return yield* output.printJson(apps, { json: true });
        }),
      );

      expect(exit).toEqual(Exit.succeed(true));
      expect(ui.out).toContain("Fetching applications");
      expect(captured.out).toBe("[\n  1\n]");
    });

    describe("transient", () => {
      const transient = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          return yield* (yield* Output).withSpinner("Inspecting your project...", effect, {
            transient: true,
          });
        });

      test.each([
        ["a finished step is cleared", Effect.void, false],
        ["an aborted step keeps its message", Effect.fail(new UserAbortError()), true],
      ] as const)("once drawn, %s", async (_, end, kept) => {
        await runExit(
          "human",
          transient(
            Effect.andThen(
              Effect.promise(() => Bun.sleep(400)),
              end,
            ),
          ),
        );

        expect(ui.out.includes("◇  Inspecting your project\n")).toBe(kept);
      });

      test("draws nothing for an effect that finishes quickly", async () => {
        const exit = await runExit("human", transient(Effect.succeed(1)));

        expect(exit).toEqual(Exit.succeed(1));
        expect(ui.out).toBe("");
      });

      test("draws the message once the effect runs long, and keeps no done line", async () => {
        await runExit("human", transient(Effect.promise(() => Bun.sleep(400))));

        expect(ui.out).toContain("Inspecting your project");
        expect(ui.out).not.toContain("Failed");
      });

      test("shows Failed when a long-running effect fails", async () => {
        const exit = await runExit(
          "human",
          transient(
            Effect.andThen(
              Effect.promise(() => Bun.sleep(400)),
              Effect.fail("boom"),
            ),
          ),
        );

        expect(exit).toEqual(Exit.fail("boom"));
        expect(ui.out).toContain("Failed");
      });

      test("keeps the message, not Failed, when a long-running effect is aborted", async () => {
        const abort = new UserAbortError();
        const exit = await runExit(
          "human",
          transient(
            Effect.andThen(
              Effect.promise(() => Bun.sleep(400)),
              Effect.fail(abort),
            ),
          ),
        );

        expect(exit).toEqual(Exit.fail(abort));
        expect(ui.out).toContain("Inspecting your project");
        expect(ui.out).not.toContain("Failed");
      });

      test("stops as Canceled, not Failed, when a long-running effect is interrupted", async () => {
        await runExit(
          "human",
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(transient(Effect.never));
            yield* Effect.promise(() => Bun.sleep(400));
            yield* Fiber.interrupt(fiber);
          }),
        );

        expect(ui.out).toMatch(/■\S*\s+Canceled\n/);
        expect(ui.out).not.toContain("Failed");
      });

      test("draws nothing when interrupted before the spinner shows", async () => {
        await runExit(
          "human",
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(transient(Effect.never));
            yield* Effect.yieldNow;
            yield* Fiber.interrupt(fiber);
          }),
        );

        expect(ui.out).toBe("");
      });
    });
  });

  describe("spinner", () => {
    test("stays on screen across effects until it is stopped", async () => {
      await runExit(
        "human",
        Effect.gen(function* () {
          const spinner = yield* (yield* Output).spinner("Inspecting your project...", {
            transient: true,
          });
          yield* Effect.promise(() => Bun.sleep(400));
          yield* spinner.stop;
          // A stopped spinner stays stopped.
          yield* spinner.fail;
        }),
      );

      expect(ui.out).toContain("Inspecting your project");
      expect(ui.out).not.toContain("Failed");
    });

    test("cancel stops a transient spinner with its message, not Failed", async () => {
      await runExit(
        "human",
        Effect.gen(function* () {
          const spinner = yield* (yield* Output).spinner("Inspecting your project...", {
            transient: true,
          });
          yield* Effect.promise(() => Bun.sleep(400));
          yield* spinner.cancel;
        }),
      );

      expect(ui.out).toContain("Inspecting your project");
      expect(ui.out).not.toContain("Failed");
    });

    test("fail shows Failed", async () => {
      await runExit(
        "human",
        Effect.gen(function* () {
          const spinner = yield* (yield* Output).spinner("Inspecting your project...");
          yield* spinner.fail;
        }),
      );

      expect(ui.out).toContain("Failed");
    });

    test("draws nothing in agent mode", async () => {
      await runExit(
        "agent",
        Effect.gen(function* () {
          const spinner = yield* (yield* Output).spinner("Inspecting your project...");
          yield* spinner.fail;
        }),
      );

      expect(ui.out).toBe("");
    });
  });

  describe("withProgress", () => {
    let isTTY: boolean | undefined;

    beforeEach(() => {
      isTTY = process.stderr.isTTY;
    });

    afterEach(() => {
      process.stderr.isTTY = isTTY as boolean;
    });

    const display = {
      initial: 0,
      render: (done: number, { tty }: { tty: boolean }) => [
        `bar ${done}`,
        `${tty ? "tty" : "log"} ${done}/10`,
      ],
      milestone: (done: number) => Math.floor(done / 5),
    };

    const countTo = (n: number) =>
      Effect.gen(function* () {
        return yield* (yield* Output).withProgress(display, (update) =>
          Effect.gen(function* () {
            for (let done = 1; done <= n; done++) yield* update(done);
            return n;
          }),
        );
      });

    test("draws nothing in agent mode", async () => {
      const exit = await runExit("agent", countTo(10));

      expect(exit).toEqual(Exit.succeed(10));
      expect(captured.err).toBe("");
    });

    test("without a terminal, prints the last line at each milestone", async () => {
      process.stderr.isTTY = false;

      await runExit("human", countTo(10));

      // The first draw, each milestone, and the final draw.
      expect(captured.err.split("\n").filter(Boolean)).toEqual([
        "log 0/10",
        "log 5/10",
        "log 10/10",
        "log 10/10",
      ]);
    });

    test("at a terminal, redraws every line in place", async () => {
      process.stderr.isTTY = true;

      await runExit("human", countTo(10));

      // The first draw, then the final one; the updates between come inside
      // the redraw interval, which the clock has not moved past.
      expect(captured.err.split("\n").filter(Boolean)).toEqual([
        "\r\x1b[2Kbar 0",
        "\x1b[2Ktty 0/10",
        "\x1b[2A\r\x1b[2Kbar 10",
        "\x1b[2Ktty 10/10",
      ]);
    });
  });

  describe("withUpdatingSpinner", () => {
    const spin = <A, E>(
      use: (update: (message: string) => Effect.Effect<void>) => Effect.Effect<A, E>,
    ) =>
      Effect.gen(function* () {
        return yield* (yield* Output).withUpdatingSpinner("Verifying DNS records...", use);
      });

    test("shows each updated message and stops with the original one", async () => {
      const exit = await runExit(
        "human",
        spin((update) =>
          update("Verifying DNS records... retrying in 3s").pipe(
            // The spinner redraws on an interval, so give it a frame.
            Effect.andThen(Effect.promise(() => Bun.sleep(200))),
            Effect.as(7),
          ),
        ),
      );

      expect(exit).toEqual(Exit.succeed(7));
      expect(ui.out).toContain("retrying in 3s");
      expect(ui.out).toContain("Verifying DNS records");
      expect(ui.out).not.toContain("Failed");
    });

    test("shows Failed when the effect fails", async () => {
      const exit = await runExit(
        "human",
        spin(() => Effect.fail("boom")),
      );

      expect(exit).toEqual(Exit.fail("boom"));
      expect(ui.out).toContain("Failed");
    });

    test("draws nothing in agent mode, and updates are no-ops", async () => {
      const exit = await runExit(
        "agent",
        spin((update) => Effect.as(update("retrying in 3s"), 1)),
      );

      expect(exit).toEqual(Exit.succeed(1));
      expect(ui.out).toBe("");
    });
  });
});
