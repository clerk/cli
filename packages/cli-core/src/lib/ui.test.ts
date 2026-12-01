import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Layer } from "effect";
import { captureLog, captureUi, forceMode } from "../test/lib/effect.ts";
import { isInsideGutter } from "../startup/log.ts";
import { Mode } from "./mode.ts";
import { UserAbortError } from "./errors.ts";
import { Log } from "./log.ts";
import { Output, type ProgressStream } from "./ui.ts";

/**
 * What closed the last frame in captured UI output: the text after its `└`
 * ("Done", "Next steps", "Paused"), or `undefined` when the frame was left
 * open.
 */
const frameClose = (out: string): string | undefined =>
  Array.from(Bun.stripANSI(out).matchAll(/^└ {2}(.*)$/gm)).at(-1)?.[1];

/**
 * Runs `program` over Output in `mode`, drawing progress displays on
 * `stderr` when given. The legacy intro/outro helpers Output delegates to read
 * the global mode, so it is forced for the test's scope to agree with the
 * Mode service under test.
 */
const runExit = <A, E>(
  mode: "human" | "agent",
  program: Effect.Effect<A, E, Output>,
  stderr?: ProgressStream,
) =>
  // Not `Effect.fn`: its span would annotate the failures the tests compare.
  Effect.gen(function* () {
    yield* forceMode(mode);
    const output = stderr ? Output.layerFrom(stderr) : Output.layer;
    return yield* Effect.exit(
      program.pipe(
        Effect.provide(output.pipe(Layer.provide(Layer.mergeAll(Mode.layer, Log.layer)))),
      ),
    );
  });

describe("Output", () => {
  describe("printJson", () => {
    it.effect("prints pretty JSON to stdout when --json is set", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* captureUi;
        const exit = yield* runExit(
          "human",
          Effect.gen(function* () {
            return yield* (yield* Output).printJson([{ a: 1 }], { json: true });
          }),
        );

        expect(exit).toEqual(Exit.succeed(true));
        expect(captured.out).toBe('[\n  {\n    "a": 1\n  }\n]');
      }),
    );

    it.effect("prints JSON in agent mode without --json", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* captureUi;
        const exit = yield* runExit(
          "agent",
          Effect.gen(function* () {
            return yield* (yield* Output).printJson([], { json: undefined });
          }),
        );

        expect(exit).toEqual(Exit.succeed(true));
        expect(captured.out).toBe("[]");
      }),
    );

    it.effect("prints nothing for a human without --json", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* captureUi;
        const exit = yield* runExit(
          "human",
          Effect.gen(function* () {
            return yield* (yield* Output).printJson([], { json: undefined });
          }),
        );

        expect(exit).toEqual(Exit.succeed(false));
        expect(captured.out).toBe("");
      }),
    );
  });

  describe("message and warn", () => {
    it.effect("render through the terminal UI", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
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
      }),
    );
  });

  describe("blank and info", () => {
    it.effect("write a blank line and an info line to stderr", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* captureUi;
        yield* runExit(
          "human",
          Effect.gen(function* () {
            const output = yield* Output;
            yield* output.blank;
            yield* output.info("Created My App");
          }),
        );

        expect(captured.err).toBe("\nCreated My App");
      }),
    );

    it.effect("keep the gutter prefix inside a frame", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* captureUi;
        yield* runExit(
          "human",
          Effect.gen(function* () {
            const output = yield* Output;
            yield* output.withGutter("Creating application", output.blank);
          }),
        );

        expect(captured.err).toContain("│");
      }),
    );
  });

  describe("nextStepsOutro", () => {
    const steps = Effect.gen(function* () {
      yield* (yield* Output).nextStepsOutro(["Run `clerk env pull`"]);
    });

    it.effect("draws a Next steps block without an intro", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit("human", steps);

        expect(ui.out).toContain("Next steps");
        expect(ui.out).toContain("Run `clerk env pull`");
        expect(ui.out).not.toContain("Done");
      }),
    );

    it.effect("draws nothing in agent mode", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit("agent", steps);

        expect(ui.out).toBe("");
        expect(captured.err).toBe("");
      }),
    );
  });

  describe("nextStepsHeader", () => {
    it.effect("draws a Next steps header over the body inside the open frame", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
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

        expect(Bun.stripANSI(captured.err)).toContain(
          "│  Next steps\n│    1. Run `clerk env pull`",
        );
        expect(ui.out).toContain("Success");
      }),
    );

    it.effect("draws nothing in agent mode", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* captureUi;
        yield* runExit(
          "agent",
          Effect.gen(function* () {
            yield* (yield* Output).nextStepsHeader("  1. Run `clerk env pull`");
          }),
        );

        expect(captured.err).toBe("");
      }),
    );
  });

  describe("printDocument", () => {
    it.effect.each<["human" | "agent"]>([["human"], ["agent"]])(
      "writes the document to stdout unchanged (%s mode)",
      ([mode]) =>
        Effect.gen(function* () {
          const captured = yield* captureLog;
          yield* captureUi;
          yield* runExit(
            mode,
            Effect.gen(function* () {
              yield* (yield* Output).printDocument("line one\n  line two\n");
            }),
          );

          // The capture stores each write without the newline `log.data` adds.
          expect(captured.stdout).toStrictEqual(["line one\n  line two"]);
          expect(captured.err).toBe("");
        }),
    );
  });

  describe("nextSteps", () => {
    it.effect("lists the steps on stderr for a human", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* captureUi;
        yield* runExit(
          "human",
          Effect.gen(function* () {
            yield* (yield* Output).nextSteps(["Run `clerk doctor`"]);
          }),
        );

        expect(captured.err).toContain("Run");
        expect(captured.err).toContain("clerk doctor");
        expect(captured.out).toBe("");
      }),
    );

    it.effect("prints nothing in agent mode", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* captureUi;
        yield* runExit(
          "agent",
          Effect.gen(function* () {
            yield* (yield* Output).nextSteps(["Run `clerk doctor`"]);
          }),
        );

        expect(captured.err).toBe("");
      }),
    );
  });

  describe("withGutter", () => {
    const gutter = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        return yield* (yield* Output).withGutter("Listing applications", effect);
      });

    it.effect("closes with Done on success", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit("human", gutter(Effect.succeed(1)));

        expect(ui.out).toContain("Listing applications");
        expect(ui.out).toContain("Done");
      }),
    );

    it.effect("closes with next steps built from the result on success", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        const exit = yield* runExit(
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
      }),
    );

    it.effect("closes with a message built from the result on success", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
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
      }),
    );

    it.effect.each<[string, Effect.Effect<never, string>, string]>([
      ["Failed on failure", Effect.fail("boom"), "Failed"],
      ["paused on interruption", Effect.interrupt, "Paused"],
    ])("with next steps, still closes as %s", ([_label, effect, expected]) =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
          "human",
          Effect.gen(function* () {
            return yield* (yield* Output).withGutter("Creating application", effect, {
              nextSteps: () => ["Run `clerk env pull`"],
            });
          }),
        );

        expect(ui.out).toContain(expected);
        expect(ui.out).not.toContain("Next steps");
      }),
    );

    it.effect("closes with Failed on failure and keeps the error", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        const exit = yield* runExit("human", gutter(Effect.fail("boom")));

        expect(exit).toEqual(Exit.fail("boom"));
        expect(ui.out).toContain("Failed");
      }),
    );

    it.effect("closes as paused when interrupted", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        const exit = yield* runExit("human", gutter(Effect.interrupt));

        expect(Exit.isFailure(exit)).toBe(true);
        expect(ui.out).toContain("Paused");
        expect(ui.out).not.toContain("Failed");
      }),
    );

    it.effect("closes as paused when the user aborts a prompt, and keeps the error", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        const exit = yield* runExit("human", gutter(Effect.fail(new UserAbortError())));

        expect(exit).toEqual(Exit.fail(new UserAbortError()));
        expect(ui.out).toContain("Paused");
        expect(ui.out).not.toContain("Failed");
      }),
    );

    it.effect.each<[string, Effect.Effect<never, UserAbortError>]>([
      ["interrupted", Effect.interrupt],
      ["aborted", Effect.fail(new UserAbortError())],
    ])("closes as paused with the given instruction when %s", ([_label, effect]) =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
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
      }),
    );

    it.effect("closes a failure with the word built from its error", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        const exit = yield* runExit(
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
      }),
    );

    it.effect("closes a failure the word builder declines with Failed", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
          "human",
          Effect.gen(function* () {
            return yield* (yield* Output).withGutter("clerk deploy", Effect.fail("boom"), {
              failed: () => undefined,
            });
          }),
        );

        expect(ui.out).toContain("Failed");
      }),
    );

    it.effect.each<[string, Effect.Effect<never, string | UserAbortError>]>([
      ["fails", Effect.fail("boom")],
      ["is interrupted", Effect.interrupt],
      ["aborts", Effect.fail(new UserAbortError())],
    ])("with leaveOpen, leaves the frame open when the effect %s", ([_label, effect]) =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
          "human",
          Effect.gen(function* () {
            return yield* (yield* Output).withGutter("Signing in", effect, { leaveOpen: true });
          }),
        );

        expect(ui.out).toContain("Signing in");
        expect(frameClose(ui.out)).toBeUndefined();
        // The error that follows prints inside the gutter.
        expect(isInsideGutter()).toBe(true);
      }),
    );

    it.effect("with leaveOpen, still closes on success", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
          "human",
          Effect.gen(function* () {
            return yield* (yield* Output).withGutter("Signing in", Effect.succeed(1), {
              leaveOpen: true,
            });
          }),
        );

        expect(frameClose(ui.out)).toBe("Done");
        expect(isInsideGutter()).toBe(false);
      }),
    );

    it.effect("draws nothing in agent mode", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit("agent", gutter(Effect.succeed(1)));

        expect(ui.out).toBe("");
      }),
    );

    it.effect("draws nothing for a human with --json", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        const exit = yield* runExit(
          "human",
          Effect.gen(function* () {
            return yield* (yield* Output).withGutter("Listing applications", Effect.succeed(1), {
              json: true,
            });
          }),
        );

        expect(exit).toEqual(Exit.succeed(1));
        expect(ui.out).toBe("");
      }),
    );

    it.effect("runs inside an enclosing frame without opening another", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        const exit = yield* runExit(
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
      }),
    );

    it.effect("with nested, draws its own frame inside an enclosing one", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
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
      }),
    );

    const inner = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Output.use((output) => output.withGutter("Inner frame", effect, { nested: true }));

    it.effect.each<[string, Effect.Effect<void, never, Output>, string[]]>([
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
    ])("closes the enclosing frame as needed when %s", ([, body, closes]) =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
          "human",
          Output.use((output) => output.withGutter("Outer frame", body)),
        );

        // Frames and log lines go to separate buffers here; the frames are in this one.
        expect(Array.from(Bun.stripANSI(ui.out).match(/^└ {2}.*$/gm) ?? [])).toStrictEqual(closes);
        expect(isInsideGutter()).toBe(false);
      }),
    );
  });

  describe("intro and outro", () => {
    it.effect("open a frame that gutter-prefixes lines until it is closed", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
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
      }),
    );

    it.effect("draw nothing in agent mode", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
          "agent",
          Effect.gen(function* () {
            const output = yield* Output;
            yield* output.intro("Setting up Clerk");
            yield* output.outro("Done");
          }),
        );

        expect(ui.out).toBe("");
      }),
    );
  });

  describe("withSpinner", () => {
    const spin = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        return yield* (yield* Output).withSpinner("Fetching applications...", effect);
      });

    it.effect("stops with the message minus its ellipsis on success", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        const exit = yield* runExit("human", spin(Effect.succeed(42)));

        expect(exit).toEqual(Exit.succeed(42));
        expect(ui.out).toContain("Fetching applications");
        expect(ui.out).not.toContain("Failed");
      }),
    );

    it.effect("shows Failed when the effect fails", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        const exit = yield* runExit("human", spin(Effect.fail("boom")));

        expect(exit).toEqual(Exit.fail("boom"));
        expect(ui.out).toContain("Failed");
      }),
    );

    it.effect(
      "stops as Canceled, not Failed, when interrupted, as clack's SIGINT handler does",
      () =>
        Effect.gen(function* () {
          yield* captureLog;
          const ui = yield* captureUi;
          const exit = yield* runExit(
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
        }),
    );

    it.effect("stops with the message, not Failed or Canceled, when the user aborts", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        const abort = new UserAbortError();
        const exit = yield* runExit("human", spin(Effect.fail(abort)));

        expect(exit).toEqual(Exit.fail(abort));
        expect(ui.out).toMatch(/◇\S*\s+Fetching applications\n/);
        expect(ui.out).not.toContain("Canceled");
        expect(ui.out).not.toContain("Failed");
      }),
    );

    it.effect("stops with doneMessage on success when given", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
          "human",
          Effect.gen(function* () {
            return yield* (yield* Output).withSpinner("Installing clerk@2.0.0...", Effect.void, {
              doneMessage: "Updated npm: /usr/local/bin/clerk",
            });
          }),
        );

        expect(ui.out).toContain("Updated npm: /usr/local/bin/clerk");
      }),
    );

    it.effect("stops as Canceled, not with doneMessage, when interrupted", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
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
      }),
    );

    it.effect("draws nothing in agent mode", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit("agent", spin(Effect.succeed(1)));

        expect(ui.out).toBe("");
      }),
    );

    it.effect("draws on the UI stream for a human with --json, leaving stdout pure JSON", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const ui = yield* captureUi;
        const exit = yield* runExit(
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
      }),
    );

    describe("transient", () => {
      const transient = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          return yield* (yield* Output).withSpinner("Inspecting your project...", effect, {
            transient: true,
          });
        });

      it.live.each([
        ["a finished step is cleared", Effect.void, false],
        ["an aborted step keeps its message", Effect.fail(new UserAbortError()), true],
      ] as const)("once drawn, %s", ([, end, kept]) =>
        Effect.gen(function* () {
          yield* captureLog;
          const ui = yield* captureUi;
          yield* runExit("human", transient(Effect.andThen(Effect.sleep("400 millis"), end)));

          expect(ui.out.includes("◇  Inspecting your project\n")).toBe(kept);
        }),
      );

      it.effect("draws nothing for an effect that finishes quickly", () =>
        Effect.gen(function* () {
          yield* captureLog;
          const ui = yield* captureUi;
          const exit = yield* runExit("human", transient(Effect.succeed(1)));

          expect(exit).toEqual(Exit.succeed(1));
          expect(ui.out).toBe("");
        }),
      );

      it.live("draws the message once the effect runs long, and keeps no done line", () =>
        Effect.gen(function* () {
          yield* captureLog;
          const ui = yield* captureUi;
          yield* runExit("human", transient(Effect.sleep("400 millis")));

          expect(ui.out).toContain("Inspecting your project");
          expect(ui.out).not.toContain("Failed");
        }),
      );

      it.live("shows Failed when a long-running effect fails", () =>
        Effect.gen(function* () {
          yield* captureLog;
          const ui = yield* captureUi;
          const exit = yield* runExit(
            "human",
            transient(Effect.andThen(Effect.sleep("400 millis"), Effect.fail("boom"))),
          );

          expect(exit).toEqual(Exit.fail("boom"));
          expect(ui.out).toContain("Failed");
        }),
      );

      it.live("keeps the message, not Failed, when a long-running effect is aborted", () =>
        Effect.gen(function* () {
          yield* captureLog;
          const ui = yield* captureUi;
          const abort = new UserAbortError();
          const exit = yield* runExit(
            "human",
            transient(Effect.andThen(Effect.sleep("400 millis"), Effect.fail(abort))),
          );

          expect(exit).toEqual(Exit.fail(abort));
          expect(ui.out).toContain("Inspecting your project");
          expect(ui.out).not.toContain("Failed");
        }),
      );

      it.live("stops as Canceled, not Failed, when a long-running effect is interrupted", () =>
        Effect.gen(function* () {
          yield* captureLog;
          const ui = yield* captureUi;
          yield* runExit(
            "human",
            Effect.gen(function* () {
              const fiber = yield* Effect.forkChild(transient(Effect.never));
              yield* Effect.sleep("400 millis");
              yield* Fiber.interrupt(fiber);
            }),
          );

          expect(ui.out).toMatch(/■\S*\s+Canceled\n/);
          expect(ui.out).not.toContain("Failed");
        }),
      );

      it.effect("draws nothing when interrupted before the spinner shows", () =>
        Effect.gen(function* () {
          yield* captureLog;
          const ui = yield* captureUi;
          yield* runExit(
            "human",
            Effect.gen(function* () {
              const fiber = yield* Effect.forkChild(transient(Effect.never));
              yield* Effect.yieldNow;
              yield* Fiber.interrupt(fiber);
            }),
          );

          expect(ui.out).toBe("");
        }),
      );
    });
  });

  describe("spinner", () => {
    it.live("stays on screen across effects until it is stopped", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
          "human",
          Effect.gen(function* () {
            const spinner = yield* (yield* Output).spinner("Inspecting your project...", {
              transient: true,
            });
            yield* Effect.sleep("400 millis");
            yield* spinner.stop;
            // A stopped spinner stays stopped.
            yield* spinner.fail;
          }),
        );

        expect(ui.out).toContain("Inspecting your project");
        expect(ui.out).not.toContain("Failed");
      }),
    );

    it.live("cancel stops a transient spinner with its message, not Failed", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
          "human",
          Effect.gen(function* () {
            const spinner = yield* (yield* Output).spinner("Inspecting your project...", {
              transient: true,
            });
            yield* Effect.sleep("400 millis");
            yield* spinner.cancel;
          }),
        );

        expect(ui.out).toContain("Inspecting your project");
        expect(ui.out).not.toContain("Failed");
      }),
    );

    it.effect("fail shows Failed", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
          "human",
          Effect.gen(function* () {
            const spinner = yield* (yield* Output).spinner("Inspecting your project...");
            yield* spinner.fail;
          }),
        );

        expect(ui.out).toContain("Failed");
      }),
    );

    it.effect("draws nothing in agent mode", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runExit(
          "agent",
          Effect.gen(function* () {
            const spinner = yield* (yield* Output).spinner("Inspecting your project...");
            yield* spinner.fail;
          }),
        );

        expect(ui.out).toBe("");
      }),
    );
  });

  describe("withProgress", () => {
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

    it.effect("draws nothing in agent mode", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* captureUi;
        const exit = yield* runExit("agent", countTo(10));

        expect(exit).toEqual(Exit.succeed(10));
        expect(captured.err).toBe("");
      }),
    );

    it.effect("without a terminal, prints the last line at each milestone", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* captureUi;
        yield* runExit("human", countTo(10), { isTTY: false });

        // The first draw, each milestone, and the final draw.
        expect(captured.err.split("\n").filter(Boolean)).toEqual([
          "log 0/10",
          "log 5/10",
          "log 10/10",
          "log 10/10",
        ]);
      }),
    );

    it.effect("at a terminal, redraws every line in place", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* captureUi;
        yield* runExit("human", countTo(10), { isTTY: true });

        // The first draw, then the final one; the updates between come inside
        // the redraw interval, which the clock has not moved past.
        expect(captured.err.split("\n").filter(Boolean)).toEqual([
          "\r\x1b[2Kbar 0",
          "\x1b[2Ktty 0/10",
          "\x1b[2A\r\x1b[2Kbar 10",
          "\x1b[2Ktty 10/10",
        ]);
      }),
    );
  });

  describe("withUpdatingSpinner", () => {
    const spin = <A, E>(
      use: (update: (message: string) => Effect.Effect<void>) => Effect.Effect<A, E>,
    ) =>
      Effect.gen(function* () {
        return yield* (yield* Output).withUpdatingSpinner("Verifying DNS records...", use);
      });

    it.live("shows each updated message and stops with the original one", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        const exit = yield* runExit(
          "human",
          spin((update) =>
            update("Verifying DNS records... retrying in 3s").pipe(
              // The spinner redraws on an interval, so give it a frame.
              Effect.andThen(Effect.sleep("200 millis")),
              Effect.as(7),
            ),
          ),
        );

        expect(exit).toEqual(Exit.succeed(7));
        expect(ui.out).toContain("retrying in 3s");
        expect(ui.out).toContain("Verifying DNS records");
        expect(ui.out).not.toContain("Failed");
      }),
    );

    it.effect("shows Failed when the effect fails", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        const exit = yield* runExit(
          "human",
          spin(() => Effect.fail("boom")),
        );

        expect(exit).toEqual(Exit.fail("boom"));
        expect(ui.out).toContain("Failed");
      }),
    );

    it.effect("draws nothing in agent mode, and updates are no-ops", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        const exit = yield* runExit(
          "agent",
          spin((update) => Effect.as(update("retrying in 3s"), 1)),
        );

        expect(exit).toEqual(Exit.succeed(1));
        expect(ui.out).toBe("");
      }),
    );
  });
});
