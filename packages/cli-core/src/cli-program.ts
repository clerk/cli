import {
  Cause,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Path,
  Queue,
  Stdio,
  Terminal,
} from "effect";
import { CliConfig, CliError as EffectCliError, CliOutput, Command, GlobalFlag } from "effect/cli";
import type { FlagDoc, HelpDoc } from "effect/cli/HelpDoc";
import { ChildProcessSpawner } from "effect/process";
import { extras } from "@clerk/cli-extras";
import { agentsCommand } from "./commands/agents/index.ts";
import { apiCommand } from "./commands/api/index.ts";
import { appsCommand } from "./commands/apps/index.ts";
import { authCommand, loginCommand, logoutCommand } from "./commands/auth/index.ts";
import { completionCommand } from "./commands/completion/index.ts";
import { configCommand } from "./commands/config/index.ts";
import { deployCommand } from "./commands/deploy/index.ts";
import { doctorCommand } from "./commands/doctor/index.ts";
import { envCommand } from "./commands/env/index.ts";
import { feedbackCommand } from "./commands/feedback/index.ts";
import { impersonateCommand } from "./commands/impersonate/index.ts";
import { initCommand } from "./commands/init/index.ts";
import { linkCommand } from "./commands/link/index.ts";
import { logsCommand } from "./commands/logs/index.ts";
import { mcpCommand } from "./commands/mcp/index.ts";
import { migrateCommand } from "./commands/migrate/index.ts";
import { openCommand } from "./commands/open/index.ts";
import { securityCommand } from "./commands/security/index.ts";
import { switchEnvCommand } from "./commands/switch-env/index.ts";
import { telemetryCommand } from "./commands/telemetry/index.ts";
import { disableCommand, enableCommand } from "./commands/toggles/index.ts";
import { unlinkCommand } from "./commands/unlink/index.ts";
import { updateCommand } from "./commands/update/index.ts";
import { usersCommand } from "./commands/users/index.ts";
import { webhooksCommand } from "./commands/webhooks/index.ts";
import { whoamiCommand } from "./commands/whoami/index.ts";
import {
  action,
  ActionFailure,
  GLOBAL_FLAGS,
  HelpText,
  invocationVerbose,
  setInvocation,
} from "./lib/command.ts";
import { bold, colorDisabled } from "./startup/color.ts";
import { CliError, ERROR_CODE, EXIT_CODE } from "./startup/errors.ts";
import { failureExitCode, failureOfThrown } from "./startup/failure.ts";
import { formatExamplesBlock, type Example } from "./startup/help.ts";
import { expandInputJson } from "./startup/input-json.ts";
import { log } from "./startup/log.ts";
import { isAgent, setMode } from "./startup/mode.ts";
import { interruptedExitCode } from "./startup/signals.ts";
import {
  finalizeAndSendTelemetry,
  telemetryResultForError,
  telemetryResultForSoftExit,
} from "./startup/telemetry.ts";
import { CURRENT_VERSION } from "./startup/version.ts";

/** The command groups, in the order help lists them. */
const COMMANDS = [
  initCommand,
  authCommand,
  loginCommand,
  logoutCommand,
  linkCommand,
  unlinkCommand,
  whoamiCommand,
  openCommand,
  appsCommand,
  usersCommand,
  logsCommand,
  impersonateCommand,
  envCommand,
  configCommand,
  telemetryCommand,
  feedbackCommand,
  enableCommand,
  disableCommand,
  apiCommand,
  doctorCommand,
  securityCommand,
  mcpCommand,
  agentsCommand,
  switchEnvCommand,
  completionCommand,
  updateCommand,
  deployCommand,
  webhooksCommand,
  migrateCommand,
  ...extras.map((extra) =>
    Command.make(extra.name, {}, action(extra.name, extra.action)).pipe(
      Command.withDescription(extra.description),
    ),
  ),
] as const;

/** The root `clerk` command: every command group and the global flags. */
export const rootCommand = Command.make("clerk").pipe(
  Command.withDescription("Clerk CLI"),
  Command.withSubcommands(COMMANDS),
  Command.withGlobalFlags(GLOBAL_FLAGS),
);

export type Program = typeof rootCommand;

/**
 * Every switch takes an attached value only (`booleanFlag`), which effect/cli's
 * help spells `--x [=boolean]`; list it as the plain switch it reads as.
 */
const asSwitch = (flags: ReadonlyArray<FlagDoc> | undefined) =>
  flags?.map((flag) => (flag.type === "[=boolean]" ? { ...flag, type: "boolean" } : flag));

/**
 * Renders a help screen with `effect/cli`'s formatter, then the command's
 * `HelpText` annotation when it has one.
 */
export function formatHelp(
  doc: HelpDoc,
  colors = !colorDisabled() && process.stdout.isTTY === true,
): string {
  const switches: HelpDoc = {
    ...doc,
    flags: asSwitch(doc.flags)!,
    inheritedFlags: asSwitch(doc.inheritedFlags),
    globalFlags: asSwitch(doc.globalFlags),
  };
  const lines = CliOutput.defaultFormatter({ colors }).formatHelpDoc(switches).split("\n");
  // effect/cli's formatter leaves no blank line between a lone SUBCOMMANDS
  // table and the EXAMPLES heading that follows it.
  const examples = lines.indexOf(colors ? bold("EXAMPLES") : "EXAMPLES");
  if (examples > 0 && lines[examples - 1] !== "") lines.splice(examples, 0, "");
  const rendered = lines.join("\n");
  const extra = Context.getOrUndefined(doc.annotations, HelpText);
  return extra ? `${rendered}\n\n${extra}` : rendered;
}

/**
 * The services `effect/cli` asks for. Parsing reads no files and spawns
 * nothing (each command runs its program on its own layer), so none of them
 * does anything.
 */
const ParserPlatform = Layer.mergeAll(
  FileSystem.layerNoop({}),
  Path.layer,
  Stdio.layerTest({}),
  Layer.succeed(
    Terminal.Terminal,
    Terminal.make({
      columns: Effect.succeed(80),
      rows: Effect.succeed(24),
      size: Effect.gen(function* () {
        const queue = yield* Queue.sliding<Terminal.Size, Cause.Done>(1);
        Queue.offerUnsafe(queue, { columns: 80, rows: 24 });
        return queue;
      }),
      readInput: Effect.die("effect/cli: no terminal input"),
      readLine: Effect.die("effect/cli: no terminal input"),
      display: () => Effect.void,
    }),
  ),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die("effect/cli: no process spawning")),
  ),
);

export function formatApiBody(body: string, verbose: boolean): string {
  if (verbose) {
    try {
      return "\n" + JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      return "\n" + body;
    }
  }

  try {
    const parsed = JSON.parse(body);
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      return parsed.errors.map(formatSingleError).join("\n");
    }
    if (parsed.error) return parsed.error;
    if (parsed.message) return parsed.message;
  } catch {
    // not JSON
  }

  if (body.length > 200) return body.slice(0, 200) + "...";
  return body;
}

function formatSingleError(err: {
  message?: string;
  code?: string;
  meta?: Record<string, unknown>;
}): string {
  let msg = err.message ?? "Unknown error";
  const meta = err.meta;
  if (!meta) return msg;

  switch (err.code) {
    case "unsupported_subscription_plan_features": {
      const features = meta.unsupported_features;
      if (Array.isArray(features) && features.length > 0) {
        msg += `\n  Unsupported features: ${features.join(", ")}`;
      }
      break;
    }
    case "feature_not_enabled": {
      if (meta.param_name) {
        msg += `\n  Feature: ${meta.param_name}`;
      }
      break;
    }
    case "unknown_config_key": {
      const suggestions = meta.suggestions;
      if (Array.isArray(suggestions) && suggestions.length > 0) {
        msg += `\n  Did you mean: ${suggestions.join(", ")}`;
      }
      if (meta.param_name) {
        msg += `\n  Parameter: ${meta.param_name}`;
      }
      break;
    }
    default: {
      if (meta.param_name) {
        msg += `\n  Parameter: ${meta.param_name}`;
      }
      break;
    }
  }
  return msg;
}

/** How the parse ended, when it ended without running a command. */
type Presented =
  | { readonly _tag: "Help"; readonly helpDoc: HelpDoc }
  | { readonly _tag: "Version" };

/** The value `--mode` was given on the line, so a usage error picks its format. */
function modeOnLine(argv: readonly string[]): "human" | "agent" | undefined {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") break;
    const value =
      token === "--mode" ? argv[i + 1] : token.startsWith("--mode=") ? token.slice(7) : undefined;
    if (value === "human" || value === "agent") return value;
  }
  return undefined;
}

/**
 * Parse and run a command line, handling all typed errors with user-facing
 * messages. Used by `cli.ts` for real execution (`args` defaults to
 * `process.argv` after the binary) and by integration tests, which pass an
 * `exit` that reports the code instead of ending the test process.
 */
export async function runProgram(
  args?: readonly string[],
  options?: { exit?: (code: number) => never },
): Promise<void> {
  const exit = options?.exit ?? ((code: number) => process.exit(code));
  setInvocation([], rootCommand);
  try {
    const argv = await expandInputJson([...(args ?? process.argv.slice(2))]);
    setInvocation(argv, rootCommand);

    let presented: Presented | undefined;
    let implicitHelp: HelpDoc | undefined;
    const presenter: CliOutput.Presenter = {
      present: (event) =>
        Effect.sync(() => {
          if (event._tag === "Version") presented = { _tag: "Version" };
          else if (event._tag === "Help" && event.reason === "Requested")
            presented = { _tag: "Help", helpDoc: event.helpDoc };
          else if (event._tag === "Help") implicitHelp = event.helpDoc;
        }),
    };
    const result = await Effect.runPromiseExit(
      Command.runWith(rootCommand, { version: CURRENT_VERSION, renderErrors: false })(argv).pipe(
        Effect.provide(CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] })),
        Effect.provide(CliOutput.layerPresenter(presenter)),
        Effect.provide(ParserPlatform),
      ),
    );

    if (Exit.isFailure(result)) {
      const error = Cause.squash(result.cause);
      if (error instanceof ActionFailure) throw error.error;
      if (
        EffectCliError.isCliError(error) &&
        error._tag === "ShowHelp" &&
        error.errors.length === 0
      ) {
        // A group named without a subcommand: its help, as a usage hint.
        if (implicitHelp) log.ui(`${formatHelp(implicitHelp, false)}\n`);
        throw new BareGroup();
      }
      if (EffectCliError.isCliError(error)) {
        // No command ran to apply `--mode`, and it picks the error's format.
        const mode = modeOnLine(argv);
        if (mode) setMode(mode);
        const path = error._tag === "ShowHelp" ? error.commandPath : ["clerk"];
        const messages = (error._tag === "ShowHelp" ? error.errors : [error]).map(parseMessage);
        throw new CliError(usageMessage(path, messages.join("\n")), {
          code: ERROR_CODE.USAGE_ERROR,
          exitCode: EXIT_CODE.USAGE,
        });
      }
      throw error;
    }
    if (presented?._tag === "Version") {
      log.data(CURRENT_VERSION);
      return;
    }
    if (presented?._tag === "Help") {
      log.data(formatHelp(presented.helpDoc));
      return;
    }

    // Ctrl-C aborts in-flight work, so a command can finish or fail *because* it
    // was interrupted. The SIGINT handler already owns rendering, telemetry, and
    // the exit for that case; racing it here would report the wrong outcome.
    if (interruptedExitCode() !== null) return;
    // Some commands report failure via process.exitCode instead of throwing —
    // read it back so telemetry doesn't record them as successes. What a
    // nonzero code there *meant* is the command's to say, via
    // `declareSoftExitOutcome`; absent a declaration this is still an error.
    const softExitCode = Number(process.exitCode ?? EXIT_CODE.SUCCESS);
    await finalizeAndSendTelemetry(telemetryResultForSoftExit(softExitCode));
  } catch (error) {
    // Nothing ran, so there is no event to send.
    if (error instanceof BareGroup) return exit(EXIT_CODE.GENERAL);
    if (interruptedExitCode() !== null) return;
    // Started before rendering so the message is printed before we block on the
    // send — a slow telemetry endpoint never delays the error output — then
    // awaited once at the single exit below, so no branch can forget to flush.
    // `reportError` is synchronous, so the send makes no progress until the
    // await; the ordering is the point, not overlap.
    const pendingTelemetry = finalizeAndSendTelemetry(telemetryResultForError(error));
    const exitCode = reportError(error, invocationVerbose());
    await pendingTelemetry;
    exit(exitCode);
  }
}

/**
 * A parse error's text. The CLI's own value parsers already name the flag and
 * the value, so their message stands alone rather than inside `effect/cli`'s
 * "Invalid value for flag … Expected:" frame.
 */
function parseMessage(error: EffectCliError.CliError): string {
  return error._tag === "InvalidValue" &&
    [`--${error.option}`, `<${error.option}>`].some((label) =>
      error.expected.startsWith(`Invalid ${label} value `),
    )
    ? error.expected
    : error.message;
}

/** A group named without a subcommand: its help is printed, then exit 1. */
class BareGroup {}

/** A parse error, with where to read the command's usage. */
function usageMessage(path: readonly string[], message: string): string {
  return `${message}\nRun \`${path.join(" ")} --help\` for usage.`;
}

/**
 * Render the user-facing form of a thrown error and return the exit code it
 * should produce. Deliberately does not exit: `runProgram` owns the single
 * exit so the pending telemetry send is always awaited first.
 *
 * Must stay synchronous — `runProgram` relies on nothing awaiting between the
 * telemetry send starting and the message reaching the terminal.
 *
 * The returned code is `failureExitCode`, which `telemetryResultForError`
 * reports too, so telemetry never records an exit code the user never saw.
 *
 * Exported for testing; production callers go through `runProgram`.
 */
export function reportError(error: unknown, verbose: boolean): number {
  const failure = failureOfThrown(error);
  switch (failure.kind) {
    case "abort":
      break;
    case "cli":
      if (isAgent() && failure.code) {
        outputJsonError(
          failure.code,
          failure.message,
          failure.docsUrl,
          undefined,
          failure.examples,
        );
        break;
      }
      if (failure.message) {
        log.error(failure.message);
      }
      if (failure.examples?.length) {
        log.info(`\n${formatExamplesBlock(failure.examples)}`);
      }
      if (failure.docsUrl) {
        log.info(`\nFor more information, see: ${failure.docsUrl}`);
      }
      break;
    case "api": {
      const detail = formatApiBody(failure.body, verbose);
      const prefix = failure.context ?? "Request failed";
      if (isAgent()) {
        const apiErrors: ApiErrorEntry[] | undefined =
          failure.code || failure.meta
            ? [
                {
                  ...(failure.code ? { code: failure.code } : {}),
                  ...(failure.message ? { message: failure.message } : {}),
                  ...(failure.meta ? { meta: failure.meta } : {}),
                },
              ]
            : undefined;
        outputJsonError(
          failure.code ?? "api_error",
          `${prefix} (${failure.status}): ${detail}`,
          undefined,
          apiErrors,
        );
        break;
      }
      log.error(`${prefix} (${failure.status}): ${detail}`);
      if (verbose && failure.url) {
        log.error(`       URL: ${failure.url}`);
      }
      if (verbose && failure.clerkTraceId) {
        log.error(`       Trace: ${failure.clerkTraceId}`);
      }
      break;
    }
    case "unexpected":
      if (isAgent()) {
        outputJsonError("unexpected_error", failure.message);
      } else {
        log.error(failure.message);
      }
      break;
  }
  return failureExitCode(failure);
}

interface ApiErrorEntry {
  code?: string;
  message?: string;
  meta?: Record<string, unknown>;
}

/** Output a structured JSON error to stderr for agent/CI consumption. */
export function outputJsonError(
  code: string,
  message: string,
  docsUrl?: string,
  errors?: ApiErrorEntry[],
  examples?: readonly Example[],
): void {
  const payload: {
    error: {
      code: string;
      message: string;
      docsUrl?: string;
      errors?: ApiErrorEntry[];
      // Raw {command, description} pairs (not the ANSI-formatted human block) so
      // an agent can read the runnable fix and retry.
      examples?: readonly Example[];
    };
  } = {
    error: { code, message },
  };
  if (docsUrl) payload.error.docsUrl = docsUrl;
  if (errors?.length) payload.error.errors = errors;
  if (examples?.length) payload.error.examples = examples;
  log.raw(JSON.stringify(payload));
}
