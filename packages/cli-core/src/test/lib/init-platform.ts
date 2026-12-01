/**
 * Runs `clerk init` over the real service graph for its tests, in an
 * in-memory project on the fake platform's FileSystem. Child processes, HTTP,
 * the keyring, and prompts stay fake.
 */

import { dirname, join } from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, FileSystem } from "effect";
import { makeMainLayer } from "../../lib/runtime.ts";
import type { Profile } from "../../startup/config.ts";
import { toFailure } from "../../lib/errors.ts";
import type { Application } from "../../lib/plapi.ts";
import { currentTelemetryStage, startCommandTelemetry } from "../../startup/telemetry.ts";
import { PASTE_REDIRECT_PROMPT } from "../../commands/auth/login.ts";
import { type InitOptions, initProgram } from "../../commands/init/init.ts";
import { captureLog, runCommand } from "./effect.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
  type ProcessResult,
  type RecordedRequest,
  SESSION_KEYCHAIN_KEY,
  type SpawnedCommand,
  storedSession,
} from "./platform.ts";
import { inProject, PROJECT } from "./scaffold-platform.ts";
import { fakeTelemetryCommand } from "./stubs.ts";

export const PLAPI_URL = "https://plapi.clerk.test";
export const BAPI_URL = "https://bapi.clerk.test";

export const APP: Application = {
  application_id: "app_123",
  name: "My App",
  instances: [
    {
      instance_id: "ins_dev",
      environment_type: "development",
      secret_key: "sk_test_linked",
      publishable_key: "pk_test_linked",
    },
  ],
};

export const LINKED_PROFILE: Profile = {
  workspaceId: "",
  appId: APP.application_id,
  appName: APP.name,
  instances: { development: "ins_dev" },
};

export const ACCOUNTLESS_APP = {
  publishable_key: "pk_test_accountless",
  secret_key: "sk_test_accountless",
  claim_url: "/apps/claim?token=claim_tok",
};

/** The real filesystem, for native setup probes that run on the host. */
export const realFileSystem = Effect.runSync(
  Effect.gen(function* () {
    return yield* FileSystem.FileSystem;
  }).pipe(Effect.provide(BunFileSystem.layer)),
);

/**
 * Where the project, the CLI config, and a `bin` on PATH live on the fake
 * platform's in-memory FileSystem.
 */
export interface InitWorld {
  readonly root: string;
  /** The directory `clerk init` runs in. */
  readonly project: string;
  readonly configDir: string;
  readonly bin: string;
  /** Write `files` (relative to the project). */
  write(files: Record<string, string>): void;
  /** A project file's contents, `undefined` when it doesn't exist. */
  read(path: string): string | undefined;
  /** The CLI config's linked profiles. */
  profiles(): Record<string, Profile>;
  /** Put an executable called `name` in `bin`. */
  addExecutable(name: string): void;
  /** Write the CLI config. */
  writeConfig(contents: string): void;
  /** The file system options the run's platform gets. */
  platformFiles(): Pick<FakePlatformOptions, "files" | "fileSystem" | "safeFiles" | "executables">;
  /** Take on the files a run left on its platform. */
  settle(files: Record<string, string>): void;
}

const parseProfiles = (config: string) =>
  (JSON.parse(config) as { profiles?: Record<string, Profile> }).profiles ?? {};

/**
 * A world on the fake platform's in-memory FileSystem, so nothing touches the
 * disk. The project is `PROJECT`, as for scaffolder tests.
 */
export function makeInitWorld(): InitWorld {
  const root = dirname(PROJECT);
  const configDir = join(root, "config");
  const bin = join(root, "bin");
  const configPath = join(configDir, "config.json");
  let files: Record<string, string> = {};
  const executables: string[] = [];

  return {
    root,
    project: PROJECT,
    configDir,
    bin,
    write(written) {
      files = { ...files, ...inProject(written) };
    },
    read(path) {
      return files[join(PROJECT, path)];
    },
    profiles() {
      return parseProfiles(files[configPath] ?? "{}");
    },
    addExecutable(name) {
      files[join(bin, name)] = "#!/bin/sh\n";
      executables.push(join(bin, name));
    },
    writeConfig(contents) {
      files[configPath] = contents;
    },
    platformFiles: () => ({ files, executables }),
    settle(left) {
      files = { ...left };
    },
  };
}

/**
 * The world `clerk init` runs in, beyond the project files.
 */
export interface InitScenario extends Omit<FakePlatformOptions, "spawn" | "respond" | "env"> {
  /**
   * The interaction mode; `"detect"` leaves it unforced, so `startup/mode.ts` decides
   * from `process.env` and the TTY as it does for a real run.
   */
  readonly mode?: "human" | "agent" | "detect";
  /** Where to run; the project directory by default. */
  readonly cwd?: string;
  /**
   * A stored OAuth session: `"valid"` resolves to test@example.com, while
   * `"rejected"` is stored but refused by the userinfo endpoint.
   */
  readonly session?: "valid" | "rejected";
  /** `CLERK_PLATFORM_API_KEY`. */
  readonly apiKey?: string;
  /** Executables to put on PATH. */
  readonly onPath?: ReadonlyArray<string>;
  /** Linked profiles in the CLI config. */
  readonly profiles?: Record<string, Profile>;
  /** Extra environment variables. */
  readonly env?: Record<string, string>;
  /**
   * Scripted processes, consulted before the defaults (no git checkout, a
   * signing-in browser). `files` is the run's in-memory FileSystem, keyed by
   * absolute path, for a process that writes files as a generator does.
   */
  readonly spawn?: (
    command: SpawnedCommand,
    files: Record<string, string>,
  ) => ReturnType<NonNullable<FakePlatformOptions["spawn"]>>;
  /** Canned responses, consulted before the defaults. */
  readonly respond?: FakePlatformOptions["respond"];
}

const BROWSER_LAUNCHERS = new Set(["open", "xdg-open", "wslview", "powershell.exe"]);

/**
 * A scripted answer, or `fallback`'s when there is none. An answer a script
 * decides asynchronously is awaited before falling back; a synchronous one
 * stays synchronous.
 */
function orElse<A>(
  scripted: A | Promise<A | undefined> | undefined,
  fallback: () => A | undefined,
): A | Promise<A | undefined> | undefined {
  if (scripted instanceof Promise) return scripted.then((answer) => answer ?? fallback());
  return scripted ?? fallback();
}

const isPost = (request: RecordedRequest, url: string) =>
  request.method === "POST" && request.url.split("?")[0] === url;

/**
 * Run `clerk init` with `options` in `world`. The telemetry stage it ends on
 * is read from a fresh telemetry context.
 */
export const runInit = Effect.fn("runInit")(function* (
  world: InitWorld,
  options: InitOptions = {},
  scenario: InitScenario = {},
) {
  const { mode = "human", session, apiKey, onPath = [], profiles, cwd, ...rest } = scenario;
  for (const name of onPath) world.addExecutable(name);
  if (profiles) world.writeConfig(JSON.stringify({ profiles }));

  // The OAuth browser hands its code straight back to the callback server.
  let deliver: (request: Request) => Promise<Response> = () => Promise.reject(new Error());
  let files: Record<string, string> = {};
  const signInThroughBrowser = ({ args }: SpawnedCommand): ProcessResult => {
    const authorize = new URL(args.at(-1)!);
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    callback.searchParams.set("code", "code_1");
    callback.searchParams.set("state", authorize.searchParams.get("state")!);
    setTimeout(() => void deliver(new Request(callback.href)).catch(() => {}), 0);
    return {};
  };

  const platform = fakePlatform({
    // A sign-in races login's paste-back prompt against the browser redirect.
    racedTexts: [PASTE_REDIRECT_PROMPT],
    ...rest,
    ...world.platformFiles(),
    env: {
      PATH: world.bin,
      CLERK_CONFIG_DIR: world.configDir,
      CLERK_PLATFORM_API_URL: PLAPI_URL,
      CLERK_BACKEND_API_URL: BAPI_URL,
      ...(apiKey && { CLERK_PLATFORM_API_KEY: apiKey }),
      ...scenario.env,
    },
    keychain: session ? { [SESSION_KEYCHAIN_KEY]: storedSession() } : {},
    spawn: (command) =>
      orElse(scenario.spawn?.(command, files), () => {
        if (command.command === "git") return { exitCode: 128, stderr: "not a git repository" };
        if (BROWSER_LAUNCHERS.has(command.command)) return signInThroughBrowser(command);
        return undefined;
      }),
    respond: (request) =>
      orElse(scenario.respond?.(request), () => {
        const { pathname } = new URL(request.url);
        if (isPost(request, `${BAPI_URL}/v1/accountless_applications`)) {
          return jsonResponse(ACCOUNTLESS_APP);
        }
        if (pathname === "/oauth/userinfo") {
          return session === "rejected"
            ? jsonResponse({ error: "invalid_token" }, 401)
            : jsonResponse({ sub: "user_1", email: "test@example.com" });
        }
        if (pathname === "/oauth/token") {
          return jsonResponse({
            access_token: "oat_new",
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: "ort_new",
          });
        }
        if (pathname === `/v1/platform/applications/${APP.application_id}`) {
          return jsonResponse(APP);
        }
        if (pathname === "/v1/platform/applications") {
          return jsonResponse(request.method === "POST" ? APP : [APP]);
        }
        return undefined;
      }),
  });
  deliver = platform.deliver;
  files = platform.files;

  startCommandTelemetry(fakeTelemetryCommand("init"));
  const program = initProgram(options, cwd ?? world.project);
  // "detect" forces no mode: every forced run puts the mode back when it ends.
  const exit =
    mode === "detect"
      ? yield* Effect.exit(program.pipe(Effect.provide(makeMainLayer(platform.layer))))
      : yield* runCommand(program, platform.layer, mode);
  world.settle(platform.files);
  const failure = failureOf(exit);
  return {
    exit,
    /** The failure as the global handler sees it. */
    error: failure === undefined ? undefined : toFailure(failure),
    stage: currentTelemetryStage(),
    spawned: platform.spawned,
    requests: platform.requests,
    prompted: platform.prompted,
  };
});

/**
 * A fresh in-memory project to run `clerk init` in, with `log.*` output
 * captured. `run` runs in agent mode with `defaults`, which a test's own
 * scenario overrides.
 */
export const initProject = (defaults: InitScenario = {}) =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const world = makeInitWorld();
    return {
      captured,
      world,
      run: (options: InitOptions = {}, scenario: InitScenario = {}) =>
        runInit(world, options, { mode: "agent", ...defaults, ...scenario }),
      err: () => Bun.stripANSI(captured.err),
    };
  });

/**
 * The spawned commands, as command lines.
 */
export const commandLines = (spawned: ReadonlyArray<SpawnedCommand>) =>
  spawned.filter(({ command }) => command !== "git").map((c) => [c.command, ...c.args].join(" "));

/**
 * The requests, as `METHOD path`.
 */
export const requestLines = (requests: ReadonlyArray<RecordedRequest>) =>
  requests.map((r) => `${r.method} ${new URL(r.url).pathname}`);
