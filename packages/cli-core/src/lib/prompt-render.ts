/**
 * The prompts `Prompts` renders at a terminal, built on effect/cli's
 * `Prompt`. Confirm, select, multiselect, text and password are the built-in
 * prompts; search is a `Prompt.Custom` over a source that may look results
 * up as the user types. A prompt the user quits (Esc, Ctrl-C, Ctrl-D) fails
 * with `UserAbortError`.
 */

import {
  Cause,
  Data,
  Effect,
  FileSystem,
  Option,
  Path,
  Queue,
  Redacted,
  Scope,
  Terminal,
} from "effect";
import { Prompt } from "effect/cli";
import { markDrawn } from "../startup/log.ts";
import { failureMessage, UserAbortError } from "./errors.ts";
import type {
  ConfirmOptions,
  MultiselectOptions,
  PromptRenderer,
  RendererSearchOptions,
  SearchItem,
  SelectOptions,
  TextOptions,
} from "./prompts.ts";

const Action = Data.taggedEnum<Prompt.ActionDefinition>();

/**
 * Run `prompt` on the terminal in `context`, failing with `UserAbortError`
 * when the user quits it. The cursor moves to a fresh line first, so what
 * prints next doesn't land on the abandoned prompt.
 */
const runOn =
  (terminal: Terminal.Terminal, fs: FileSystem.FileSystem) =>
  <A>(prompt: Prompt.Prompt<A>): Effect.Effect<A, UserAbortError> =>
    Prompt.run(prompt).pipe(
      Effect.catch(() =>
        Effect.andThen(Effect.ignore(terminal.display("\n")), Effect.fail(new UserAbortError())),
      ),
      // Prompts write to the terminal themselves.
      Effect.ensuring(Effect.sync(markDrawn)),
      Effect.provideService(Terminal.Terminal, terminal),
      Effect.provideService(FileSystem.FileSystem, fs),
      // `Prompt`'s environment names Path, which none of these prompts read.
      Effect.provide(Path.layer),
    );

/**
 * A text prompt's `validate` as `Prompt.String` takes it.
 */
const validated =
  (validate: TextOptions["validate"]) =>
  (value: string): Effect.Effect<string, string> => {
    const problem = validate?.(value);
    return problem === undefined ? Effect.succeed(value) : Effect.fail(problem);
  };

/**
 * effect/cli has no placeholder, so a text prompt names it after the
 * question.
 */
const withPlaceholder = ({ message, placeholder, default: initial }: TextOptions) =>
  placeholder && !initial ? `${message} (${placeholder})` : message;

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/**
 * One line of the search list. Lines without a value (separators, the
 * loading line, a failed lookup's message) can't be picked.
 */
interface Row<A> {
  readonly title: string;
  readonly value: Option.Option<A>;
  readonly description?: string | undefined;
}

interface SearchState<A> {
  readonly query: string;
  readonly rows: ReadonlyArray<Row<A>>;
  /** The focused row, or -1 when no row can be picked. */
  readonly cursor: number;
}

/** Results for `term` that arrived after the user typed it. */
interface Loaded<A> {
  readonly term: string;
  readonly rows: ReadonlyArray<Row<A>>;
}

const LOADING = "Loading results...";
const NO_MATCHES = "No matches";
const PAGE_SIZE = 10;

const note = <A>(title: string): Row<A> => ({ title, value: Option.none() });

const toRows = <A>(items: ReadonlyArray<SearchItem<A>>): ReadonlyArray<Row<A>> =>
  items.every((item) => "separator" in item)
    ? [note(NO_MATCHES)]
    : items.map((item) =>
        "separator" in item
          ? note(item.separator)
          : { title: item.name, value: Option.some(item.value), description: item.description },
      );

const pickable = <A>(row: Row<A> | undefined) => row !== undefined && Option.isSome(row.value);

const firstPickable = <A>(rows: ReadonlyArray<Row<A>>) => rows.findIndex(pickable);

/** The next pickable row from `cursor` in `step`'s direction, wrapping around. */
const moveCursor = <A>(rows: ReadonlyArray<Row<A>>, cursor: number, step: 1 | -1) => {
  if (cursor < 0) return cursor;
  for (let offset = 1; offset <= rows.length; offset++) {
    const index = (cursor + step * offset + rows.length * offset) % rows.length;
    if (pickable(rows[index])) return index;
  }
  return cursor;
};

const SGR = new RegExp(String.raw`\x1b\[[0-9:;]*m`, "g");

/** The terminal rows `text` takes at `columns` wide. */
const rowsOf = (text: string, columns: number) =>
  text
    .split("\n")
    .reduce(
      (total, line) =>
        total + (columns > 0 ? Math.max(1, Math.ceil(line.replace(SGR, "").length / columns)) : 1),
      0,
    );

/** Erase the `rows` rows ending at the cursor and return to the first column. */
const eraseRows = (rows: number) =>
  Array.from({ length: rows }, (_, index) => "\x1b[2K" + (index < rows - 1 ? "\x1b[1A" : "")).join(
    "",
  ) + "\x1b[G";

const style = (theme: Prompt.Theme, text: string, ...codes: ReadonlyArray<string>) =>
  theme.colors && codes.length > 0 && text.length > 0 ? `${codes.join("")}${text}\x1b[0m` : text;

const BOLD = "\x1b[1m";
const UNDERLINE = "\x1b[4m";

/** The rows shown around `cursor`, at most a page of them. */
const visibleRows = <A>(state: SearchState<A>) => {
  const start = Math.min(
    Math.max(0, state.cursor - Math.floor(PAGE_SIZE / 2)),
    Math.max(0, state.rows.length - PAGE_SIZE),
  );
  return { start, rows: state.rows.slice(start, start + PAGE_SIZE) };
};

const renderSearchFrame = <A>(message: string, state: SearchState<A>, theme: Prompt.Theme) => {
  const filter =
    state.query.length > 0
      ? style(theme, state.query, UNDERLINE, theme.primaryColor)
      : style(theme, "type to search", theme.mutedColor);
  const header = [
    style(theme, theme.prefix, theme.primaryColor),
    style(theme, message, BOLD),
    style(theme, theme.pointerSmall, theme.mutedColor),
    filter,
  ]
    .filter((part) => part.length > 0)
    .join(" ");
  const { start, rows } = visibleRows(state);
  const lines = rows.map((row, offset) => {
    const focused = start + offset === state.cursor;
    const pointer = focused
      ? style(theme, theme.pointer, theme.primaryColor)
      : " ".repeat(theme.pointer.length);
    if (Option.isNone(row.value)) return `${pointer} ${style(theme, row.title, theme.mutedColor)}`;
    const title = focused ? style(theme, row.title, UNDERLINE, theme.primaryColor) : row.title;
    const description =
      focused && row.description
        ? ` ${style(theme, theme.descriptionSeparator + row.description, theme.mutedColor)}`
        : "";
    return `${pointer} ${title}${description}`;
  });
  return [header, ...lines].join("\n");
};

const renderSearchSubmission = (message: string, title: string, theme: Prompt.Theme) =>
  [
    style(theme, theme.tick, theme.successColor),
    style(theme, message, BOLD),
    style(theme, theme.ellipsis, theme.mutedColor),
    style(theme, title, theme.submittedColor),
  ]
    .filter((part) => part.length > 0)
    .join(" ") + "\n";

/**
 * A list filtered by what the user types. The rows for each term come from
 * `source`, looked up once per term: a lookup that is an effect runs in the
 * background behind a loading line and replaces it when it arrives, if the
 * user is still on that term, and a failed one shows its message instead.
 */
const searchPrompt = <A>(
  options: RendererSearchOptions<A>,
  scope: Scope.Scope,
  loaded: Queue.Queue<Loaded<A>>,
): Effect.Effect<Prompt.Prompt<A>> =>
  Effect.gen(function* () {
    const cache = new Map<string, ReadonlyArray<Row<A>>>();
    const pending = new Set<string>();

    // The source's answer for `term`: plain items, or a lookup to run. A
    // source that throws or fails shows why in place of the list.
    const ask = (term: string) =>
      Effect.try(() => options.source(term === "" ? undefined : term)).pipe(
        Effect.map((items) => (Effect.isEffect(items) ? items : Effect.succeed(items))),
      );
    const settle = (lookup: Effect.Effect<ReadonlyArray<SearchItem<A>>, unknown>) =>
      lookup.pipe(
        Effect.map(toRows),
        Effect.catchCause((cause) =>
          Effect.succeed([note<A>(failureMessage(Cause.squash(cause)))]),
        ),
      );

    // The rows for `term` now: cached, computed in place for a plain source,
    // else the loading line while the lookup runs in the background.
    const rowsFor = (term: string): Effect.Effect<ReadonlyArray<Row<A>>> =>
      Effect.suspend(() => {
        const cached = cache.get(term);
        if (cached) return Effect.succeed(cached);
        if (pending.has(term)) return Effect.succeed([note<A>(LOADING)]);
        const items = options.source(term === "" ? undefined : term);
        if (!Effect.isEffect(items)) {
          const rows = toRows(items);
          cache.set(term, rows);
          return Effect.succeed(rows);
        }
        pending.add(term);
        return settle(items).pipe(
          Effect.flatMap((rows) => Queue.offer(loaded, { term, rows })),
          Effect.ensuring(Effect.sync(() => pending.delete(term))),
          Effect.forkIn(scope),
          Effect.as([note<A>(LOADING)]),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.succeed([note<A>(failureMessage(Cause.squash(cause)))]),
        ),
      );

    const withQuery = (state: SearchState<A>, query: string) =>
      Effect.map(rowsFor(query), (rows) =>
        Action.NextFrame({ state: { query, rows, cursor: firstPickable(rows) } }),
      );

    // The first rows are waited for, as there is nothing to show before them.
    const initialRows = yield* settle(Effect.flatten(ask("")));
    cache.set("", initialRows);
    const initial: SearchState<A> = {
      query: "",
      rows: initialRows,
      cursor: firstPickable(initialRows),
    };

    const frameOf = (state: SearchState<A>) =>
      Effect.map(Prompt.Theme, (theme) => renderSearchFrame(options.message, state, theme));

    return Prompt.Custom<SearchState<A>, A, Loaded<A>>(initial, loaded, {
      render: (state, action) =>
        Action.$match(action, {
          Beep: () => Effect.succeed("\x07"),
          NextFrame: ({ state: next }) => Effect.map(frameOf(next), (frame) => "\x1b[?25l" + frame),
          Submit: () =>
            Effect.map(Prompt.Theme, (theme) =>
              renderSearchSubmission(options.message, state.rows[state.cursor]?.title ?? "", theme),
            ),
        }),
      process: (event, state) => {
        if (event._tag === "Event") {
          const { term, rows } = event.value;
          cache.set(term, rows);
          if (term !== state.query) return Effect.succeed(Action.NextFrame({ state }));
          return Effect.succeed(
            Action.NextFrame({ state: { ...state, rows, cursor: firstPickable(rows) } }),
          );
        }
        const { key, input } = event.input;
        const move = (step: 1 | -1) =>
          state.cursor < 0
            ? Effect.succeed(Action.Beep())
            : Effect.succeed(
                Action.NextFrame({
                  state: { ...state, cursor: moveCursor(state.rows, state.cursor, step) },
                }),
              );
        if (key.ctrl) {
          switch (key.name) {
            case "u":
              return withQuery(state, "");
            case "p":
            case "k":
              return move(-1);
            case "n":
              return move(1);
            default:
              return Effect.succeed(Action.Beep());
          }
        }
        switch (key.name) {
          case "up":
            return move(-1);
          case "down":
          case "tab":
            return move(1);
          case "backspace":
            return state.query.length === 0
              ? Effect.succeed(Action.Beep())
              : withQuery(state, state.query.slice(0, -1));
          case "enter":
          case "return": {
            const row = state.rows[state.cursor];
            return row && Option.isSome(row.value)
              ? Effect.succeed(Action.Submit({ value: row.value.value }))
              : Effect.succeed(Action.Beep());
          }
          default: {
            const typed = Option.getOrElse(input, () => "");
            // oxlint-disable-next-line no-control-regex
            if (typed.length === 0 || key.meta || /[\x00-\x1f\x7f]/.test(typed)) {
              return Effect.succeed(Action.Beep());
            }
            return withQuery(state, state.query + typed);
          }
        }
      },
      clear: (state) =>
        Effect.gen(function* () {
          const terminal = yield* Terminal.Terminal;
          const columns = yield* terminal.columns;
          const theme = yield* Prompt.Theme;
          const frame = renderSearchFrame(options.message, state, { ...theme, colors: false });
          return eraseRows(rowsOf(frame, columns));
        }),
    });
  });

// ---------------------------------------------------------------------------
// The renderer
// ---------------------------------------------------------------------------

/**
 * The prompts rendered on the `Terminal` in context.
 */
export const promptRenderer: Effect.Effect<
  PromptRenderer,
  never,
  Terminal.Terminal | FileSystem.FileSystem
> = Effect.gen(function* () {
  const terminal = yield* Terminal.Terminal;
  const fs = yield* FileSystem.FileSystem;
  const run = runOn(terminal, fs);

  return {
    confirm: (options: ConfirmOptions) =>
      run(Prompt.Confirm({ message: options.message, initial: options.default ?? true })),
    select: <A>(options: SelectOptions<A>) => {
      const selected = options.choices.findIndex((choice) => choice.value === options.default);
      return run(
        Prompt.Select<A>({
          message: options.message,
          choices: options.choices.map((choice, index) => ({
            title: choice.name,
            value: choice.value,
            description: choice.description,
            selected: index === selected,
          })),
        }),
      );
    },
    search: <A>(options: RendererSearchOptions<A>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Scope.Scope;
          const loaded = yield* Queue.make<Loaded<A>>();
          return yield* run(yield* searchPrompt(options, scope, loaded));
        }),
      ),
    multiselect: <A>(options: MultiselectOptions<A>) =>
      run(
        Prompt.MultiSelect<A>({
          message: options.message,
          choices: options.options.map((option) => ({
            title: option.label,
            value: option.value,
            selected: options.initialValues?.includes(option.value) ?? false,
          })),
          ...(options.required === false ? {} : { min: 1 }),
        }),
      ),
    text: (options: TextOptions) =>
      run(
        Prompt.String({
          message: withPlaceholder(options),
          ...(options.default === undefined ? {} : { default: options.default }),
          validate: validated(options.validate),
        }),
      ),
    password: (options: TextOptions) =>
      run(
        Prompt.Password({ message: options.message, validate: validated(options.validate) }).pipe(
          Prompt.map(Redacted.value),
        ),
      ),
    stdinIsTerminal: Boolean(process.stdin.isTTY),
  } satisfies PromptRenderer;
});
