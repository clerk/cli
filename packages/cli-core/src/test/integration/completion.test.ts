/**
 * Shell completion integration tests
 * Tests generateCompletions against the real CLI command tree from createProgram().
 */

import { describe, expect, test } from "vitest";
import { useIntegrationTestHarness } from "./lib/harness.ts";
import { generateCompletions } from "../../commands/completion/__complete.ts";
import { createProgram } from "../../cli-program.ts";
import { command, option } from "../../startup/command-spec.ts";

useIntegrationTestHarness();

const program = createProgram();

function complete(...args: string[]) {
  return generateCompletions(program, args);
}

function completionNames(...args: string[]): string[] {
  return complete(...args).completions.map((c) => c.name);
}

describe("generateCompletions", () => {
  describe("subcommand completion", () => {
    test("completes root subcommands alongside options", () => {
      const names = completionNames("");
      expect(names).toContain("auth");
      expect(names).toContain("init");
      expect(names).toContain("link");
      expect(names).toContain("whoami");
      expect(names).toContain("config");
      expect(names).toContain("api");
      expect(names).toContain("completion");
      expect(names).toContain("env");
      expect(names).toContain("doctor");
      expect(names).toContain("feedback");
      // Options are also included
      expect(names).toContain("--verbose");
      expect(names).toContain("--mode");
    });

    test("completes the feedback outcomes without `.choices()` (so an invalid value gets the handler's usage error)", () => {
      expect(completionNames("feedback", "--outcome", "")).toEqual([
        "blocked",
        "worked_around",
        "succeeded_with_friction",
      ]);
    });

    test("completes partial subcommand name", () => {
      const names = completionNames("au");
      expect(names).toContain("auth");
      expect(names).not.toContain("link");
    });

    test("completes nested subcommands alongside options", () => {
      const names = completionNames("auth", "");
      expect(names).toContain("login");
      expect(names).toContain("logout");
      expect(names).toContain("--verbose");
      expect(names).toContain("--mode");
    });

    test("completes partial nested subcommand", () => {
      const names = completionNames("auth", "log");
      expect(names).toContain("login");
      expect(names).toContain("logout");
    });

    test("includes descriptions", () => {
      const result = complete("au");
      expect(result.completions).toContainEqual({
        name: "auth",
        description: "Manage authentication",
      });
    });

    test("completes deeply nested subcommands", () => {
      const names = completionNames("config", "");
      expect(names).toContain("pull");
      expect(names).toContain("schema");
      expect(names).toContain("patch");
      expect(names).toContain("put");
    });

    test("completes deploy subcommands", () => {
      expect(completionNames("deploy", "")).toContain("status");
    });

    test("completes security subcommands", () => {
      expect(completionNames("")).toContain("security");
      const names = completionNames("security", "");
      expect(names).toEqual(expect.arrayContaining(["audit", "fix", "checks"]));
    });

    test("completes logs subcommands", () => {
      expect(completionNames("")).toContain("logs");
      const names = completionNames("logs", "");
      expect(names).toEqual(expect.arrayContaining(["list", "get", "schema"]));
    });
  });

  describe("impersonate completion", () => {
    test("completes root subcommands including impersonate", () => {
      const names = completionNames("");
      expect(names).toContain("impersonate");
    });

    test("completes the imp alias as its own command with its subcommand and flags", () => {
      const names = completionNames("imp", "");
      expect(names).toContain("revoke");
      expect(names).toContain("--secret-key");
      expect(names).toContain("--actor");
      expect(names).toContain("--expires-in");
    });

    test("completes --instance hints under `clerk impersonate`", () => {
      const names = completionNames("impersonate", "--instance", "");
      expect(names).toContain("dev");
      expect(names).toContain("prod");
    });

    test("completes revoke subcommand options", () => {
      const names = completionNames("impersonate", "revoke", "");
      expect(names).toContain("--app");
      expect(names).toContain("--instance");
    });
  });

  describe("alias completion", () => {
    test("completes command aliases", () => {
      const names = completionNames("auth", "");
      expect(names).toContain("signup");
      expect(names).toContain("signin");
      expect(names).toContain("sign-in");
      expect(names).toContain("signout");
      expect(names).toContain("sign-out");
    });

    test("completes partial alias", () => {
      const names = completionNames("auth", "sign");
      expect(names).toContain("signup");
      expect(names).toContain("signin");
      expect(names).toContain("sign-in");
      expect(names).toContain("signout");
      expect(names).toContain("sign-out");
      expect(names).not.toContain("login");
      expect(names).not.toContain("logout");
    });

    test("navigates via alias to leaf command", () => {
      const names = completionNames("auth", "signup", "--");
      expect(names).toContain("--verbose");
      expect(names).not.toContain("login");
    });
  });

  describe("option completion", () => {
    test("completes options with -- prefix", () => {
      const names = completionNames("--");
      expect(names).toContain("--verbose");
      expect(names).toContain("--mode");
    });

    test("completes subcommand-specific options", () => {
      const names = completionNames("link", "--");
      expect(names).toContain("--app");
    });

    test("includes global options in subcommands", () => {
      const names = completionNames("link", "--");
      expect(names).toContain("--verbose");
      expect(names).toContain("--mode");
    });

    test("includes global options in nested subcommands", () => {
      const names = completionNames("config", "pull", "--");
      expect(names).toContain("--instance");
      expect(names).toContain("--output");
      expect(names).toContain("--verbose");
    });

    test("excludes already-used boolean options", () => {
      const names = completionNames("init", "--yes", "--");
      expect(names).not.toContain("--yes");
      expect(names).toContain("--framework");
    });

    test("registers --app on init (advertised in examples, wired to authenticateAndLink)", () => {
      const names = completionNames("init", "--");
      expect(names).toContain("--app");
    });

    test("completes partial option name", () => {
      const names = completionNames("--ver");
      expect(names).toContain("--verbose");
      expect(names).not.toContain("--mode");
    });
  });

  describe("option value completion", () => {
    test.each([
      ["a value attached to a short flag", ["api", "-XPOST"]],
      ["a value attached to a long flag", ["api", "--method=POST"]],
    ])("counts %s as that option used", (_label, words) => {
      const names = completionNames(...words, "");
      expect(names).not.toContain("--method");
      expect(names).toContain("--data");
    });

    test("completes the value of the option that ends a short cluster", () => {
      const root = command("clerk", {
        description: "",
        options: {
          yes: option("-y, --yes", ""),
          format: option("-f, --format <format>", "", { choices: ["json"] }),
        },
      });
      expect(generateCompletions(root, ["-yf", ""]).completions.map((c) => c.name)).toEqual([
        "json",
      ]);
    });

    test("completes --mode values", () => {
      const names = completionNames("--mode", "");
      expect(names).toContain("human");
      expect(names).toContain("agent");
    });

    test("completes partial --mode value", () => {
      const names = completionNames("--mode", "h");
      expect(names).toContain("human");
      expect(names).not.toContain("agent");
    });

    test("completes --framework values for init", () => {
      const names = completionNames("init", "--framework", "");
      expect(names).toContain("next");
      expect(names).toContain("astro");
      expect(names).toContain("react");
      expect(names).toContain("vue");
    });

    test("completes partial --framework value", () => {
      const names = completionNames("init", "--framework", "n");
      expect(names).toContain("next");
      expect(names).toContain("nuxt");
      expect(names).not.toContain("react");
    });

    test("completes --instance values", () => {
      const names = completionNames("config", "pull", "--instance", "");
      expect(names).toContain("dev");
      expect(names).toContain("prod");
    });

    test("completes --method / -X values", () => {
      const names = completionNames("api", "--method", "");
      expect(names).toContain("GET");
      expect(names).toContain("POST");
      expect(names).toContain("PUT");
      expect(names).toContain("PATCH");
      expect(names).toContain("DELETE");
    });

    test("completes --source with the built-in migrate sources", () => {
      const result = generateCompletions(createProgram(), ["migrate", "import", "--source", ""]);
      // A source you wrote is a path, so the shell's file completion stays on.
      expect(result.directive).toBe(0);
      const names = result.completions.map((c) => c.name);
      expect(names).toEqual([
        "clerk",
        "auth0",
        "authjs",
        "betterauth",
        "firebase",
        "supabase",
        "workos",
      ]);
    });

    test("returns empty for options with unknown values (file paths)", () => {
      const result = complete("config", "pull", "--output", "");
      expect(result.completions).toEqual([]);
      expect(result.directive).toBe(0);
    });

    test("skips option values when walking", () => {
      const names = completionNames("link", "--app", "some-id", "--");
      expect(names).toContain("--verbose");
      expect(names).not.toContain("--app");
    });
  });

  describe("positional argument completion", () => {
    test("completes argument choices alongside options", () => {
      const names = completionNames("completion", "");
      expect(names).toContain("bash");
      expect(names).toContain("zsh");
      expect(names).toContain("fish");
      expect(names).toContain("powershell");
      expect(names).toContain("--verbose");
    });

    test("completes partial argument choice", () => {
      const names = completionNames("completion", "b");
      expect(names).toContain("bash");
      expect(names).not.toContain("zsh");
    });

    test("falls back to flags for commands with free-form args", () => {
      const names = completionNames("api", "");
      expect(names).toContain("--method");
      expect(names).toContain("--verbose");
    });

    test("tracks positional argument position", () => {
      const names = completionNames("api", "/users", "");
      expect(names).toContain("--method");
    });

    test("still shows options with -- prefix after positional args", () => {
      const names = completionNames("api", "/users", "--");
      expect(names).toContain("--method");
    });

    test("security fix: hints --factors values and --strategy choices", () => {
      expect(completionNames("security", "fix", "--factors", "")).toEqual(
        expect.arrayContaining(["authenticator", "backup-code", "sms"]),
      );
      expect(completionNames("security", "fix", "--strategy", "")).toEqual(
        expect.arrayContaining(["email-code", "email-link", "phone-code", "passkey"]),
      );
    });

    test("security fix: keeps completing ids after the first one", () => {
      const names = completionNames("security", "fix", "user-lockout", "");
      expect(names).toContain("device-trust");
      expect(names).toContain("--all");
    });

    test("security fix: suggests check ids", () => {
      const names = completionNames("security", "fix", "");
      expect(names).toContain("user-lockout");
      expect(names).toContain("mfa-required");
      expect(names).toContain("--all");
    });

    test("open dashboard: suggests known subpaths", () => {
      const names = completionNames("open", "dashboard", "");
      expect(names).toContain("users");
      expect(names).toContain("api-keys");
      expect(names).toContain("settings");
    });

    test("migrate sources: suggests the built-in sources", () => {
      const result = generateCompletions(createProgram(), ["migrate", "sources", ""]);
      expect(result.directive).toBe(0);
      const names = result.completions.map((c) => c.name);
      expect(names).toContain("supabase");
      expect(names).toContain("workos");
    });

    test("completes migrate subcommands", () => {
      expect(completionNames("")).toContain("migrate");
      expect(completionNames("migrate", "")).toEqual(
        expect.arrayContaining(["import", "export", "undo", "runs", "sources"]),
      );
    });

    test("open dashboard: filters subpaths by prefix", () => {
      const names = completionNames("open", "dashboard", "u");
      expect(names).toContain("users");
      expect(names).toContain("user-authentication");
      expect(names).not.toContain("api-keys");
    });
  });

  describe("directives", () => {
    test("sets NO_FILE_COMP for subcommand completions", () => {
      expect(complete("").directive & 4).toBe(4);
    });

    test("sets NO_FILE_COMP for option completions", () => {
      expect(complete("--").directive & 4).toBe(4);
    });

    test("sets DEFAULT for unknown option values", () => {
      expect(complete("config", "pull", "--output", "").directive).toBe(0);
    });

    test("sets NO_FILE_COMP for commands with free-form positional args (falls back to flags)", () => {
      expect(complete("api", "").directive & 4).toBe(4);
    });

    test("sets NO_FILE_COMP for argument choices", () => {
      expect(complete("completion", "").directive & 4).toBe(4);
    });
  });

  describe("edge cases", () => {
    test("handles empty args", () => {
      const names = completionNames();
      expect(names).toContain("auth");
      expect(names).toContain("link");
    });

    test("handles unknown words gracefully", () => {
      expect(complete("nonexistent", "").completions).toBeDefined();
    });

    test("handles completion after leaf command with -- prefix", () => {
      expect(completionNames("whoami", "--")).toContain("--verbose");
    });

    test("leaf command without -- shows global flags as fallback", () => {
      const names = completionNames("whoami", "");
      expect(names).toContain("--verbose");
    });
  });
});
