import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { toFailure } from "../../../lib/errors.ts";
import { EXIT_CODE } from "../../../startup/errors.ts";
import { captureLog, type CapturedOutput } from "../../../test/lib/effect.ts";
import { failureOf, fakePlatform } from "../../../test/lib/platform.ts";
import { drive, realFileSystem } from "../test-helpers.ts";
import { sourcesProgram, wrapText, type SourcesOptions } from "./list.ts";
import { __resetCustomSourcesForTesting, ACCOUNT_LINKING_URL, sources } from "./registry.ts";

/** `log.info` highlights backticked spans and the levels are coloured. */
const plain = (captured: CapturedOutput) =>
  stripVTControlCharacters(captured.err).replace(/\s+/g, " ");

// The file's own temp dir (see `src/test/setup.ts`), removed after the file.
const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-sources-")));
fs.writeFileSync(
  path.join(workDir, "custom.ts"),
  `export default {
    key: "myplatform",
    label: "My Platform",
    description: "Exports from My Platform.",
    transformer: { account_ref: "userId", mail: "email", full_name: "name" },
    carries: {
      passwords: { level: "partial", note: "Only for accounts made after 2020." },
      mfa: { level: "no", note: "None." },
      metadata: { level: "yes", note: "All of it." },
    },
  };`,
);

/**
 * `clerk migrate sources` on the real disk (a source you wrote is imported
 * from it), with paths resolved in the work dir. Fails with the failure the
 * global handler would report.
 */
const list = Effect.fn("list")(function* (
  key: string | undefined,
  options: SourcesOptions = {},
  mode: "human" | "agent" = "agent",
) {
  const exit = yield* drive(
    sourcesProgram(key, { ...options, cwd: workDir }),
    fakePlatform({ fileSystem: realFileSystem() }).layer,
    { mode },
  );
  __resetCustomSourcesForTesting();
  if (Exit.isFailure(exit)) return yield* Effect.fail(toFailure(failureOf(exit)));
});

describe("sources", () => {
  it.effect.each([...sources])("lists $key with what it carries", (entry) =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* list(undefined);
      const row = plain(captured).match(new RegExp(`${entry.key} (\\w+) (\\w+) (\\w+)`));
      expect(row?.slice(1)).toEqual([
        entry.carries.passwords.level,
        entry.carries.mfa.level,
        entry.carries.metadata.level,
      ]);
    }),
  );

  // No social column: every source shares one note.
  it.effect("prints the account-linking note once", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* list(undefined);
      expect(captured.err.split(ACCOUNT_LINKING_URL)).toHaveLength(2);
    }),
  );

  // A compiled binary has no source tree to grep, so the way to extend it has
  // to be discoverable from the list itself.
  it.effect("says how to add one", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* list(undefined);
      expect(captured.err).toContain("--source ./my-source.ts");
      expect(captured.err).toContain("docs/guides/development/migrating/custom-source");
    }),
  );

  it.effect("--json lists every built-in with its carries on stdout", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* list(undefined, { json: true });

      const parsed = JSON.parse(captured.out) as {
        sources: { key: string; carries: unknown }[];
        account_linking: string;
      };
      expect(parsed.sources.map((entry) => entry.key)).toEqual(sources.map((entry) => entry.key));
      expect(parsed.sources[0]?.carries).toEqual(sources[0]?.carries);
      expect(parsed.account_linking).toContain(ACCOUNT_LINKING_URL);
    }),
  );
});

describe("sources <source>", () => {
  it.effect("shows where each field lands, how to export, and what comes across", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* list("supabase");

      expect(plain(captured)).toContain("Export with `clerk migrate export supabase`");
      expect(plain(captured)).toContain("encrypted_password → password");
      expect(plain(captured)).toContain("Passwords yes");
      expect(captured.err).toContain(ACCOUNT_LINKING_URL);
    }),
  );

  // Supabase detects its hasher per user, so a source with a fixed one shows it.
  it.effect("shows a source's fixed field values", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* list("firebase");
      expect(plain(captured)).toContain('passwordHasher is always "scrypt_firebase"');
    }),
  );

  it.effect("shows a source you wrote, by its path", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* list("./custom.ts");

      expect(plain(captured)).toContain("myplatform My Platform (custom — ./custom.ts)");
      expect(plain(captured)).toContain("mail → email");
      expect(plain(captured)).toContain("Only for accounts made after 2020.");
    }),
  );

  // `name` reads like a Clerk field and isn't one: copied from a built-in into
  // a source you wrote, it was dropped with no word until the import's checks.
  it.effect("marks a target that isn't a Clerk field", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* list("authjs");
      expect(plain(captured)).toContain("name → name not a Clerk field; the source handles it");
      expect(plain(captured)).not.toContain("email → email not a Clerk field");

      captured.clear();
      yield* list("./custom.ts");
      expect(plain(captured)).toContain(
        "full_name → name not a Clerk field: Clerk won't store it unless postTransform moves it",
      );
    }),
  );

  it.effect("--json returns the detail on stdout", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* list("auth0", { json: true });

      expect(JSON.parse(captured.out)).toMatchObject({
        key: "auth0",
        export_command: "clerk migrate export auth0",
        fields: { user_id: "userId" },
        // The fixed defaults the detail view prints, as the README says.
        defaults: { passwordHasher: "bcrypt" },
        carries: { passwords: { level: "partial" } },
      });
    }),
  );

  it.effect("an unknown source is a usage error naming the valid ones", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const error = (yield* Effect.flip(list("okta"))) as {
        kind: string;
        exitCode: number;
        message: string;
      };
      expect(error.kind).toBe("cli");
      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(error.message).toContain("Valid sources: clerk, auth0");
    }),
  );
});

describe("human-mode frame", () => {
  // Reading a static registry is not a run: there is no progress to bracket,
  // and the gutter's `│` would sit in front of every wrapped line.
  it.effect("prints no intro/outro gutter", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* list(undefined, {}, "human");

      expect(captured.err).not.toContain("┌");
      expect(captured.err).not.toContain("└");
    }),
  );

  it.effect("--json stays on stdout only", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* list(undefined, { json: true }, "human");

      expect(() => JSON.parse(captured.out)).not.toThrow();
      expect(captured.err).toBe("");
    }),
  );
});

describe("wrapText", () => {
  it("breaks on whitespace within the width", () => {
    expect(wrapText("one two three four", 9)).toEqual(["one two", "three", "four"]);
  });

  // `log.info` pairs backticks per line, so a span split across two lines
  // leaves one unmatched backtick on each and colours the wrong half of both.
  it("never breaks inside a backticked span", () => {
    const lines = wrapText("Assumes an export of `SELECT id, name FROM users`.", 30);

    expect(lines).toContain("`SELECT id, name FROM users`.");
    for (const line of lines) {
      expect((line.match(/`/g) ?? []).length % 2).toBe(0);
    }
  });

  it("gives an over-long word its own line rather than dropping it", () => {
    expect(wrapText("short supercalifragilistic", 8)).toEqual(["short", "supercalifragilistic"]);
  });
});
