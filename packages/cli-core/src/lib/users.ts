const REDACTED = "[REDACTED]";
const DIRECT_REDACT_KEYS = new Set(["password", "code"]);
const OBJECT_REDACT_KEYS = new Set(["private_metadata", "unsafe_metadata"]);

export type BapiUserSummary = {
  id: string;
  first_name?: string | null;
  last_name?: string | null;
  username?: string | null;
  email_addresses?: Array<{ email_address?: string }> | null;
};

/**
 * How to filter the user search: an exact email match or a fuzzy query. An
 * empty `query` returns the unfiltered first page (used by the interactive
 * picker before the user types).
 */
export type UserSearchFilter = { email: string } | { query: string };

/**
 * A user as the interactive pickers list it: name, first email, and ID.
 */
export function formatUserChoice(user: BapiUserSummary): string {
  const email = user.email_addresses?.[0]?.email_address ?? "no email";
  const nameParts = [user.first_name, user.last_name].filter(
    (part): part is string => typeof part === "string" && part.length > 0,
  );
  const name =
    nameParts.length > 0
      ? nameParts.join(" ")
      : user.username || (email !== "no email" ? email : user.id);
  return `${name} (${email}) — ${user.id}`;
}

export function buildCreateUserPayload(options: {
  email?: string;
  phone?: string;
  username?: string;
  password?: string;
  firstName?: string;
  lastName?: string;
  externalId?: string;
}) {
  const payload: Record<string, unknown> = {};

  if (options.email) payload.email_address = [options.email];
  if (options.phone) payload.phone_number = [options.phone];
  if (options.username) payload.username = options.username;
  if (options.password) payload.password = options.password;
  if (options.firstName) payload.first_name = options.firstName;
  if (options.lastName) payload.last_name = options.lastName;
  if (options.externalId) payload.external_id = options.externalId;

  return payload;
}

export function mergeUsersPayload(
  basePayload: Record<string, unknown>,
  flagPayload: Record<string, unknown>,
): Record<string, unknown> {
  return { ...basePayload, ...flagPayload };
}

export function redactUsersDisplayPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => redactUsersDisplayPayload(entry));
  }

  if (value && typeof value === "object") {
    const redacted: Record<string, unknown> = {};

    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (DIRECT_REDACT_KEYS.has(key)) {
        redacted[key] = REDACTED;
        continue;
      }

      if (OBJECT_REDACT_KEYS.has(key) && entry != null) {
        redacted[key] = REDACTED;
        continue;
      }

      redacted[key] = redactUsersDisplayPayload(entry);
    }

    return redacted;
  }

  return value;
}
