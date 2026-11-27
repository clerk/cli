import { describe, expect, test } from "bun:test";
import { buildActorStamp, CLERK_CLI_ISSUER } from "./actor.ts";

describe("buildActorStamp", () => {
  test("stamps `cli:<login-email>` with no --actor context", () => {
    expect(buildActorStamp("admin@example.com")).toEqual({
      sub: "cli:admin@example.com",
      iss: CLERK_CLI_ISSUER,
    });
  });

  test("appends `+<context>` when a --actor context is supplied", () => {
    expect(buildActorStamp("admin@example.com", "oncall")).toEqual({
      sub: "cli:admin@example.com+oncall",
      iss: CLERK_CLI_ISSUER,
    });
  });

  test("does not attempt to parse `+` characters already present in the email", () => {
    // Emails can legally contain '+' (plus-addressing). The stamp is a
    // write-only audit label — this locks in that we never try to be clever
    // about splitting it back apart.
    expect(buildActorStamp("admin+test@example.com", "oncall")).toEqual({
      sub: "cli:admin+test@example.com+oncall",
      iss: CLERK_CLI_ISSUER,
    });
  });
});
