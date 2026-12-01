import { test, expect, describe } from "vitest";
import { createProgram } from "../../cli-program.ts";
import { findSubcommand, resolvePath } from "../../startup/command-spec.ts";

describe("impersonate command wiring", () => {
  test("registers `impersonate` with `imp` alias and an optional `[user]` argument", () => {
    const impersonateCommand = findSubcommand(createProgram(), "impersonate");

    expect(impersonateCommand).toBeDefined();
    expect(impersonateCommand?.aliases).toContain("imp");
    expect(findSubcommand(createProgram(), "imp")?.name).toBe("impersonate");
    const [user] = Object.values(impersonateCommand?.arguments ?? {});
    expect(user?.name).toBe("user");
    expect(user?.required).toBe(false);
  });

  test("registers a required `revoke <actorTokenId>` subcommand", () => {
    const revokeCommand = resolvePath(createProgram(), ["impersonate", "revoke"])?.at(-1);

    expect(revokeCommand?.name).toBe("revoke");
    const [actorTokenId] = Object.values(revokeCommand?.arguments ?? {});
    expect(actorTokenId?.name).toBe("actorTokenId");
    expect(actorTokenId?.required).toBe(true);
  });
});
