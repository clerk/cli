import { test, expect, describe } from "vitest";
import { Completions } from "effect/cli";
import { rootCommand } from "../../cli-program.ts";

const tree = Completions.fromCommand(rootCommand);
const find = (name: string) => tree.subcommands.find((c) => c.name === name);

describe("impersonate command wiring", () => {
  test("registers `impersonate` with an `imp` alias and an optional `user` argument", () => {
    const impersonate = find("impersonate");

    expect(impersonate).toBeDefined();
    // An alias is listed as a copy of the command under its own name.
    expect(find("imp")?.arguments).toBe(impersonate?.arguments);
    expect(impersonate?.arguments).toEqual([
      expect.objectContaining({ name: "user", required: false, variadic: false }),
    ]);
  });

  test("registers a `revoke <actorTokenId>` subcommand that requires the token", () => {
    const revoke = find("impersonate")?.subcommands.find((c) => c.name === "revoke");

    expect(revoke?.arguments).toEqual([
      expect.objectContaining({ name: "actorTokenId", required: true }),
    ]);
    // The targeting flags are shared from the group, not redeclared.
    expect(revoke?.flags.map((f) => f.name).toSorted()).toEqual([
      "app",
      "instance",
      "secret-key",
      "user",
    ]);
  });
});
