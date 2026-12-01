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
import { extras } from "@clerk/cli-extras";
import { prepareArgv, quickOutcome } from "./startup/argv.ts";
import {
  type ActionContext,
  argument,
  BARE_COMMANDS,
  command,
  type CommandSpec,
  option,
  resolvePath,
} from "./startup/command-spec.ts";
import { getEnvironment } from "./startup/config.ts";
import {
  setCurrentEnv,
  isValidEnv,
  getCurrentEnvName,
  getAvailableEnvs,
  getPlapiBaseUrl,
} from "./startup/environment.ts";
import { CliError, ERROR_CODE, EXIT_CODE, throwUsageError } from "./startup/errors.ts";
import { failureExitCode, failureOfThrown } from "./startup/failure.ts";
import { formatExamplesBlock, type Example } from "./startup/help.ts";
import { formatHelp } from "./startup/help-format.ts";
import { expandInputJson } from "./startup/input-json.ts";
import { log, setLogLevel } from "./startup/log.ts";
import { isAgent, setMode, type Mode } from "./startup/mode.ts";
import { interruptedExitCode } from "./startup/signals.ts";
import {
  finalizeAndSendTelemetry,
  startCommandTelemetry,
  telemetryResultForError,
  telemetryResultForSoftExit,
} from "./startup/telemetry.ts";
import { maybeNotifyUpdate } from "./startup/update-check.ts";
import { CURRENT_VERSION } from "./startup/version.ts";

/** The root `clerk` command: its global options and every command group. */
export type Program = CommandSpec;

/** The options every command accepts, read by the hooks around each action. */
const GLOBAL_OPTIONS = {
  inputJson: option(
    "--input-json <json>",
    "Pass command options as a JSON string, @file.json, or - for stdin",
  ),
  mode: option(
    "--mode <mode>",
    "Force interaction mode (human or agent). Also settable via the CLERK_MODE environment variable. Defaults to agent when run by a known AI agent or without a TTY.",
  ),
  verbose: option("--verbose", "Show detailed output (enables debug messages)"),
};

/** The command groups, in the order completion offers them. */
const COMMANDS: readonly CommandSpec[] = [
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
    command(extra.name, { description: extra.description, action: extra.action }),
  ),
];

/** The terminal width help wraps to: the terminal's when stdout is one, else 80. */
function helpWidth(): number {
  return process.stdout.isTTY ? (process.stdout.columns ?? 80) : 80;
}

/**
 * `clerk help [command...]`: the help screen of the named command. Its
 * action is reached through the parser, like any other.
 */
function helpCommand(root: () => CommandSpec): CommandSpec {
  return command("help", {
    description: "Display help for command",
    arguments: { command: argument("[command...]", "The command to show help for") },
    action: async ({ command: path }) => {
      const chain = resolvePath(root(), path);
      if (!chain) throwUsageError(`Unknown command: clerk ${path.join(" ")}`);
      // A hidden stub answers `--help` itself (an experiment gate refuses it),
      // so `help` asks it too rather than describing it.
      const target = chain.at(-1)!;
      if (target.hidden && target.passThrough) {
        return target.action?.({}, {}, { path: path.join(" "), options: {} });
      }
      log.data(formatHelp(chain, helpWidth()));
    },
  });
}

export function createProgram(): Program {
  const program: Program = command("clerk", {
    description: "Clerk CLI",
    options: GLOBAL_OPTIONS,
    subcommands: [...COMMANDS, helpCommand(() => program)],
  });
  return program;
}

/**
 * The work around every action: telemetry, `--verbose` and `--mode`, the
 * active environment and its banner before; the update notice after.
 */
function actionHooks(program: Program, flags: readonly string[]) {
  // The flags set, in the order the command, then each group above it, declares them.
  const telemetryFlags = (path: string, set: readonly string[]): string[] =>
    (resolvePath(program, path.split(" ")) ?? [])
      .toReversed()
      .flatMap((spec) => Object.values(spec.options).map((o) => o.long.slice(2)))
      .filter((name, i, all) => set.includes(name) && all.indexOf(name) === i);
  return {
    before: async (context: ActionContext) => {
      if (BARE_COMMANDS.has(context.path)) return;
      // First so hook-time failures (e.g. invalid --mode) still produce an event.
      startCommandTelemetry(context.path, telemetryFlags(context.path, flags));
      // Reset log level at the start of each command invocation so a previous
      // --verbose doesn't leak into subsequent runs.
      setLogLevel("info");
      const { verbose, mode } = context.options as { verbose?: boolean; mode?: string };
      if (verbose) {
        setLogLevel("debug");
      }
      if (mode) {
        if (mode !== "human" && mode !== "agent") {
          throwUsageError(`Invalid mode "${mode}". Must be "human" or "agent".`);
        }
        setMode(mode as Mode);
      }

      // Initialize the active environment from persisted config
      const envName = await getEnvironment();
      if (envName && isValidEnv(envName)) {
        setCurrentEnv(envName); // logs env + platformApiUrl
      } else {
        if (envName) {
          log.warn(
            `Saved environment "${envName}" is not available in this binary. Falling back to production.`,
          );
          log.warn(`Available environments: ${getAvailableEnvs().join(", ")}`);
        }
        log.debug(`env: active environment is "production" (platformApiUrl=${getPlapiBaseUrl()})`);
      }

      // Print environment banner to stderr when not on production,
      // so it doesn't pollute stdout for piped commands.
      const activeEnv = getCurrentEnvName();
      if (activeEnv !== "production") {
        process.stderr.write(`[${activeEnv.toUpperCase()}]\n`);
      }
    },
    // Show update notification after each command, except for commands that
    // already perform their own version check (doctor, update).
    after: async (context: ActionContext) => {
      if (BARE_COMMANDS.has(context.path)) return;
      const name = context.path.split(" ").at(-1);
      if (name === "doctor" || name === "update") return;
      await maybeNotifyUpdate(CURRENT_VERSION);
    },
  };
}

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

/**
 * Parse and run a command line, handling all typed errors with user-facing
 * messages. Used by `cli.ts` for real execution (`args` defaults to
 * `process.argv` after the binary) and by integration tests, which pass an
 * `exit` that reports the code instead of ending the test process.
 */
export async function runProgram(
  program: Program,
  args?: string[],
  options?: { exit?: (code: number) => never },
): Promise<void> {
  const exit = options?.exit ?? ((code: number) => process.exit(code));
  let verbose = false;
  try {
    const argv = await expandInputJson([...(args ?? process.argv.slice(2))]);
    const prepared = prepareArgv(program, argv);
    verbose = prepared.flags.includes("verbose");
    const outcome =
      quickOutcome(prepared) ??
      (prepared.error
        ? { _tag: "UsageError" as const, path: prepared.path, message: prepared.error }
        : undefined) ??
      // Loaded here, not at the top: building the parser loads Effect.
      (await (
        await import("./lib/command-parser.ts")
      ).parseAndRun(program, prepared.argv, actionHooks(program, prepared.flags), CURRENT_VERSION));
    switch (outcome._tag) {
      case "Help":
        log.data(formatHelp(resolvePath(program, outcome.path)!, helpWidth()));
        return;
      case "Version":
        log.data(CURRENT_VERSION);
        return;
      case "MissingSubcommand":
        // A group named without a subcommand: its help, as a usage hint.
        log.ui(`${formatHelp(resolvePath(program, outcome.path)!, helpWidth())}\n`);
        throw new BareGroup();
      case "UsageError":
        // No action hook ran to apply `--mode`, and it picks the error's format.
        if (prepared.mode === "human" || prepared.mode === "agent") setMode(prepared.mode);
        throw new CliError(usageMessage(outcome.path, outcome.message), {
          code: ERROR_CODE.USAGE_ERROR,
          exitCode: EXIT_CODE.USAGE,
        });
      case "ActionFailed":
        throw outcome.error;
      case "Ran":
        break;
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
    const exitCode = reportError(error, verbose);
    await pendingTelemetry;
    exit(exitCode);
  }
}

/** A group named without a subcommand: its help is printed, then exit 1. */
class BareGroup {}

/** A parse error, with where to read the command's usage. */
function usageMessage(path: readonly string[], message: string): string {
  const command = ["clerk", ...path].join(" ");
  return `${message}\nRun \`${command} --help\` for usage.`;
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
