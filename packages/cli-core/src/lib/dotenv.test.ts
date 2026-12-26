import { test, expect, describe } from "bun:test";
import { parseEnvFile, mergeEnvVars, serializeEnvFile } from "./dotenv.ts";

describe("parseEnvFile", () => {
  test("returns empty array for empty string", () => {
    expect(parseEnvFile("")).toEqual([]);
  });

  test("parses KEY=VALUE entries", () => {
    const lines = parseEnvFile("FOO=bar\nBAZ=qux\n");
    expect(lines).toEqual([
      { type: "entry", key: "FOO", value: "bar", raw: "FOO=bar" },
      { type: "entry", key: "BAZ", value: "qux", raw: "BAZ=qux" },
    ]);
  });

  test("strips double quotes from values", () => {
    const lines = parseEnvFile('FOO="hello world"\n');
    expect(lines[0]).toEqual({
      type: "entry",
      key: "FOO",
      value: "hello world",
      raw: 'FOO="hello world"',
    });
  });

  test("strips single quotes from values", () => {
    const lines = parseEnvFile("FOO='hello world'\n");
    expect(lines[0]).toEqual({
      type: "entry",
      key: "FOO",
      value: "hello world",
      raw: "FOO='hello world'",
    });
  });

  test("preserves comments", () => {
    const lines = parseEnvFile("# This is a comment\nFOO=bar\n");
    expect(lines[0]).toEqual({ type: "comment", raw: "# This is a comment" });
  });

  test("preserves blank lines", () => {
    const lines = parseEnvFile("FOO=bar\n\nBAZ=qux\n");
    expect(lines).toEqual([
      { type: "entry", key: "FOO", value: "bar", raw: "FOO=bar" },
      { type: "blank" },
      { type: "entry", key: "BAZ", value: "qux", raw: "BAZ=qux" },
    ]);
  });

  test("handles export prefix", () => {
    const lines = parseEnvFile("export FOO=bar\n");
    expect(lines[0]).toEqual({
      type: "entry",
      key: "FOO",
      value: "bar",
      raw: "export FOO=bar",
    });
  });

  test("handles empty values", () => {
    const lines = parseEnvFile("FOO=\n");
    expect(lines[0]).toEqual({ type: "entry", key: "FOO", value: "", raw: "FOO=" });
  });

  test("handles values with equals signs", () => {
    const lines = parseEnvFile("FOO=bar=baz\n");
    expect(lines[0]).toEqual({
      type: "entry",
      key: "FOO",
      value: "bar=baz",
      raw: "FOO=bar=baz",
    });
  });

  test("handles indented lines", () => {
    const lines = parseEnvFile("  FOO=bar\n\texport BAZ=qux\n");
    expect(lines).toEqual([
      { type: "entry", key: "FOO", value: "bar", raw: "  FOO=bar" },
      { type: "entry", key: "BAZ", value: "qux", raw: "\texport BAZ=qux" },
    ]);
  });

  test("handles spaces around equals sign and trims unquoted values", () => {
    const lines = parseEnvFile("FOO = bar\nBAR= baz  \nQUX =qux\n");
    expect(lines).toEqual([
      { type: "entry", key: "FOO", value: "bar", raw: "FOO = bar" },
      { type: "entry", key: "BAR", value: "baz", raw: "BAR= baz  " },
      { type: "entry", key: "QUX", value: "qux", raw: "QUX =qux" },
    ]);
  });

  test("preserves spaces inside quoted values", () => {
    const lines = parseEnvFile("FOO=\"  bar  \"\nBAR='  baz  '\n");
    expect(lines).toEqual([
      { type: "entry", key: "FOO", value: "  bar  ", raw: 'FOO="  bar  "' },
      { type: "entry", key: "BAR", value: "  baz  ", raw: "BAR='  baz  '" },
    ]);
  });

  test("handles Windows CRLF line endings", () => {
    const lines = parseEnvFile("FOO=bar\r\nBAZ=qux\r\n");
    expect(lines).toEqual([
      { type: "entry", key: "FOO", value: "bar", raw: "FOO=bar" },
      { type: "entry", key: "BAZ", value: "qux", raw: "BAZ=qux" },
    ]);
  });

  test("strips trailing inline comments from unquoted values", () => {
    const lines = parseEnvFile("FOO=bar # note\nBAR=baz\t# note\nEMPTY= # comment only\n");
    expect(lines).toEqual([
      { type: "entry", key: "FOO", value: "bar", raw: "FOO=bar # note" },
      { type: "entry", key: "BAR", value: "baz", raw: "BAR=baz\t# note" },
      { type: "entry", key: "EMPTY", value: "", raw: "EMPTY= # comment only" },
    ]);
  });

  test("preserves # inside quoted values and unspaced unquoted values", () => {
    const lines = parseEnvFile('FOO="bar # not a comment"\nBAR=foo#bar\n');
    expect(lines).toEqual([
      { type: "entry", key: "FOO", value: "bar # not a comment", raw: 'FOO="bar # not a comment"' },
      { type: "entry", key: "BAR", value: "foo#bar", raw: "BAR=foo#bar" },
    ]);
  });

  test("strips trailing inline comments after quoted values", () => {
    const lines = parseEnvFile(
      'CLERK_SECRET_KEY="sk_test_x" # note\nFOO="a # b" # note\nBAR="a" # see "b"\nBAZ=\'c # d\' # note\n',
    );
    expect(lines).toEqual([
      {
        type: "entry",
        key: "CLERK_SECRET_KEY",
        value: "sk_test_x",
        raw: 'CLERK_SECRET_KEY="sk_test_x" # note',
      },
      { type: "entry", key: "FOO", value: "a # b", raw: 'FOO="a # b" # note' },
      { type: "entry", key: "BAR", value: "a", raw: 'BAR="a" # see "b"' },
      { type: "entry", key: "BAZ", value: "c # d", raw: "BAZ='c # d' # note" },
    ]);
  });

  test("handles escaped quotes and backslashes inside double-quoted values", () => {
    const lines = parseEnvFile(
      'JSON="{\\"a\\":1}"\nMSG="di \\"hola\\" # x"\nSLASH="a\\\\" # nota\n',
    );
    expect(lines).toEqual([
      { type: "entry", key: "JSON", value: '{\\"a\\":1}', raw: 'JSON="{\\"a\\":1}"' },
      { type: "entry", key: "MSG", value: 'di \\"hola\\" # x', raw: 'MSG="di \\"hola\\" # x"' },
      { type: "entry", key: "SLASH", value: "a\\\\", raw: 'SLASH="a\\\\" # nota' },
    ]);
  });
});

describe("mergeEnvVars", () => {
  test("updates existing key in-place", () => {
    const lines = parseEnvFile("A=1\nCLERK_SECRET_KEY=old\nB=2\n");
    const merged = mergeEnvVars(lines, { CLERK_SECRET_KEY: "new" });
    const output = serializeEnvFile(merged);
    expect(output).toBe("A=1\nCLERK_SECRET_KEY=new\nB=2\n");
  });

  test("appends new keys with section header", () => {
    const lines = parseEnvFile("DB_URL=postgres://localhost\n");
    const merged = mergeEnvVars(lines, {
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_xxx",
      CLERK_SECRET_KEY: "sk_test_yyy",
    });
    const output = serializeEnvFile(merged);
    expect(output).toBe(
      "DB_URL=postgres://localhost\n\n# Clerk\nNEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_xxx\nCLERK_SECRET_KEY=sk_test_yyy\n",
    );
  });

  test("does not add section header when updating existing keys", () => {
    const lines = parseEnvFile("CLERK_SECRET_KEY=old\n");
    const merged = mergeEnvVars(lines, { CLERK_SECRET_KEY: "new" });
    const output = serializeEnvFile(merged);
    expect(output).toBe("CLERK_SECRET_KEY=new\n");
    expect(output).not.toContain("# Clerk");
  });

  test("preserves comments and blank lines during merge", () => {
    const input = "# Database\nDB_URL=postgres://localhost\n\n# App\nAPP_NAME=foo\n";
    const lines = parseEnvFile(input);
    const merged = mergeEnvVars(lines, { CLERK_SECRET_KEY: "sk_test" });
    const output = serializeEnvFile(merged);
    expect(output).toContain("# Database\n");
    expect(output).toContain("# App\n");
    expect(output).toContain("DB_URL=postgres://localhost\n");
  });

  test("handles empty file", () => {
    const lines = parseEnvFile("");
    const merged = mergeEnvVars(lines, { CLERK_SECRET_KEY: "sk_test" });
    const output = serializeEnvFile(merged);
    expect(output).toBe("CLERK_SECRET_KEY=sk_test\n");
  });

  test("updates one key and appends another", () => {
    const lines = parseEnvFile("CLERK_SECRET_KEY=old\n");
    const merged = mergeEnvVars(lines, {
      CLERK_SECRET_KEY: "new",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test",
    });
    const output = serializeEnvFile(merged);
    expect(output).toContain("CLERK_SECRET_KEY=new\n");
    expect(output).toContain("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test\n");
    // Should not add header since a Clerk key already existed
    expect(output).not.toContain("# Clerk");
  });

  test("rewrites indented, spaced, and inline-comment keys in-place without duplicates", () => {
    const input =
      "# App\n  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = pk_test_old # old key\nCLERK_SECRET_KEY= sk_test_old\nOTHER=1\n";
    const lines = parseEnvFile(input);
    const merged = mergeEnvVars(lines, {
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_new",
      CLERK_SECRET_KEY: "sk_test_new",
    });
    const output = serializeEnvFile(merged);
    expect(output).toBe(
      "# App\nNEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_new\nCLERK_SECRET_KEY=sk_test_new\nOTHER=1\n",
    );
  });

  test("rewrites CRLF env files in-place without appending duplicates", () => {
    const input =
      "DB_URL=postgres://localhost\r\nNEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_old\r\nCLERK_SECRET_KEY=sk_test_old\r\n";
    const lines = parseEnvFile(input);
    const merged = mergeEnvVars(lines, {
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_new",
      CLERK_SECRET_KEY: "sk_test_new",
    });
    const output = serializeEnvFile(merged);
    expect(output).toBe(
      "DB_URL=postgres://localhost\nNEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_new\nCLERK_SECRET_KEY=sk_test_new\n",
    );
  });

  test("updates all existing occurrences when duplicate keys already exist", () => {
    const input = "  CLERK_SECRET_KEY = viejo\nOTHER=1\nCLERK_SECRET_KEY=prev\n";
    const lines = parseEnvFile(input);
    const merged = mergeEnvVars(lines, { CLERK_SECRET_KEY: "nuevo" });
    const output = serializeEnvFile(merged);
    expect(output).toBe("CLERK_SECRET_KEY=nuevo\nOTHER=1\nCLERK_SECRET_KEY=nuevo\n");
  });
});

describe("serializeEnvFile", () => {
  test("ends with trailing newline", () => {
    const lines = parseEnvFile("FOO=bar\n");
    expect(serializeEnvFile(lines)).toBe("FOO=bar\n");
  });

  test("round-trips without modification", () => {
    const input = "# Header\nFOO=bar\n\nBAZ=qux\n";
    const lines = parseEnvFile(input);
    expect(serializeEnvFile(lines)).toBe(input);
  });
});
