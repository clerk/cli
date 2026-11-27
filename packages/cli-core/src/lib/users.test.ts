import { test, expect, describe } from "bun:test";
import {
  buildCreateUserPayload,
  formatUserChoice,
  mergeUsersPayload,
  redactUsersDisplayPayload,
} from "./users.ts";

describe("users helpers", () => {
  test("buildCreateUserPayload maps curated flags to Clerk API payload", () => {
    expect(
      buildCreateUserPayload({
        email: "alice@example.com",
        password: "Password123",
        firstName: "Alice",
      }),
    ).toEqual({
      email_address: ["alice@example.com"],
      password: "Password123",
      first_name: "Alice",
    });
  });

  test("mergeUsersPayload lets curated flags override JSON payload fields", () => {
    expect(
      mergeUsersPayload({ first_name: "Json" }, buildCreateUserPayload({ firstName: "Flag" })),
    ).toEqual({
      first_name: "Flag",
    });
  });

  test("redactUsersDisplayPayload masks passwords, codes, and private/unsafe metadata", () => {
    expect(
      redactUsersDisplayPayload({
        email_address: ["alice@example.com"],
        password: "Password123",
        code: "123456",
        private_metadata: { secret: "hidden" },
        unsafe_metadata: { token: "abc" },
        public_metadata: { role: "admin" },
      }),
    ).toEqual({
      email_address: ["alice@example.com"],
      password: "[REDACTED]",
      code: "[REDACTED]",
      private_metadata: "[REDACTED]",
      unsafe_metadata: "[REDACTED]",
      public_metadata: { role: "admin" },
    });
  });

  test("redactUsersDisplayPayload recurses into arrays and nested objects", () => {
    expect(
      redactUsersDisplayPayload({
        users: [{ password: "one" }, { password: "two" }],
      }),
    ).toEqual({
      users: [{ password: "[REDACTED]" }, { password: "[REDACTED]" }],
    });
  });
});

describe("formatUserChoice", () => {
  test.each([
    [
      "name + email + id",
      {
        id: "user_1",
        first_name: "Alice",
        last_name: "Smith",
        email_addresses: [{ email_address: "a@example.com" }],
      },
      "Alice Smith (a@example.com) — user_1",
    ],
    [
      "the username when there is no name",
      { id: "user_4", username: "alice", email_addresses: [{ email_address: "a@example.com" }] },
      "alice (a@example.com) — user_4",
    ],
    [
      "the email when there is no name or username",
      { id: "user_2", email_addresses: [{ email_address: "b@example.com" }] },
      "b@example.com (b@example.com) — user_2",
    ],
    ["the user ID when there is no name or email", { id: "user_3" }, "user_3 (no email) — user_3"],
  ])("renders %s", (_label, user, expected) => {
    expect(formatUserChoice(user)).toBe(expected);
  });
});
