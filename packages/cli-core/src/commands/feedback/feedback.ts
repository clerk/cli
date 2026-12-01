/**
 * `clerk feedback`: a structured report about a CLI problem, sent as one
 * `CLI_FEEDBACK` event over the telemetry channel. It does not go through
 * `finalizeAndSendTelemetry`, whose latch keeps a run to one
 * `CLI_COMMAND_EXECUTED`; this run still sends its own one of those.
 *
 * Any telemetry opt-out blocks the send: `clerk telemetry disable` promises
 * that nothing will be sent from this machine, and an explicit report is
 * still something sent. Telemetry must never affect the command, so a failed
 * send, or a config file that cannot be read or written, is `send_failed`
 * and exit 0, not a crash. The payload is built once, so the preview a person
 * confirms is the object that is sent. The report id is printed exactly when
 * the report may have been stored, because it is the handle for a later
 * removal.
 */

import { Clock, Duration, Effect, Option } from "effect";
import type { Completions } from "effect/cli";
import { HttpClientError } from "effect/http";
import { type ConfigError, UsageError, UserAbortError } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { Mode } from "../../lib/mode.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import { redactAndCap } from "../../lib/redact.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import {
  FEEDBACK_DAILY_LIMIT,
  FEEDBACK_FIELD_MAX_LENGTH,
  FEEDBACK_SEND_TIMEOUT_MS,
  FEEDBACK_WINDOW_MS,
  GITHUB_ISSUES_URL,
} from "../../startup/constants.ts";
import {
  asPostedTelemetryEvent,
  type PostedTelemetryEvent,
  type SendOutcome,
  type TelemetryEnvelope,
  type TelemetryEnvelopePreview,
  type TelemetryStatus,
} from "../../startup/telemetry.ts";
import {
  FEEDBACK_EXAMPLES,
  FEEDBACK_OUTCOME_CHOICES,
  FEEDBACK_OUTCOMES,
  FIELD_MAX_LENGTH_TEXT,
  type FeedbackOutcome,
} from "./options.ts";
import {
  checkFeedbackRateLimit,
  readRecentFeedbackSends,
  recordFeedbackSend,
  type RateLimitVerdict,
} from "./rate-limit.ts";

export {
  ATTACHED_FIELD_PHRASES,
  ATTACHED_FIELDS,
  FEEDBACK_EXAMPLES,
  FEEDBACK_OUTCOME_CHOICES,
  FEEDBACK_OUTCOMES,
  FIELD_MAX_LENGTH_TEXT,
  type FeedbackOutcome,
} from "./options.ts";

export const FEEDBACK_EVENT = "CLI_FEEDBACK";

/** The MCP tool's caps, applied after scrubbing (see `redactAndCap`). */
const FIELD_CAPS = {
  goal: 2000,
  attempted: 4000,
  issue: 4000,
  error_text: 4000,
  suggestion: 2000,
} as const;

/** The shape every `ERROR_CODE` value and API error code has, checked after lowercasing. */
const ERROR_CODE_PATTERN = /^[a-z0-9_]{1,64}$/;

/**
 * What a dry run shows as the report id. No id exists until a report is
 * sent: one shown by a dry run would name a report nobody could ever ask
 * Clerk to remove.
 */
export const DRY_RUN_REPORT_ID = "<assigned when sent>";

const FEEDBACK_NOTICE_LAST_LINE =
  "This run sends the feedback report you asked for and one usage event for this command.";

const WINDOW_HOURS = Math.round(FEEDBACK_WINDOW_MS / (60 * 60 * 1000));

export interface FeedbackOptions {
  goal?: string;
  attempted?: string;
  issue?: string;
  outcome?: string;
  command?: string;
  errorText?: string;
  errorCode?: string;
  suggestion?: string;
  dryRun?: boolean;
  yes?: boolean;
}

/**
 * The command tree that `--command` is validated against:
 * `Completions.fromCommand(rootCommand)`.
 */
export type CommandTree = Completions.CommandDescriptor;

type SendFailureReason = "telemetry_disabled" | "dev_build" | "rate_limited" | "send_failed";

/** The agent-mode output contract, one JSON object on stdout, exit 0. */
export type FeedbackResult =
  | { sent: true; report_id: string }
  | { sent: false; reason: SendFailureReason; fallback: string; report_id?: string };

/** The feedback event as it is posted (and as the preview and `--dry-run` show it). */
export type PostedFeedbackEvent = PostedTelemetryEvent<{
  event: typeof FEEDBACK_EVENT;
  payload: FeedbackPayload;
}>;

/** The agent-mode `--dry-run` output: the event a real run would post, and whether it would post it now. */
export type DryRunResult = {
  dry_run: true;
  would_send: boolean;
  reason?: SendFailureReason;
  event: PostedFeedbackEvent;
};

/** Why a send was refused, with the detail the human-mode message needs and the JSON omits. */
type Refusal = {
  reason: SendFailureReason;
  limit?: Exclude<RateLimitVerdict, { allowed: true }>["reason"];
};

type ValidatedFields = {
  goal: string | undefined;
  attempted: string | undefined;
  issue: string | undefined;
  outcome: FeedbackOutcome | undefined;
  command: string | null;
  errorText: string | null;
  errorCode: string | null;
  suggestion: string | null;
};

type CompleteFields = ValidatedFields & {
  goal: string;
  attempted: string;
  issue: string;
  outcome: FeedbackOutcome;
};

type CommandResolution =
  | { path: string }
  | { path: null; reason: "unknown" }
  | { path: null; reason: "bare_group"; group: string; subcommands: string[] };

/** A command's name, or its alias's: an alias is listed as a copy of the command under that name. */
function canonical(parent: CommandTree, node: CommandTree): CommandTree {
  return (
    parent.subcommands.find((c) => c.flags === node.flags && c.arguments === node.arguments) ?? node
  );
}

function findChild(node: CommandTree, word: string): CommandTree | undefined {
  const child = node.subcommands.find((c) => c.name === word);
  return child && canonical(node, child);
}

function hasOwnArguments(node: CommandTree): boolean {
  return node.arguments.length > 0;
}

const flagNames = (node: CommandTree): string =>
  node.flags
    .map((f) => f.name)
    .toSorted()
    .join(" ");
const argumentNames = (node: CommandTree): string => node.arguments.map((a) => a.name).join(" ");

/**
 * The child a group runs when named bare. `effect/cli` has no default
 * subcommand: such a group is given its default child's flags and
 * arguments, and its handler, which records the child's path. So the
 * default child is the one whose flags and arguments are exactly the
 * group's (a group with none of its own has no default).
 */
function defaultChild(node: CommandTree): CommandTree | undefined {
  if (node.flags.length === 0 && node.arguments.length === 0) return undefined;
  return node.subcommands.find(
    (c) =>
      canonical(node, c) === c &&
      flagNames(c) === flagNames(node) &&
      argumentNames(c) === argumentNames(node),
  );
}

/**
 * Groups whose own handler records the path of the subcommand it replaced, so
 * usage data keeps one name across the move to `effect/cli` (`deploy` is
 * recorded as `deploy run`, which the warehouse's deploy contract reads).
 */
const RECORDED_AS: ReadonlyMap<string, string> = new Map([["deploy", "deploy run"]]);

/**
 * Whether a group runs a handler of its own when named bare. The tree does
 * not record handlers, so a group that declares no flags or arguments of its
 * own (`auth`, `apps`) is taken to print its help instead.
 */
function runsItself(node: CommandTree): boolean {
  return node.flags.length > 0 || node.arguments.length > 0;
}

/**
 * Resolve `--command` to the spelling usage events record: the command whose
 * action ran (`startCommandTelemetry` in `startup/telemetry.ts`). The input is the path
 * as typed after `clerk` (a leading `clerk` is fine); arguments and flags
 * after the command are dropped. A flag before the command is complete is an
 * error, because only the parser knows whose flag it is:
 * `deploy --verbose status` runs `deploy status`, `open --print` runs
 * `open dashboard`.
 *
 * `tree` is the CLI's command tree as `Completions.fromCommand(rootCommand)`
 * describes it, so unlisted commands (`mcp run`, the bare `login`) are not
 * found. Walk rules, as the parser dispatches: a word that names a
 * child (or a child's alias) is that child. Otherwise a group with a default child
 * hands the word to that child, which must take an argument (`open users` →
 * `open dashboard`); otherwise the word is the group's own argument if it takes one
 * (`impersonate user_123` → `impersonate`), and an error if not (`users
 * lst`). A group with a default child is recorded as that child, and `deploy`
 * as `deploy run` (`RECORDED_AS`). A bare group that runs nothing itself (`auth`) never appears
 * in usage events, so it is an error that names its subcommands.
 */
export function resolveCommand(tree: CommandTree, input: string): CommandResolution {
  const words = input.trim().split(/\s+/).filter(Boolean);
  if (words[0] === "clerk") words.shift();
  let node = tree;
  const parts: string[] = [];
  for (const word of words) {
    if (word.startsWith("-")) {
      if (node.subcommands.length === 0) break;
      return { path: null, reason: "unknown" };
    }
    const child = findChild(node, word);
    if (child) {
      parts.push(child.name);
      node = child;
      continue;
    }
    if (node.subcommands.length === 0) break;
    const fallbackChild = defaultChild(node);
    if (fallbackChild) {
      if (hasOwnArguments(fallbackChild)) break;
      return { path: null, reason: "unknown" };
    }
    if (hasOwnArguments(node)) break;
    return { path: null, reason: "unknown" };
  }
  if (parts.length === 0) return { path: null, reason: "unknown" };
  const fallback = defaultChild(node);
  if (fallback) {
    parts.push(fallback.name);
    node = fallback;
  }
  if (node.subcommands.length > 0 && !runsItself(node)) {
    const seen = new Set<CommandTree>();
    return {
      path: null,
      reason: "bare_group",
      group: parts.join(" "),
      subcommands: node.subcommands
        .map((c) => canonical(node, c))
        .filter((c) => !seen.has(c) && seen.add(c))
        .map((c) => `${parts.join(" ")} ${c.name}`),
    };
  }
  const path = parts.join(" ");
  return { path: RECORDED_AS.get(path) ?? path };
}

function trimmedOrUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function isOutcome(value: string): value is FeedbackOutcome {
  return (FEEDBACK_OUTCOMES as readonly string[]).includes(value);
}

/** The free-text options by flag name, for the ceiling check. */
const TEXT_OPTIONS = (options: FeedbackOptions): Record<string, string | undefined> => ({
  goal: options.goal,
  attempted: options.attempted,
  issue: options.issue,
  "error-text": options.errorText,
  suggestion: options.suggestion,
});

const underCeiling = (value: string | undefined): string | undefined => {
  if (value === undefined || value.length <= FEEDBACK_FIELD_MAX_LENGTH) return undefined;
  return `This is ${value.length.toLocaleString("en-US")} characters; the limit is ${FIELD_MAX_LENGTH_TEXT}.`;
};

const nonEmptyUnderCeiling = (value: string | undefined): string | undefined =>
  value?.trim() ? underCeiling(value) : "This field is required.";

const usageError = (message: string) => new UsageError({ message, examples: FEEDBACK_EXAMPLES });

/**
 * Step 1 in both modes: the shape of whatever was supplied. Presence of the
 * required fields is checked afterwards, differently per mode. Validated here
 * rather than with the spec's `choices`, whose parse error names only the
 * accepted values; a usage error from the handler adds the examples.
 */
const validateShape = Effect.fn("feedback.validateShape")(function* (
  options: FeedbackOptions,
  tree: CommandTree,
) {
  for (const [name, value] of Object.entries(TEXT_OPTIONS(options))) {
    if (value !== undefined && value.length > FEEDBACK_FIELD_MAX_LENGTH) {
      return yield* usageError(
        `--${name} is ${value.length.toLocaleString("en-US")} characters; the limit is ${FIELD_MAX_LENGTH_TEXT}. Shorten it to what describes the problem.`,
      );
    }
  }

  const outcome = trimmedOrUndefined(options.outcome);
  if (outcome !== undefined && !isOutcome(outcome)) {
    return yield* usageError(
      `Invalid --outcome "${outcome}". Expected one of: ${FEEDBACK_OUTCOMES.join(", ")}.`,
    );
  }

  const commandInput = trimmedOrUndefined(options.command);
  let command: string | null = null;
  if (commandInput !== undefined) {
    const resolved = resolveCommand(tree, commandInput);
    if (resolved.path === null) {
      return yield* usageError(
        resolved.reason === "bare_group"
          ? `"${resolved.group}" runs nothing on its own; name the subcommand: ${resolved.subcommands.join(", ")}.`
          : `Unknown --command "${commandInput}". Use the command path as you would type it after \`clerk\`, e.g. "users list".`,
      );
    }
    command = resolved.path;
  }

  // Lowercased, so `NOT_LINKED` and `not_linked` are one code for the repeat
  // check and in the warehouse.
  const errorCodeInput = trimmedOrUndefined(options.errorCode);
  const errorCode = errorCodeInput?.toLowerCase() ?? null;
  if (errorCode !== null && !ERROR_CODE_PATTERN.test(errorCode)) {
    return yield* usageError(
      `Invalid --error-code "${errorCodeInput}". Expected the code from the error output: letters, digits and underscores, e.g. not_linked.`,
    );
  }

  const fields: ValidatedFields = {
    goal: trimmedOrUndefined(options.goal),
    attempted: trimmedOrUndefined(options.attempted),
    issue: trimmedOrUndefined(options.issue),
    outcome,
    command,
    errorText: trimmedOrUndefined(options.errorText) ?? null,
    errorCode,
    suggestion: trimmedOrUndefined(options.suggestion) ?? null,
  };
  return fields;
});

const REQUIRED: Array<"goal" | "attempted" | "issue" | "outcome"> = [
  "goal",
  "attempted",
  "issue",
  "outcome",
];

function missingFields(fields: ValidatedFields): string[] {
  return REQUIRED.filter((name) => fields[name] === undefined);
}

/** Agent mode: a missing field is an input the agent can fix, so it is the usage error, never `sent: false`. */
const requireFields = (fields: ValidatedFields): Effect.Effect<CompleteFields, UsageError> => {
  const missing = missingFields(fields);
  if (missing.length === 0) return Effect.succeed(fields as CompleteFields);
  return Effect.fail(
    usageError(
      `Missing required ${missing.length === 1 ? "option" : "options"}: ${missing.map((name) => `--${name}`).join(", ")}.`,
    ),
  );
};

/**
 * Human mode: ask for whatever was not passed as a flag, each flag answering
 * its prompt. `--command` and `--error-code` are flags only.
 */
const promptMissingFields = Effect.fn("feedback.promptMissingFields")(function* (
  fields: ValidatedFields,
) {
  const prompts = yield* Prompts;
  const goal = (yield* prompts.text({
    message: "What were you trying to do?",
    validate: nonEmptyUnderCeiling,
    answeredBy: { flag: "--goal", value: Option.fromNullishOr(fields.goal) },
  })).trim();
  const attempted = yield* requiredFromEditor(
    "What did you run, and what did you expect? (opens your editor)",
    "--attempted",
    fields.attempted,
  );
  const outcome = yield* prompts.select<FeedbackOutcome>({
    message: "How did it end?",
    choices: FEEDBACK_OUTCOME_CHOICES.map((choice) => ({
      value: choice.value,
      name: `${choice.value}: ${choice.description}`,
    })),
    answeredBy: { flag: "--outcome", value: Option.fromNullishOr(fields.outcome) },
  });
  const issue = yield* requiredFromEditor(
    "What went wrong or was confusing? (opens your editor)",
    "--issue",
    fields.issue,
  );
  const complete: CompleteFields = { ...fields, goal, attempted, outcome, issue };
  return complete;
});

/**
 * The editor prompt for a required field, answered by `flag`'s value when
 * `answer` has one. An empty save cancels, as an empty message cancels `git commit`. Requiring
 * a value instead would loop: `Prompts.editor` reopens at once when its check
 * fails, so an editor that returns before anything is typed relaunches
 * without end.
 */
const requiredFromEditor = Effect.fn("feedback.requiredFromEditor")(function* (
  message: string,
  flag: string,
  answer: string | undefined,
) {
  const value = (yield* (yield* Prompts).editor({
    message,
    postfix: ".md",
    validate: underCeiling,
    answeredBy: { flag, value: Option.fromNullishOr(answer) },
  })).trim();
  if (value) return value;
  yield* (yield* Log).warn(
    `Nothing was written in the editor, so the report was not sent. If it closed before you could type, point VISUAL or EDITOR at an editor that waits (for example "code --wait"), or pass ${flag}.`,
  );
  return yield* new UserAbortError();
});

/** The report as sent. `redactions` is the sum across the free-text fields. */
export type FeedbackPayload = TelemetryEnvelopePreview & {
  report_id: string;
  source: "cli";
  goal: string;
  attempted: string;
  issue: string;
  outcome: FeedbackOutcome;
  command: string | null;
  error_text: string | null;
  error_code: string | null;
  suggestion: string | null;
  redactions: number;
};

/**
 * The exact key list is pinned by a test, like the command event's: the
 * warehouse parses this payload by key. Built from the named fields and the
 * envelope only; never from files, environment variables, transcripts or argv.
 * Called once per run: the object it returns is previewed and then sent.
 */
function buildPayload(
  fields: CompleteFields,
  envelope: TelemetryEnvelopePreview,
  reportId: string,
): FeedbackPayload {
  const goal = redactAndCap(fields.goal, FIELD_CAPS.goal);
  const attempted = redactAndCap(fields.attempted, FIELD_CAPS.attempted);
  const issue = redactAndCap(fields.issue, FIELD_CAPS.issue);
  const errorText =
    fields.errorText === null ? null : redactAndCap(fields.errorText, FIELD_CAPS.error_text);
  const suggestion =
    fields.suggestion === null ? null : redactAndCap(fields.suggestion, FIELD_CAPS.suggestion);
  const redactions =
    goal.redactions +
    attempted.redactions +
    issue.redactions +
    (errorText?.redactions ?? 0) +
    (suggestion?.redactions ?? 0);
  return {
    ...envelope,
    report_id: reportId,
    source: "cli",
    goal: goal.text,
    attempted: attempted.text,
    issue: issue.text,
    outcome: fields.outcome,
    command: fields.command,
    error_text: errorText?.text ?? null,
    error_code: fields.errorCode,
    suggestion: suggestion?.text ?? null,
    redactions,
  };
}

const peekEnvelope = Telemetry.use((telemetry) => telemetry.peekEnvelope);

/** The envelope for a real send, or null when the config file cannot be written (no machine id yet). */
const buildEnvelopeOrNull: Effect.Effect<TelemetryEnvelope | null, never, Telemetry | Log> =
  Telemetry.use((telemetry) => telemetry.envelope).pipe(
    Effect.catch((error) =>
      Log.use((log) =>
        log.debug(`feedback: could not build the telemetry envelope: ${error}`),
      ).pipe(Effect.as(null)),
    ),
  );

function refusalFor(status: TelemetryStatus): Refusal | null {
  if (status.enabled) return null;
  return { reason: status.reason === "dev-build" ? "dev_build" : "telemetry_disabled" };
}

/** The opt-out as of now; a config file that cannot be read is `send_failed`, never a crash. */
const currentRefusal = Effect.gen(function* () {
  const status = yield* (yield* Telemetry).status;
  return refusalFor(status);
}).pipe(
  Effect.catch((error: ConfigError) =>
    Log.use((log) => log.debug(`feedback: could not read the telemetry status: ${error}`)).pipe(
      Effect.as<Refusal>({ reason: "send_failed" }),
    ),
  ),
);

/** Opt-out, then the cap. Null when the report may go; `send_failed` when the config file cannot be read. */
const gate = Effect.fn("feedback.gate")(function* (fields: ValidatedFields) {
  const refused = yield* currentRefusal;
  if (refused) return refused;
  const recent = yield* readRecentFeedbackSends(yield* Clock.currentTimeMillis);
  const verdict = checkFeedbackRateLimit(recent, {
    command: fields.command,
    errorCode: fields.errorCode,
  });
  if (!verdict.allowed) return { reason: "rate_limited", limit: verdict.reason } satisfies Refusal;
  return null;
});

function describeRefusal(refusal: Refusal): string {
  switch (refusal.reason) {
    case "telemetry_disabled":
      return "Telemetry is disabled on this machine, so `clerk feedback` sends nothing (`clerk telemetry status` says why).";
    case "dev_build":
      return "This is a dev build, where telemetry is off, so `clerk feedback` sends nothing.";
    case "rate_limited":
      return refusal.limit === "repeat"
        ? `This machine already sent a report with the same command and error code in the last ${WINDOW_HOURS} hours.`
        : `This machine has sent ${FEEDBACK_DAILY_LIMIT} reports in ${WINDOW_HOURS} hours, which is the limit.`;
    case "send_failed":
      return "The report could not be sent (the endpoint did not accept it in time, or the local config could not be written).";
  }
}

function resultOf(refusal: Refusal, reportId?: string): FeedbackResult {
  return {
    sent: false,
    reason: refusal.reason,
    fallback: GITHUB_ISSUES_URL,
    ...(reportId ? { report_id: reportId } : {}),
  };
}

const printRefusal = Effect.fn("feedback.printRefusal")(function* (
  refusal: Refusal,
  reportId?: string,
) {
  const log = yield* Log;
  const result = resultOf(refusal, reportId);
  if ((yield* Mode).isAgent) {
    yield* log.data(JSON.stringify(result));
    return;
  }
  yield* log.warn(describeRefusal(refusal));
  yield* log.info(`You can file it instead at ${GITHUB_ISSUES_URL}`);
  if (reportId) yield* log.info(`Report id: ${reportId}`);
});

const printSent = Effect.fn("feedback.printSent")(function* (reportId: string) {
  const log = yield* Log;
  if ((yield* Mode).isAgent) {
    yield* log.data(JSON.stringify({ sent: true, report_id: reportId } satisfies FeedbackResult));
    return;
  }
  yield* log.success(`Sent. Thank you. Report id: ${reportId}`);
});

/** The report as the event the CLI posts: `sdk`, `sdkv` (the CLI version), the event name and the payload. */
function feedbackEvent(payload: FeedbackPayload): PostedFeedbackEvent {
  return asPostedTelemetryEvent({ event: FEEDBACK_EVENT, payload });
}

const printEvent = (payload: FeedbackPayload) =>
  Log.use((log) => log.data(JSON.stringify(feedbackEvent(payload), null, 2)));

/** What became of a feedback send: sent, or refused, with whether the report may have been stored (which earns the report id). */
type FeedbackSendResult = { sent: true } | { sent: false; refusal: Refusal; posted: boolean };

/**
 * Connection failures where the request never left the machine: a refused
 * connection, a host that does not resolve, no network, a socket that could
 * not open. Bun reports a refused connection, an unresolvable host and a
 * sandbox that blocks outbound connections as `ConnectionRefused` or
 * `FailedToOpenSocket`; the Node-style codes cover the same failures from
 * other runtimes and proxies.
 */
const CONNECTION_NEVER_MADE = new Set([
  "ConnectionRefused",
  "FailedToOpenSocket",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
]);

/** Permission errors that, raised by the `connect` syscall, mean a sandbox or firewall refused the connection. */
const CONNECT_DENIED = new Set(["EPERM", "EACCES"]);

/**
 * A server certificate the client rejected (self-signed, an untrusted chain,
 * expired or not yet valid, issued for another host): the TLS handshake
 * fails before any request is sent. Bun's fetch throws these codes, and
 * Node's puts the same ones on the cause.
 */
const CERTIFICATE_REJECTED = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/**
 * Whether the error proves no connection was made: one of the codes above,
 * or a permission error raised by `connect`. Read only from structured
 * fields (`code`, `syscall`) on the error or on its cause, where Node's
 * fetch puts them; never from the message or the URL, since a proxy
 * answering "access denied", or a telemetry URL containing "sandbox", says
 * nothing about whether the request left the machine. When it is true,
 * nothing left the machine: the send is not counted and gets no report id.
 * Anything else, a timeout included, may have reached the server. A failed
 * request is read through to what `fetch` threw.
 */
function provesNoConnection(failure: unknown): boolean {
  const error =
    failure instanceof HttpClientError.HttpClientError
      ? (failure.reason as { cause?: unknown }).cause
      : failure;
  for (const candidate of [error, (error as { cause?: unknown } | null)?.cause]) {
    const fields = candidate as { code?: unknown; syscall?: unknown } | null | undefined;
    const code = fields?.code;
    if (typeof code !== "string") continue;
    if (CONNECTION_NEVER_MADE.has(code) || CERTIFICATE_REJECTED.has(code)) return true;
    if (CONNECT_DENIED.has(code) && fields?.syscall === "connect") return true;
  }
  return false;
}

/**
 * POST the report exactly as built and say what became of it. The opt-out is
 * read once more before the first-run notice, so one that landed during the
 * confirmation neither posts nor consumes the notice.
 *
 * `posted` (the report may have been stored: a 2xx or 5xx, a timeout, or a
 * failure the CLI cannot place) earns the report id and the full count
 * against the cap. A 4xx stored nothing, so it counts toward the daily total
 * only: a corrected retry is not blocked, and a retry loop stays bounded. A
 * failure that {@link provesNoConnection} sent nothing: no id, no count.
 * Ctrl-C while the request is out still prints the id and records the send,
 * since the request may have landed.
 */
const send = Effect.fn("feedback.send")(function* (payload: FeedbackPayload) {
  const log = yield* Log;
  const failed = (posted: boolean): FeedbackSendResult => ({
    sent: false,
    refusal: { reason: "send_failed" },
    posted,
  });

  const refused = yield* Effect.gen(function* () {
    const refusal = refusalFor(yield* (yield* Telemetry).status);
    if (refusal) return refusal;
    // Immediately before the POST, so the notice never promises a report that
    // an opt-out, the cap or a declined confirmation stopped.
    yield* (yield* Telemetry).showNoticeOnce(FEEDBACK_NOTICE_LAST_LINE);
    return null;
  }).pipe(
    Effect.catch((error) =>
      log
        .debug(`feedback: could not prepare the send: ${error}`)
        .pipe(Effect.as<Refusal>({ reason: "send_failed" })),
    ),
  );
  if (refused) {
    const result: FeedbackSendResult = { sent: false, refusal: refused, posted: false };
    return result;
  }

  let posted = false;
  const record = (dailyTotalOnly = false) =>
    Effect.flatMap(Clock.currentTimeMillis, (sentAt) =>
      recordFeedbackSend({
        sentAt,
        command: payload.command,
        errorCode: payload.error_code,
        ...(dailyTotalOnly ? { dailyTotalOnly } : {}),
      }),
    );

  const telemetry = yield* Telemetry;
  const outcome = yield* telemetry
    .send({ event: FEEDBACK_EVENT, payload }, () => {
      posted = true;
    })
    .pipe(
      Effect.timeout(Duration.millis(FEEDBACK_SEND_TIMEOUT_MS)),
      Effect.map((value): SendOutcome | FeedbackSendResult => value),
      Effect.catch((error) =>
        Effect.gen(function* () {
          // A connection that was never made sent nothing: no count, no id.
          const sent = posted && !provesNoConnection(error);
          if (sent) yield* record();
          yield* log.debug(`feedback: send failed: ${error}`);
          return failed(sent);
        }),
      ),
      // A request that was out may have landed, so Ctrl-C still prints its id
      // and records it; the id first, so it is on screen however the exit goes.
      Effect.onInterrupt(() =>
        posted
          ? printRefusal({ reason: "send_failed" }, payload.report_id).pipe(
              Effect.andThen(record()),
            )
          : Effect.void,
      ),
    );
  if (typeof outcome !== "string") return outcome;

  if (outcome === "disabled") {
    const result: FeedbackSendResult = {
      sent: false,
      refusal: { reason: "telemetry_disabled" },
      posted: false,
    };
    return result;
  }
  // Any response means the request reached the server, so it counts toward
  // the daily total. A 4xx was not stored: no id, and no repeat block.
  if (outcome === "refused") {
    yield* record(true);
    return failed(false);
  }
  yield* record();
  if (outcome === "rejected") return failed(posted);
  const result: FeedbackSendResult = { sent: true };
  return result;
});

const printOutcome = (outcome: FeedbackSendResult, reportId: string) =>
  outcome.sent
    ? printSent(reportId)
    : printRefusal(outcome.refusal, outcome.posted ? reportId : undefined);

/**
 * What a dry run would report: the refusal a real run would meet now from
 * the opt-out or the rate limit, and the envelope to show. It does not try to
 * foresee a config file that a real run could not write; that run still
 * reports `send_failed`. Creates a machine id only when telemetry is on: an
 * opted-out machine shows the id it already has, or null, and so does one
 * whose id cannot be created.
 */
const dryRunVerdict = Effect.fn("feedback.dryRunVerdict")(function* (fields: CompleteFields) {
  const refusal = yield* gate(fields);
  const telemetryOff = refusal?.reason === "telemetry_disabled" || refusal?.reason === "dev_build";
  const built = telemetryOff ? null : yield* buildEnvelopeOrNull;
  const envelope: TelemetryEnvelopePreview = built ?? (yield* peekEnvelope);
  return { refusal, envelope };
});

/**
 * `--dry-run`: the exact event, and whether a real run would send it now.
 * Runs before the gates on purpose (it is how someone sees what would be
 * sent) but reports what the gates would say. Whatever fails while deciding,
 * it prints its own shape, with `send_failed`.
 */
const dryRun = Effect.fn("feedback.dryRun")(function* (fields: CompleteFields) {
  const log = yield* Log;
  const { refusal, envelope } = yield* dryRunVerdict(fields).pipe(
    // Every failure the gates can meet already decides `send_failed`, so
    // what is left is a defect; an interrupt still stops the run.
    Effect.catchDefect((defect) =>
      Effect.gen(function* () {
        yield* log.debug(`feedback: dry run could not decide: ${defect}`);
        return {
          refusal: { reason: "send_failed" } as Refusal | null,
          envelope: yield* peekEnvelope,
        };
      }),
    ),
  );
  const report = buildPayload(fields, envelope, DRY_RUN_REPORT_ID);

  if ((yield* Mode).isAgent) {
    const result: DryRunResult = {
      dry_run: true,
      would_send: refusal === null,
      ...(refusal ? { reason: refusal.reason } : {}),
      event: feedbackEvent(report),
    };
    yield* log.data(JSON.stringify(result));
    return;
  }

  yield* printEvent(report);
  yield* log.info(
    "Dry run: no report was sent. (The usual usage event for this command still applies.)",
  );
  if (refusal) {
    yield* log.warn(`A real run would not send this report now: ${describeRefusal(refusal)}`);
  } else {
    yield* log.info("A real run would send this report now.");
  }
});

/**
 * `clerk feedback` as an Effect program.
 *
 * Agent: shape → presence → dry-run → opt-out → cap → notice → POST.
 * Human: shape → dry-run (prompting first) → opt-out → cap → prompts →
 * opt-out again → preview and confirmation → notice → POST.
 *
 * Presence is checked before gating for an agent, because missing input is a
 * usage error, and after it for a person, so someone opted out or capped is
 * told before writing a report. The second human opt-out read honours an
 * opt-out that landed while the editor was open, before a machine id exists.
 */
export const feedbackProgram = Effect.fn("feedback")(function* (
  options: FeedbackOptions,
  tree: CommandTree,
) {
  const log = yield* Log;
  const fields = yield* validateShape(options, tree);

  if ((yield* Mode).isAgent) {
    const complete = yield* requireFields(fields);
    if (options.dryRun) return yield* dryRun(complete);
    const reportId = crypto.randomUUID();
    const refused = yield* gate(complete);
    if (refused) return yield* printRefusal(refused);
    const envelope = yield* buildEnvelopeOrNull;
    if (!envelope) return yield* printRefusal({ reason: "send_failed" });
    return yield* printOutcome(yield* send(buildPayload(complete, envelope, reportId)), reportId);
  }

  if (options.dryRun) return yield* dryRun(yield* promptMissingFields(fields));
  const reportId = crypto.randomUUID();

  const refused = yield* gate(fields);
  if (refused) return yield* printRefusal(refused);

  const complete = yield* promptMissingFields(fields);
  const refusedAfterPrompts = yield* currentRefusal;
  if (refusedAfterPrompts) return yield* printRefusal(refusedAfterPrompts);

  const envelope = yield* buildEnvelopeOrNull;
  if (!envelope) return yield* printRefusal({ reason: "send_failed" });
  const payload = buildPayload(complete, envelope, reportId);
  yield* log.info("This is exactly what will be sent:");
  yield* printEvent(payload);
  yield* log.info(
    `${payload.redactions} ${payload.redactions === 1 ? "replacement" : "replacements"} made for secrets, home paths or email addresses.`,
  );
  const ok = yield* (yield* Prompts).confirm({
    message: "Send this report to Clerk?",
    default: true,
    answeredBy: answeredByYes(options.yes),
  });
  if (!ok) return yield* new UserAbortError();
  return yield* printOutcome(yield* send(payload), reportId);
});

/**
 * The action for `clerk feedback`.
 */
export async function feedback(options: FeedbackOptions, tree: CommandTree): Promise<void> {
  await runCliEffect(feedbackProgram(options, tree), MainLayer);
}
