import { Command, Completions, Flag } from "effect/cli";
import { action, optional, stringFlag, switchFlag } from "../../lib/command.ts";
import {
  ATTACHED_FIELD_PHRASES,
  FEEDBACK_EXAMPLES,
  FEEDBACK_OUTCOMES,
  FIELD_MAX_LENGTH_TEXT,
} from "./options.ts";

/**
 * The long form of `clerk feedback --help`: when to use the command, what it
 * sends, and the rules. The one-liner is the short description, so `clerk --help`
 * and the README's help block carry it. The attached fields come from the
 * same list the README is checked against.
 */
const DESCRIPTION =
  "Send Clerk a report about a problem with this CLI, or an improvement that would have helped.\n\n" +
  "Use it when a command exited 0 but did something other than what you expected, " +
  "when an error was confusing or wrong, or when a capability you needed is missing.\n\n" +
  "The report is one event on the CLI's telemetry channel: your goal, what you " +
  "attempted, what went wrong, how it ended, and optionally the command, the error " +
  "text, the error code and a suggestion, plus the usual telemetry envelope: " +
  `${ATTACHED_FIELD_PHRASES.join(", ")}.\n\n` +
  "Every text field is scrubbed before it leaves your machine, on a best-effort basis: " +
  "keys and tokens by their shape, private key blocks, Authorization headers, " +
  "credentials in URLs and in curl's -u, values assigned to secret-looking names on one line, email " +
  "addresses and home-directory paths. It misses values that span lines, structured " +
  "config files such as YAML and pretty-printed JSON, passwords with spaces, and " +
  "Markdown formatting around a label, so never include secrets, API keys or personal " +
  "data about end users. --dry-run prints exactly what would be sent.\n\n" +
  `A text field longer than ${FIELD_MAX_LENGTH_TEXT} is refused ` +
  "rather than cut. A telemetry opt-out " +
  "(`clerk telemetry disable`, CLERK_TELEMETRY_DISABLED or DO_NOT_TRACK) blocks the " +
  "send; file at https://github.com/clerk/cli/issues instead.";

export const feedbackCommand = Command.make(
  "feedback",
  {
    goal: stringFlag("goal", "What you were trying to do (required)"),
    attempted: stringFlag("attempted", "What you ran and what you expected (required)"),
    issue: stringFlag("issue", "What went wrong or was confusing (required)"),
    outcome: optional(
      Flag.Literals("outcome", FEEDBACK_OUTCOMES).pipe(
        Flag.withDescription(`How it ended: ${FEEDBACK_OUTCOMES.join(", ")} (required)`),
      ),
    ),
    command: stringFlag(
      "command",
      'The CLI command involved, as typed after `clerk` (e.g. "users list"); arguments and flags after it are dropped',
    ),
    errorText: stringFlag("error-text", "The exact error you saw"),
    errorCode: stringFlag(
      "error-code",
      "The code from the error output (e.g. not_linked); case does not matter, and it is sent in lowercase",
    ),
    suggestion: stringFlag("suggestion", "What would have helped"),
    dryRun: switchFlag(
      "dry-run",
      "Show the report that would be sent and whether a real run would send it now, without sending it",
    ),
    yes: switchFlag("yes", "Skip the confirmation prompt"),
  },
  action("feedback", async (options) => {
    const [{ feedback }, { rootCommand }] = await Promise.all([
      import("./feedback.ts"),
      // `--command` is validated against the CLI's own command tree. Loaded
      // here, not imported, because `cli-program.ts` imports this module.
      import("../../cli-program.ts"),
    ]);
    await feedback(options, Completions.fromCommand(rootCommand));
  }),
).pipe(
  Command.withShortDescription(
    "Report a wrong result, a confusing error, a missing capability or a needed improvement to Clerk",
  ),
  Command.withDescription(DESCRIPTION),
  Command.withExamples(FEEDBACK_EXAMPLES),
);
