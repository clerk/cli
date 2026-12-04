import { Effect, Option } from "effect";
import { resolveBapiSecretKey } from "../../lib/bapi-command.ts";
import { Bapi } from "../../lib/bapi.ts";
import { dim, cyan } from "../../startup/color.ts";
import { optionalEnv } from "../../lib/environment.ts";
import { Log } from "../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { Mode } from "../../lib/mode.ts";
import { resolveUsersInstanceContext } from "./interactive/instance-context.ts";

export type UsersListOptions = {
  json?: boolean;
  secretKey?: string;
  app?: string;
  instance?: string;
  limit?: number;
  offset?: number;
  query?: string;
  emailAddress?: string[];
  phoneNumber?: string[];
  username?: string[];
  userId?: string[];
  externalId?: string[];
  orderBy?: string;
  /** The directory to resolve the target from; defaults to the process's. */
  cwd?: string;
};

type UserIdentifier = { id?: string; email_address?: string; phone_number?: string };

type BapiUser = {
  id: string;
  first_name?: string | null;
  last_name?: string | null;
  username?: string | null;
  primary_email_address_id?: string | null;
  primary_phone_number_id?: string | null;
  email_addresses?: UserIdentifier[];
  phone_numbers?: UserIdentifier[];
};

const COLUMN_PADDING = 2;
const DEFAULT_LIMIT = 100;

function appendMultiValueParam(
  searchParams: URLSearchParams,
  key: string,
  values?: string[],
): void {
  if (!values?.length) return;

  for (const value of values) {
    for (const part of value.split(",")) {
      const trimmed = part.trim();
      if (trimmed) searchParams.append(key, trimmed);
    }
  }
}

function buildUsersListPath(options: UsersListOptions, requestLimit: number): string {
  const searchParams = new URLSearchParams();

  searchParams.set("limit", String(requestLimit));
  if (typeof options.offset === "number") {
    searchParams.set("offset", String(options.offset));
  }
  if (options.query?.trim()) {
    searchParams.set("query", options.query.trim());
  }
  if (options.orderBy?.trim()) {
    searchParams.set("order_by", options.orderBy.trim());
  }

  appendMultiValueParam(searchParams, "email_address", options.emailAddress);
  appendMultiValueParam(searchParams, "phone_number", options.phoneNumber);
  appendMultiValueParam(searchParams, "username", options.username);
  appendMultiValueParam(searchParams, "user_id", options.userId);
  appendMultiValueParam(searchParams, "external_id", options.externalId);

  const query = searchParams.toString();
  return query ? `/users?${query}` : "/users";
}

function userDisplayName(user: BapiUser): string {
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
  return fullName || user.username || primaryIdentifier(user) || user.id;
}

function primaryIdentifier(user: BapiUser): string {
  const primaryEmail = user.email_addresses?.find(
    (email) => email.id && email.id === user.primary_email_address_id,
  );
  if (primaryEmail?.email_address) return primaryEmail.email_address;

  const firstEmail = user.email_addresses?.find((email) => email.email_address);
  if (firstEmail?.email_address) return firstEmail.email_address;

  const primaryPhone = user.phone_numbers?.find(
    (phone) => phone.id && phone.id === user.primary_phone_number_id,
  );
  if (primaryPhone?.phone_number) return primaryPhone.phone_number;

  const firstPhone = user.phone_numbers?.find((phone) => phone.phone_number);
  if (firstPhone?.phone_number) return firstPhone.phone_number;

  if (user.username) return user.username;

  return user.id;
}

function formatUsersTable(users: BapiUser[]): string[] {
  const nameWidth =
    Math.max("NAME".length, ...users.map((user) => userDisplayName(user).length)) + COLUMN_PADDING;
  const idWidth =
    Math.max("USER ID".length, ...users.map((user) => user.id.length)) + COLUMN_PADDING;

  const header = `${dim("NAME".padEnd(nameWidth))}${dim("USER ID".padEnd(idWidth))}${dim("PRIMARY IDENTIFIER")}`;
  const rows = users.map((user) => {
    const name = cyan(userDisplayName(user).padEnd(nameWidth));
    const id = dim(user.id.padEnd(idWidth));
    return `${name}${id}${primaryIdentifier(user)}`;
  });
  return [header, ...rows];
}

const resolveListSecretKey = Effect.fn("users.list.resolveSecretKey")(function* (
  options: UsersListOptions,
  cwd: string,
) {
  // Mirror `users create`: when there is no link, no env var, and no
  // targeting flags, fall back to the shared picker-aware resolver in human
  // mode so the user can choose an application interactively. With an
  // explicit target the user already chose where to operate; surface the
  // original error instead of silently switching applications.
  const hasExplicitTarget =
    Boolean(options.secretKey) ||
    Boolean(options.app) ||
    Boolean(options.instance) ||
    Option.isSome(Option.filter(yield* optionalEnv("CLERK_SECRET_KEY"), Boolean));
  const { isHuman } = yield* Mode;

  return yield* resolveBapiSecretKey({
    secretKey: options.secretKey,
    app: options.app,
    instance: options.instance,
    cwd,
  }).pipe(
    Effect.catchTag("NoSecretKeyError", (error) =>
      isHuman && !hasExplicitTarget
        ? Effect.map(resolveUsersInstanceContext({ cwd }), (ctx) => ctx.secretKey)
        : Effect.fail(error),
    ),
  );
});

/**
 * `clerk users list` as an Effect program.
 */
export const usersListProgram = Effect.fn("users.list")(
  function* (options: UsersListOptions = {}) {
    const output = yield* Output;
    const log = yield* Log;
    const secretKey = yield* resolveListSecretKey(options, options.cwd ?? process.cwd());
    const limit = options.limit ?? DEFAULT_LIMIT;
    const offset = options.offset ?? 0;
    // Request one extra row so we can detect whether more pages exist without
    // a separate /users/count round-trip. The CLI's --limit caps at 250, so
    // pageSize + 1 always fits under BAPI's MaxLimit of 500.
    const body = yield* output.withSpinner(
      "Fetching users...",
      Bapi.use((bapi) => bapi.get(buildUsersListPath(options, limit + 1), secretKey)),
    );

    const allUsers = Array.isArray(body) ? (body as BapiUser[]) : [];
    const hasMore = allUsers.length > limit;
    const users = hasMore ? allUsers.slice(0, limit) : allUsers;

    if (yield* output.printJson({ data: users, hasMore }, options)) return;

    yield* log.blank;

    if (users.length === 0) return yield* log.warn("No users found.");

    for (const line of formatUsersTable(users)) yield* log.info(line);
    const summary = `\n${users.length} user${users.length === 1 ? "" : "s"} returned`;
    yield* log.info(
      hasMore ? `${summary} (more available, re-run with \`--offset ${offset + limit}\`)` : summary,
    );
  },
  (program, options = {}) =>
    Output.use((output) => output.withGutter("Listing users", program, options)),
);

/**
 * Commander action for `clerk users list`.
 */
export async function list(options: UsersListOptions = {}): Promise<void> {
  await runCliEffect(usersListProgram(options), MainLayer);
}
