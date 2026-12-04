import { ERROR_CODE } from "../../../startup/errors.ts";
import { NativeStarterInputError } from "../../../lib/errors.ts";
import type { AppleTeam } from "../ios/teams.ts";

/** The questions a new app's answers come from, for an agent to ask the user. */
export const STARTER_QUESTIONS = {
  name: { flag: "--name", question: "What would you like to name your app?" },
  bundleId: { flag: "--bundle-id", question: "What Bundle ID should your app use?" },
  teamId: { flag: "--team-id", question: "Which Apple Developer team should sign your app?" },
  androidPackage: {
    flag: "--android-package",
    question: "What applicationId (package name) should your Android app use?",
  },
} as const;

/**
 * A new app's answer that only the user can give. It fails like any usage error; with `--json`,
 * init also reports it as an `input-required` status naming the flag to rerun with.
 */
export function starterInputRequired(
  message: string,
  field: keyof typeof STARTER_QUESTIONS,
  extra: { suggestion?: string; choices?: AppleTeam[] } = {},
  code:
    | typeof ERROR_CODE.USAGE_ERROR
    | typeof ERROR_CODE.PROJECT_DIR_EXISTS = ERROR_CODE.USAGE_ERROR,
): NativeStarterInputError {
  return new NativeStarterInputError({ message, field, ...extra, code });
}

/** The `input` an `input-required` status carries for a starter's missing answer. */
export function describeStarterInput(error: NativeStarterInputError) {
  const { choices, suggestion } = error;
  return {
    field: error.field,
    ...STARTER_QUESTIONS[error.field],
    issue: error.message,
    ...(suggestion !== undefined && { suggestion }),
    // No teams to offer means the user enters a Team ID, so an empty list isn't sent.
    ...(choices?.length && { choices }),
  };
}
