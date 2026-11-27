/**
 * The platform the integration harness runs Effect commands over.
 *
 * The harness drives commands through their promise adapters, which build
 * `MainLayer`; `setupTest` points that at {@link integrationPlatform} with
 * `_setPlatformOverride`, and `teardownTest` points it back at
 * {@link unavailablePlatform}. An Effect command therefore never reaches the
 * real keyring, git, network, or any file outside the test's temp dir, and
 * one that runs outside a harnessed test fails loudly instead.
 */

import { resolve, sep } from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Clock, Effect, FileSystem, Layer, PlatformError } from "effect";
import { TestClock } from "effect/testing";
import type { EditorOptions, MultiselectOptions, TextOptions } from "../../../lib/prompts.ts";
import type { PlatformServices } from "../../../lib/runtime.ts";
import {
  fakePlatform,
  type ProcessResult,
  SESSION_KEYCHAIN_KEY,
  type SpawnedCommand,
  storedSession,
} from "../../lib/platform.ts";

/**
 * The harness state the platform reads, at the time each command runs.
 */
export interface IntegrationPlatformState {
  readonly tempDir: string;
  /** The stored OAuth access token, or `null` when signed out. */
  readonly storedToken: () => string | null;
  readonly git: () => {
    readonly root: string | undefined;
    readonly identifier: string | undefined;
    readonly normalizedRemote: string | undefined;
  };
  /** Whether `globalThis.fetch` is the real one rather than a harness stub. */
  readonly isRealFetch: () => boolean;
  /** The next queued `mockPrompts.confirm()` answer. */
  readonly confirm: (message: string) => Promise<boolean>;
  /** The next queued `mockPrompts.select()` answer. */
  readonly select: () => Promise<unknown>;
  /** The next queued `mockPrompts.search()` answer. */
  readonly search: () => Promise<unknown>;
  /** The next queued `mockPrompts.input()` answer. */
  readonly text: (options: TextOptions, signal: AbortSignal) => Promise<string>;
  /** The next queued `mockPrompts.password()` answer. */
  readonly password: () => Promise<string>;
  /** The next queued `mockPrompts.multiselect()` answer. */
  readonly multiselect: (options: MultiselectOptions<unknown>) => Promise<ReadonlyArray<unknown>>;
  /** The next queued `mockPrompts.editor()` answer. */
  readonly editor: (options: EditorOptions) => Promise<string>;
  /** Whether a sleep advances the fake clock by its duration and returns at once. */
  readonly advanceClockOnSleep?: boolean;
}

/**
 * The fake platform's `TestClock`, whose sleeps advance it rather than wait
 * for a test to. The clock still starts at 0 and moves only when a command
 * sleeps, so sessions stored against that epoch stay valid. Every sleep ends
 * at once, so a timeout raced against a request would fire first: only for
 * commands whose sleeps are plain waits.
 */
const advancingClock = Layer.effect(
  Clock.Clock,
  TestClock.testClockWith((clock) =>
    Effect.succeed<Clock.Clock>({ ...clock, sleep: (duration) => clock.adjust(duration) }),
  ),
);

/**
 * The authorization code the browser hands back when a login opens it.
 */
export const BROWSER_AUTHORIZATION_CODE = "mock_code";

const failure = (message: string) => new Error(`integration platform: ${message}`);

/**
 * The real filesystem, refusing any path outside `root`.
 */
function fileSystemScopedTo(root: string): FileSystem.FileSystem {
  const real = Effect.runSync(
    Effect.gen(function* () {
      return yield* FileSystem.FileSystem;
    }).pipe(Effect.provide(BunFileSystem.layer)),
  );
  const inside = (path: string) => {
    const resolved = resolve(path);
    return resolved === root || resolved.startsWith(`${root}${sep}`);
  };

  return new Proxy(real, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        // Every FileSystem method takes its path first; the copy and link
        // methods take a second one.
        const paths = args.slice(0, TWO_PATH_METHODS.has(String(property)) ? 2 : 1);
        const outside = paths.find((arg): arg is string => typeof arg === "string" && !inside(arg));
        // The browser launcher checks the kernel version for WSL, and
        // `doctor` looks for MCP client configs and binaries under the home
        // directory and PATH. Neither the host's kernel nor its tools are the
        // test's to read, so those reads find nothing.
        if (outside !== undefined && property === "exists") return Effect.succeed(false);
        if (outside === KERNEL_VERSION || (outside !== undefined && property === "stat")) {
          return Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: String(property),
              pathOrDescriptor: outside,
            }),
          );
        }
        if (outside !== undefined) {
          return Effect.die(failure(`${String(property)} outside the test's temp dir: ${outside}`));
        }
        return Reflect.apply(value, target, args);
      };
    },
  });
}

const TWO_PATH_METHODS = new Set(["copy", "copyFile", "link", "rename", "symlink"]);

const KERNEL_VERSION = "/proc/version";

const BROWSER_LAUNCHERS = new Set(["open", "xdg-open", "wslview", "powershell.exe"]);

/**
 * A browser that signs straight in: opening an authorize URL redirects to its
 * `redirect_uri` with {@link BROWSER_AUTHORIZATION_CODE} and the URL's state,
 * delivered to the login's callback server.
 */
const signingInBrowser =
  (deliver: (request: Request) => Promise<Response>) =>
  ({ args }: SpawnedCommand): ProcessResult => {
    const authorize = new URL(args.at(-1)!);
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    callback.searchParams.set("code", BROWSER_AUTHORIZATION_CODE);
    callback.searchParams.set("state", authorize.searchParams.get("state")!);
    // After the launcher returns, as a person's browser would.
    setTimeout(() => void deliver(new Request(callback.href)).catch(() => {}), 0);
    return {};
  };

/**
 * `git`, answered from the harness's git state.
 */
const scriptedGit =
  (state: IntegrationPlatformState) =>
  ({ command, args }: SpawnedCommand): ProcessResult | undefined => {
    if (command !== "git") throw failure(`unexpected process: ${command} ${args.join(" ")}`);
    const { root, identifier, normalizedRemote } = state.git();
    if (args[0] === "rev-parse") {
      return root && identifier ? { stdout: `${root}\n${identifier}\n` } : { exitCode: 128 };
    }
    if (args[0] === "remote") {
      return normalizedRemote ? { stdout: `${normalizedRemote}\n` } : { exitCode: 2 };
    }
    // `clerk init` checks for uncommitted changes; the temp dir has none.
    if (args[0] === "status") return { stdout: "" };
    throw failure(`unexpected git command: git ${args.join(" ")}`);
  };

/**
 * The fake platform for one harnessed test, rebuilt for every command run so
 * it sees the environment and mock state the test has set by then.
 */
export function integrationPlatform(
  state: IntegrationPlatformState,
): Layer.Layer<PlatformServices> {
  const fileSystem = fileSystemScopedTo(state.tempDir);

  return Layer.suspend(() => {
    const token = state.storedToken();
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );

    const git = scriptedGit(state);
    let browser: ((command: SpawnedCommand) => ProcessResult) | undefined;
    const platform = fakePlatform({
      // Credentials and config resolve under the temp dir, never the home directory.
      env: { ...env, CLERK_CONFIG_DIR: state.tempDir },
      keychain: token === null ? {} : { [SESSION_KEYCHAIN_KEY]: storedSession(token) },
      fileSystem,
      spawn: (command) =>
        BROWSER_LAUNCHERS.has(command.command) && browser ? browser(command) : git(command),
      confirm: state.confirm,
      select: state.select,
      search: state.search,
      text: state.text,
      password: state.password,
      multiselect: state.multiselect,
      editor: state.editor,
      respond: async (request) => {
        if (state.isRealFetch()) {
          throw failure(`unstubbed request: ${request.method} ${request.url}`);
        }
        return globalThis.fetch(request.url, {
          method: request.method,
          headers: request.headers,
          body: request.body === "" ? undefined : request.body,
          ...(request.redirect ? { redirect: request.redirect } : {}),
        });
      },
    });
    browser = signingInBrowser(platform.deliver);
    return state.advanceClockOnSleep
      ? Layer.provideMerge(advancingClock, platform.layer)
      : platform.layer;
  });
}

/**
 * A platform that fails any command built over it, installed between
 * harnessed tests.
 */
export const unavailablePlatform: Layer.Layer<PlatformServices> = Layer.effectContext(
  Effect.die(failure("an Effect command ran outside setupTest/teardownTest")),
);
