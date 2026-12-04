/**
 * The fixed option values `registerLogs` builds its flags from, kept apart
 * from the handlers so registration loads none of them.
 */

import { throwUsageError } from "../../startup/errors.ts";

export const FILTER_MATCH_CHOICES = ["all", "any"] as const;
export type FilterMatch = (typeof FILTER_MATCH_CHOICES)[number];

export const GROUP_TYPE_CHOICES = ["sign_in", "sign_up"] as const;
export const GROUP_STATUS_CHOICES = ["completed", "failed"] as const;

/** The most logs `clerk logs get` returns per page. */
export const GET_MAX_LIMIT = 500;

/**
 * Commander reducer for a repeatable option with a fixed set of values. Commander's
 * own `.choices()` validation is replaced by `.argParser()`, so this checks the
 * value itself; `.choices()` still feeds help and shell completion.
 */
export function collectChoice(
  flag: string,
  choices: readonly string[],
): (value: string, previous?: string[]) => string[] {
  return (value, previous = []) => {
    if (!choices.includes(value)) {
      throwUsageError(`Invalid ${flag} value "${value}". Use ${choices.join(" or ")}.`);
    }
    return [...previous, value];
  };
}
