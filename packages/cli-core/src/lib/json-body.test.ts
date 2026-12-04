import { describe, expect, test } from "vitest";
import { ERROR_CODE } from "../startup/errors.ts";
import {
  checkJsonBody,
  quoteArg,
  type JsonBodyRejection,
  type JsonBodyRequest,
  type JsonBodySource,
} from "./json-body.ts";

const DATA: JsonBodySource = { kind: "data" };
const USERS: JsonBodyRequest = { endpoint: "/users" };

function rejection(
  raw: string,
  source: JsonBodySource = DATA,
  request = USERS,
  platform?: NodeJS.Platform,
): JsonBodyRejection {
  const rejected = checkJsonBody(raw, source, request, platform);
  if (!rejected) throw new Error(`expected ${raw} to be rejected`);
  return rejected;
}

describe("checkJsonBody", () => {
  test("accepts a body that parses, whitespace and all", () => {
    expect(checkJsonBody('  {"first_name": "Alice"}\n', DATA, USERS)).toBeUndefined();
  });

  test("accepts arrays and top-level primitives", () => {
    // The API decodes into a struct, so a non-object is a type error there, not
    // a syntax error — this check only stands in for the syntax check.
    expect(checkJsonBody('[{"id":1}]', DATA, USERS)).toBeUndefined();
    expect(checkJsonBody("42", DATA, USERS)).toBeUndefined();
  });

  test("rejects malformed JSON with INVALID_JSON", () => {
    const error = rejection('{"first_name":"Jo"');
    expect(error.code).toBe(ERROR_CODE.INVALID_JSON);
  });

  test("rejects an empty body without echoing a blank Received line", () => {
    const error = rejection("   \n", { kind: "file", path: "empty.json" });
    expect(error.code).toBe(ERROR_CODE.INVALID_JSON);
    expect(error.message).toBe("Invalid JSON in --file empty.json: the body is empty.");
  });

  test("names the source and echoes what arrived", () => {
    const error = rejection("{user_id:user_123}", DATA, USERS, "linux");
    expect(error.message).toContain("Invalid JSON in --data");
    expect(error.message).toContain("Received: {user_id:user_123}");
  });

  test("names the file or the pipe when the body did not come from -d", () => {
    expect(rejection("{user_id:x}", { kind: "file", path: "body.json" }).message).toContain(
      "Invalid JSON in --file body.json",
    );
    expect(rejection("{user_id:x}", { kind: "stdin" }).message).toContain(
      "Invalid JSON in the piped request body",
    );
  });

  test("does not blame the shell for ordinary malformed JSON", () => {
    const error = rejection('{"first_name":"Jo"');
    expect(error.code).toBe(ERROR_CODE.INVALID_JSON);
    expect(error.message).not.toContain("shell");
    expect(error.message).not.toContain("--file");
    expect(error.examples).toBeUndefined();
  });

  // A `'` where JSON wants a `"` is someone writing a dict literal, on any
  // platform; the parser's own message already names single quotes.
  test.each<NodeJS.Platform>(["darwin", "win32"])(
    "does not blame the shell for Python-style single-quoted JSON on %s",
    (platform) => {
      const error = rejection("{'first_name': 'Alice'}", DATA, USERS, platform);
      expect(error.code).toBe(ERROR_CODE.INVALID_JSON);
      expect(error.message).not.toContain("shell");
      expect(error.examples).toBeUndefined();
    },
  );

  // Neither went through argument parsing, so stripped quotes are just a typo.
  const NON_SHELL_SOURCES: [string, JsonBodySource][] = [
    ["a file", { kind: "file", path: "body.json" }],
    ["a pipe", { kind: "stdin" }],
  ];
  test.each(NON_SHELL_SOURCES)("does not blame the shell for a body from %s", (_, source) => {
    const error = rejection("{user_id:x}", source);
    expect(error.code).toBe(ERROR_CODE.INVALID_JSON);
    expect(error.message).not.toContain("shell");
    expect(error.examples).toBeUndefined();
  });

  test("truncates a long body in the echo", () => {
    const error = rejection(`{user_id:${"x".repeat(500)}}`);
    expect(error.message).toContain("…");
    expect(error.message).not.toContain("x".repeat(300));
  });

  test("collapses whitespace so the echo stays on one line", () => {
    const error = rejection('{\n  first_name:\n  "Alice"\n}');
    expect(error.message).toContain('Received: { first_name: "Alice" }');
  });

  // Callers name no platform: the diagnosis and the quoting follow the shell
  // the CLI is running under.
  test("diagnoses for the running platform when none is named", () => {
    const raw = "{user_id:user_123}";
    const request = { endpoint: "/users?limit=1", app: "o'brien" };
    expect(checkJsonBody(raw, DATA, request)).toEqual(
      checkJsonBody(raw, DATA, request, process.platform),
    );
    expect(quoteArg("o'brien")).toBe(quoteArg("o'brien", process.platform));
  });

  // --- shell quoting, POSIX ---

  describe("on a POSIX shell", () => {
    test("diagnoses stripped quotes as a missing pair of single quotes", () => {
      // What bash leaves of an unquoted -d {"user_id":"user_123"}.
      const error = rejection("{user_id:user_123}", DATA, USERS, "darwin");
      expect(error.code).toBe(ERROR_CODE.INVALID_JSON_SHELL_QUOTING);
      expect(error.message).toContain("Every double quote is missing");
      expect(error.message).toContain("wrap the body in single quotes");
      expect(error.message).not.toContain("PowerShell");
      expect(error.message).not.toContain("cmd.exe");
    });

    test("suggests the quoted form first, then --file", () => {
      const error = rejection("[{id:1}]", DATA, USERS, "linux");
      expect(error.examples?.map((e) => e.command)).toEqual([
        `clerk api /users -d '{"key":"value"}'`,
        "clerk api /users --file body.json",
      ]);
    });

    test("still diagnoses a stripped body whose value has an apostrophe", () => {
      expect(rejection("{name:O'Brien}", DATA, USERS, "darwin").code).toBe(
        ERROR_CODE.INVALID_JSON_SHELL_QUOTING,
      );
    });

    test("does not read literal single quotes as cmd.exe", () => {
      const error = rejection('\'{"user_id":"user_123"}\'', DATA, USERS, "darwin");
      expect(error.code).toBe(ERROR_CODE.INVALID_JSON);
      expect(error.message).not.toContain("cmd.exe");
    });
  });

  // --- shell quoting, Windows ---

  describe("on Windows", () => {
    test("diagnoses stripped quotes as PowerShell or cmd.exe argument passing", () => {
      // What PowerShell before 7.3 leaves of -d '{"user_id":"user_123"}'.
      const error = rejection("{user_id:user_123}", DATA, USERS, "win32");
      expect(error.code).toBe(ERROR_CODE.INVALID_JSON_SHELL_QUOTING);
      expect(error.message).toContain("Every double quote is missing");
      expect(error.message).toContain("PowerShell before 7.3");
      expect(error.message).toContain("cmd.exe");
      expect(error.message).not.toContain("wrap the body in single quotes");
      expect(error.examples?.map((e) => e.command)).toEqual(["clerk api /users --file body.json"]);
    });

    test("diagnoses a body still wrapped in literal single quotes as cmd.exe", () => {
      const error = rejection("'{user_id:user_123}'", DATA, USERS, "win32");
      expect(error.code).toBe(ERROR_CODE.INVALID_JSON_SHELL_QUOTING);
      expect(error.message).toContain("literal single quotes");
      expect(error.message).toContain("cmd.exe");
      expect(error.message).not.toContain("PowerShell");
    });

    test("states the remedy in the message, not only in the suggested command", () => {
      const error = rejection("{first_name:Alice}", DATA, USERS, "win32");
      expect(error.message).toContain(
        "To fix it, move the body into a file and pass it with --file",
      );
    });
  });

  // --- the suggested command targets the caller's own request ---

  describe("suggested command", () => {
    test("carries an explicit method", () => {
      const error = rejection(
        "{first_name:x}",
        DATA,
        { endpoint: "/users/user_1", method: "patch" },
        "win32",
      );
      expect(error.examples?.[0]?.command).toBe(
        "clerk api /users/user_1 -X PATCH --file body.json",
      );
    });

    test("carries --fapi, --app, and --instance so it hits the same API", () => {
      const error = rejection(
        "{a:b}",
        DATA,
        { endpoint: "/environment", fapi: true, app: "app_1", instance: "dev" },
        "win32",
      );
      expect(error.examples?.[0]?.command).toBe(
        "clerk api --fapi /environment --app app_1 --instance dev --file body.json",
      );
    });

    test("carries --platform", () => {
      const error = rejection(
        "{a:b}",
        DATA,
        { endpoint: "/applications", platform: true },
        "win32",
      );
      expect(error.examples?.[0]?.command).toBe(
        "clerk api --platform /applications --file body.json",
      );
    });

    // Unquoted, `&` backgrounds the command and `?` is a glob that zsh refuses
    // to leave unmatched, so the suggestion would not hit the same endpoint.
    test("quotes an endpoint with a query string for a POSIX shell", () => {
      const error = rejection("{a:b}", DATA, { endpoint: "/users?limit=1&offset=20" }, "darwin");
      expect(error.examples?.map((e) => e.command)).toEqual([
        `clerk api '/users?limit=1&offset=20' -d '{"key":"value"}'`,
        "clerk api '/users?limit=1&offset=20' --file body.json",
      ]);
    });

    test("quotes an endpoint with a query string for a Windows shell", () => {
      const error = rejection("{a:b}", DATA, { endpoint: "/users?limit=1&offset=20" }, "win32");
      expect(error.examples?.[0]?.command).toBe(
        'clerk api "/users?limit=1&offset=20" --file body.json',
      );
    });

    test.each<[NodeJS.Platform, string]>([
      ["linux", `clerk api /users --app 'o'\\''brien' --file body.json`],
      ["win32", 'clerk api /users --app "o""brien" --file body.json'],
    ])("escapes a quote inside a quoted argument on %s", (platform, command) => {
      const error = rejection(
        "{a:b}",
        DATA,
        { endpoint: "/users", app: platform === "win32" ? 'o"brien' : "o'brien" },
        platform,
      );
      expect(error.examples?.at(-1)?.command).toBe(command);
    });
  });
});
