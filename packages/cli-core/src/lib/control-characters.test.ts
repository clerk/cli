import { describe, expect, test } from "bun:test";
import { stripControlCharacters } from "./control-characters.ts";

describe("stripControlCharacters", () => {
  test.each([
    [
      "an escape sequence",
      "https://a.example\x1b]0;title\x07/mcp",
      "https://a.example]0;title/mcp",
    ],
    ["a newline and a tab", "a\nb\tc", "abc"],
    ["DEL", "a\x7fb", "ab"],
    ["a C1 control (CSI)", "a\x9b31mb", "a31mb"],
  ])("removes %s", (_, value, expected) => {
    expect(stripControlCharacters(value)).toBe(expected);
  });

  test("keeps printable text, including non-ASCII", () => {
    expect(stripControlCharacters("Café ✓ https://mcp.example.com/mcp")).toBe(
      "Café ✓ https://mcp.example.com/mcp",
    );
  });
});
