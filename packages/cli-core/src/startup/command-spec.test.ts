import { describe, expect, test } from "vitest";
import {
  argument,
  attributeName,
  command,
  findOption,
  option,
  resolvePath,
} from "./command-spec.ts";
import { sampleCommands } from "../test/lib/sample-commands.ts";

describe("option", () => {
  test.each([
    ["--json", { long: "--json", value: "none", negate: false }],
    ["--no-browser", { long: "--no-browser", value: "none", negate: true }],
    ["-d, --data <json>", { long: "--data", short: "-d", metavar: "json", value: "required" }],
    ["--android-fingerprint <sha256...>", { long: "--android-fingerprint", metavar: "sha256" }],
  ])("reads %s", (flags, expected) => {
    expect(option(flags, "desc")).toMatchObject(expected);
  });

  test("rejects flags it cannot read", () => {
    expect(() => option("--Bad Flag", "desc")).toThrow("Invalid option flags");
  });

  test.each([
    ["--dry-run", "dryRun"],
    ["--no-browser", "browser"],
    ["--input-json <json>", "inputJson"],
  ])("%s is read as %s", (flags, name) => {
    expect(attributeName(option(flags, "desc"))).toBe(name);
  });
});

describe("argument", () => {
  test.each([
    ["<name>", { name: "name", required: true, variadic: false }],
    ["[name]", { name: "name", required: false, variadic: false }],
    ["[ids...]", { name: "ids", required: false, variadic: true }],
  ])("reads %s", (syntax, expected) => {
    expect(argument(syntax, "desc")).toMatchObject(expected);
  });
});

describe("command", () => {
  test("refuses a default subcommand it does not have", () => {
    expect(() => command("g", { description: "", defaultSubcommand: "x" })).toThrow(
      "no subcommand named x",
    );
  });

  test("resolves a path through aliases", () => {
    const chain = resolvePath(sampleCommands(), ["auth", "signin"]);
    expect(chain?.map((c) => c.name)).toEqual(["clerk", "auth", "login"]);
  });

  test("finds an option on the nearest command first", () => {
    const chain = resolvePath(sampleCommands(), ["logs", "list"])!;
    expect(findOption(chain, "--json")?.spec.description).toBe("Output as JSON");
    expect(findOption(chain, "--app")?.key).toBe("app");
    expect(findOption(chain, "--verbose")?.key).toBe("verbose");
  });
});
