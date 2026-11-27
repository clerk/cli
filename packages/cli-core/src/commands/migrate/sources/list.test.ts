import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Exit } from "effect";
import { toFailure } from "../../../lib/errors.ts";
import { EXIT_CODE } from "../../../startup/errors.ts";
import { failureOf, fakePlatform } from "../../../test/lib/platform.ts";
import { useCaptureLog } from "../../../test/lib/stubs.ts";
import { driveEffect, realFileSystem } from "../test-helpers.ts";
import { sourcesProgram, wrapText, type SourcesOptions } from "./list.ts";
import { __resetCustomSourcesForTesting, ACCOUNT_LINKING_URL, sources } from "./registry.ts";

const captured = useCaptureLog();

/** `log.info` highlights backticked spans and the levels are coloured. */
const plain = () => Bun.stripANSI(captured.err).replace(/\s+/g, " ");

let workDir: string;
let mode: "human" | "agent" = "agent";

/**
 * `clerk migrate sources` on the real disk (a source you wrote is imported
 * from it), with paths resolved in the work dir. Rejects with the failure the
 * global handler would report.
 */
async function list(key: string | undefined, options: SourcesOptions = {}) {
  const exit = await driveEffect(
    sourcesProgram(key, { ...options, cwd: workDir }),
    fakePlatform({ fileSystem: realFileSystem() }).layer,
    { mode },
  );
  __resetCustomSourcesForTesting();
  if (Exit.isFailure(exit)) throw toFailure(failureOf(exit));
}

beforeAll(() => {
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-sources-")));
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
});

afterAll(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

describe("sources", () => {
  test.each([...sources])("lists $key with what it carries", async (entry) => {
    await list(undefined);
    const row = plain().match(new RegExp(`${entry.key} (\\w+) (\\w+) (\\w+)`));
    expect(row?.slice(1)).toEqual([
      entry.carries.passwords.level,
      entry.carries.mfa.level,
      entry.carries.metadata.level,
    ]);
  });

  // No social column: every source shares one note.
  test("prints the account-linking note once", async () => {
    await list(undefined);
    expect(captured.err.split(ACCOUNT_LINKING_URL)).toHaveLength(2);
  });

  // A compiled binary has no source tree to grep, so the way to extend it has
  // to be discoverable from the list itself.
  test("says how to add one", async () => {
    await list(undefined);
    expect(captured.err).toContain("--source ./my-source.ts");
    expect(captured.err).toContain("docs/guides/development/migrating/custom-source");
  });

  test("--json lists every built-in with its carries on stdout", async () => {
    await list(undefined, { json: true });

    const parsed = JSON.parse(captured.out) as {
      sources: { key: string; carries: unknown }[];
      account_linking: string;
    };
    expect(parsed.sources.map((entry) => entry.key)).toEqual(sources.map((entry) => entry.key));
    expect(parsed.sources[0]?.carries).toEqual(sources[0]?.carries);
    expect(parsed.account_linking).toContain(ACCOUNT_LINKING_URL);
  });
});

describe("sources <source>", () => {
  test("shows where each field lands, how to export, and what comes across", async () => {
    await list("supabase");

    expect(plain()).toContain("Export with `clerk migrate export supabase`");
    expect(plain()).toContain("encrypted_password → password");
    expect(plain()).toContain("Passwords yes");
    expect(captured.err).toContain(ACCOUNT_LINKING_URL);
  });

  // Supabase detects its hasher per user, so a source with a fixed one shows it.
  test("shows a source's fixed field values", async () => {
    await list("firebase");
    expect(plain()).toContain('passwordHasher is always "scrypt_firebase"');
  });

  test("shows a source you wrote, by its path", async () => {
    await list("./custom.ts");

    expect(plain()).toContain("myplatform My Platform (custom — ./custom.ts)");
    expect(plain()).toContain("mail → email");
    expect(plain()).toContain("Only for accounts made after 2020.");
  });

  // `name` reads like a Clerk field and isn't one: copied from a built-in into
  // a source you wrote, it was dropped with no word until the import's checks.
  test("marks a target that isn't a Clerk field", async () => {
    await list("authjs");
    expect(plain()).toContain("name → name not a Clerk field; the source handles it");
    expect(plain()).not.toContain("email → email not a Clerk field");

    captured.clear();
    await list("./custom.ts");
    expect(plain()).toContain(
      "full_name → name not a Clerk field: Clerk won't store it unless postTransform moves it",
    );
  });

  test("--json returns the detail on stdout", async () => {
    await list("auth0", { json: true });

    expect(JSON.parse(captured.out)).toMatchObject({
      key: "auth0",
      export_command: "clerk migrate export auth0",
      fields: { user_id: "userId" },
      // The fixed defaults the detail view prints, as the README says.
      defaults: { passwordHasher: "bcrypt" },
      carries: { passwords: { level: "partial" } },
    });
  });

  test("an unknown source is a usage error naming the valid ones", async () => {
    const error = (await list("okta").catch((caught: unknown) => caught)) as {
      kind: string;
      exitCode: number;
      message: string;
    };
    expect(error.kind).toBe("cli");
    expect(error.exitCode).toBe(EXIT_CODE.USAGE);
    expect(error.message).toContain("Valid sources: clerk, auth0");
  });
});

describe("human-mode frame", () => {
  beforeAll(() => {
    mode = "human";
  });

  afterAll(() => {
    mode = "agent";
  });

  // Reading a static registry is not a run: there is no progress to bracket,
  // and the gutter's `│` would sit in front of every wrapped line.
  test("prints no intro/outro gutter", async () => {
    await list(undefined);

    expect(captured.err).not.toContain("┌");
    expect(captured.err).not.toContain("└");
  });

  test("--json stays on stdout only", async () => {
    await list(undefined, { json: true });

    expect(() => JSON.parse(captured.out)).not.toThrow();
    expect(captured.err).toBe("");
  });
});

describe("wrapText", () => {
  test("breaks on whitespace within the width", () => {
    expect(wrapText("one two three four", 9)).toEqual(["one two", "three", "four"]);
  });

  // `log.info` pairs backticks per line, so a span split across two lines
  // leaves one unmatched backtick on each and colours the wrong half of both.
  test("never breaks inside a backticked span", () => {
    const lines = wrapText("Assumes an export of `SELECT id, name FROM users`.", 30);

    expect(lines).toContain("`SELECT id, name FROM users`.");
    for (const line of lines) {
      expect((line.match(/`/g) ?? []).length % 2).toBe(0);
    }
  });

  test("gives an over-long word its own line rather than dropping it", () => {
    expect(wrapText("short supercalifragilistic", 8)).toEqual(["short", "supercalifragilistic"]);
  });
});
