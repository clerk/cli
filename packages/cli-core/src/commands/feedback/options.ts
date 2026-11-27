/**
 * What `registerFeedback` and the `__complete` path build the command from,
 * kept apart from the handler so registration loads none of it.
 */

import { FEEDBACK_FIELD_MAX_LENGTH } from "../../startup/constants.ts";
import type { Example } from "../../startup/help.ts";
import type { TelemetryEnvelope } from "../../startup/telemetry.ts";

/**
 * Same values as the MCP server's `submit_feedback` tool, so the two read the
 * same. They are not stored together: this event goes to the telemetry
 * warehouse, not the MCP server's feedback store. The one list the help text,
 * the prompt and the shell completion all derive from.
 */
export const FEEDBACK_OUTCOME_CHOICES = [
  { value: "blocked", description: "Could not finish" },
  { value: "worked_around", description: "Finished with a workaround" },
  { value: "succeeded_with_friction", description: "Finished, but harder than it should be" },
] as const;
export type FeedbackOutcome = (typeof FEEDBACK_OUTCOME_CHOICES)[number]["value"];
export const FEEDBACK_OUTCOMES: readonly FeedbackOutcome[] = FEEDBACK_OUTCOME_CHOICES.map(
  (choice) => choice.value,
);

/**
 * What the event attaches to a report besides its fields, one phrase per
 * field, in the order the help text lists them: the telemetry envelope, and
 * the CLI version every event carries (`sdkv`). Typed against the envelope so
 * a new envelope field cannot ship without a phrase, and pinned against the
 * command's README by a test so the two always name the same fields.
 */
export const ATTACHED_FIELDS: Readonly<Record<keyof TelemetryEnvelope | "sdkv", string>> = {
  machine_uuid: "a random machine id",
  sdkv: "CLI version",
  install_method: "install method",
  ai_agent: "detected AI agent",
  terminal_program: "terminal",
  mode: "mode",
  os: "OS",
  arch: "architecture",
  ci: "CI flag",
  in_tmux: "tmux and screen flags",
  in_screen: "tmux and screen flags",
  env: "environment name",
  workspace_id: "workspace and app ids when a project is linked",
  app_id: "workspace and app ids when a project is linked",
};

/** The phrases above, each once, for the help text and the README test. */
export const ATTACHED_FIELD_PHRASES: readonly string[] = [
  ...new Set(Object.values(ATTACHED_FIELDS)),
];

/** The ceiling as the help text and the usage error print it. */
export const FIELD_MAX_LENGTH_TEXT = `${FEEDBACK_FIELD_MAX_LENGTH.toLocaleString("en-US")} characters`;

export const FEEDBACK_EXAMPLES: Example[] = [
  {
    command:
      'clerk feedback --goal "pull keys" --attempted "clerk env pull" --issue "wrote .env only" --outcome worked_around',
    description: "Report a command that did something other than expected",
  },
  {
    command: "clerk feedback --input-json @report.json",
    description: "Pass long text from a file (keys: goal, attempted, issue, outcome, ...)",
  },
  {
    command: "clerk feedback --dry-run --input-json @report.json",
    description: "Show exactly what would be sent, and send no report",
  },
];
