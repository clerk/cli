import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Layer, Option } from "effect";
import { NoInteractiveTerminalError, UsageError, UserAbortError } from "./errors.ts";
import { Prompts, type SearchItem } from "./prompts.ts";
import { endsWithNestedFrame, markNestedFrameClosed } from "../startup/log.ts";
import { forceMode } from "../test/lib/effect.ts";
import {
  key,
  type KeyPress,
  type ScriptedTerminal,
  scriptedTerminal,
  unusedEditorPlatform,
} from "../test/lib/terminal.ts";

// Only the editor uses the platform; these tests never open it.
const promptsOn = (terminal: ScriptedTerminal) =>
  Prompts.layerTerminal.pipe(Layer.provide(Layer.mergeAll(unusedEditorPlatform, terminal.layer)));

type Ask<A, E> = (prompts: Prompts["Service"]) => Effect.Effect<A, E>;

/**
 * Run `use` in `mode` on a terminal that plays `keys`, with the terminal for
 * assertions.
 */
const ask = <A, E>(
  keys: ReadonlyArray<KeyPress>,
  use: Ask<A, E>,
  mode: "human" | "agent" = "human",
) =>
  Effect.gen(function* () {
    yield* forceMode(mode);
    const terminal = scriptedTerminal(keys);
    const exit = yield* Effect.exit(Effect.provide(Prompts.use(use), promptsOn(terminal)));
    return { exit, terminal };
  });

/**
 * Start `use` in human mode on a terminal that plays `keys`, for a test that
 * presses more keys or watches the output while the prompt is open.
 */
const open = <A, E>(keys: ReadonlyArray<KeyPress>, use: Ask<A, E>) =>
  Effect.gen(function* () {
    yield* forceMode("human");
    const terminal = scriptedTerminal(keys);
    const fiber = yield* Prompts.use(use).pipe(
      Effect.provide(promptsOn(terminal)),
      Effect.forkChild,
    );
    return { fiber, terminal };
  });

const enter = key("return");
const ctrlC = key("c", { ctrl: true });

const ENVIRONMENTS = [
  { name: "production", value: "production" },
  { name: "staging", value: "staging", description: "the staging instance" },
  { name: "development", value: "development" },
];

// A prompt draws on the terminal itself, so a nested frame's close is no longer last.
describe("frame state", () => {
  it.effect.each([
    { name: "answered", press: enter },
    { name: "cancelled", press: ctrlC },
  ])("a prompt that is $name counts as drawn", ({ press }) =>
    Effect.gen(function* () {
      markNestedFrameClosed();
      yield* ask([press], (prompts) => prompts.confirm({ message: "Proceed?" }));
      expect(endsWithNestedFrame()).toBe(false);
    }),
  );
});

describe("confirm", () => {
  it.effect.each([
    { keys: ["y"], answer: true },
    { keys: ["n"], answer: false },
    { keys: [enter], answer: true },
  ])("answers $answer for $keys.0", ({ keys, answer }) =>
    Effect.gen(function* () {
      const { exit, terminal } = yield* ask(keys, (prompts) =>
        prompts.confirm({ message: "Proceed?" }),
      );
      expect(exit).toStrictEqual(Exit.succeed(answer));
      expect(terminal.plain()).toContain("Proceed?");
    }),
  );

  it.effect("starts on its default", () =>
    Effect.gen(function* () {
      const { exit } = yield* ask([enter], (prompts) =>
        prompts.confirm({ message: "Proceed?", default: false }),
      );
      expect(exit).toStrictEqual(Exit.succeed(false));
    }),
  );

  it.effect.each([
    { name: "Ctrl-C", press: ctrlC },
    { name: "Esc", press: key("escape") },
    { name: "Ctrl-D", press: key("d", { ctrl: true }) },
  ])("fails with UserAbortError on $name and moves to a fresh line", ({ press }) =>
    Effect.gen(function* () {
      const { exit, terminal } = yield* ask([press], (prompts) =>
        prompts.confirm({ message: "Proceed?" }),
      );
      expect(exit).toStrictEqual(Exit.fail(new UserAbortError()));
      expect(terminal.output()).toMatch(/\n$/);
    }),
  );
});

describe("select", () => {
  it.effect("picks the choice the cursor moves to", () =>
    Effect.gen(function* () {
      const { exit, terminal } = yield* ask([key("down"), enter], (prompts) =>
        prompts.select({ message: "Switch to environment:", choices: ENVIRONMENTS }),
      );
      expect(exit).toStrictEqual(Exit.succeed("staging"));
      expect(terminal.plain()).toContain("the staging instance");
    }),
  );

  it.effect("starts on the default choice", () =>
    Effect.gen(function* () {
      const { exit } = yield* ask([enter], (prompts) =>
        prompts.select({
          message: "Switch to environment:",
          choices: ENVIRONMENTS,
          default: "development",
        }),
      );
      expect(exit).toStrictEqual(Exit.succeed("development"));
    }),
  );

  it.effect("fails with UserAbortError when cancelled", () =>
    Effect.gen(function* () {
      const { exit } = yield* ask([ctrlC], (prompts) =>
        prompts.select({ message: "Switch to environment:", choices: ENVIRONMENTS }),
      );
      expect(exit).toStrictEqual(Exit.fail(new UserAbortError()));
    }),
  );
});

describe("multiselect", () => {
  const FEATURES = [
    { label: "Email", value: "email" },
    { label: "Phone", value: "phone" },
    { label: "Passkeys", value: "passkeys" },
  ];

  // The list opens with "Select All" and "Inverse Selection" above the options.
  it.effect("returns the toggled options in list order", () =>
    Effect.gen(function* () {
      const { exit } = yield* ask(
        [key("down"), key("down"), key("down"), key("down"), " ", key("up"), key("up"), " ", enter],
        (prompts) => prompts.multiselect({ message: "Enable?", options: FEATURES }),
      );
      expect(exit).toStrictEqual(Exit.succeed(["email", "passkeys"]));
    }),
  );

  it.effect("starts with the initial values selected", () =>
    Effect.gen(function* () {
      const { exit } = yield* ask([enter], (prompts) =>
        prompts.multiselect({ message: "Enable?", options: FEATURES, initialValues: ["phone"] }),
      );
      expect(exit).toStrictEqual(Exit.succeed(["phone"]));
    }),
  );

  it.effect("refuses an empty selection unless it is optional", () =>
    Effect.gen(function* () {
      const required = yield* ask([enter, key("down"), key("down"), " ", enter], (prompts) =>
        prompts.multiselect({ message: "Enable?", options: FEATURES }),
      );
      expect(required.exit).toStrictEqual(Exit.succeed(["email"]));
      expect(required.terminal.plain()).toContain("At least 1 are required");

      const optional = yield* ask([enter], (prompts) =>
        prompts.multiselect({ message: "Enable?", options: FEATURES, required: false }),
      );
      expect(optional.exit).toStrictEqual(Exit.succeed([]));
    }),
  );
});

describe("text", () => {
  it.effect("returns what was typed", () =>
    Effect.gen(function* () {
      const { exit, terminal } = yield* ask(["my-app", enter], (prompts) =>
        prompts.text({ message: "Name?" }),
      );
      expect(exit).toStrictEqual(Exit.succeed("my-app"));
      expect(terminal.plain()).toContain("my-app");
    }),
  );

  it.effect("starts from its default, which the user can edit", () =>
    Effect.gen(function* () {
      const { exit } = yield* ask(
        [key("backspace"), key("backspace"), key("backspace"), "dev", enter],
        (prompts) => prompts.text({ message: "Name?", default: "my-app" }),
      );
      expect(exit).toStrictEqual(Exit.succeed("my-dev"));
    }),
  );

  it.effect("names its placeholder after the question", () =>
    Effect.gen(function* () {
      const { terminal } = yield* ask(["x", enter], (prompts) =>
        prompts.text({ message: "Bundle ID?", placeholder: "com.example.app" }),
      );
      expect(terminal.plain()).toContain("Bundle ID? (com.example.app)");
    }),
  );

  it.effect("shows what validate rejects and asks again in place", () =>
    Effect.gen(function* () {
      const { exit, terminal } = yield* ask(
        ["no", enter, key("u", { ctrl: true }), "yes", enter],
        (prompts) =>
          prompts.text({
            message: "Type yes:",
            validate: (value) => (value === "yes" ? undefined : "Type exactly yes"),
          }),
      );
      expect(exit).toStrictEqual(Exit.succeed("yes"));
      expect(terminal.plain()).toContain("Type exactly yes");
      expect(terminal.reads()).toBe(1);
    }),
  );

  it.effect("fails with UserAbortError when cancelled", () =>
    Effect.gen(function* () {
      const { exit } = yield* ask(["half", ctrlC], (prompts) => prompts.text({ message: "Name?" }));
      expect(exit).toStrictEqual(Exit.fail(new UserAbortError()));
    }),
  );

  it.effect("stops reading and shows the cursor again when interrupted", () =>
    Effect.gen(function* () {
      const { fiber, terminal } = yield* open([], (prompts) => prompts.text({ message: "Name?" }));
      yield* terminal.press("ab");
      yield* terminal.until((out) => out.includes("ab"));
      yield* Fiber.interrupt(fiber);
      expect(terminal.output().endsWith("\x1b[?25h")).toBe(true);
    }),
  );
});

describe("password", () => {
  it.effect("returns the secret without drawing it", () =>
    Effect.gen(function* () {
      const { exit, terminal } = yield* ask(["hunter2", enter], (prompts) =>
        prompts.password({ message: "Secret key:" }),
      );
      expect(exit).toStrictEqual(Exit.succeed("hunter2"));
      expect(terminal.plain()).not.toContain("hunter2");
      expect(terminal.plain()).toContain("*******");
    }),
  );

  it.effect("asks again in place while validate rejects it", () =>
    Effect.gen(function* () {
      const { exit, terminal } = yield* ask(["short", enter, "-but-longer", enter], (prompts) =>
        prompts.password({
          message: "Secret key:",
          validate: (value) => ((value?.length ?? 0) > 8 ? undefined : "Too short"),
        }),
      );
      expect(exit).toStrictEqual(Exit.succeed("short-but-longer"));
      expect(terminal.plain()).toContain("Too short");
    }),
  );
});

describe("search", () => {
  const FRAMEWORKS: ReadonlyArray<SearchItem<string>> = [
    { name: "Next.js", value: "next" },
    { name: "Nuxt", value: "nuxt" },
    { separator: "── more ──" },
    { name: "Astro", value: "astro" },
  ];
  const filtered = (term: string | undefined) =>
    FRAMEWORKS.filter(
      (item) => "separator" in item || !term || item.name.toLowerCase().includes(term),
    );

  it.effect("picks from the list the typed term filters", () =>
    Effect.gen(function* () {
      const terms: Array<string | undefined> = [];
      const { exit } = yield* ask(["a", enter], (prompts) =>
        prompts.search({
          message: "Which framework?",
          source: (term) => {
            terms.push(term);
            return filtered(term);
          },
        }),
      );
      expect(exit).toStrictEqual(Exit.succeed("astro"));
      expect(terms).toStrictEqual([undefined, "a"]);
    }),
  );

  it.effect("skips separators when moving and never submits one", () =>
    Effect.gen(function* () {
      const { exit } = yield* ask([key("down"), key("down"), enter], (prompts) =>
        prompts.search({ message: "Which framework?", source: filtered }),
      );
      expect(exit).toStrictEqual(Exit.succeed("astro"));
    }),
  );

  it.effect("goes back to the full list when the term is erased", () =>
    Effect.gen(function* () {
      const { exit } = yield* ask(["zz", key("backspace"), key("backspace"), enter], (prompts) =>
        prompts.search({ message: "Which framework?", source: filtered }),
      );
      expect(exit).toStrictEqual(Exit.succeed("next"));
    }),
  );

  it.effect("shows No matches and refuses to submit when nothing matches", () =>
    Effect.gen(function* () {
      const { fiber, terminal } = yield* open(["zz", enter], (prompts) =>
        prompts.search({ message: "Which framework?", source: filtered }),
      );
      yield* terminal.until((out) => out.includes("No matches"));
      yield* terminal.press(key("backspace"), key("backspace"), enter);
      expect(yield* Fiber.join(fiber)).toBe("next");
    }),
  );

  it.effect("waits for the first results, then loads each term in the background", () =>
    Effect.gen(function* () {
      const later = yield* Deferred.make<ReadonlyArray<SearchItem<string>>>();
      const { fiber, terminal } = yield* open([], (prompts) =>
        prompts.search({
          message: "Which application?",
          source: (term) =>
            term === undefined
              ? Effect.succeed([{ name: "first-app", value: "app_1" }])
              : Deferred.await(later),
        }),
      );
      yield* terminal.press("sec");
      yield* terminal.until((out) => out.includes("Loading results..."));
      yield* Deferred.succeed(later, [{ name: "second-app", value: "app_2" }]);
      yield* terminal.until((out) => out.includes("second-app"));
      yield* terminal.press(enter);
      expect(yield* Fiber.join(fiber)).toBe("app_2");
    }),
  );

  it.effect("shows a failed lookup's message in place of the list", () =>
    Effect.gen(function* () {
      const { fiber, terminal } = yield* open(["x"], (prompts) =>
        prompts.search({
          message: "Which application?",
          source: (term) =>
            term === undefined
              ? Effect.succeed([{ name: "first-app", value: "app_1" }])
              : Effect.fail(new UsageError({ message: "Search is down" })),
        }),
      );
      yield* terminal.until((out) => out.includes("Search is down"));
      yield* terminal.press(key("backspace"), enter);
      expect(yield* Fiber.join(fiber)).toBe("app_1");
    }),
  );

  it.effect("fails with UserAbortError on Esc", () =>
    Effect.gen(function* () {
      const { exit } = yield* ask(["ne", key("escape")], (prompts) =>
        prompts.search({ message: "Which framework?", source: filtered }),
      );
      expect(exit).toStrictEqual(Exit.fail(new UserAbortError()));
    }),
  );
});

describe("without anyone to answer", () => {
  it.effect("fails in agent mode without opening the terminal", () =>
    Effect.gen(function* () {
      const { exit, terminal } = yield* ask(
        [enter],
        (prompts) => prompts.confirm({ message: "Proceed?" }),
        "agent",
      );
      expect(exit).toStrictEqual(
        Exit.fail(
          new NoInteractiveTerminalError({ message: 'Cannot prompt in agent mode: "Proceed?"' }),
        ),
      );
      expect(terminal.reads()).toBe(0);
      expect(terminal.output()).toBe("");
    }),
  );

  it.effect("names the flag that answers it in agent mode", () =>
    Effect.gen(function* () {
      const { exit, terminal } = yield* ask(
        [enter],
        (prompts) =>
          prompts.text({
            message: "Name?",
            answeredBy: { flag: "--name", value: Option.none() },
          }),
        "agent",
      );
      expect(exit).toStrictEqual(
        Exit.fail(
          new UsageError({ message: 'Cannot prompt in agent mode: "Name?". Pass --name.' }),
        ),
      );
      expect(terminal.output()).toBe("");
    }),
  );

  it.effect.each(["human", "agent"] as const)(
    "takes a flag's value without drawing anything in %s mode",
    (mode) =>
      Effect.gen(function* () {
        const { exit, terminal } = yield* ask(
          [],
          (prompts) =>
            prompts.text({
              message: "Name?",
              validate: (value) => (value === "bad" ? "not allowed" : undefined),
              answeredBy: { flag: "--name", value: Option.some("good") },
            }),
          mode,
        );
        expect(exit).toStrictEqual(Exit.succeed("good"));
        expect(terminal.output()).toBe("");
      }),
  );

  it.effect("refuses a flag's value validate rejects, naming the flag", () =>
    Effect.gen(function* () {
      const { exit, terminal } = yield* ask([], (prompts) =>
        prompts.text({
          message: "Name?",
          validate: (value) => (value === "bad" ? "not allowed" : undefined),
          answeredBy: { flag: "--name", value: Option.some("bad") },
        }),
      );
      expect(exit).toStrictEqual(
        Exit.fail(new UsageError({ message: "Invalid value for --name: not allowed" })),
      );
      expect(terminal.output()).toBe("");
    }),
  );
});
