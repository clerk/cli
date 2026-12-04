import { describe, expect, test } from "bun:test";
import { diffLines, hasConfigChanges, writeOutcome } from "./diff.ts";

describe("diffLines", () => {
  test("patch mode: shows only changed leaf values", () => {
    const current = { session: { lifetime: 604800, cookie: "__session" } };
    const patch = { session: { lifetime: 3600 } };

    expect(diffLines(current, patch, true, false)).toEqual([
      "  session:",
      "    lifetime:",
      "      - 604800",
      "      + 3600",
    ]);
  });

  test("patch mode: skips unchanged keys", () => {
    const current = { session: { lifetime: 3600 }, sign_up: { mode: "public" } };
    const patch = { session: { lifetime: 3600 } };

    expect(diffLines(current, patch, true, false)).toEqual([]);
  });

  test("patch mode: shows new keys being added", () => {
    expect(diffLines({}, { session: { lifetime: 3600 } }, true, false)).toEqual([
      "  session:",
      '    + {"lifetime":3600}',
    ]);
  });

  test("shows that a secret changed without showing it", () => {
    const current = {
      connection_oauth_google: { enabled: false, client_id: "", client_secret: "" },
    };
    const patch = {
      connection_oauth_google: { enabled: true, client_id: "id-123", client_secret: "GOCSPX-abc" },
    };

    const lines = diffLines(current, patch, true, false);

    expect(lines).toContain('      + "id-123"');
    expect(lines).toContain('      + "[REDACTED]"');
    expect(lines.join("\n")).not.toContain("GOCSPX-abc");
  });

  test("redacts a secret inside a key that is new as a whole", () => {
    expect(
      diffLines(
        {},
        { connection_oauth_apple: { client_id: "id", client_secret: "PEM" } },
        true,
        false,
      ),
    ).toEqual([
      "  connection_oauth_apple:",
      '    + {"client_id":"id","client_secret":"[REDACTED]"}',
    ]);
  });

  test("patch mode: ignores keys not in patch", () => {
    const current = { session: { lifetime: 604800 }, sign_up: { mode: "public" } };
    const patch = { session: { lifetime: 3600 } };

    expect(diffLines(current, patch, true, false).some((l) => l.includes("sign_up"))).toBe(false);
  });

  test("put mode: shows removed keys", () => {
    const current = { session: { lifetime: 604800 }, sign_up: { mode: "public" } };
    const payload = { session: { lifetime: 604800 } };

    expect(diffLines(current, payload, false, false)).toEqual([
      "  sign_up:",
      '    - {"mode":"public"}',
    ]);
  });

  test("put mode: shows both old and new for changed values", () => {
    const lines = diffLines(
      { session: { lifetime: 604800 } },
      { session: { lifetime: 3600 } },
      false,
      false,
    );

    expect(lines).toContainEqual(expect.stringContaining("- 604800"));
    expect(lines).toContainEqual(expect.stringContaining("+ 3600"));
  });

  test("handles deeply nested changes", () => {
    expect(
      diffLines({ a: { b: { c: { d: 1 } } } }, { a: { b: { c: { d: 2 } } } }, true, false),
    ).toEqual(["  a:", "    b.c.d:", "      - 1", "      + 2"]);
  });

  test("handles array value changes", () => {
    const lines = diffLines(
      { allowed: { origins: ["a.com", "b.com"] } },
      { allowed: { origins: ["a.com", "c.com"] } },
      true,
      false,
    );

    expect(lines).toContainEqual(expect.stringContaining('- ["a.com","b.com"]'));
    expect(lines).toContainEqual(expect.stringContaining('+ ["a.com","c.com"]'));
  });

  test("colors removals and additions when asked", () => {
    const [, removed, added] = diffLines({ a: 1 }, { a: 2 }, true, true);

    expect(removed).not.toBe("    - 1");
    expect(removed).toContain("    - 1");
    expect(added).not.toBe("    + 2");
    expect(added).toContain("    + 2");
  });
});

describe("hasConfigChanges", () => {
  test("patch mode: no change when partial payload matches nested values", () => {
    const current = { session: { lifetime: 604800, cookie: "__session" } };

    expect(hasConfigChanges(current, { session: { lifetime: 604800 } }, true)).toBe(false);
  });

  test("patch mode: detects change in nested value", () => {
    const current = { session: { lifetime: 604800, cookie: "__session" } };

    expect(hasConfigChanges(current, { session: { lifetime: 3600 } }, true)).toBe(true);
  });

  test("put mode: detects removal of keys not in payload", () => {
    const current = { session: { lifetime: 604800 }, sign_up: { mode: "public" } };

    expect(hasConfigChanges(current, { session: { lifetime: 604800 } }, false)).toBe(true);
  });

  test("put mode: no change when both sides match", () => {
    const current = { session: { lifetime: 604800 } };

    expect(hasConfigChanges(current, { session: { lifetime: 604800 } }, false)).toBe(false);
  });
});

describe("writeOutcome", () => {
  test("an account write is a plain success", () => {
    expect(writeOutcome(undefined, "Config pushed successfully")).toEqual({
      success: "Config pushed successfully",
    });
  });

  test("names a single dropped field", () => {
    const outcome = writeOutcome(
      { verifiedFields: [], droppedFields: ["protect.x"], unverifiableGroups: [] },
      "Done",
    );

    expect(outcome.warning).toStartWith(
      "This field didn't come back in Clerk's Backend API response: protect.x.",
    );
    expect(outcome.warning).toContain("check it for a typo");
    expect(outcome.success).toBe("Done");
  });

  test("names several dropped fields", () => {
    const outcome = writeOutcome(
      { verifiedFields: [], droppedFields: ["a.x", "b.y"], unverifiableGroups: [] },
      "Done",
    );

    expect(outcome.warning).toStartWith("These fields didn't come back");
    expect(outcome.warning).toContain("check them for a typo");
  });

  test.each([
    [["instance"], "Done — instance answered with no body, so that group couldn't be confirmed"],
    [
      ["instance", "restrictions"],
      "Done — instance, restrictions answered with no body, so those groups couldn't be confirmed",
    ],
  ] as Array<[Array<"instance" | "restrictions">, string]>)(
    "names unverifiable groups %p in the success line",
    (groups, success) => {
      expect(
        writeOutcome({ verifiedFields: [], droppedFields: [], unverifiableGroups: groups }, "Done"),
      ).toEqual({ success });
    },
  );
});
