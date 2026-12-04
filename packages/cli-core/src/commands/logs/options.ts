/**
 * The fixed option values the `logs` spec builds its flags from, kept apart
 * from the handlers so the spec loads none of them.
 */

export const FILTER_MATCH_CHOICES = ["all", "any"] as const;
export type FilterMatch = (typeof FILTER_MATCH_CHOICES)[number];

export const GROUP_TYPE_CHOICES = ["sign_in", "sign_up"] as const;
export const GROUP_STATUS_CHOICES = ["completed", "failed"] as const;

/** The most logs `clerk logs get` returns per page. */
export const GET_MAX_LIMIT = 500;
