import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Cause, Context, Effect, Exit, FileSystem, Layer, Option } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { _resetMode, setMode } from "../startup/mode.ts";
import { UserAbortError as StartupUserAbortError } from "../startup/errors.ts";
import {
  InitError,
  NoInteractiveTerminalError,
  toFailure,
  UsageError,
  UserAbortError,
} from "./errors.ts";
import { Log } from "./log.ts";
import { runCommandEffect } from "../test/lib/command.ts";
import { fakePlatform } from "../test/lib/platform.ts";
import { useCaptureLog } from "../test/lib/stubs.ts";
import {
  answeredByYes,
  type ConfirmOptions,
  type EditorOptions,
  type MultiselectOptions,
  Prompts,
  type PromptTerminal,
  type SearchOptions,
  type SelectOptions,
  type TerminalSearchOptions,
  type TextOptions,
} from "./prompts.ts";

const unasked = () => Promise.reject(new Error("unexpected prompt"));

const terminal = (overrides: Partial<PromptTerminal>): PromptTerminal => ({
  confirm: unasked,
  select: unasked,
  search: unasked,
  multiselect: unasked,
  text: unasked,
  password: unasked,
  stdinIsTerminal: () => true,
  ...overrides,
});

// Only the editor uses the platform; these tests never open it.
const unusedEditorPlatform = Layer.mergeAll(
  Log.layer,
  Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die("unexpected spawn")),
  ),
);

const layerFor = (overrides: Partial<PromptTerminal>) =>
  Prompts.layerFrom(terminal(overrides)).pipe(Layer.provide(unusedEditorPlatform));

const runWith = <A, E>(overrides: Partial<PromptTerminal>, effect: Effect.Effect<A, E, Prompts>) =>
  Effect.runPromiseExit(effect.pipe(Effect.provide(layerFor(overrides))));

const confirmWith = (answer: (options: ConfirmOptions) => Promise<boolean>) =>
  runWith(
    { confirm: answer },
    Prompts.use((prompts) => prompts.confirm({ message: "Proceed?" })),
  );

const ENVIRONMENTS: SelectOptions<string> = {
  message: "Switch to environment:",
  choices: [
    { name: "production (current)", value: "production" },
    { name: "staging", value: "staging" },
  ],
  default: "production",
};

const selectWith = (answer: PromptTerminal["select"]) =>
  runWith(
    { select: answer },
    Prompts.use((prompts) => prompts.select(ENVIRONMENTS)),
  );

afterEach(() => {
  _resetMode();
});

describe("Prompts.confirm", () => {
  beforeEach(() => {
    setMode("human");
  });

  test("answers with the user's choice", async () => {
    const asked: ConfirmOptions[] = [];
    const exit = await confirmWith(async (options) => {
      asked.push(options);
      return true;
    });

    expect(exit).toStrictEqual(Exit.succeed(true));
    expect(asked).toStrictEqual([{ message: "Proceed?" }]);
  });

  test("a cancelled prompt fails with UserAbortError", async () => {
    const exit = await confirmWith(() => Promise.reject(new StartupUserAbortError()));

    expect(exit).toStrictEqual(Exit.fail(new UserAbortError()));
  });

  test("any other prompt failure stays a defect", async () => {
    const boom = new Error("stdin closed");
    const exit = await confirmWith(() => Promise.reject(boom));

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(boom);
    expect(Exit.isFailure(exit) && Cause.hasFails(exit.cause)).toBe(false);
  });

  test("fails without prompting in agent mode", async () => {
    setMode("agent");
    const exit = await confirmWith(unasked);

    expect(exit).toStrictEqual(
      Exit.fail(
        new NoInteractiveTerminalError({ message: 'Cannot prompt in agent mode: "Proceed?"' }),
      ),
    );
  });
});

describe("a prompt answered by a flag", () => {
  const confirmAnsweredBy = (value: Option.Option<boolean>) =>
    runWith(
      { confirm: unasked },
      Prompts.use((prompts) =>
        prompts.confirm({ message: "Proceed?", answeredBy: { flag: "--yes", value } }),
      ),
    );

  test("takes the flag's value without prompting", async () => {
    setMode("human");

    expect(await confirmAnsweredBy(Option.some(true))).toStrictEqual(Exit.succeed(true));
  });

  test("takes the flag's value in agent mode too", async () => {
    setMode("agent");

    expect(await confirmAnsweredBy(Option.some(true))).toStrictEqual(Exit.succeed(true));
  });

  test("prompts without the flag, and the terminal never sees answeredBy", async () => {
    setMode("human");
    const asked: ConfirmOptions[] = [];
    const exit = await runWith(
      {
        confirm: async (options) => {
          asked.push(options);
          return false;
        },
      },
      Prompts.use((prompts) =>
        prompts.confirm({
          message: "Proceed?",
          answeredBy: { flag: "--yes", value: Option.none() },
        }),
      ),
    );

    expect(exit).toStrictEqual(Exit.succeed(false));
    expect(asked).toStrictEqual([{ message: "Proceed?" }]);
  });

  test("is a usage error naming the flag in agent mode without it", async () => {
    setMode("agent");

    expect(await confirmAnsweredBy(Option.none())).toStrictEqual(
      Exit.fail(
        new UsageError({ message: 'Cannot prompt in agent mode: "Proceed?". Pass --yes.' }),
      ),
    );
  });

  test.each([
    [true, Option.some(true)],
    [false, Option.none()],
    [undefined, Option.none()],
  ] as Array<[boolean | undefined, Option.Option<boolean>]>)(
    "answeredByYes(%p) names --yes with %p",
    (answered, value) => {
      expect(answeredByYes(answered)).toStrictEqual({ flag: "--yes", value });
    },
  );

  test("pre-fills a select in an interactive terminal", async () => {
    setMode("human");
    const exit = await runWith(
      { select: unasked },
      Prompts.use((prompts) =>
        prompts.select({
          ...ENVIRONMENTS,
          answeredBy: { flag: "--env", value: Option.some("staging") },
        }),
      ),
    );

    expect(exit).toStrictEqual(Exit.succeed("staging"));
  });

  test("names the flag for a search in agent mode", async () => {
    setMode("agent");
    const exit = await runWith(
      { search: unasked },
      Prompts.use((prompts) =>
        prompts.search({
          message: "Which framework?",
          source: () => [],
          answeredBy: { flag: "--framework", value: Option.none() },
        }),
      ),
    );

    expect(exit).toStrictEqual(
      Exit.fail(
        new UsageError({
          message: 'Cannot prompt in agent mode: "Which framework?". Pass --framework.',
        }),
      ),
    );
  });
});

describe("Prompts.select", () => {
  test("answers with the chosen value", async () => {
    setMode("human");
    const asked: unknown[] = [];
    const exit = await selectWith(async (options) => {
      asked.push(options);
      return "staging" as never;
    });

    expect(exit).toStrictEqual(Exit.succeed("staging"));
    expect(asked).toStrictEqual([ENVIRONMENTS]);
  });

  test("a cancelled prompt fails with UserAbortError", async () => {
    setMode("human");
    const exit = await selectWith(() => Promise.reject(new StartupUserAbortError()));

    expect(exit).toStrictEqual(Exit.fail(new UserAbortError()));
  });

  test("fails without prompting in agent mode", async () => {
    setMode("agent");
    let prompted = false;
    const exit = await selectWith(async () => {
      prompted = true;
      return "staging" as never;
    });

    expect(prompted).toBe(false);
    expect(exit).toStrictEqual(
      Exit.fail(
        new NoInteractiveTerminalError({
          message: 'Cannot prompt in agent mode: "Switch to environment:"',
        }),
      ),
    );
  });
});

const APPLICATIONS: SearchOptions<string> = {
  message: "Select an application",
  source: (term) =>
    [
      { name: "Alpha", value: "app_alpha" },
      { name: "Beta", value: "app_beta" },
    ].filter((choice) => !term || choice.name.includes(term)),
};

const searchWith = (answer: PromptTerminal["search"]) =>
  runWith(
    { search: answer },
    Prompts.use((prompts) => prompts.search(APPLICATIONS)),
  );

describe("Prompts.search", () => {
  test("answers with the chosen value", async () => {
    setMode("human");
    const asked: TerminalSearchOptions<unknown>[] = [];
    const exit = await searchWith(async (options) => {
      asked.push(options);
      return "app_beta" as never;
    });

    expect(exit).toStrictEqual(Exit.succeed("app_beta"));
    expect(asked.map(({ message }) => message)).toStrictEqual(["Select an application"]);
    expect(await asked[0]!.source("Al")).toStrictEqual([{ name: "Alpha", value: "app_alpha" }]);
  });

  test("runs an Effect source with the caller's services", async () => {
    setMode("human");
    class Directory extends Context.Service<Directory, ReadonlyArray<string>>()("test/Directory") {}
    let offered: unknown;
    const exit = await Effect.runPromiseExit(
      Prompts.use((prompts) =>
        prompts.search({
          message: "Pick a user:",
          source: (term) =>
            Directory.useSync((users) => [
              ...users
                .filter((user) => !term || user.includes(term))
                .map((user) => ({ name: user, value: user })),
              { separator: "More results available" },
            ]),
        }),
      ).pipe(
        Effect.provide(
          layerFor({
            search: async (options) => {
              offered = await options.source("al");
              return "alice" as never;
            },
          }),
        ),
        Effect.provideService(Directory, ["alice", "bob"]),
      ),
    );

    expect(exit).toStrictEqual(Exit.succeed("alice"));
    expect(offered).toStrictEqual([
      { name: "alice", value: "alice" },
      { separator: "More results available" },
    ]);
  });

  test("a failed Effect source rejects with the message the handler would print", async () => {
    setMode("human");
    let rejection: unknown;
    await runWith(
      {
        search: async (options) => {
          rejection = await Promise.resolve(options.source(undefined)).catch((error) => error);
          return "x" as never;
        },
      },
      Prompts.use((prompts) =>
        prompts.search({
          message: "Pick a user:",
          source: () => Effect.fail(new UsageError({ message: "lookup failed" })),
        }),
      ),
    );

    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toBe("lookup failed");
  });

  test("a cancelled prompt fails with UserAbortError", async () => {
    setMode("human");
    const exit = await searchWith(() => Promise.reject(new StartupUserAbortError()));

    expect(exit).toStrictEqual(Exit.fail(new UserAbortError()));
  });

  test("fails without prompting in agent mode", async () => {
    setMode("agent");
    let prompted = false;
    const exit = await searchWith(async () => {
      prompted = true;
      return "app_beta" as never;
    });

    expect(prompted).toBe(false);
    expect(exit).toStrictEqual(
      Exit.fail(
        new NoInteractiveTerminalError({
          message: 'Cannot prompt in agent mode: "Select an application"',
        }),
      ),
    );
  });
});

const APP_NAME: TextOptions = { message: "Application name:" };

const textWith = (answer: PromptTerminal["text"]) =>
  runWith(
    { text: answer },
    Prompts.use((prompts) => prompts.text(APP_NAME)),
  );

describe("Prompts.text", () => {
  test("answers with the entered text", async () => {
    setMode("human");
    const asked: TextOptions[] = [];
    const exit = await textWith(async (options) => {
      asked.push(options);
      return "My App";
    });

    expect(exit).toStrictEqual(Exit.succeed("My App"));
    expect(asked).toStrictEqual([APP_NAME]);
  });

  test("a cancelled prompt fails with UserAbortError", async () => {
    setMode("human");
    const exit = await textWith(() => Promise.reject(new StartupUserAbortError()));

    expect(exit).toStrictEqual(Exit.fail(new UserAbortError()));
  });

  // Login races its paste-back prompt against the browser redirect; the
  // prompt must close when the redirect wins.
  test("interrupting the prompt aborts its signal", async () => {
    setMode("human");
    let signal: AbortSignal | undefined;
    const exit = await runWith(
      {
        text: async (_options, aborted) => {
          signal = aborted;
          return new Promise<string>(() => {});
        },
      },
      Effect.raceFirst(
        Prompts.use((prompts) => prompts.text(APP_NAME)),
        Effect.as(Effect.yieldNow, "redirect"),
      ),
    );

    expect(exit).toStrictEqual(Exit.succeed("redirect"));
    expect(signal?.aborted).toBe(true);
  });

  test("fails without prompting in agent mode", async () => {
    setMode("agent");
    let prompted = false;
    const exit = await textWith(async () => {
      prompted = true;
      return "My App";
    });

    expect(prompted).toBe(false);
    expect(exit).toStrictEqual(
      Exit.fail(
        new NoInteractiveTerminalError({
          message: 'Cannot prompt in agent mode: "Application name:"',
        }),
      ),
    );
  });
});

const PASSWORD: TextOptions = { message: "Password (optional)" };

const passwordWith = (answer: PromptTerminal["password"]) =>
  runWith(
    { password: answer },
    Prompts.use((prompts) => prompts.password(PASSWORD)),
  );

describe("Prompts.password", () => {
  test("answers with the entered password", async () => {
    setMode("human");
    const asked: TextOptions[] = [];
    const exit = await passwordWith(async (options) => {
      asked.push(options);
      return "hunter2";
    });

    expect(exit).toStrictEqual(Exit.succeed("hunter2"));
    expect(asked).toStrictEqual([PASSWORD]);
  });

  test("a cancelled prompt fails with UserAbortError", async () => {
    setMode("human");
    const exit = await passwordWith(() => Promise.reject(new StartupUserAbortError()));

    expect(exit).toStrictEqual(Exit.fail(new UserAbortError()));
  });

  test("fails without prompting in agent mode", async () => {
    setMode("agent");
    let prompted = false;
    const exit = await passwordWith(async () => {
      prompted = true;
      return "hunter2";
    });

    expect(prompted).toBe(false);
    expect(exit).toStrictEqual(
      Exit.fail(
        new NoInteractiveTerminalError({
          message: 'Cannot prompt in agent mode: "Password (optional)"',
        }),
      ),
    );
  });
});

describe("Prompts.stdinIsTerminal", () => {
  test.each([[true], [false]])("reports the terminal's stdin (%p)", async (isTerminal) => {
    const exit = await runWith(
      { stdinIsTerminal: () => isTerminal },
      Prompts.use((prompts) => Effect.succeed(prompts.stdinIsTerminal)),
    );

    expect(exit).toStrictEqual(Exit.succeed(isTerminal));
  });
});

const CLIENTS: MultiselectOptions<string> = {
  message: "Select MCP clients:",
  options: [
    { value: "cursor", label: "Cursor (user)" },
    { value: "warp", label: "Warp (user)" },
  ],
  required: false,
};

describe("Prompts.multiselect", () => {
  const multiselectWith = (answer: PromptTerminal["multiselect"]) =>
    runWith(
      { multiselect: answer },
      Prompts.use((prompts) => prompts.multiselect(CLIENTS)),
    );

  test("answers with the picked values", async () => {
    setMode("human");
    const asked: unknown[] = [];
    const exit = await multiselectWith(async <A>(options: MultiselectOptions<A>) => {
      asked.push(options);
      return [options.options[1]!.value];
    });

    expect(exit).toStrictEqual(Exit.succeed(["warp"]));
    expect(asked).toStrictEqual([CLIENTS]);
  });

  test("a cancelled prompt fails with UserAbortError", async () => {
    setMode("human");
    const exit = await multiselectWith(() => Promise.reject(new StartupUserAbortError()));

    expect(exit).toStrictEqual(Exit.fail(new UserAbortError()));
  });

  test("fails without rendering in agent mode", async () => {
    setMode("agent");
    const exit = await multiselectWith(unasked);

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(
      NoInteractiveTerminalError,
    );
  });
});

describe("Prompts.editor", () => {
  const captured = useCaptureLog();

  /**
   * A platform whose editor replaces the file it opens with each of `edits`
   * in turn, recording what the file held when it opened.
   */
  function editorPlatform(edits: string[], env: Record<string, string> = {}) {
    const opened: string[] = [];
    const platform = fakePlatform({
      env,
      spawn: ({ args }) => {
        const path = args.at(-1)!;
        opened.push(platform.files[path]!);
        platform.files[path] = edits.shift() ?? "";
        return {};
      },
    });
    return { platform, opened };
  }

  const edit = (options: EditorOptions) => Prompts.use((prompts) => prompts.editor(options));

  test("opens $EDITOR on a temp file holding the default and answers what was saved", async () => {
    const { platform, opened } = editorPlatform(['{"a":1}\n'], { EDITOR: "code --wait" });

    const exit = await runCommandEffect(
      edit({ message: "Enter request body (JSON):", default: "{}", postfix: ".json" }),
      platform.layer,
      "human",
    );

    expect(exit).toStrictEqual(Exit.succeed('{"a":1}'));
    expect(opened).toEqual(["{}"]);
    expect(platform.spawned).toHaveLength(1);
    const [spawned] = platform.spawned;
    expect(spawned!.command).toBe("code");
    expect(spawned!.args.slice(0, -1)).toEqual(["--wait"]);
    expect(spawned!.args.at(-1)).toEndWith(".json");
    expect(captured.err).toContain("Enter request body (JSON):");
    // The temp file is removed once read.
    expect(platform.files[spawned!.args.at(-1)!]).toBeUndefined();
  });

  test.each([
    ["EDITOR", { EDITOR: "no-such-editor --wait" }],
    ["VISUAL", { VISUAL: "no-such-editor" }],
  ])("a missing editor named by %s says to set VISUAL or EDITOR", async (_, env) => {
    const platform = fakePlatform({ env, spawn: () => ({ notFound: true }) });

    const exit = await runCommandEffect(edit({ message: "Notes?" }), platform.layer, "human");

    const failure = toFailure(Option.getOrThrow(Exit.findErrorOption(exit)));
    expect(failure).toMatchObject({ kind: "cli", code: "editor_failed" });
    expect(failure.kind === "cli" && failure.message).toContain("no-such-editor");
    expect(failure.kind === "cli" && failure.message).toContain("Set VISUAL or EDITOR");
  });

  test("prefers $VISUAL over $EDITOR", async () => {
    const { platform } = editorPlatform(["x"], { VISUAL: "nano", EDITOR: "code" });

    await runCommandEffect(edit({ message: "Notes?" }), platform.layer, "human");

    expect(platform.spawned[0]!.command).toBe("nano");
  });

  test("reopens the editor on the default until validate accepts the text", async () => {
    const { platform, opened } = editorPlatform(["nope", "{}"], { EDITOR: "vi" });

    const exit = await runCommandEffect(
      edit({
        message: "Body?",
        default: "{}",
        validate: (value) => (value === "nope" ? "Invalid JSON" : undefined),
      }),
      platform.layer,
      "human",
    );

    expect(exit).toStrictEqual(Exit.succeed("{}"));
    expect(opened).toEqual(["{}", "{}"]);
    expect(captured.err).toContain("Invalid JSON");
  });

  test("fails without opening an editor in agent mode", async () => {
    const { platform } = editorPlatform([]);

    const exit = await runCommandEffect(edit({ message: "Body?" }), platform.layer, "agent");

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(
      NoInteractiveTerminalError,
    );
    expect(platform.spawned).toHaveLength(0);
  });

  test("takes a flag's text without opening an editor", async () => {
    const { platform } = editorPlatform([]);

    const exit = await runCommandEffect(
      edit({ message: "Body?", answeredBy: { flag: "--data", value: Option.some("{}") } }),
      platform.layer,
      "human",
    );

    expect(exit).toStrictEqual(Exit.succeed("{}"));
    expect(platform.spawned).toHaveLength(0);
  });

  test("a flag's text that validate rejects is a usage error naming the flag", async () => {
    const { platform } = editorPlatform([]);

    const exit = await runCommandEffect(
      edit({
        message: "Body?",
        validate: (value) => (value === "nope" ? "Invalid JSON" : undefined),
        answeredBy: { flag: "--data", value: Option.some("nope") },
      }),
      platform.layer,
      "human",
    );

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toStrictEqual(
      new UsageError({ message: "Invalid value for --data: Invalid JSON" }),
    );
    expect(platform.spawned).toHaveLength(0);
  });

  test("a flag's text that validate rejects fails with the flag's invalid error", async () => {
    const { platform } = editorPlatform([]);

    const exit = await runCommandEffect(
      Prompts.use((prompts) =>
        prompts.editor({
          message: "Body?",
          validate: (value) => (value === "nope" ? "Invalid JSON" : undefined),
          answeredBy: {
            flag: "--data",
            value: Option.some("nope"),
            invalid: (problem) => new InitError({ message: problem, code: "generator_failed" }),
          },
        }),
      ),
      platform.layer,
      "human",
    );

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toStrictEqual(
      new InitError({ message: "Invalid JSON", code: "generator_failed" }),
    );
    expect(platform.spawned).toHaveLength(0);
  });
});

describe("a flag's value checked by the prompt's validate", () => {
  const nonEmpty = (value: string | undefined) =>
    value?.trim() ? undefined : "Name cannot be empty.";

  const ask = (kind: "text" | "password", value: string) =>
    runWith(
      { text: unasked, password: unasked },
      Prompts.use((prompts) =>
        prompts[kind]({
          message: "Name:",
          validate: nonEmpty,
          answeredBy: { flag: "--name", value: Option.some(value) },
        }),
      ),
    );

  test.each([
    ["text", "human"],
    ["text", "agent"],
    ["password", "human"],
    ["password", "agent"],
  ] as Array<["text" | "password", "human" | "agent"]>)(
    "%s in %s mode accepts a valid value without prompting",
    async (kind, mode) => {
      setMode(mode);

      expect(await ask(kind, "My App")).toStrictEqual(Exit.succeed("My App"));
    },
  );

  test.each([
    ["text", "human"],
    ["text", "agent"],
    ["password", "human"],
    ["password", "agent"],
  ] as Array<["text" | "password", "human" | "agent"]>)(
    "%s in %s mode fails with a usage error naming the flag",
    async (kind, mode) => {
      setMode(mode);

      expect(await ask(kind, "  ")).toStrictEqual(
        Exit.fail(new UsageError({ message: "Invalid value for --name: Name cannot be empty." })),
      );
    },
  );

  test.each([
    ["text", "human"],
    ["text", "agent"],
    ["password", "human"],
    ["password", "agent"],
  ] as Array<["text" | "password", "human" | "agent"]>)(
    "%s in %s mode fails with the flag's invalid error when it has one",
    async (kind, mode) => {
      setMode(mode);

      const exit = await runWith(
        { text: unasked, password: unasked },
        Prompts.use((prompts) =>
          prompts[kind]({
            message: "Name:",
            validate: nonEmpty,
            answeredBy: {
              flag: "--name",
              value: Option.some("  "),
              invalid: (problem) =>
                new InitError({ message: `Bad --name: ${problem}`, code: "project_dir_exists" }),
            },
          }),
        ),
      );

      expect(exit).toStrictEqual(
        Exit.fail(
          new InitError({
            message: "Bad --name: Name cannot be empty.",
            code: "project_dir_exists",
          }),
        ),
      );
    },
  );
});
