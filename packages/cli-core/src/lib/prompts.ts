/**
 * Interactive prompts for the Effect code path.
 *
 * Rendering stays on clack through the wrappers in `prompts.ts` and
 * `listage.ts`, as `Output` does for the frame and spinner. A cancelled prompt
 * rejects there with the `UserAbortError` in `errors.ts`, which surfaces here
 * as the tagged `UserAbortError`. The editor is the exception: it runs `$EDITOR` as
 * a child process on a temp file through the platform.
 */

import { Context, Effect, FileSystem, Layer, Option } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Mode } from "./mode.ts";
import { optionalEnv } from "./environment.ts";
import { UserAbortError as StartupUserAbortError } from "../startup/errors.ts";
import {
  EditorError,
  NoInteractiveTerminalError,
  failureMessage,
  UsageError,
  UserAbortError,
} from "./errors.ts";
import { type SearchConfig, search, select, Separator } from "../startup/listage.ts";
import { Log } from "./log.ts";
import { markDrawn } from "../startup/log.ts";
import { confirm, multiselect, password, text } from "../startup/prompts.ts";
import { beginAwaitingUser } from "../startup/signals.ts";

/**
 * The flag that answers a prompt, as `--framework` answers "Which framework?".
 * A present `value` is the answer, taken without prompting. Without one, an
 * interactive terminal prompts and agent mode fails with a `UsageError` that
 * says to pass `flag`, since nobody is there to answer.
 */
export interface FlagAnswer<A, E = never> {
  readonly flag: string;
  readonly value: Option.Option<A>;
  /**
   * The failure for a `value` the prompt's `validate` rejects, built from the
   * problem it names. Unset, it is a `UsageError`, `Invalid value for <flag>:
   * <problem>`.
   */
  readonly invalid?: (problem: string) => E;
}

/**
 * `--yes` answering a confirm with yes when `answered`, as when the flag was
 * passed or agent mode proceeds without asking; else the confirm is asked.
 */
export const answeredByYes = (answered: boolean | undefined): FlagAnswer<boolean> => ({
  flag: "--yes",
  value: answered ? Option.some(true) : Option.none(),
});

/**
 * A yes/no question.
 */
export interface ConfirmOptions {
  readonly message: string;
  readonly default?: boolean;
  readonly answeredBy?: FlagAnswer<boolean>;
}

/**
 * One option of a {@link SelectOptions} list.
 */
export interface SelectChoice<A> {
  readonly name: string;
  readonly value: A;
  readonly description?: string;
}

/**
 * A pick-one list.
 */
export interface SelectOptions<A> {
  readonly message: string;
  readonly choices: ReadonlyArray<SelectChoice<A>>;
  /**
   * The value of the choice the cursor starts on.
   */
  readonly default?: A;
  readonly answeredBy?: FlagAnswer<A>;
}

/**
 * A line in a {@link SearchOptions} list that can't be picked, such as a hint
 * that more results exist.
 */
export interface SearchSeparator {
  readonly separator: string;
}

/**
 * One line of a {@link SearchOptions} list.
 */
export type SearchItem<A> = SelectChoice<A> | SearchSeparator;

/**
 * A pick-one list the user can filter by typing.
 */
export interface SearchOptions<A, E = never, R = never> {
  readonly message: string;
  /**
   * The items to show for the typed term, `undefined` before any typing. An
   * effect is run for each new term, as a lookup against an API would be;
   * when it fails, the list shows the failure's message instead.
   */
  readonly source: (
    term: string | undefined,
  ) => ReadonlyArray<SearchItem<A>> | Effect.Effect<ReadonlyArray<SearchItem<A>>, E, R>;
  readonly answeredBy?: FlagAnswer<A>;
}

/**
 * {@link SearchOptions} as the terminal renders them, with an effectful
 * source already turned into a promise.
 */
export interface TerminalSearchOptions<A> {
  readonly message: string;
  readonly source: (
    term: string | undefined,
  ) => ReadonlyArray<SearchItem<A>> | Promise<ReadonlyArray<SearchItem<A>>>;
}

/**
 * A pick-any-of list. `required` (the default) refuses an empty selection.
 */
export interface MultiselectOptions<A> {
  readonly message: string;
  readonly options: ReadonlyArray<{ readonly value: A; readonly label: string }>;
  readonly initialValues?: ReadonlyArray<A>;
  readonly required?: boolean;
  readonly answeredBy?: FlagAnswer<ReadonlyArray<A>>;
}

/**
 * A single line of text. `E` is what `answeredBy.invalid` fails with.
 */
export interface TextOptions<E = never> {
  readonly message: string;
  /**
   * The text the answer starts as, which the user can edit.
   */
  readonly default?: string;
  /**
   * The hint shown while the answer is empty.
   */
  readonly placeholder?: string;
  /**
   * The problem with `value` to show before asking again, or `undefined` to
   * accept it.
   */
  readonly validate?: (value: string | undefined) => string | undefined;
  readonly answeredBy?: FlagAnswer<string, E>;
}

/**
 * Multi-line text written in the user's editor. `E` is what
 * `answeredBy.invalid` fails with.
 */
export interface EditorOptions<E = never> {
  readonly message: string;
  /**
   * The text the editor opens with.
   */
  readonly default?: string;
  /**
   * The temp file's extension (e.g. `.json`), so the editor picks a syntax.
   */
  readonly postfix?: string;
  /**
   * The problem with `value` to show before editing again, or `undefined` to
   * accept it.
   */
  readonly validate?: (value: string) => string | undefined;
  readonly answeredBy?: FlagAnswer<string, E>;
}

/**
 * The terminal the prompts render on: the wrappers from `prompts.ts` and
 * `listage.ts`, or stand-ins for them.
 */
export interface PromptTerminal {
  readonly confirm: (options: ConfirmOptions) => Promise<boolean>;
  readonly select: <A>(options: SelectOptions<A>) => Promise<A>;
  readonly search: <A>(options: TerminalSearchOptions<A>) => Promise<A>;
  readonly multiselect: <A>(options: MultiselectOptions<A>) => Promise<A[]>;
  /**
   * Interrupting the prompt aborts `signal`, which must close it.
   */
  readonly text: (options: TextOptions, signal: AbortSignal) => Promise<string>;
  readonly password: (options: TextOptions) => Promise<string>;
  /**
   * Answers `Prompts.editor` in place of running `$EDITOR`, for a stand-in
   * terminal. Unset, the editor runs as a child process.
   */
  readonly editor?: (options: EditorOptions) => Promise<string>;
  readonly stdinIsTerminal: () => boolean;
}

/**
 * The platform services the editor runs on.
 */
export type EditorPlatform = FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner | Log;

/**
 * {@link SearchItem}s as the `listage.ts` search renders them.
 */
const toListage = <A>(items: ReadonlyArray<SearchItem<A>>) =>
  items.map((item) => ("separator" in item ? new Separator(item.separator) : item));

/**
 * An editor command line split into the program and its arguments on
 * unescaped spaces, with `\ ` unescaped, as the `external-editor` package
 * read `$EDITOR`.
 */
export const splitEditorCommand = (command: string): [string, ...string[]] => {
  const pieces: string[] = [];
  let current = "";
  for (let index = 0; index < command.length; index++) {
    const letter = command[index]!;
    if (index > 0 && letter === " " && command[index - 1] !== "\\" && current.length > 0) {
      pieces.push(current);
      current = "";
    } else {
      current += letter;
    }
  }
  if (current.length > 0) pieces.push(current);
  const [program = "", ...args] = pieces.map((piece) => piece.replace("\\ ", " "));
  return [program, ...args];
};

/**
 * Run `ask`, failing with `UserAbortError` when the user cancels it. `signal`
 * aborts when the prompt is interrupted.
 */
const answer = <A>(ask: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, UserAbortError> =>
  Effect.promise(ask).pipe(
    // Prompt renderers write to the terminal themselves.
    Effect.ensuring(Effect.sync(markDrawn)),
    Effect.catchDefect((defect) =>
      defect instanceof StartupUserAbortError
        ? Effect.fail(new UserAbortError())
        : Effect.die(defect),
    ),
  );

/**
 * How a prompt fails: cancelled, or asked in agent mode with nobody to answer.
 */
export type PromptError = UserAbortError | NoInteractiveTerminalError | UsageError;

/**
 * `answeredBy`'s value when it has one, failing with its `invalid` error, or
 * else a `UsageError` naming the flag, when `validate` rejects it; else, in
 * agent mode, the failure saying which flag answers `message`, or that
 * nothing does.
 */
const flagAnswer = <A, E = never>(
  isAgent: boolean,
  message: string,
  answeredBy: FlagAnswer<A, E> | undefined,
  validate?: (value: A) => string | undefined,
): Option.Option<Effect.Effect<A, NoInteractiveTerminalError | UsageError | E>> => {
  if (answeredBy && Option.isSome(answeredBy.value)) {
    const value = answeredBy.value.value;
    const problem = validate?.(value);
    if (problem === undefined) return Option.some(Effect.succeed(value));
    return Option.some(
      Effect.fail(
        answeredBy.invalid
          ? answeredBy.invalid(problem)
          : new UsageError({ message: `Invalid value for ${answeredBy.flag}: ${problem}` }),
      ),
    );
  }
  if (!isAgent) return Option.none();
  return Option.some(
    answeredBy
      ? Effect.fail(
          new UsageError({
            message: `Cannot prompt in agent mode: "${message}". Pass ${answeredBy.flag}.`,
          }),
        )
      : Effect.fail(
          new NoInteractiveTerminalError({ message: `Cannot prompt in agent mode: "${message}"` }),
        ),
  );
};

/**
 * Questions for the human at the terminal.
 */
export class Prompts extends Context.Service<
  Prompts,
  {
    /**
     * Ask a yes/no question. Cancelling it fails with `UserAbortError`. An
     * `answeredBy` flag with a value answers it without asking; in agent mode,
     * where nobody is there to answer, a missing value fails with a
     * `UsageError` naming the flag, and a prompt with no `answeredBy` fails
     * with `NoInteractiveTerminalError`, neither rendering.
     */
    confirm(options: ConfirmOptions): Effect.Effect<boolean, PromptError>;
    /**
     * Pick one of `choices`. Answered and failing as {@link confirm} is.
     */
    select<A>(options: SelectOptions<A>): Effect.Effect<A, PromptError>;
    /**
     * Pick one of the choices `source` gives for what the user typed.
     * Answered and failing as {@link confirm} is.
     */
    search<A, E = never, R = never>(
      options: SearchOptions<A, E, R>,
    ): Effect.Effect<A, PromptError, R>;
    /**
     * Pick any of `options`. Answered and failing as {@link confirm} is.
     */
    multiselect<A>(options: MultiselectOptions<A>): Effect.Effect<ReadonlyArray<A>, PromptError>;
    /**
     * Ask for a line of text, asking again until `validate` accepts it.
     * Answered and failing as {@link confirm} is; a flag's value `validate`
     * rejects fails with the flag's `invalid` error, or else a `UsageError`
     * naming the flag.
     */
    text<E = never>(options: TextOptions<E>): Effect.Effect<string, PromptError | E>;
    /**
     * Ask for a line of text without echoing it, as {@link text} does.
     * `default` is ignored.
     */
    password<E = never>(options: TextOptions<E>): Effect.Effect<string, PromptError | E>;
    /**
     * Have the user write text in `$VISUAL` or `$EDITOR` (else vim, or
     * notepad on Windows), opened on a temp file holding `default`, editing
     * again until `validate` accepts it. One trailing newline is dropped.
     * Answered as {@link confirm} is, and fails as it does in agent mode; a
     * flag's value `validate` rejects fails as it does for {@link text}. An
     * editor that can't be run fails with `EditorError`.
     */
    editor<E = never>(
      options: EditorOptions<E>,
    ): Effect.Effect<string, NoInteractiveTerminalError | UsageError | EditorError | E>;
    /**
     * Whether stdin is a terminal. Prompts still render without one, reading
     * the controlling terminal instead, so this only matters to commands that
     * refuse to prompt when input is piped.
     */
    readonly stdinIsTerminal: boolean;
  }
>()("clerk-cli/lib/Prompts") {
  /**
   * Prompts rendered on `terminal`, with the editor run as a child process.
   */
  static layerFrom(terminal: PromptTerminal): Layer.Layer<Prompts, never, EditorPlatform> {
    return Layer.effect(
      Prompts,
      Effect.gen(function* () {
        const { isAgent } = yield* Mode;
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const log = yield* Log;

        // Read when the editor opens: the env reaches this layer only through
        // the program it runs in.
        const editorCommand = Effect.gen(function* () {
          const [visual, editorEnv] = [yield* optionalEnv("VISUAL"), yield* optionalEnv("EDITOR")];
          return splitEditorCommand(
            Option.getOrUndefined(Option.filter(visual, Boolean)) ??
              Option.getOrUndefined(Option.filter(editorEnv, Boolean)) ??
              (process.platform === "win32" ? "notepad" : "vim"),
          );
        });

        // One round trip through the editor; the temp file goes with the scope.
        const editOnce = (
          [program, ...programArgs]: [string, ...string[]],
          options: EditorOptions,
        ) =>
          Effect.scoped(
            Effect.gen(function* () {
              const path = yield* fs.makeTempFileScoped({
                prefix: "clerk-",
                suffix: options.postfix,
              });
              yield* fs.writeFileString(path, options.default ?? "");
              yield* log.debug(`prompts: opening ${program} on ${path}`);
              // The user is sitting in $EDITOR, so the CLI is doing nothing
              // but waiting on them: interrupting is a cancel, not a failure.
              yield* Effect.acquireUseRelease(
                Effect.sync(beginAwaitingUser),
                () =>
                  Effect.flatMap(
                    spawner.spawn(
                      ChildProcess.make(program, [...programArgs, path], {
                        stdin: "inherit",
                        stdout: "inherit",
                        stderr: "inherit",
                      }),
                    ),
                    (handle) => handle.exitCode,
                  ).pipe(Effect.mapError((cause) => new EditorError({ command: program, cause }))),
                (end) => Effect.sync(end),
              );
              return yield* fs.readFileString(path);
            }),
            // A temp file that can't be written or read back is a defect.
          ).pipe(Effect.catchTag("PlatformError", Effect.die));

        const editor = Effect.fn("Prompts.editor")(function* <E = never>({
          answeredBy,
          ...options
        }: EditorOptions<E>) {
          const answered = flagAnswer(isAgent, options.message, answeredBy, options.validate);
          if (Option.isSome(answered)) return yield* answered.value;
          const command = yield* editorCommand;
          yield* log.info(options.message);
          for (;;) {
            const standIn = terminal.editor;
            const edited = standIn
              ? Effect.promise(async () => standIn(options))
              : editOnce(command, options);
            const value = (yield* edited).replace(/\n$/, "");
            const problem = options.validate?.(value);
            if (problem === undefined) return value;
            yield* log.warn(problem);
          }
        });

        // A flag's answer, or agent mode's failure, stands in for the prompt,
        // which never renders then. The terminal never sees `answeredBy`.
        // A flag's value goes through the prompt's `validate` as typed text would.
        const interactive = <A, E = never>(
          message: string,
          answeredBy: FlagAnswer<A, E> | undefined,
          ask: (signal: AbortSignal) => Promise<A>,
          validate?: (value: A) => string | undefined,
        ): Effect.Effect<A, PromptError | E> =>
          Option.getOrElse(flagAnswer(isAgent, message, answeredBy, validate), () => answer(ask));
        return Prompts.of({
          confirm: ({ answeredBy, ...options }) =>
            interactive(options.message, answeredBy, async () => terminal.confirm(options)),
          select: <A>({ answeredBy, ...options }: SelectOptions<A>) =>
            interactive(options.message, answeredBy, async () => terminal.select<A>(options)),
          search: <A, E, R>(options: SearchOptions<A, E, R>) =>
            Effect.flatMap(Effect.context<R>(), (context) => {
              const run = Effect.runPromiseWith(context);
              return interactive(options.message, options.answeredBy, async () =>
                terminal.search<A>({
                  message: options.message,
                  source: (term): ReturnType<TerminalSearchOptions<A>["source"]> => {
                    const items = options.source(term);
                    if (!Effect.isEffect(items)) return items;
                    // The rejection's message is what the list shows.
                    return run(items).catch((error: unknown) => {
                      throw new Error(failureMessage(error));
                    });
                  },
                }),
              );
            }),
          multiselect: <A>({ answeredBy, ...options }: MultiselectOptions<A>) =>
            interactive<ReadonlyArray<A>>(options.message, answeredBy, async () =>
              terminal.multiselect<A>(options),
            ),
          text: <E>({ answeredBy, ...options }: TextOptions<E>) =>
            interactive(
              options.message,
              answeredBy,
              async (signal) => terminal.text(options, signal),
              options.validate,
            ),
          password: <E>({ answeredBy, ...options }: TextOptions<E>) =>
            interactive(
              options.message,
              answeredBy,
              async () => terminal.password(options),
              options.validate,
            ),
          editor,
          stdinIsTerminal: terminal.stdinIsTerminal(),
        });
      }),
    ).pipe(Layer.provide(Mode.layer));
  }

  static readonly layer: Layer.Layer<Prompts, never, EditorPlatform> = Prompts.layerFrom({
    confirm,
    select,
    search: async <A>(options: TerminalSearchOptions<A>) =>
      search<A>({
        message: options.message,
        source: (term): ReturnType<SearchConfig<A>["source"]> => {
          const items = options.source(term);
          return items instanceof Promise ? items.then(toListage) : toListage(items);
        },
      }),
    multiselect: async (options) =>
      multiselect({
        ...options,
        options: [...options.options],
        initialValues: options.initialValues && [...options.initialValues],
      }),
    text: async (options, signal) =>
      text({
        message: options.message,
        default: options.default,
        placeholder: options.placeholder,
        validate: options.validate,
        signal,
      }),
    password: async (options) => password({ message: options.message, validate: options.validate }),
    stdinIsTerminal: () => Boolean(process.stdin.isTTY),
  });
}
