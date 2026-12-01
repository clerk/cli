import { describe, expect, it } from "@effect/vitest";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { Effect, Exit, Fiber, type Exit as ExitType } from "effect";
import type { Profile } from "../../startup/config.ts";
import { toFailure } from "../../lib/errors.ts";
import { ERROR_CODE, type ErrorCode } from "../../startup/errors.ts";
import {
  asCliFailure,
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type ProcessResult,
  type RecordedRequest,
  type SpawnedCommand,
} from "../../test/lib/platform.ts";
import { frameClose } from "../../test/lib/stubs.ts";
import { isKnownDashboardPath } from "./dashboard-paths.ts";
import { type OpenOptions, openDashboardProgram } from "./dashboard.ts";

const CONFIG_DIR = "/fake-clerk";
const CWD = "/project";
const DASHBOARD = "https://dashboard.clerk.test";
const BAPI_URL = "https://bapi.clerk.test";
const DEV_URL = `${DASHBOARD}/apps/app_abc123/instances/ins_dev789`;

const PROFILE: Profile = {
  workspaceId: "ws_123",
  appId: "app_abc123",
  appName: "Test App",
  instances: { development: "ins_dev789" },
};

const BREADCRUMB = JSON.stringify({ claimToken: "abc123", createdAt: "2026-10-15T00:00:00.000Z" });
const CLAIM_URL = `${DASHBOARD}/apps/claim?token=abc123`;

interface Scenario {
  readonly profile?: Profile;
  /** Project files keyed by path relative to the project directory. */
  readonly project?: Record<string, string>;
  readonly respond?: (request: RecordedRequest) => Response | undefined;
  /** Whether a browser launcher is installed. */
  readonly browser?: boolean;
  readonly mode?: "human" | "agent";
}

/** BAPI describing the keyless instance. */
const describesInstance = (request: RecordedRequest) =>
  new URL(request.url).pathname === "/v1/instance"
    ? jsonResponse({ id: "ins_keyless123", environment_type: "development" })
    : undefined;

const open = Effect.fn("open")(function* (
  subpath: string | undefined,
  options: OpenOptions = {},
  scenario: Scenario = {},
) {
  const { profile, project = {}, respond = describesInstance, browser = true } = scenario;
  const launcher = ({ command, args }: SpawnedCommand): ProcessResult | undefined => {
    if (command === "git") return notARepo({ command, args });
    return browser ? undefined : { notFound: true };
  };
  const platform = fakePlatform({
    env: {
      CLERK_CONFIG_DIR: CONFIG_DIR,
      CLERK_DASHBOARD_URL: DASHBOARD,
      CLERK_BACKEND_API_URL: BAPI_URL,
    },
    files: {
      ...(profile && {
        [`${CONFIG_DIR}/config.json`]: JSON.stringify({ profiles: { [CWD]: profile } }),
      }),
      ...Object.fromEntries(
        Object.entries(project).map(([path, contents]) => [`${CWD}/${path}`, contents]),
      ),
    },
    respond,
    spawn: launcher,
  });
  const exit = yield* runCommand(
    openDashboardProgram(subpath, { ...options, cwd: CWD }),
    platform.layer,
    scenario.mode ?? "human",
  );
  const opened = platform.spawned
    .filter(({ command }) => command !== "git")
    .map(({ command, args }) => [command, ...args].join(" "));
  return { exit, opened, requests: platform.requests };
});

/** The error the global handler would receive for a failed run. */
const reportedFailureOf = <A, E>(exit: ExitType.Exit<A, E>) => toFailure(failureOf(exit));

const expectCliError = <A, E>(exit: ExitType.Exit<A, E>, code: ErrorCode, message: RegExp) => {
  const error = asCliFailure(reportedFailureOf(exit));
  expect(error.code).toBe(code);
  expect(error.message).toMatch(message);
};

describe("isKnownDashboardPath", () => {
  it.each(["users", "api-keys", "users/user_xxx", "platform/api-keys"])("%s is known", (path) => {
    expect(isKnownDashboardPath(path)).toBe(true);
  });

  it.each(["not-a-real-page", "platform/unknown"])("%s is unknown", (path) => {
    expect(isKnownDashboardPath(path)).toBe(false);
  });
});

describe("open dashboard (Effect)", () => {
  describe("a linked project", () => {
    it.effect("human mode names the app and instance, shows the URL, and opens it", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { exit, opened } = yield* open(undefined, {}, { profile: PROFILE });

        expect(exit).toStrictEqual(Exit.succeed(undefined));
        expect(captured.err).toContain("Opening dashboard");
        expect(captured.err).toContain("Test App");
        expect(captured.err).toContain("(development)");
        expect(captured.err).toContain(DEV_URL);
        expect(opened).toHaveLength(1);
        expect(opened[0]?.endsWith(DEV_URL), opened[0]).toBe(true);
        expect(captured.out).toBe("");
        expect(frameClose(captured.err)).toBe("Done");
      }),
    );

    it.effect("Ctrl-C while the browser launches leaves the frame open, as main did", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const platform = fakePlatform({
          env: { CLERK_CONFIG_DIR: CONFIG_DIR, CLERK_DASHBOARD_URL: DASHBOARD },
          files: {
            [`${CONFIG_DIR}/config.json`]: JSON.stringify({ profiles: { [CWD]: PROFILE } }),
          },
          spawn: (command) => (command.command === "git" ? notARepo(command) : { hang: true }),
        });

        const exit = yield* runCommand(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(openDashboardProgram(undefined, { cwd: CWD }));
            while (platform.spawned.every(({ command }) => command === "git")) {
              yield* Effect.yieldNow;
            }
            yield* Fiber.interrupt(fiber);
          }),
          platform.layer,
          "human",
        );

        expect(exit).toStrictEqual(Exit.void);
        expect(captured.err).toContain("Opening dashboard");
        expect(frameClose(captured.err)).toBeUndefined();
      }),
    );

    it.effect("human mode with a subpath shows it in the header and opens that page", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { opened } = yield* open("users", {}, { profile: PROFILE });

        expect(captured.err).toContain("→");
        expect(captured.err).toContain("users");
        expect(opened[0]?.endsWith(`${DEV_URL}/users`), opened[0]).toBe(true);
      }),
    );

    it.effect("falls back to the app ID when the profile has no name", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* open(undefined, {}, { profile: { ...PROFILE, appName: undefined } });

        expect(captured.err).toContain("app_abc123");
      }),
    );

    it.effect("--print writes only the URL to stdout, without opening a browser", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { opened } = yield* open(undefined, { print: true }, { profile: PROFILE });

        expect(captured.out).toBe(DEV_URL);
        expect(captured.err).not.toContain("Opening dashboard");
        expect(opened).toStrictEqual([]);
      }),
    );

    it.effect.each([
      ["users", `${DEV_URL}/users`],
      ["platform/api-keys", `${DEV_URL}/platform/api-keys`],
    ])("--print links known subpath %p to %s without a warning", ([subpath, expected]) =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* open(subpath, { print: true }, { profile: PROFILE });

        expect(captured.out).toBe(expected);
        expect(captured.err).not.toContain("not a known dashboard path");
      }),
    );

    it.effect("strips a subpath's leading and trailing slashes", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* open("/api-keys/", { print: true }, { profile: PROFILE });

        expect(captured.out).toBe(`${DEV_URL}/api-keys`);
      }),
    );

    it.effect("an unknown subpath warns on stderr but still links to it", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* open("not-a-real-page", { print: true }, { profile: PROFILE });

        expect(captured.err).toContain(
          '"not-a-real-page" is not a known dashboard path. Opening anyway — verify the URL.',
        );
        expect(captured.out).toBe(`${DEV_URL}/not-a-real-page`);
      }),
    );

    it.effect("an unknown subpath warns in human mode too", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { opened } = yield* open("not-a-real-page", {}, { profile: PROFILE });

        expect(captured.err).toContain("not a known dashboard path");
        expect(opened[0]?.endsWith(`${DEV_URL}/not-a-real-page`), opened[0]).toBe(true);
      }),
    );

    it.effect(
      "agent mode emits one JSON line with the full context, without opening a browser",
      () =>
        Effect.gen(function* () {
          const captured = yield* captureLog;
          const { opened } = yield* open("users", {}, { profile: PROFILE, mode: "agent" });

          expect(captured.out).toBe(
            JSON.stringify({
              url: `${DEV_URL}/users`,
              appId: "app_abc123",
              appName: "Test App",
              instanceId: "ins_dev789",
              instanceLabel: "development",
              subpath: "users",
              opened: false,
            }),
          );
          expect(opened).toStrictEqual([]);
        }),
    );

    it.effect("agent mode reports a missing subpath and app name as null", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* open(undefined, {}, { profile: { ...PROFILE, appName: undefined }, mode: "agent" });

        expect(JSON.parse(captured.out)).toMatchObject({ appName: null, subpath: null });
      }),
    );

    it.effect("agent mode warns about an unknown subpath", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* open("not-a-real-page", {}, { profile: PROFILE, mode: "agent" });

        expect(captured.err).toContain("not a known dashboard path");
      }),
    );

    it.effect("shows the URL to open by hand when no browser can be launched", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { exit } = yield* open(undefined, {}, { profile: PROFILE, browser: false });

        expect(exit).toStrictEqual(Exit.succeed(undefined));
        expect(captured.err).toContain(
          "Could not open your browser automatically. Open this URL to continue:",
        );
        expect(captured.err).toContain("(Reason: no-launcher)");
      }),
    );

    it.effect("fails with INSTANCE_NOT_FOUND when the profile has no development instance", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, opened } = yield* open(
          undefined,
          {},
          { profile: { ...PROFILE, instances: {} as Profile["instances"] } },
        );

        expectCliError(exit, ERROR_CODE.INSTANCE_NOT_FOUND, /No development instance configured/);
        expect(opened).toStrictEqual([]);
      }),
    );
  });

  describe("an unclaimed keyless application", () => {
    const KEYLESS = {
      ".clerk/keyless.json": BREADCRUMB,
      ".env.local": "CLERK_SECRET_KEY=sk_test_keyless\n",
    };

    it.effect("human mode opens the claim link rather than a dashboard page", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { exit, opened } = yield* open(undefined, {}, { project: KEYLESS });

        expect(exit).toStrictEqual(Exit.succeed(undefined));
        expect(captured.err).toContain("Opening dashboard");
        expect(captured.err).toContain(
          "This application hasn't been claimed yet — opening its claim link (ins_keyless123)",
        );
        expect(captured.err).toContain(CLAIM_URL);
        expect(opened).toHaveLength(1);
        expect(opened[0]?.endsWith(CLAIM_URL), opened[0]).toBe(true);
      }),
    );

    it.effect("uses the SDK's own claim URL when it wrote one", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const sdkUrl = "https://dashboard.clerk.com/apps/claim?token=sdk";
        yield* open(
          undefined,
          { print: true },
          {
            project: {
              ...KEYLESS,
              ".clerk/.tmp/keyless.json": JSON.stringify({ claimUrl: sdkUrl }),
            },
          },
        );

        expect(captured.out).toBe(sdkUrl);
      }),
    );

    it.effect("--print writes only the claim URL to stdout", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { opened } = yield* open(undefined, { print: true }, { project: KEYLESS });

        expect(captured.out).toBe(CLAIM_URL);
        expect(opened).toStrictEqual([]);
      }),
    );

    it.effect("agent mode emits JSON with accountless and its deprecated keyless alias", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { opened } = yield* open(undefined, {}, { project: KEYLESS, mode: "agent" });

        expect(captured.out).toBe(
          JSON.stringify({
            url: CLAIM_URL,
            accountless: true,
            keyless: true,
            claimSource: ".clerk/keyless.json",
            instanceId: "ins_keyless123",
            environmentType: "development",
            subpath: null,
            opened: false,
          }),
        );
        expect(opened).toStrictEqual([]);
      }),
    );

    it.effect("describes the instance with the local secret key", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { requests } = yield* open(undefined, { print: true }, { project: KEYLESS });

        expect(requests.map((r) => `${r.method} ${r.url}`)).toStrictEqual([
          `GET ${BAPI_URL}/v1/instance`,
        ]);
        expect(requests[0]?.headers.authorization).toBe("Bearer sk_test_keyless");
      }),
    );

    it.effect.each<[string, () => Response]>([
      ["refused", () => jsonResponse({ errors: [] }, 401)],
      [
        "unreachable",
        (): Response => {
          throw new Error("ECONNREFUSED");
        },
      ],
    ])("an instance lookup that is %s doesn't block the claim link", ([, respond]) =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { exit } = yield* open(undefined, {}, { project: KEYLESS, mode: "agent", respond });

        expect(exit).toStrictEqual(Exit.succeed(undefined));
        expect(JSON.parse(captured.out)).toMatchObject({
          url: CLAIM_URL,
          instanceId: null,
          environmentType: null,
        });
      }),
    );

    it.effect.each<[string, () => Response, Record<string, unknown>]>([
      ["null", () => jsonResponse(null), { instanceId: null, environmentType: null }],
      ["not JSON", () => new Response("oops"), { instanceId: null, environmentType: null }],
      [
        "of the wrong types",
        () => jsonResponse({ id: "ins_keyless123", environment_type: 7 }),
        { instanceId: "ins_keyless123", environmentType: 7 },
      ],
    ])("an instance body that is %s is read unchecked", ([, respond, expected]) =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { exit } = yield* open(undefined, {}, { project: KEYLESS, mode: "agent", respond });

        expect(exit).toStrictEqual(Exit.succeed(undefined));
        expect(JSON.parse(captured.out)).toMatchObject({ url: CLAIM_URL, ...expected });
      }),
    );

    it.effect("a malformed secret key on disk doesn't block the claim link", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { exit, requests } = yield* open(
          undefined,
          { print: true },
          { project: { ...KEYLESS, ".env.local": "CLERK_SECRET_KEY=not_a_key\n" } },
        );

        expect(exit).toStrictEqual(Exit.succeed(undefined));
        expect(captured.out).toBe(CLAIM_URL);
        expect(requests).toStrictEqual([]);
      }),
    );

    it.effect("without a secret key the claim link still opens, without instance details", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* open(undefined, {}, { project: { ".clerk/keyless.json": BREADCRUMB } });

        expect(captured.err).toContain("opening its claim link");
        expect(captured.err).not.toContain("(ins_");
      }),
    );

    it.effect("shows the URL to open by hand when no browser can be launched", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* open(undefined, {}, { project: KEYLESS, browser: false });

        expect(captured.err).toContain("Could not open your browser automatically.");
        expect(captured.err).toContain(CLAIM_URL);
      }),
    );

    it.effect("refuses a subpath, without pointing at `clerk link`", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, opened } = yield* open("users", {}, { project: KEYLESS });

        expectCliError(exit, ERROR_CODE.NOT_LINKED, /"users" isn't reachable yet/);
        expect(reportedFailureOf(exit).message).not.toMatch(/clerk link/);
        expect(opened).toStrictEqual([]);
      }),
    );

    it.effect("a secret key without a claim link names both ways forward", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* open(
          undefined,
          {},
          { project: { ".env.local": "CLERK_SECRET_KEY=sk_test_keyless\n" } },
        );

        expectCliError(
          exit,
          ERROR_CODE.NOT_LINKED,
          /Found a secret key \(from \.env\.local\) but no claim link.*clerk init --accountless/s,
        );
      }),
    );

    it.effect("nothing on disk at all falls back to the plain not-linked message", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* open(undefined, {});

        expectCliError(exit, ERROR_CODE.NOT_LINKED, /clerk link.*clerk init/s);
      }),
    );
  });
});
