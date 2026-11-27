import { describe, expect, test } from "bun:test";
import { parseApiBody } from "./errors.ts";

type ParsedApiBody = ReturnType<typeof parseApiBody>;

const fallback = (message: string): ParsedApiBody => ({
  code: null,
  message,
  longMessage: null,
  meta: null,
  clerkTraceId: null,
});

describe("parseApiBody", () => {
  test.each<[string, number, string, ParsedApiBody]>([
    [
      "parses a standard single-error envelope",
      400,
      JSON.stringify({
        errors: [
          {
            code: "production_instance_exists",
            message: "You can only have one production instance.",
            long_message: "Each application can have at most one production instance.",
            meta: { application_id: "app_123" },
          },
        ],
        clerk_trace_id: "trace_abc",
      }),
      {
        code: "production_instance_exists",
        message: "You can only have one production instance.",
        longMessage: "Each application can have at most one production instance.",
        meta: { application_id: "app_123" },
        clerkTraceId: "trace_abc",
      },
    ],
    [
      "uses the first entry on a multi-error envelope",
      400,
      JSON.stringify({
        errors: [
          { code: "first", message: "First problem" },
          { code: "second", message: "Second problem" },
        ],
      }),
      { ...fallback("First problem"), code: "first" },
    ],
    [
      "populates nullable fields when optional envelope keys are absent",
      400,
      JSON.stringify({ errors: [{ code: "x", message: "y" }] }),
      { ...fallback("y"), code: "x" },
    ],
    [
      "falls back gracefully on non-JSON bodies",
      500,
      "<html>proxy error</html>",
      fallback("<html>proxy error</html>"),
    ],
    [
      "truncates very long non-JSON bodies in the message",
      500,
      "x".repeat(500),
      fallback(`${"x".repeat(200)}...`),
    ],
    [
      "falls back when body is JSON but not a Clerk envelope",
      400,
      JSON.stringify({ unrelated: "shape" }),
      fallback(JSON.stringify({ unrelated: "shape" })),
    ],
    ["falls back when body is an empty string", 500, "", fallback("API error (500)")],
    ["falls back when body is the JSON literal null", 500, "null", fallback("null")],
    ["falls back when body is a JSON primitive (number)", 500, "42", fallback("42")],
    [
      "preserves an empty meta object rather than coercing to null",
      400,
      JSON.stringify({ errors: [{ code: "x", message: "y", meta: {} }] }),
      { ...fallback("y"), code: "x", meta: {} },
    ],
  ])("%s", (_name, status, body, expected) => {
    expect(parseApiBody(status, body)).toEqual(expected);
  });
});
