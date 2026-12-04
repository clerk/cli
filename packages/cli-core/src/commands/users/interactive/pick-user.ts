/**
 * Finding users over BAPI and picking one by typing to search.
 */

import { Effect } from "effect";
import { Bapi } from "../../../lib/bapi.ts";
import { Prompts, type SearchItem } from "../../../lib/prompts.ts";
import {
  type BapiUserSummary,
  formatUserChoice,
  type UserSearchFilter,
} from "../../../lib/users.ts";

export type PickUserOptions = {
  secretKey: string;
  message?: string;
};

const PICKER_LIMIT = 20;

/**
 * Up to `limit` users matching `filter`, from BAPI `/users`.
 */
export const searchUsers = Effect.fn("users.searchUsers")(function* (
  secretKey: string,
  filter: UserSearchFilter,
  limit: number,
) {
  const params = new URLSearchParams();
  if ("email" in filter) {
    params.set("email_address", filter.email);
  } else if (filter.query) {
    params.set("query", filter.query);
  }
  params.set("limit", String(limit));

  const body = yield* (yield* Bapi).get(`/users?${params}`, secretKey);
  return Array.isArray(body) ? (body as BapiUserSummary[]) : [];
});

/**
 * Pick a user, searching BAPI as the user types. Answers the user's ID.
 */
export const pickUser = Effect.fn("users.pickUser")(function* (options: PickUserOptions) {
  const prompts = yield* Prompts;
  return yield* prompts.search({
    message: options.message ?? "Pick a user:",
    source: (term) =>
      // Request one extra so we can flag overflow with a refine-search hint.
      searchUsers(options.secretKey, { query: term ?? "" }, PICKER_LIMIT + 1).pipe(
        Effect.map((allUsers) => {
          const hasMore = allUsers.length > PICKER_LIMIT;
          const users = hasMore ? allUsers.slice(0, PICKER_LIMIT) : allUsers;
          const choices: SearchItem<string>[] = users.map((user) => ({
            value: user.id,
            name: formatUserChoice(user),
          }));
          if (hasMore) {
            choices.push({ separator: "More results available, type to refine your search" });
          }
          return choices;
        }),
      ),
  });
});
