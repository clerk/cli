import { it } from "@effect/vitest";
import { Effect } from "effect";
import { Completions } from "effect/cli";
import { beforeAll, describe, expect, test } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getMode } from "../../startup/mode.ts";
import { rootCommand, runProgram } from "../../cli-program.ts";
import { exportPlatformKeys } from "./export/registry.ts";
import { isAssumeYes, setAssumeYes } from "./lib/assume-yes.ts";
import { tempDir } from "./test-helpers.ts";
import { captureLog, captureTelemetry, forceMode } from "../../test/lib/effect.ts";

type Descriptor = Completions.CommandDescriptor;

const TREE = Completions.fromCommand(rootCommand);

function findCommand(names: string[]): Descriptor | undefined {
  let command: Descriptor | undefined = TREE;
  for (const name of names) command = command?.subcommands.find((c) => c.name === name);
  return command;
}

const longs = (command: Descriptor | undefined) =>
  (command?.flags ?? []).map((flag) => `--${flag.name}`);

const findLong = (command: Descriptor | undefined, long: string) =>
  command?.flags.find((flag) => `--${flag.name}` === long);

const firstArgument = (command: Descriptor | undefined) => command?.arguments[0];

/**
 * A full run, with an `exit` that records the code instead of ending the
 * worker. The action is allowed to fail: only what ran before it is under test.
 */
const runLine = (argv: string[]) =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    let exitCode: number | undefined;
    const exit = ((code: number) => {
      exitCode = code;
    }) as (code: number) => never;
    yield* Effect.promise(() => runProgram(argv, { exit }));
    return { exitCode, err: captured.err };
  });

describe("registerMigrate", () => {
  test("registers migrate as a top-level command group", () => {
    const migrate = findCommand(["migrate"]);
    expect(migrate).toBeDefined();
    expect(migrate?.description).toContain("Migrate users");
  });

  test("registers import, export, undo, runs and sources", () => {
    expect(findCommand(["migrate"])?.subcommands.map((cmd) => cmd.name)).toEqual([
      "import",
      "export",
      "undo",
      "runs",
      "sources",
    ]);
  });

  // Neither direction is implied by the bare group name, so it prints help.
  it.effect("bare migrate prints its help and exits 1", () =>
    Effect.gen(function* () {
      const { exitCode } = yield* runLine(["migrate"]);
      expect(exitCode).toBe(1);
    }),
  );

  test("migrate import takes exactly its flags", () => {
    expect(longs(findCommand(["migrate", "import"]))).toEqual([
      "--source",
      "--dry-run",
      "--allow-partial",
      "--new-run",
      "--require-password",
      "--skip-legal-checks",
      "--reserve-unverified",
      "--firebase-signer-key",
      "--firebase-salt-separator",
      "--firebase-rounds",
      "--firebase-mem-cost",
      "--yes",
      "--json",
      "--secret-key",
      "--app",
      "--instance",
      "--runs-dir",
    ]);
  });

  test("registers an export subcommand per registered platform", () => {
    // Help order is not registry order, so compare as sets.
    expect(
      findCommand(["migrate", "export"])
        ?.subcommands.map((cmd) => cmd.name)
        .sort(),
    ).toEqual(exportPlatformKeys().sort());
  });

  test("migrate export takes exactly its flags", () => {
    expect(longs(findCommand(["migrate", "export"]))).toEqual(["--runs-dir", "--json"]);
  });

  test("migrate export clerk takes exactly its flags", () => {
    expect(longs(findCommand(["migrate", "export", "clerk"]))).toEqual([
      "--output",
      "--yes",
      "--runs-dir",
      "--json",
      "--secret-key",
      "--app",
      "--instance",
    ]);
  });

  test("migrate export auth0 takes exactly its flags", () => {
    expect(longs(findCommand(["migrate", "export", "auth0"]))).toEqual([
      "--domain",
      "--client-id",
      "--client-secret",
      "--output",
      "--yes",
      "--runs-dir",
      "--json",
    ]);
  });

  test.each([
    ["supabase", []],
    ["authjs", ["--trust-oauth-emails"]],
    ["betterauth", []],
  ])("migrate export %s takes exactly its flags", (platform, own) => {
    expect(longs(findCommand(["migrate", "export", platform]))).toEqual([
      "--db-url",
      "--output",
      "--yes",
      "--runs-dir",
      "--json",
      ...own,
    ]);
  });

  test("migrate export firebase takes exactly its flags", () => {
    expect(longs(findCommand(["migrate", "export", "firebase"]))).toEqual([
      "--service-account",
      "--output",
      "--yes",
      "--runs-dir",
      "--json",
    ]);
  });

  test("migrate export workos takes exactly its flags", () => {
    expect(longs(findCommand(["migrate", "export", "workos"]))).toEqual([
      "--api-key",
      "--with-identities",
      "--output",
      "--yes",
      "--runs-dir",
      "--json",
    ]);
  });

  test.each(exportPlatformKeys())(
    "migrate export %s names the run folder as the default output",
    (platform) => {
      const output = findLong(findCommand(["migrate", "export", platform]), "--output");
      expect(output?.description).toContain("instead of the run folder");
    },
  );

  test("registers runs with an optional run ID", () => {
    const runsCommand = findCommand(["migrate", "runs"]);
    expect(firstArgument(runsCommand)?.required).toBe(false);
    expect(longs(runsCommand)).toEqual(["--json", "--runs-dir"]);
  });

  test("registers sources with an optional source and --json", () => {
    const sourcesCommand = findCommand(["migrate", "sources"]);
    expect(firstArgument(sourcesCommand)?.required).toBe(false);
    expect(longs(sourcesCommand)).toEqual(["--json"]);
  });
  test("registers undo with a required run ID and its flags", () => {
    const undoCommand = findCommand(["migrate", "undo"]);
    expect(firstArgument(undoCommand)?.required).toBe(true);
    expect(longs(undoCommand)).toEqual([
      "--dry-run",
      "--yes",
      "--include-signed-in",
      "--json",
      "--secret-key",
      "--app",
      "--instance",
      "--runs-dir",
    ]);
  });

  // It also takes a path, so it cannot be a fixed set of choices.
  test("--source accepts any value, so a path to a source you wrote gets through", () => {
    const option = findLong(findCommand(["migrate", "import"]), "--source");
    expect(option?.type).toEqual({ _tag: "String" });
  });

  test("takes the file, or the export run that wrote it, as an optional argument", () => {
    const argument = firstArgument(findCommand(["migrate", "import"]));
    expect(argument?.name).toBe("file|export-run-id");
    expect(argument?.required).toBe(false);
  });

  test("exposes -y as the short form of --yes", () => {
    const option = findLong(findCommand(["migrate", "import"]), "--yes");
    expect(option?.aliases).toEqual(["y"]);
  });
});

/**
 * The hook is the only link between the parsed flag and the code that reads
 * it below the action. If it stopped firing — a parser change that dropped
 * group `before` hooks, an action registered outside the group — the behaviour
 * would silently revert and every unit test around it would still pass,
 * because they set the flag directly.
 */
describe("the migrate group's -y hook", () => {
  let missing: string;
  let missingDb: string;
  beforeAll(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-hook-"));
    missing = path.join(dir, "none.json");
    missingDb = path.join(dir, "none.sqlite");
  });

  const parse = (argv: string[]) => runLine(argv).pipe(Effect.map(() => isAssumeYes()));

  it.effect("records -y on import", () =>
    Effect.gen(function* () {
      expect(yield* parse(["migrate", "import", missing, "-y", "--secret-key", "sk_test_x"])).toBe(
        true,
      );
    }),
  );

  it.effect("records -y on an export", () =>
    Effect.gen(function* () {
      expect(yield* parse(["migrate", "export", "supabase", "-y", "--db-url", missingDb])).toBe(
        true,
      );
    }),
  );

  // `--json` means nobody reads a prompt, and agent mode is how every prompt in
  // this tree already knows to stand down.
  it.effect("--json runs the command in agent mode", () =>
    Effect.gen(function* () {
      yield* forceMode("human");
      yield* parse(["migrate", "import", missing, "--json", "--secret-key", "sk_test_x"]);
      expect(getMode()).toBe("agent");
    }),
  );

  // The export group declares --json too; the subcommand's own is the one read.
  it.effect("--json on an export subcommand runs it in agent mode", () =>
    Effect.gen(function* () {
      yield* forceMode("human");
      yield* parse(["migrate", "export", "supabase", "--json", "--db-url", missingDb]);
      expect(getMode()).toBe("agent");
    }),
  );

  it.effect("an explicit --mode wins over --json", () =>
    Effect.gen(function* () {
      yield* forceMode("agent");
      const runsDir = yield* tempDir("clerk-migrate-json-");
      yield* parse(["--mode", "human", "migrate", "runs", "--json", "--runs-dir", runsDir]);
      expect(getMode()).toBe("human");
    }),
  );

  it.effect("export refuses an --output that is not .json, before reading anything", () =>
    Effect.gen(function* () {
      const { exitCode, err } = yield* runLine([
        "migrate",
        "export",
        "supabase",
        "--db-url",
        "postgres://u:p@127.0.0.1:1/db",
        "--output",
        "users.ndjson",
        "--json",
      ]);
      expect(exitCode).toBe(2);
      expect(err).toMatch(/--output must end in \.json/);
    }),
  );

  it.effect("records its absence, so a previous run cannot leak into this one", () =>
    Effect.gen(function* () {
      setAssumeYes(true);
      expect(yield* parse(["migrate", "import", missing, "--secret-key", "sk_test_x"])).toBe(false);
    }),
  );
});

describe("what the migrate hooks record for telemetry", () => {
  let missing: string;
  let missingDb: string;
  beforeAll(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-telemetry-"));
    missing = path.join(dir, "none.json");
    missingDb = path.join(dir, "none.sqlite");
  });

  // A full run: `runProgram` posts the event, and `payload` reads it back.
  // The action is allowed to fail: only what the setup records is under test.
  const payloadOf = (argv: string[]) =>
    Effect.gen(function* () {
      const telemetry = yield* captureTelemetry("migrate");
      yield* runLine(argv);
      return yield* telemetry.payload();
    });

  it.effect("--app and --instance IDs are recorded before anything resolves", () =>
    Effect.gen(function* () {
      const payload = yield* payloadOf([
        "migrate",
        "import",
        missing,
        "--app",
        "app_x",
        "--instance",
        "ins_y",
      ]);
      expect(payload).toMatchObject({ app_id: "app_x", instance_id: "ins_y" });
    }),
  );

  it.effect("an --instance alias is not an ID, and is dropped", () =>
    Effect.gen(function* () {
      const payload = yield* payloadOf([
        "migrate",
        "import",
        missing,
        "--app",
        "app_x",
        "--instance",
        "dev",
      ]);
      expect(payload).toMatchObject({ app_id: "app_x", instance_id: null });
    }),
  );

  it.effect("an export subcommand records its platform as the source", () =>
    Effect.gen(function* () {
      const payload = yield* payloadOf(["migrate", "export", "supabase", "--db-url", missingDb]);
      expect(payload.migrate_source).toBe("supabase");
      expect(payload.stage).toBe("migrate_export_read");
    }),
  );

  it.effect("an export with a bad --output records no source or stage", () =>
    Effect.gen(function* () {
      const payload = yield* payloadOf([
        "migrate",
        "export",
        "supabase",
        "--db-url",
        missingDb,
        "--output",
        "users.csv",
      ]);
      expect(payload).toMatchObject({ migrate_source: null, stage: null });
    }),
  );
});
