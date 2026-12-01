/**
 * Interactive prompts for the Effect code path.
 *
 * Prompts render on effect/cli's `Prompt` through the renderer in
 * `prompt-render.ts`, drawn on a `Terminal`; a cancelled prompt fails with
 * the tagged `UserAbortError`. The editor is the exception: it runs `$EDITOR`
 * as a child process on a temp file through the platform.
 */

import { Cause, Context, Effect, FileSystem, Layer, Option, type Terminal } from "effect";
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
import { Log } from "./log.ts";
import { markDrawn } from "../startup/log.ts";
import { promptRenderer } from "./prompt-render.ts";
import { beginAwaitingUser } from "../startup/signals.ts";
import { ttyTerminalLayer } from "./terminal.ts";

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
 * Stand-ins for the rendered prompts, answering them as promises, for
 * {@link Prompts.layerFrom}.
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
 * {@link SearchOptions} as the renderer takes them, with an effectful source's
 * requirements already provided.
 */
export interface RendererSearchOptions<A> {
  readonly message: string;
  readonly source: (
    term: string | undefined,
  ) => ReadonlyArray<SearchItem<A>> | Effect.Effect<ReadonlyArray<SearchItem<A>>, unknown>;
}

/**
 * The prompts as drawn for the user, without `answeredBy` or agent mode:
 * {@link Prompts} decides whether one is asked at all. Each fails with
 * `UserAbortError` when the user cancels it.
 */
export interface PromptRenderer {
  readonly confirm: (options: ConfirmOptions) => Effect.Effect<boolean, UserAbortError>;
  readonly select: <A>(options: SelectOptions<A>) => Effect.Effect<A, UserAbortError>;
  readonly search: <A>(options: RendererSearchOptions<A>) => Effect.Effect<A, UserAbortError>;
  readonly multiselect: <A>(
    options: MultiselectOptions<A>,
  ) => Effect.Effect<ReadonlyArray<A>, UserAbortError>;
  readonly text: (options: TextOptions) => Effect.Effect<string, UserAbortError>;
  readonly password: (options: TextOptions) => Effect.Effect<string, UserAbortError>;
  /**
   * Answers `Prompts.editor` in place of running `$EDITOR`. Unset, the
   * editor runs as a child process.
   */
  readonly editor?: (options: EditorOptions) => Effect.Effect<string>;
  readonly stdinIsTerminal: boolean;
}

/**
 * The platform services the editor runs on.
 */
export type EditorPlatform = FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner | Log;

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
 * The choices whose name contains `term`, ignoring case; all of them before
 * any typing. A search `source` over a fixed list.
 */
export const filterChoices = <T extends { readonly name: string }>(
  choices: ReadonlyArray<T>,
  term: string | undefined,
): ReadonlyArray<T> => {
  if (!term) return choices;
  const lower = term.toLowerCase();
  return choices.filter((choice) => choice.name.toLowerCase().includes(lower));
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
 * The renderer {@link PromptTerminal}'s stand-ins answer for. An effectful
 * search source runs to a promise, rejecting with the message the list shows.
 */
const fromStandIns = (terminal: PromptTerminal): PromptRenderer => ({
  confirm: (options) => answer(async () => terminal.confirm(options)),
  select: (options) => answer(async () => terminal.select(options)),
  search: <A>(options: RendererSearchOptions<A>) =>
    answer(async () =>
      terminal.search<A>({
        message: options.message,
        source: (term): ReturnType<TerminalSearchOptions<A>["source"]> => {
          const items = options.source(term);
          if (!Effect.isEffect(items)) return items;
          return Effect.runPromise(
            Effect.catchCause(items, (cause) =>
              Effect.fail(new Error(failureMessage(Cause.squash(cause)))),
            ),
          );
        },
      }),
    ),
  multiselect: (options) => answer(async () => terminal.multiselect(options)),
  text: (options) => answer(async (signal) => terminal.text(options, signal)),
  password: (options) => answer(async () => terminal.password(options)),
  ...(terminal.editor ? { editor: editorStandIn(terminal.editor) } : {}),
  stdinIsTerminal: terminal.stdinIsTerminal(),
});

const editorStandIn =
  (editor: NonNullable<PromptTerminal["editor"]>) =>
  (options: EditorOptions): Effect.Effect<string> =>
    Effect.promise(async () => editor(options));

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
   * Prompts drawn by `renderer`, with the editor run as a child process
   * unless the renderer answers it.
   */
  static layerRenderer<R>(
    renderer: Effect.Effect<PromptRenderer, never, R>,
  ): Layer.Layer<Prompts, never, EditorPlatform | R> {
    return Layer.effect(
      Prompts,
      Effect.gen(function* () {
        const render = yield* renderer;
        const { isAgent } = yield* Mode;
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const log = yield* Log;

        // Read when the editor opens: the env reaches this layer only through
        // the program it runs in.
        const editorCommand = Effect.gen(function* () {
          const [visual, editorEnv] = [yield* optionalEnv("VISUAL"), yield* optionalEnv("EDITOR")];
          return splitEditorCommand(
            Option.getOrUndefined(visual) ??
              Option.getOrUndefined(editorEnv) ??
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
            const edited = render.editor ? render.editor(options) : editOnce(command, options);
            const value = (yield* edited).replace(/\n$/, "");
            const problem = options.validate?.(value);
            if (problem === undefined) return value;
            yield* log.warn(problem);
          }
        });

        // A flag's answer, or agent mode's failure, stands in for the prompt,
        // which never renders then. The renderer never sees `answeredBy`.
        // A flag's value goes through the prompt's `validate` as typed text would.
        const interactive = <A, E = never>(
          message: string,
          answeredBy: FlagAnswer<A, E> | undefined,
          ask: Effect.Effect<A, UserAbortError>,
          validate?: (value: A) => string | undefined,
        ): Effect.Effect<A, PromptError | E> =>
          Option.getOrElse(flagAnswer(isAgent, message, answeredBy, validate), () => ask);
        return Prompts.of({
          confirm: ({ answeredBy, ...options }) =>
            interactive(options.message, answeredBy, render.confirm(options)),
          select: <A>({ answeredBy, ...options }: SelectOptions<A>) =>
            interactive(options.message, answeredBy, render.select<A>(options)),
          search: <A, E, R>(options: SearchOptions<A, E, R>) =>
            Effect.flatMap(Effect.context<R>(), (context) =>
              interactive(
                options.message,
                options.answeredBy,
                render.search<A>({
                  message: options.message,
                  source: (term) => {
                    const items = options.source(term);
                    return Effect.isEffect(items) ? Effect.provideContext(items, context) : items;
                  },
                }),
              ),
            ),
          multiselect: <A>({ answeredBy, ...options }: MultiselectOptions<A>) =>
            interactive<ReadonlyArray<A>>(
              options.message,
              answeredBy,
              render.multiselect<A>(options),
            ),
          text: <E>({ answeredBy, ...options }: TextOptions<E>) =>
            interactive(options.message, answeredBy, render.text(options), options.validate),
          password: <E>({ answeredBy, ...options }: TextOptions<E>) =>
            interactive(options.message, answeredBy, render.password(options), options.validate),
          editor,
          stdinIsTerminal: render.stdinIsTerminal,
        });
      }),
    ).pipe(Layer.provide(Mode.layer));
  }

  /**
   * Prompts answered by `terminal`'s stand-ins, with the editor run as a
   * child process unless it answers that too.
   */
  static layerFrom(terminal: PromptTerminal): Layer.Layer<Prompts, never, EditorPlatform> {
    return Prompts.layerRenderer(Effect.sync(() => fromStandIns(terminal)));
  }

  /**
   * Prompts drawn on the `Terminal` in context.
   */
  static readonly layerTerminal: Layer.Layer<Prompts, never, EditorPlatform | Terminal.Terminal> =
    Prompts.layerRenderer(promptRenderer);

  /**
   * Prompts drawn on the user's terminal.
   */
  static readonly layer: Layer.Layer<Prompts, never, EditorPlatform> = Prompts.layerTerminal.pipe(
    Layer.provide(ttyTerminalLayer),
  );
}
