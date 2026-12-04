/**
 * Shared setup for integration tests.
 *
 * Exports controllable platform state, mock data, the CLI harness, and
 * `useIntegrationTestHarness`. Commands run for real over the integration
 * platform (`./platform.ts`), the layer every command's `MainLayer` is built
 * over while a test runs; nothing is module-mocked or spied on.
 */

import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Effect, Exit, Layer, Scope } from "effect";
import { beforeEach, vi } from "vitest";
import { createProgram, runProgram } from "../../../cli-program.ts";
import { _setPlatformOverride, type PlatformServices } from "../../../lib/runtime.ts";
import { _resetInterruptState } from "../../../startup/signals.ts";
import { _resetMode } from "../../../startup/mode.ts";
import { captureLog, type CapturedOutput } from "../../lib/effect.ts";
import { unansweredUntilAborted } from "../../lib/platform.ts";
import { PASTE_REDIRECT_PROMPT } from "../../../commands/auth/login.ts";
import type { Application, ApplicationInstance } from "../../../lib/plapi.ts";
import { http } from "./http.ts";
import { integrationPlatform, unavailablePlatform } from "./platform.ts";

export { http };
export { readConfig, setProfile } from "../../../startup/config.ts";

// ── Controllable mock state ──────────────────────────────────────────────────

const DEFAULT_MOCK_STATE = {
  storedToken: "mock_token" as string | null,
  gitNormalizedRemote: "github.com/test/project" as string | undefined,
  gitRepoRoot: "/repo" as string | undefined,
  gitRepoIdentifier: "/repo/.git" as string | undefined,
};

/**
 * Mutable state the integration platform reads. Tests can modify these values
 * between `clerk()` calls to simulate different environmental conditions.
 *
 * All values are reset to defaults before each test.
 */
export const mockState = { ...DEFAULT_MOCK_STATE };

// ── Prompt queue (answers the integration platform's prompts) ────────────────

type PromptType = "select" | "search" | "input" | "confirm" | "password" | "multiselect" | "editor";

const promptQueues: Record<PromptType, unknown[]> = {
  select: [],
  search: [],
  input: [],
  confirm: [],
  password: [],
  multiselect: [],
  editor: [],
};

function dequeuePrompt(name: PromptType) {
  return async () => {
    const queue = promptQueues[name];
    if (queue.length === 0) {
      throw new Error(
        `Unexpected call to prompts.${name}() during test. ` +
          `Use a CLI flag (e.g. --yes) to bypass prompts, or queue a response with mockPrompts.${name}().`,
      );
    }
    return queue.shift();
  };
}

/**
 * Queue responses for `Prompts`, which the integration platform answers from
 * these queues. Responses are consumed in FIFO order — the first queued
 * value is returned by the first call to that prompt type, the second by the
 * second call, and so on.
 *
 * If a prompt is called with no queued responses, the test fails immediately
 * with a descriptive error. Unconsumed responses are detected after the
 * test and also fail it.
 *
 * @example
 * ```ts
 * mockPrompts.confirm(true);        // first confirm() returns true
 * mockPrompts.confirm(false, true); // next two confirm() calls return false, then true
 * mockPrompts.select("app_1");      // first select() returns "app_1"
 * mockPrompts.input("hello");       // first input() returns "hello"
 * ```
 */
export const mockPrompts = {
  confirm: (...responses: boolean[]) => promptQueues.confirm.push(...responses),
  select: (...responses: unknown[]) => promptQueues.select.push(...responses),
  search: (...responses: unknown[]) => promptQueues.search.push(...responses),
  input: (...responses: string[]) => promptQueues.input.push(...responses),
  password: (...responses: string[]) => promptQueues.password.push(...responses),
  multiselect: (...responses: unknown[][]) => promptQueues.multiselect.push(...responses),
  editor: (...responses: string[]) => promptQueues.editor.push(...responses),
};

function resetPromptQueues() {
  for (const queue of Object.values(promptQueues)) {
    queue.length = 0;
  }
}

function assertPromptQueuesEmpty() {
  for (const [name, queue] of Object.entries(promptQueues)) {
    if (queue.length > 0) {
      const count = queue.length;
      queue.length = 0;
      throw new Error(
        `${count} unconsumed mockPrompts.${name}() response(s). ` +
          `Remove stale mockPrompts.${name}() calls or verify the command hits the expected prompts.`,
      );
    }
  }
}

// ── Effect platform ──────────────────────────────────────────────────────────

// Commands run over the platform the harness installs for each test. Outside
// a test, one fails loudly rather than touch the real keyring, git, network,
// or disk.
_setPlatformOverride(unavailablePlatform);

// ── Mock data ────────────────────────────────────────────────────────────────

/**
 * Find the unique instance by environment type within an {@link Application}.
 * Throws if no matching instance exists or if multiple instances share the
 * same environment type, producing a clear test failure in either case.
 */
export function getInstance(app: Application, env: string): ApplicationInstance {
  const matches = app.instances.filter((i) => i.environment_type === env);
  if (matches.length === 0) {
    throw new Error(
      `No "${env}" instance found in application "${app.application_id}". ` +
        `Available: ${app.instances.map((i) => i.environment_type).join(", ")}`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Multiple "${env}" instances found in application "${app.application_id}" ` +
        `(${matches.map((i) => i.instance_id).join(", ")}). ` +
        `Expected exactly one.`,
    );
  }
  return matches[0]!;
}

export const MOCK_APP: Application = {
  application_id: "app_1",
  name: "My SaaS App",
  instances: [
    {
      instance_id: "ins_dev",
      environment_type: "development",
      secret_key: "sk_test_abc123",
      publishable_key: "pk_test_abc123",
    },
    {
      instance_id: "ins_prod",
      environment_type: "production",
      secret_key: "sk_live_xyz789",
      publishable_key: "pk_live_xyz789",
    },
  ],
};

export const MOCK_APP_DEV_ONLY: Application = {
  ...MOCK_APP,
  instances: [getInstance(MOCK_APP, "development")],
};

export const MOCK_APP_B: Application = {
  application_id: "app_B",
  name: "Other App",
  instances: [
    {
      instance_id: "ins_dev_b",
      environment_type: "development",
      secret_key: "sk_test_bbb111",
      publishable_key: "pk_test_bbb111",
    },
    {
      instance_id: "ins_prod_b",
      environment_type: "production",
      secret_key: "sk_live_bbb222",
      publishable_key: "pk_live_bbb222",
    },
  ],
};

/** Minimal subset of the Backend API user response. */
interface User {
  id: string;
  object: string;
  first_name: string;
  last_name: string;
  email_addresses: Array<{
    id: string;
    object: string;
    email_address: string;
    verification: { status: string };
  }>;
  created_at: number;
  updated_at: number;
}

/** Recursive JSON Schema node for instance configuration. */
interface ConfigSchema {
  type: string;
  properties?: Record<string, ConfigSchema>;
}

export const MOCK_USERS: User[] = [
  {
    id: "user_1",
    object: "user",
    first_name: "John",
    last_name: "Doe",
    email_addresses: [
      {
        id: "idn_1",
        object: "email_address",
        email_address: "john@example.com",
        verification: { status: "verified" },
      },
    ],
    created_at: 1700690400000,
    updated_at: 1700776800000,
  },
];

export const MOCK_CONFIG: Record<string, unknown> = {
  session: { lifetime: 604800 },
  sign_up: { mode: "public" },
  sign_in: { enabled: true },
};

export const MOCK_SCHEMA: ConfigSchema = {
  type: "object",
  properties: {
    session: { type: "object", properties: { lifetime: { type: "number" } } },
  },
};

// ── Env file assertions ──────────────────────────────────────────────────────

/**
 * Parse a `.env` file into a map of key-value pairs and assert no duplicate
 * keys exist. Throws if any environment variable name appears more than once,
 * catching append-instead-of-overwrite bugs.
 */
export function parseEnvFile(content: string, filePath: string): Map<string, string> {
  const env = new Map<string, string>();
  const duplicates: string[] = [];

  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;

    const key = trimmed.slice(0, eqIndex);
    const value = trimmed.slice(eqIndex + 1);

    if (env.has(key)) {
      duplicates.push(key);
    }
    env.set(key, value);
  }

  if (duplicates.length > 0) {
    throw new Error(
      `Duplicate environment variable(s) in ${filePath}: ${duplicates.join(", ")}. ` +
        `The env file should update existing keys, not append duplicates.`,
    );
  }

  return env;
}

// ── CLI harness ──────────────────────────────────────────────────────────────

/** What `log.*` wrote during the running test; `clerk()` clears it per command. */
let output: CapturedOutput | null = null;

export interface CLIResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** How `runProgram` ended the run, in place of `process.exit`. */
class ProcessExit {
  constructor(readonly code: number) {}
}

const exitWith = (code: number): never => {
  throw new ProcessExit(code);
};

async function execCLI(...args: string[]): Promise<CLIResult> {
  const program = createProgram();
  program.exitOverride();

  if (!output) {
    throw new Error("clerk() called outside a test that uses useIntegrationTestHarness()");
  }

  output.clear();
  // Signals state is module-level and this harness runs many commands in one
  // process. A latched interrupt would make every later `runProgram` return
  // early before telemetry, and the failure would read as a signals bug.
  _resetInterruptState();

  let exitCode = 0;

  try {
    await runProgram(program, args, { from: "user", exit: exitWith });
  } catch (error: unknown) {
    if ((error as any)?.code?.startsWith?.("commander.")) {
      exitCode = (error as any).exitCode ?? 1;
    } else if (error instanceof ProcessExit) {
      exitCode = error.code;
    } else {
      throw error;
    }
  }

  return { stdout: output.out, stderr: output.err, exitCode };
}

async function clerkStrict(...args: string[]): Promise<CLIResult> {
  const result = await execCLI(...args);
  if (result.exitCode !== 0) {
    throw new Error(
      `Command failed with exit code ${result.exitCode}\n` +
        `args: ${args.join(" ")}\n` +
        `stderr: ${result.stderr}`,
    );
  }
  return result;
}

clerkStrict.raw = execCLI;

/**
 * Execute a CLI command through commander's full parsing pipeline.
 *
 * **Strict mode (default):** Throws if the command exits non-zero.
 * **Raw mode (`clerk.raw`):** Always returns the result without throwing.
 */
export const clerk = clerkStrict;

// ── Test harness ─────────────────────────────────────────────────────────────

/** How a test file's harness differs from the default. */
export interface IntegrationTestHarnessOptions {
  /**
   * A command's sleeps advance the fake clock and return at once, for tests
   * that run a command which waits (`clerk deploy status`'s preflight).
   */
  readonly advanceClockOnSleep?: boolean;
}

export interface TestHarness {
  /** The test's working directory, which holds its CLI config too. */
  readonly tempDir: string;
  /** What `log.*` has written since the current `clerk()` call started. */
  readonly output: CapturedOutput;
}

/** A fresh directory, removed when the scope closes. */
const tempDirectory = Effect.acquireRelease(
  // Resolved, so it reads the same as `process.cwd()` inside it.
  Effect.promise(async () => realpath(await mkdtemp(join(tmpdir(), "clerk-integration-")))),
  (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
);

/** Runs the scope with `dir` as the working directory, as a shell in it would. */
const workingIn = (dir: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const previous = process.cwd();
      process.chdir(dir);
      return previous;
    }),
    (previous) => Effect.sync(() => process.chdir(previous)),
  );

/** Builds every command's `MainLayer` over `platform` until the scope closes. */
const commandsRunOver = (platform: Layer.Layer<PlatformServices>) =>
  Effect.acquireRelease(
    Effect.sync(() => _setPlatformOverride(platform)),
    () => Effect.sync(() => _setPlatformOverride(unavailablePlatform)),
  );

/**
 * Leaves the mode unforced for the scope: a `--mode` from an earlier test's
 * command would otherwise still hold, since the CLI keeps it in module state.
 */
const unforcedMode = Effect.acquireRelease(Effect.sync(_resetMode), () => Effect.sync(_resetMode));

/**
 * Gives the CLI a terminal on stdin for the scope, as a person's shell does.
 * The worker's stdin is a pipe, which a command (`clerk mcp run`) would read
 * and wait on forever.
 */
const terminalStdin = Effect.acquireRelease(
  Effect.sync(() => {
    const previous = process.stdin.isTTY;
    process.stdin.isTTY = true;
    return previous;
  }),
  (previous) =>
    Effect.sync(() => {
      process.stdin.isTTY = previous;
    }),
);

/**
 * One test's sandbox: a temp dir that is the working directory and the CLI
 * config dir, a clean environment, a terminal on stdin, the integration
 * platform under every command, and a capture of the CLI's output.
 */
const integrationHarness = (options: IntegrationTestHarnessOptions) =>
  Effect.gen(function* () {
    const tempDir = yield* tempDirectory;
    yield* workingIn(tempDir);
    // The Effect-free startup code (the `preAction` hook, the mode, the
    // telemetry send) reads `process.env` and the global `fetch`, which no
    // layer reaches; vitest undoes both stubs after the test. The platform
    // reads the same environment.
    yield* Effect.sync(() => {
      vi.stubEnv("CLERK_CONFIG_DIR", tempDir);
      // Tests run without a TTY, which reads as agent mode; each starts as a
      // human unless it passes `--mode agent` or sets `CLERK_MODE`.
      vi.stubEnv("CLERK_MODE", "human");
      vi.stubEnv("CLERK_PLATFORM_API_KEY", "test_platform_key");
      vi.stubEnv("CLERK_PLATFORM_API_URL", "https://test-api.clerk.com");
      vi.stubEnv("CLERK_BACKEND_API_URL", "https://test-bapi.clerk.dev");
      vi.stubGlobal("fetch", http.fetch);
      Object.assign(mockState, DEFAULT_MOCK_STATE);
      resetPromptQueues();
      http.reset();
    });
    yield* unforcedMode;
    yield* terminalStdin;
    yield* commandsRunOver(
      integrationPlatform({
        tempDir,
        storedToken: () => mockState.storedToken,
        git: () => ({
          root: mockState.gitRepoRoot,
          identifier: mockState.gitRepoIdentifier,
          normalizedRemote: mockState.gitNormalizedRemote,
        }),
        fetch: http.fetch,
        confirm: async () => (await dequeuePrompt("confirm")()) as boolean,
        select: dequeuePrompt("select"),
        search: dequeuePrompt("search"),
        // Login's paste-back prompt races the browser redirect; with nothing
        // queued it stays open, as one nobody types into would.
        text: async (options, signal) =>
          options.message === PASTE_REDIRECT_PROMPT && promptQueues.input.length === 0
            ? unansweredUntilAborted(signal)
            : ((await dequeuePrompt("input")()) as string),
        password: async () => (await dequeuePrompt("password")()) as string,
        multiselect: async () => (await dequeuePrompt("multiselect")()) as unknown[],
        editor: async () => (await dequeuePrompt("editor")()) as string,
        advanceClockOnSleep: options.advanceClockOnSleep,
      }),
    );
    const captured = yield* captureLog;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        output = captured;
      }),
      () =>
        Effect.sync(() => {
          output = null;
        }),
    );
    return { tempDir, output: captured } satisfies TestHarness;
  });

/**
 * Give every test in the file (or `describe`) its own harness, torn down
 * after it. After the teardown, a queued prompt answer or a mocked route the
 * test never used fails it. Returns a proxy onto the current test's harness.
 *
 * @example
 * ```ts
 * const h = useIntegrationTestHarness();
 * test("my test", async () => {
 *   await Bun.write(join(h.tempDir, "file.txt"), "hello");
 * });
 * ```
 */
export function useIntegrationTestHarness(options: IntegrationTestHarnessOptions = {}) {
  let harness: TestHarness;
  beforeEach(async () => {
    const scope = Scope.makeUnsafe();
    harness = await Effect.runPromise(
      integrationHarness(options).pipe(
        Scope.provide(scope),
        // A failed setup returns no cleanup, so undo what it had acquired.
        Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
      ),
    );
    return async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      assertPromptQueuesEmpty();
      http.assertRoutesConsumed();
    };
  });
  return {
    get tempDir() {
      return harness.tempDir;
    },
    get output() {
      return harness.output;
    },
  };
}
