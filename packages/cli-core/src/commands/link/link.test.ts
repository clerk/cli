import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { CREATE_NEW_APP } from "../../lib/app-picker.ts";
import type { Profile } from "../../startup/config.ts";
import {
  ERROR_CODE,
  EXIT_CODE,
  UserAbortError as StartupUserAbortError,
} from "../../startup/errors.ts";
import {
  InstanceNotFoundError,
  KeyPairMismatchError,
  PlapiRequestError,
  toFailure,
  UsageError,
  UserAbortError,
} from "../../lib/errors.ts";
import { PASTE_REDIRECT_PROMPT } from "../auth/login.ts";
import { NEXT_STEPS } from "../../lib/next-steps.ts";
import { Output } from "../../lib/ui.ts";
import type { Application } from "../../lib/plapi.ts";
import type { SelectChoice, TerminalSearchOptions } from "../../lib/prompts.ts";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  isClaim,
  jsonResponse,
  notARepo,
  type ProcessResult,
  type RecordedRequest,
  SESSION_KEYCHAIN_KEY,
  type SpawnedCommand,
  storedSession,
} from "../../test/lib/platform.ts";
import { frameClose } from "../../test/lib/stubs.ts";
import { type LinkOptions, linkProgram, replacedLink } from "./link.ts";

const CWD = "/work/project";
const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const PLAPI = "https://api.clerk.com/v1/platform/applications";
const REMOTE = "github.com/acme/web";
const REPO_ID = `${CWD}/.git`;

const APP: Application = {
  application_id: "app_123",
  name: "My App",
  instances: [
    {
      instance_id: "ins_dev",
      environment_type: "development",
      secret_key: "sk_test",
      publishable_key: "pk_test_123",
    },
    {
      instance_id: "ins_prod",
      environment_type: "production",
      secret_key: "sk_live",
      publishable_key: "pk_live_123",
    },
  ],
};

const OTHER_APP: Application = {
  application_id: "app_456",
  name: "Other App",
  instances: [
    {
      instance_id: "ins_dev_456",
      environment_type: "development",
      secret_key: "sk_test_456",
      publishable_key: "pk_test_456",
    },
  ],
};

const LINKED_PROFILE: Profile = {
  workspaceId: "",
  appId: "app_123",
  appName: "My App",
  instances: { development: "ins_dev", production: "ins_prod" },
};

const EXISTING_PROFILE: Profile = {
  workspaceId: "",
  appId: "app_existing",
  instances: { development: "ins_1" },
};

/**
 * `git` for a checkout at `CWD`, with `remote` as its origin.
 */
const inRepo =
  (remote: string | undefined = `git@${REMOTE.replace("/", ":")}.git`) =>
  ({ command, args }: SpawnedCommand): ProcessResult | undefined => {
    if (command !== "git") return undefined;
    if (args[0] === "rev-parse") return { stdout: `${CWD}\n${REPO_ID}\n` };
    return remote ? { stdout: `${remote}\n` } : { exitCode: 2 };
  };

/**
 * The Platform API: lists `apps`, fetches any of them, and creates
 * `created`. Anything else is a 404.
 */
const plapi =
  (apps: ReadonlyArray<Application> = [APP, OTHER_APP], created: Application = APP) =>
  (request: RecordedRequest): Response | undefined => {
    const { method, url } = request;
    const path = new URL(url).origin + new URL(url).pathname;
    if (path === PLAPI) return method === "POST" ? jsonResponse(created) : jsonResponse(apps);
    const fetched = apps.find((app) => path === `${PLAPI}/${app.application_id}`);
    return fetched ? jsonResponse(fetched) : undefined;
  };

interface Setup extends FakePlatformOptions {
  readonly profiles?: Record<string, Profile>;
}

function setup({ profiles = {}, ...options }: Setup = {}) {
  return fakePlatform({
    spawn: inRepo(),
    respond: plapi(),
    ...options,
    env: { CLERK_CONFIG_DIR: CONFIG_DIR, CLERK_PLATFORM_API_KEY: "ak_test", ...options.env },
    files: { [CONFIG_PATH]: JSON.stringify({ profiles }), ...options.files },
  });
}

const runLink = (
  platform: ReturnType<typeof fakePlatform>,
  options: LinkOptions = {},
  mode: "human" | "agent" = "human",
) => runCommand(linkProgram({ cwd: CWD, ...options }), platform.layer, mode);

const savedProfiles = (platform: ReturnType<typeof fakePlatform>) =>
  (JSON.parse(platform.files[CONFIG_PATH]!) as { profiles: Record<string, Profile> }).profiles;

const requested = (platform: ReturnType<typeof fakePlatform>) =>
  platform.requests.map(({ method, url }) => `${method} ${url}`);

const LIST = `GET ${PLAPI}`;
const FETCH = `GET ${PLAPI}/app_123?include_secret_keys=true`;

/**
 * The picker's choices before any typing. Its source is synchronous, so the
 * terminal gets the list as is.
 */
/** The `log.*` and `ui.*` output of a test, kept off the terminal. */
const output = Effect.gen(function* () {
  const ui = yield* captureUi;
  const log = yield* captureLog;
  return { log, ui, stderr: () => Bun.stripANSI(ui.out + log.err) };
});

const choicesOf = (options: TerminalSearchOptions<unknown>) =>
  options.source(undefined) as ReadonlyArray<SelectChoice<unknown>>;

describe("link", () => {
  describe("agent mode", () => {
    it.effect("links directly with --app", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = setup();

        expect(yield* runLink(platform, { app: "app_123" }, "agent")).toStrictEqual(
          Exit.succeed(undefined),
        );

        expect(requested(platform)).toStrictEqual([FETCH]);
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: LINKED_PROFILE });
        expect(platform.prompted).toStrictEqual([]);
        expect(stderr()).toContain(`Linked to My App in ${CWD}`);
      }),
    );

    it.effect("auto-links without prompts when a key match is available", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = setup({ env: { CLERK_PUBLISHABLE_KEY: "pk_test_123" } });

        yield* runLink(platform, {}, "agent");

        expect(requested(platform)).toStrictEqual([LIST]);
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: LINKED_PROFILE });
        expect(platform.prompted).toStrictEqual([]);
        expect(stderr()).toContain("Auto-linked to My App");
      }),
    );

    it.effect("reports the current link when already linked and no app is given", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = setup({ profiles: { [REPO_ID]: EXISTING_PROFILE } });

        expect(yield* runLink(platform, {}, "agent")).toStrictEqual(Exit.succeed(undefined));

        expect(stderr()).toContain(`Already linked to app_existing in ${REPO_ID}`);
        expect(platform.prompted).toStrictEqual([]);
        expect(platform.requests).toStrictEqual([]);
        expect(savedProfiles(platform)).toStrictEqual({ [REPO_ID]: EXISTING_PROFILE });
      }),
    );

    it.effect("re-links without asking when already linked and --app differs", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = setup({ profiles: { [REMOTE]: EXISTING_PROFILE } });

        yield* runLink(platform, { app: "app_123" }, "agent");

        expect(platform.prompted).toStrictEqual([]);
        expect(requested(platform)).toStrictEqual([FETCH]);
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: LINKED_PROFILE });
      }),
    );

    it.effect("fails with a usage error when no app can be chosen without a prompt", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = setup();

        const error = failureOf(yield* runLink(platform, {}, "agent"));

        expect(error).toStrictEqual(
          new UsageError({
            message:
              "Cannot select an application in agent mode. Pass --app <id>, or run `clerk apps list --json` and retry.",
          }),
        );
        expect(toFailure(error)).toMatchObject({ exitCode: EXIT_CODE.USAGE });
        expect(platform.prompted).toStrictEqual([]);
        expect(platform.requests).toStrictEqual([]);
      }),
    );

    it.effect("creates and links a new app with createIfMissing", () =>
      Effect.gen(function* () {
        yield* output;
        const created = { ...OTHER_APP, application_id: "app_new", name: "my-project" };
        const platform = setup({ respond: plapi([], created) });

        yield* runLink(platform, { createIfMissing: "my-project" }, "agent");

        expect(platform.requests.map(({ method, url, body }) => [method, url, body])).toStrictEqual(
          [["POST", PLAPI, '{"name":"my-project","from_source":"cli"}']],
        );
        expect(savedProfiles(platform)).toStrictEqual({
          [REMOTE]: {
            workspaceId: "",
            appId: "app_new",
            appName: "my-project",
            instances: { development: "ins_dev_456" },
          },
        });
      }),
    );

    it.effect("autolink takes precedence over createIfMissing when a key matches", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = setup({ env: { CLERK_PUBLISHABLE_KEY: "pk_test_123" } });

        yield* runLink(platform, { createIfMissing: "my-project" }, "agent");

        expect(requested(platform)).toStrictEqual([LIST]);
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: LINKED_PROFILE });
      }),
    );
  });

  describe("already linked", () => {
    it.effect("keeps the link when the user declines to re-link", () =>
      Effect.gen(function* () {
        const { ui: uiCapture, stderr } = yield* output;
        const platform = setup({
          profiles: { [REPO_ID]: EXISTING_PROFILE },
          spawn: inRepo(""),
          confirms: [false],
        });

        expect(yield* runLink(platform)).toStrictEqual(Exit.succeed(undefined));

        expect(stderr()).toContain(`Already linked to app_existing in ${REPO_ID}`);
        // Found through the repository's common Git directory, not the remote.
        expect(stderr()).not.toContain("Auto-linked via git remote");
        expect(platform.prompted).toStrictEqual(["Re-link to a different application?"]);
        expect(platform.requests).toStrictEqual([]);
        expect(savedProfiles(platform)).toStrictEqual({ [REPO_ID]: EXISTING_PROFILE });
        expect(frameClose(uiCapture.out)).toBe("Done");
      }),
    );

    it.effect(
      "names the target app in the re-link prompt with --app, and skips key detection",
      () =>
        Effect.gen(function* () {
          yield* output;
          const platform = setup({
            profiles: { [REMOTE]: EXISTING_PROFILE },
            // A key for another app: with --app, re-linking must not suggest it.
            env: { CLERK_PUBLISHABLE_KEY: "pk_test_456" },
            confirms: [true],
          });

          yield* runLink(platform, { app: "app_123" });

          expect(platform.prompted.map((message) => Bun.stripANSI(message))).toStrictEqual([
            "Re-link to My App (app_123)?",
          ]);
          expect(requested(platform)).toStrictEqual([FETCH, FETCH]);
          expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: LINKED_PROFILE });
        }),
    );

    it.effect("re-linking skips key detection and goes to the picker", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = setup({
          profiles: { [REMOTE]: EXISTING_PROFILE },
          env: { CLERK_PUBLISHABLE_KEY: "pk_test_123" },
          confirms: [true],
          selects: ["app_456"],
        });

        yield* runLink(platform);

        expect(platform.prompted).toStrictEqual([
          "Re-link to a different application?",
          expect.stringContaining("Select a Clerk application to link"),
        ]);
        expect(savedProfiles(platform)[REMOTE]?.appId).toBe("app_456");
      }),
    );

    it.effect("cancelling the re-link prompt leaves the frame open without changing the link", () =>
      Effect.gen(function* () {
        const { ui: uiCapture, stderr } = yield* output;
        const platform = setup({
          profiles: { [REMOTE]: EXISTING_PROFILE },
          confirm: () => Promise.reject(new StartupUserAbortError()),
        });

        expect(failureOf(yield* runLink(platform))).toStrictEqual(new UserAbortError());
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: EXISTING_PROFILE });
        expect(stderr()).toContain("Linking project");
        expect(frameClose(uiCapture.out)).toBeUndefined();
      }),
    );
  });

  describe("skipIfLinked", () => {
    it.effect.each([
      ["no --app is given", undefined],
      ["--app names the linked app", "app_existing"],
    ] as const)("returns early when %s", ([, app]) =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = setup({ profiles: { [REPO_ID]: EXISTING_PROFILE }, spawn: inRepo("") });

        expect(yield* runLink(platform, { skipIfLinked: true, app })).toStrictEqual(
          Exit.succeed(undefined),
        );

        expect(stderr()).toContain("Already linked");
        expect(stderr()).not.toContain("Linking project");
        expect(platform.prompted).toStrictEqual([]);
        expect(platform.requests).toStrictEqual([]);
      }),
    );

    it.effect("asks to re-link when --app differs from the existing link", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = setup({ profiles: { [REMOTE]: EXISTING_PROFILE }, confirms: [true] });

        yield* runLink(platform, { skipIfLinked: true, app: "app_123" });

        expect(platform.prompted.map((message) => Bun.stripANSI(message))).toStrictEqual([
          "Re-link to My App (app_123)?",
        ]);
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: LINKED_PROFILE });
      }),
    );

    it.effect("returns quietly when autolink succeeds", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = setup({ env: { CLERK_PUBLISHABLE_KEY: "pk_test_123" } });

        yield* runLink(platform, { skipIfLinked: true });

        expect(platform.prompted).toStrictEqual([]);
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: LINKED_PROFILE });
        expect(stderr()).not.toContain("Linking project");
      }),
    );
  });

  describe("authentication", () => {
    it.effect("skips login with a stored session", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = setup({
          env: { CLERK_PLATFORM_API_KEY: "" },
          keychain: { [SESSION_KEYCHAIN_KEY]: storedSession() },
        });

        yield* runLink(platform, { app: "app_123" });

        expect(stderr()).not.toContain("Not logged in");
        expect(requested(platform)).toStrictEqual([FETCH]);
        expect(platform.requests[0]!.headers.authorization).toBe("Bearer oat_test");
      }),
    );

    it.effect("signs in first, without login's next steps, when there is no account", () =>
      Effect.gen(function* () {
        const { ui: uiCapture, stderr } = yield* output;
        // A browser that signs straight in, delivering the code to the callback.
        let deliver: (request: Request) => Promise<Response> = () => Promise.reject(new Error());
        const platform = setup({
          env: { CLERK_PLATFORM_API_KEY: "" },
          racedTexts: [PASTE_REDIRECT_PROMPT],
          spawn: (command) => {
            if (command.command === "git") return inRepo()(command);
            const authorize = new URL(command.args.at(-1)!);
            const callback = new URL(authorize.searchParams.get("redirect_uri")!);
            callback.searchParams.set("code", "code_1");
            callback.searchParams.set("state", authorize.searchParams.get("state")!);
            setTimeout(() => void deliver(new Request(callback.href)).catch(() => {}), 0);
            return {};
          },
          respond: (request) => {
            const { pathname } = new URL(request.url);
            if (pathname === "/oauth/token") {
              return jsonResponse({
                access_token: "oat_new",
                token_type: "Bearer",
                expires_in: 3600,
                refresh_token: "ort_new",
              });
            }
            if (pathname === "/oauth/userinfo") {
              return jsonResponse({ sub: "user_1", email: "test@example.com" });
            }
            return plapi()(request);
          },
        });
        deliver = platform.deliver;

        expect(yield* runLink(platform, { app: "app_123" })).toStrictEqual(Exit.succeed(undefined));

        expect(stderr()).toContain("Not logged in. Authenticating first...");
        expect(stderr()).toContain("Logged in as test@example.com");
        expect(stderr()).not.toContain("clerk auth login");
        expect(platform.requests.at(-1)?.headers.authorization).toBe("Bearer oat_new");
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: LINKED_PROFILE });
        // Sign-in draws its own frame nested in link's, as main did.
        const out = Bun.stripANSI(uiCapture.out);
        expect(out.match(/^┌ {2}.*$/gm)).toStrictEqual(["┌  Linking project", "┌  Signing in"]);
        expect(out.match(/^└ {2}.*$/gm)).toStrictEqual(["└  Done", "└  Next steps"]);
      }),
    );
  });

  describe("app selection", () => {
    it.effect("links the app picked from the picker, labelled with the repository", () =>
      Effect.gen(function* () {
        yield* output;
        let asked: TerminalSearchOptions<unknown> | undefined;
        const platform = setup({
          search: async (options) => {
            asked = options;
            return "app_123";
          },
        });

        yield* runLink(platform);

        expect(Bun.stripANSI(asked!.message)).toBe(
          "Select a Clerk application to link (repo: project)",
        );
        expect(choicesOf(asked!).map(({ value }) => value)).toStrictEqual([
          CREATE_NEW_APP,
          "app_123",
          "app_456",
        ]);
        expect(requested(platform)).toStrictEqual([LIST]);
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: LINKED_PROFILE });
      }),
    );

    it.effect("offers only the create option when listing is degraded (5xx)", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        let values: unknown[] = [];
        const created = { ...APP, application_id: "app_new", name: "New" };
        const platform = setup({
          respond: (request) =>
            request.method === "GET" && request.url === PLAPI
              ? jsonResponse({ errors: [] }, 502)
              : plapi([created], created)(request),
          search: async (options) => {
            values = choicesOf(options).map(({ value }) => value);
            return CREATE_NEW_APP;
          },
          texts: ["New"],
        });

        yield* runLink(platform);

        expect(values).toStrictEqual([CREATE_NEW_APP]);
        expect(stderr()).toContain(
          "Could not fetch your applications, you can still create a new one",
        );
        expect(savedProfiles(platform)[REMOTE]?.appId).toBe("app_new");
      }),
    );

    it.effect("other listing failures fail the link", () =>
      Effect.gen(function* () {
        const { ui: uiCapture, stderr } = yield* output;
        const platform = setup({
          respond: () => new Response('{"errors":[{"message":"Unauthorized"}]}', { status: 401 }),
        });

        const error = failureOf(yield* runLink(platform));

        expect(error).toBeInstanceOf(PlapiRequestError);
        expect(error).toMatchObject({ status: 401, context: "Failed to fetch applications" });
        expect(savedProfiles(platform)).toStrictEqual({});
        // The frame is left open for the error that follows.
        expect(stderr()).toContain("Linking project");
        expect(frameClose(uiCapture.out)).toBeUndefined();
      }),
    );

    it.effect("cancelling the picker leaves the frame open without linking", () =>
      Effect.gen(function* () {
        const { ui: uiCapture } = yield* output;
        const platform = setup({ search: () => Promise.reject(new StartupUserAbortError()) });

        expect(failureOf(yield* runLink(platform))).toStrictEqual(new UserAbortError());
        expect(savedProfiles(platform)).toStrictEqual({});
        expect(frameClose(uiCapture.out)).toBeUndefined();
      }),
    );
  });

  describe("profile storage", () => {
    it.effect.each([
      ["the normalized remote", inRepo(), REMOTE],
      ["the repository identifier without a remote", inRepo(""), REPO_ID],
      ["the directory outside a repository", notARepo, CWD],
    ] as const)("stores the profile under %s", ([, spawn, key]) =>
      Effect.gen(function* () {
        yield* output;
        const platform = setup({ spawn });

        yield* runLink(platform, { app: "app_123" });

        expect(savedProfiles(platform)).toStrictEqual({ [key]: LINKED_PROFILE });
      }),
    );

    it.effect("omits production when the app has none", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = setup({ selects: ["app_456"] });

        yield* runLink(platform);

        expect(savedProfiles(platform)).toStrictEqual({
          [REMOTE]: {
            workspaceId: "",
            appId: "app_456",
            appName: "Other App",
            instances: { development: "ins_dev_456" },
          },
        });
      }),
    );

    it.effect("fails when the app has no development instance", () =>
      Effect.gen(function* () {
        yield* output;
        const productionOnly = { ...APP, instances: [APP.instances[1]!] };
        const platform = setup({ respond: plapi([productionOnly]) });

        const error = failureOf(yield* runLink(platform, { app: "app_123" }));

        expect(error).toStrictEqual(
          new InstanceNotFoundError({ message: "Application has no development instance" }),
        );
        expect(toFailure(error)).toMatchObject({ code: ERROR_CODE.INSTANCE_NOT_FOUND });
        expect(savedProfiles(platform)).toStrictEqual({});
      }),
    );

    it.effect("inside an open frame, draws its own nested frame, whose close ends both", () =>
      Effect.gen(function* () {
        const { ui: uiCapture } = yield* output;
        const platform = setup();

        yield* runCommand(
          Effect.gen(function* () {
            const output = yield* Output;
            yield* output.withGutter(
              "Setting up Clerk",
              linkProgram({ cwd: CWD, app: "app_123", showNextSteps: false }),
            );
          }),
          platform.layer,
          "human",
        );

        const out = Bun.stripANSI(uiCapture.out);
        expect(out.match(/^┌ {2}.*$/gm)).toStrictEqual([
          "┌  Setting up Clerk",
          "┌  Linking project",
        ]);
        expect(out.match(/^└ {2}.*$/gm)).toStrictEqual(["└  Done"]);
        expect(savedProfiles(platform)[REMOTE]?.appId).toBe("app_123");
      }),
    );

    it.effect("closes with link's next steps", () =>
      Effect.gen(function* () {
        const { ui: uiCapture, stderr } = yield* output;
        const platform = setup();

        yield* runLink(platform, { app: "app_123" });

        expect(stderr()).toContain("Linking project");
        expect(stderr()).toContain(`Linked to My App in ${CWD}`);
        expect(stderr()).toContain(NEXT_STEPS.LINK[0]!);
        expect(frameClose(uiCapture.out)).toBe("Next steps");
      }),
    );

    it.effect("skips its next steps when the caller continues setup (native init)", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = setup();

        yield* runLink(platform, { app: "app_123", showNextSteps: false });

        expect(stderr()).toContain(`Linked to My App in ${CWD}`);
        expect(stderr()).not.toContain("clerk env pull");
        expect(stderr()).toContain("Done");
      }),
    );
  });

  describe("auto-link via remote", () => {
    it.effect("says the link was found by git remote", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = setup({ profiles: { [REMOTE]: EXISTING_PROFILE }, confirms: [false] });

        yield* runLink(platform);

        expect(stderr()).toContain(`Auto-linked via git remote (${REMOTE})`);
        expect(stderr()).not.toContain("Already linked");
      }),
    );

    it.effect("with skipIfLinked, returns after the notice", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = setup({ profiles: { [REMOTE]: EXISTING_PROFILE } });

        yield* runLink(platform, { skipIfLinked: true });

        expect(stderr()).toContain("Auto-linked via git remote");
        expect(platform.prompted).toStrictEqual([]);
      }),
    );
  });

  describe("profile upgrade to remote", () => {
    it.effect.each([
      ["a directory", CWD],
      ["the repository identifier", REPO_ID],
    ] as const)("moves a profile keyed by %s onto the remote when accepted", ([, key]) =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = setup({ profiles: { [key]: EXISTING_PROFILE }, confirms: [true] });

        expect(yield* runLink(platform)).toStrictEqual(Exit.succeed(undefined));

        expect(stderr()).toContain(
          `We detected this is now a git repository with remote ${REMOTE}.`,
        );
        expect(platform.prompted).toStrictEqual([
          "Update the link to use the git remote? This shares it across clones and worktrees.",
        ]);
        expect(stderr()).toContain(`Link updated to use git remote (${REMOTE})`);
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: EXISTING_PROFILE });
      }),
    );

    it.effect("falls through to the re-link prompt when declined", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = setup({ profiles: { [CWD]: EXISTING_PROFILE }, confirms: [false, false] });

        yield* runLink(platform);

        expect(platform.prompted).toStrictEqual([
          "Update the link to use the git remote? This shares it across clones and worktrees.",
          "Re-link to a different application?",
        ]);
        expect(savedProfiles(platform)).toStrictEqual({ [CWD]: EXISTING_PROFILE });
      }),
    );

    it.effect("skips key suggestion after declining the upgrade and accepting the re-link", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = setup({
          profiles: { [REPO_ID]: EXISTING_PROFILE },
          env: { CLERK_PUBLISHABLE_KEY: "pk_test_123" },
          confirms: [false, true],
          selects: ["app_456"],
        });

        yield* runLink(platform);

        expect(platform.prompted).toStrictEqual([
          "Update the link to use the git remote? This shares it across clones and worktrees.",
          "Re-link to a different application?",
          expect.stringContaining("Select a Clerk application to link"),
        ]);
        expect(savedProfiles(platform)[REMOTE]?.appId).toBe("app_456");
      }),
    );

    it.effect("isn't offered with skipIfLinked", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = setup({ profiles: { [CWD]: EXISTING_PROFILE } });

        yield* runLink(platform, { skipIfLinked: true });

        expect(platform.prompted).toStrictEqual([]);
      }),
    );
  });

  describe("detected keys", () => {
    it.effect("suggests the app a detected key belongs to and links it when accepted", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = setup({
          files: { [`${CWD}/.env.local`]: "CLERK_PUBLISHABLE_KEY=pk_test_456\n" },
          confirms: [true],
        });

        yield* runLink(platform);

        expect(stderr()).toContain("We found Other App (app_456) from .env.local.");
        expect(platform.prompted).toStrictEqual(["Link to this application?"]);
        expect(savedProfiles(platform)[REMOTE]?.appId).toBe("app_456");
      }),
    );

    it.effect("shows the picker when the suggestion is declined", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = setup({
          env: { CLERK_PUBLISHABLE_KEY: "pk_test_456" },
          confirms: [false],
          selects: ["app_123"],
        });

        yield* runLink(platform);

        expect(platform.prompted).toStrictEqual([
          "Link to this application?",
          expect.stringContaining("Select a Clerk application to link"),
        ]);
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: LINKED_PROFILE });
      }),
    );

    it.effect.each([
      ["no key is found", {}],
      ["no app matches the key", { CLERK_PUBLISHABLE_KEY: "pk_unknown" }],
    ] as const)("goes straight to the picker when %s", ([, env]) =>
      Effect.gen(function* () {
        yield* output;
        const platform = setup({ env, selects: ["app_123"] });

        yield* runLink(platform);

        expect(platform.prompted).toStrictEqual([
          expect.stringContaining("Select a Clerk application to link"),
        ]);
      }),
    );

    it.effect("--app skips key detection", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = setup({ env: { CLERK_PUBLISHABLE_KEY: "pk_test_456" } });

        yield* runLink(platform, { app: "app_123" });

        expect(platform.prompted).toStrictEqual([]);
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: LINKED_PROFILE });
      }),
    );
  });

  describe("claiming the app a signed-out clerk init created", () => {
    const BREADCRUMB_PATH = `${CWD}/.clerk/keyless.json`;
    const TOKEN_FILE = JSON.stringify({
      claimToken: "tok_init",
      createdAt: "2026-11-02T00:00:00.000Z",
    });
    const ENV_PATH = `${CWD}/.env.local`;
    const CLAIMED: Application = {
      application_id: "app_claimed",
      name: "My Init App",
      instances: [
        {
          instance_id: "ins_dev_init",
          environment_type: "development",
          publishable_key: "pk_test_init",
          secret_key: "sk_test_init",
        },
      ],
    };
    const CLAIMED_PROFILE: Profile = {
      workspaceId: "",
      appId: "app_claimed",
      appName: "My Init App",
      instances: { development: "ins_dev_init" },
    };
    const CLAIM = "POST https://api.clerk.com/v1/platform/accountless_applications/claim";
    const TEMPORARY =
      "Couldn't claim the application `clerk init` created because of a temporary error. " +
      "Rerun `clerk link` to retry, or run `clerk link --app <app_id>` to link a different application";

    interface ClaimSetup extends Setup {
      /** The claim's response; the claimed app by default. */
      readonly claim?: () => Response;
      /** Answers anything the claim and the claimed app's key fetch don't. */
      readonly others?: (request: RecordedRequest) => Response | undefined;
    }

    /**
     * A folder holding a signed-out `clerk init`'s claim token, with PLAPI
     * answering the claim and serving the claimed app's keys to the env pull.
     */
    const claimSetup = ({
      claim = () => jsonResponse(CLAIMED),
      others = plapi(),
      ...options
    }: ClaimSetup = {}) =>
      setup({
        ...options,
        files: { [BREADCRUMB_PATH]: TOKEN_FILE, ...options.files },
        respond: (request) => {
          if (isClaim(request)) return claim();
          if (new URL(request.url).pathname === "/v1/platform/applications/app_claimed") {
            return jsonResponse(CLAIMED);
          }
          return others(request);
        },
      });

    const claimLink = (
      platform: ReturnType<typeof fakePlatform>,
      options: LinkOptions = {},
      mode: "human" | "agent" = "human",
    ) => runLink(platform, { claimKeylessApp: true, ...options }, mode);

    const claims = (platform: ReturnType<typeof fakePlatform>) =>
      requested(platform).filter((line) => line === CLAIM);

    /**
     * A browser that signs straight in, and the OAuth endpoints that complete it.
     * Pass the result's `options` to {@link claimSetup}, then `connect` the platform.
     */
    const signingIn = (others: (request: RecordedRequest) => Response | undefined = plapi()) => {
      let deliver: (request: Request) => Promise<Response> = () => Promise.reject(new Error());
      return {
        connect: (platform: ReturnType<typeof fakePlatform>) => {
          deliver = platform.deliver;
        },
        env: { CLERK_PLATFORM_API_KEY: "" },
        racedTexts: [PASTE_REDIRECT_PROMPT],
        spawn: (command: SpawnedCommand) => {
          if (command.command === "git") return inRepo()(command);
          const authorize = new URL(command.args.at(-1)!);
          const callback = new URL(authorize.searchParams.get("redirect_uri")!);
          callback.searchParams.set("code", "code_1");
          callback.searchParams.set("state", authorize.searchParams.get("state")!);
          setTimeout(() => void deliver(new Request(callback.href)).catch(() => {}), 0);
          return {};
        },
        others: (request: RecordedRequest) => {
          const { pathname } = new URL(request.url);
          if (pathname === "/oauth/token") {
            return jsonResponse({
              access_token: "oat_new",
              token_type: "Bearer",
              expires_in: 3600,
              refresh_token: "ort_new",
            });
          }
          if (pathname === "/oauth/userinfo") {
            return jsonResponse({ sub: "user_1", email: "test@example.com" });
          }
          return others(request);
        },
      };
    };

    it.effect("signed out: signs in without letting login claim, then claims and links once", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const { connect, ...signIn } = signingIn();
        const platform = claimSetup(signIn);
        connect(platform);

        expect(yield* claimLink(platform)).toStrictEqual(Exit.succeed(undefined));

        expect(stderr()).toContain("Not logged in. Authenticating first...");
        expect(claims(platform)).toHaveLength(1);
        expect(JSON.parse(platform.requests.find(isClaim)!.body)).toMatchObject({
          token: "tok_init",
        });
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: CLAIMED_PROFILE });
        expect(platform.files[ENV_PATH]).toContain("CLERK_SECRET_KEY=sk_test_init");
        expect(stderr()).toContain("Claimed and linked application: `My Init App`");
        expect(stderr()).toContain("Your app now lives in your Clerk account:");
        expect(stderr()).toContain(NEXT_STEPS.AUTOCLAIMED[0]!);
        // The one listing is sign-in's first-application check; no picker lists apps.
        expect(requested(platform).filter((line) => line === LIST)).toHaveLength(1);
        // Only sign-in's paste-back prompt, which the browser redirect wins.
        expect(platform.prompted).toStrictEqual([PASTE_REDIRECT_PROMPT]);
        expect(platform.files[BREADCRUMB_PATH]).toBeUndefined();
      }),
    );

    it.effect("agent mode, signed in: claims and links without prompts", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = claimSetup();

        expect(yield* claimLink(platform, {}, "agent")).toStrictEqual(Exit.succeed(undefined));

        expect(stderr()).not.toContain("Not logged in");
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: CLAIMED_PROFILE });
        expect(stderr()).toContain("Claimed and linked application: `My Init App`");
        expect(platform.prompted).toStrictEqual([]);
        // No autolink: it would list the account's applications.
        expect(requested(platform)).not.toContain(LIST);
      }),
    );

    it.effect.each([
      ["agent", 500],
      ["human", 500],
      ["agent", 429],
    ] as const)(
      "%s mode: a %d claim response stops with the API error, worded as temporary, and keeps the token",
      ([mode, status]) =>
        Effect.gen(function* () {
          const { stderr } = yield* output;
          const platform = claimSetup({ claim: () => new Response("Server Error", { status }) });

          const error = failureOf(yield* claimLink(platform, {}, mode));

          // The global handler prints "<context> (<status>): <reason>" and the API's code as JSON.
          expect(error).toMatchObject({ _tag: "PlapiRequestError", status, context: TEMPORARY });
          // The advice lives in the error only, so it prints once.
          expect(stderr()).not.toContain("temporary error");
          expect(requested(platform)).not.toContain(LIST);
          expect(platform.prompted).toStrictEqual([]);
          expect(savedProfiles(platform)).toStrictEqual({});
          expect(platform.files[BREADCRUMB_PATH]).toBe(TOKEN_FILE);
        }),
    );

    // Main reported a refused refresh as an API error, which link's advice
    // went into the same way.
    it.effect.each([503, 429])(
      "a token refresh refused with %d during the claim stops with the API error, worded as temporary",
      (status) =>
        Effect.gen(function* () {
          const { stderr } = yield* output;
          const platform = claimSetup({
            env: { CLERK_PLATFORM_API_KEY: "" },
            keychain: {
              [SESSION_KEYCHAIN_KEY]: JSON.stringify({
                ...JSON.parse(storedSession()),
                expiresAt: -1,
              }),
            },
            others: (request) =>
              new URL(request.url).pathname === "/oauth/token"
                ? new Response("Service Unavailable", { status })
                : plapi()(request),
          });

          const error = failureOf(yield* claimLink(platform, {}, "agent"));

          expect(toFailure(error)).toMatchObject({
            kind: "api",
            status,
            message: "Service Unavailable",
            context: TEMPORARY,
          });
          // The advice lives in the error only, so it prints once.
          expect(stderr()).not.toContain("temporary error");
          expect(claims(platform)).toStrictEqual([]);
          expect(platform.files[BREADCRUMB_PATH]).toBe(TOKEN_FILE);
        }),
    );

    it.effect(
      "agent mode: a 400 says Clerk rejected the claim and points at --app, not a retry",
      () =>
        Effect.gen(function* () {
          const { stderr } = yield* output;
          const body = JSON.stringify({
            errors: [{ code: "form_param_invalid", message: "Invalid claim token" }],
          });
          const platform = claimSetup({ claim: () => new Response(body, { status: 400 }) });

          const error = failureOf(yield* claimLink(platform, {}, "agent"));

          expect(error).toBeInstanceOf(PlapiRequestError);
          expect(toFailure(error)).toMatchObject({
            kind: "api",
            status: 400,
            code: "form_param_invalid",
            message: "Invalid claim token",
            context:
              "Clerk rejected the claim of the application `clerk init` created. " +
              "Run `clerk link --app <app_id>` with the application this folder should use",
          });
          expect(stderr()).not.toContain("Rerun `clerk link` to retry");
          expect(requested(platform)).not.toContain(LIST);
          expect(platform.files[BREADCRUMB_PATH]).toBe(TOKEN_FILE);
        }),
    );

    it.effect(
      "a network failure during the claim stops with that error as it is, after a warning",
      () =>
        Effect.gen(function* () {
          const { stderr } = yield* output;
          const platform = claimSetup({
            claim: () => {
              throw new TypeError("fetch failed");
            },
          });

          const error = failureOf(yield* claimLink(platform));

          expect(error).not.toBeInstanceOf(PlapiRequestError);
          expect(toFailure(error)).toMatchObject({ kind: "unexpected" });
          expect(stderr()).toContain(TEMPORARY);
          expect(platform.prompted).toStrictEqual([]);
          expect(platform.files[BREADCRUMB_PATH]).toBe(TOKEN_FILE);
        }),
    );

    it.effect.each(["agent", "human"] as const)(
      "%s mode: a managed workspace stops with the API's code and says to switch workspaces",
      (mode) =>
        Effect.gen(function* () {
          const { stderr } = yield* output;
          const body = JSON.stringify({
            errors: [
              {
                code: "accountless_application_managed_workspace",
                message: "Cannot claim into a managed workspace",
                long_message: "This workspace is managed by Vercel.",
              },
            ],
          });
          const platform = claimSetup({ claim: () => new Response(body, { status: 403 }) });

          const error = failureOf(yield* claimLink(platform, {}, mode));

          expect(toFailure(error)).toMatchObject({
            kind: "api",
            code: "accountless_application_managed_workspace",
            context:
              "Unable to claim - This workspace is managed by Vercel. Switch to a workspace you own and rerun `clerk link`, " +
              "or run `clerk link --app <app_id>` to link a different application",
          });
          expect(stderr()).not.toContain("Switch to a workspace");
          expect(platform.prompted).toStrictEqual([]);
          expect(platform.files[BREADCRUMB_PATH]).toBe(TOKEN_FILE);
        }),
    );

    it.effect.each([
      ["only a production instance", { ...CLAIMED, instances: [APP.instances[1]!] }],
      ["no instances at all", { application_id: "app_claimed", name: "My Init App" }],
    ] as const)("a claimed app with %s ends in the usual error, not a picker", ([, app]) =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = claimSetup({ claim: () => jsonResponse(app) });

        const error = failureOf(yield* claimLink(platform, {}, "agent"));

        expect(error).toStrictEqual(
          new InstanceNotFoundError({ message: "Application has no development instance" }),
        );
        expect(toFailure(error)).toMatchObject({ code: ERROR_CODE.INSTANCE_NOT_FOUND });
        expect(stderr()).toContain("Claimed application: `My Init App`");
        expect(stderr()).not.toContain("Claimed and linked");
        expect(requested(platform)).not.toContain(LIST);
        expect(savedProfiles(platform)).toStrictEqual({});
      }),
    );

    it.effect("a failed link write is retried by linking the claimed app directly", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        // The claim's own link write fails once; link's write after it goes through.
        let failed = false;
        const failsOnce = Object.assign([] as string[], {
          includes: (path: string) => {
            if (path !== CONFIG_PATH || failed) return false;
            failed = true;
            return true;
          },
        });
        const platform = claimSetup({ unwritable: failsOnce });

        expect(yield* claimLink(platform, {}, "agent")).toStrictEqual(Exit.succeed(undefined));

        expect(failed).toBe(true);
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: CLAIMED_PROFILE });
        expect(stderr()).toContain("Claimed application: `My Init App`");
        expect(stderr()).toContain(`Linked to My Init App in ${CWD}`);
        // Linked as `--app` would, so no keys are pulled.
        expect(platform.files[ENV_PATH]).toBeUndefined();
        expect(requested(platform)).not.toContain(LIST);
      }),
    );

    it.effect("a config write that keeps failing reports its own error", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = claimSetup({ unwritable: [CONFIG_PATH] });

        const error = failureOf(yield* claimLink(platform, {}, "agent"));

        expect(toFailure(error).message).toContain(CONFIG_PATH);
        expect(stderr()).not.toContain("Claimed and linked");
      }),
    );

    it.effect("with CLERK_PLATFORM_API_KEY set, claims once without signing in", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = claimSetup();

        yield* claimLink(platform, {}, "agent");

        expect(stderr()).not.toContain("Not logged in");
        expect(requested(platform).filter((line) => line.includes("/oauth/"))).toStrictEqual([]);
        expect(claims(platform)).toHaveLength(1);
        expect(platform.requests.find(isClaim)!.headers.authorization).toBe("Bearer ak_test");
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: CLAIMED_PROFILE });
      }),
    );

    it.effect(
      "agent mode: a spent token (404) warns and continues into autolink, which links the folder",
      () =>
        Effect.gen(function* () {
          const { stderr } = yield* output;
          const platform = claimSetup({
            claim: () => new Response("Not Found", { status: 404 }),
            env: { CLERK_PUBLISHABLE_KEY: "pk_test_123" },
          });

          expect(yield* claimLink(platform, {}, "agent")).toStrictEqual(Exit.succeed(undefined));

          expect(stderr()).toContain(
            "Claim token is no longer valid - the application may have been claimed from the dashboard.",
          );
          expect(claims(platform)).toHaveLength(1);
          expect(stderr()).toContain("Auto-linked to My App");
          expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: LINKED_PROFILE });
          expect(stderr()).not.toContain("Cannot select an application");
          expect(platform.files[BREADCRUMB_PATH]).toBeUndefined();
        }),
    );

    it.effect("agent mode: a 401 says to sign in again, with no --app advice", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = claimSetup({
          env: { CLERK_PLATFORM_API_KEY: "" },
          keychain: { [SESSION_KEYCHAIN_KEY]: storedSession() },
          claim: () => new Response("Unauthorized", { status: 401 }),
        });

        const error = failureOf(yield* claimLink(platform, {}, "agent"));

        expect(error).toMatchObject({
          _tag: "PlapiRequestError",
          status: 401,
          context:
            "Clerk rejected the saved sign-in while claiming the application `clerk init` created. " +
            "Run `clerk auth login` to sign in again, then rerun `clerk link`",
        });
        expect(stderr()).not.toContain("--app");
        expect(requested(platform)).not.toContain(LIST);
        expect(platform.files[BREADCRUMB_PATH]).toBe(TOKEN_FILE);
      }),
    );

    it.effect(
      "an expired sign-in stops with the session error alone, not a temporary-error warning",
      () =>
        Effect.gen(function* () {
          const { stderr } = yield* output;
          // Something is stored but it isn't a session, which reads as an expired sign-in.
          const platform = claimSetup({
            env: { CLERK_PLATFORM_API_KEY: "" },
            keychain: { [SESSION_KEYCHAIN_KEY]: "legacy-token" },
          });

          const error = failureOf(yield* claimLink(platform, {}, "agent"));

          expect(error).toMatchObject({ _tag: "AuthRequiredError", reason: "session_expired" });
          expect(toFailure(error).message).toContain("clerk auth login");
          expect(stderr()).not.toContain("temporary error");
          expect(stderr()).not.toContain("Rerun `clerk link` to retry");
          expect(claims(platform)).toStrictEqual([]);
          expect(platform.files[BREADCRUMB_PATH]).toBe(TOKEN_FILE);
        }),
    );

    it.effect(
      "a CLI error such as invalid_key_format stops with that error alone, not as temporary",
      () =>
        Effect.gen(function* () {
          const { stderr } = yield* output;
          const platform = claimSetup({ env: { CLERK_PLATFORM_API_KEY: "sk_test_wrong_kind" } });

          const error = failureOf(yield* claimLink(platform, {}, "agent"));

          expect(error).toMatchObject({ _tag: "InvalidKeyFormatError" });
          expect(toFailure(error)).toMatchObject({ code: ERROR_CODE.INVALID_KEY_FORMAT });
          expect(stderr()).not.toContain("temporary");
          expect(stderr()).not.toContain("Rerun `clerk link` to retry");
          expect(claims(platform)).toStrictEqual([]);
          expect(platform.files[BREADCRUMB_PATH]).toBe(TOKEN_FILE);
        }),
    );

    it.effect(
      "agent mode: a 401 with CLERK_PLATFORM_API_KEY set says the key was rejected, not the sign-in",
      () =>
        Effect.gen(function* () {
          yield* output;
          const platform = claimSetup({
            claim: () => new Response("Unauthorized", { status: 401 }),
          });

          const error = failureOf(yield* claimLink(platform, {}, "agent"));

          expect(error).toMatchObject({
            _tag: "PlapiRequestError",
            context:
              "Clerk rejected `CLERK_PLATFORM_API_KEY` while claiming the application `clerk init` created. " +
              "Fix or unset it, then rerun `clerk link`",
          });
          expect((error as PlapiRequestError).context).not.toContain("clerk auth login");
          expect(platform.files[BREADCRUMB_PATH]).toBe(TOKEN_FILE);
        }),
    );

    it.effect.each([
      [
        "no organization",
        403,
        "Unable to claim - your account does not have an active organization.",
      ],
      [
        "a spent token",
        404,
        "Claim token is no longer valid - the application may have been claimed from the dashboard.",
      ],
    ] as const)("human mode: %s warns and falls through to the picker", ([, status, warning]) =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = claimSetup({
          claim: () => new Response("Refused", { status }),
          selects: ["app_123"],
        });

        expect(yield* claimLink(platform)).toStrictEqual(Exit.succeed(undefined));

        expect(stderr()).toContain(warning);
        expect(platform.prompted).toStrictEqual([
          expect.stringContaining("Select a Clerk application to link"),
        ]);
        expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: LINKED_PROFILE });
        expect(platform.files[BREADCRUMB_PATH]).toBeUndefined();
      }),
    );

    it.effect(
      "a claim whose key write fails still links, and the next steps say to run clerk env pull",
      () =>
        Effect.gen(function* () {
          const { stderr } = yield* output;
          const platform = claimSetup({ unwritable: [ENV_PATH] });

          expect(yield* claimLink(platform)).toStrictEqual(Exit.succeed(undefined));

          expect(savedProfiles(platform)).toStrictEqual({ [REMOTE]: CLAIMED_PROFILE });
          expect(stderr()).toContain("Claimed and linked application: `My Init App`");
          expect(stderr()).toContain(NEXT_STEPS.AUTOCLAIMED_NO_ENV[0]!);
          expect(NEXT_STEPS.AUTOCLAIMED_NO_ENV.join("\n")).toContain("clerk env pull");
        }),
    );

    it.effect.each(["agent", "human"] as const)(
      "%s mode: a key for another app stops with key_pair_mismatch and changes nothing",
      (mode) =>
        Effect.gen(function* () {
          yield* output;
          const before = "CLERK_PUBLISHABLE_KEY=pk_test_other\nCLERK_SECRET_KEY=sk_test_other\n";
          const envPath = `${CWD}/.env`;
          const platform = claimSetup({ files: { [envPath]: before } });

          const error = failureOf(yield* claimLink(platform, {}, mode));

          expect(error).toStrictEqual(
            new KeyPairMismatchError({
              message:
                "Claimed application `My Init App` (app_claimed) into your account, but .env holds a publishable key for a different application, " +
                "so this folder wasn't linked and its keys weren't changed. " +
                "Run `clerk link --app <app_id>` with the application this folder should use.",
            }),
          );
          expect(toFailure(error)).toMatchObject({
            code: ERROR_CODE.KEY_PAIR_MISMATCH,
            exitCode: EXIT_CODE.GENERAL,
          });
          expect(savedProfiles(platform)).toStrictEqual({});
          expect(platform.files[envPath]).toBe(before);
          expect(platform.files[ENV_PATH]).toBeUndefined();
          expect(platform.files[BREADCRUMB_PATH]).toBeUndefined();
        }),
    );

    it.effect("--app skips the claim and links the named app", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = claimSetup();

        yield* claimLink(platform, { app: "app_123" }, "agent");

        expect(claims(platform)).toStrictEqual([]);
        expect(requested(platform)).toStrictEqual([FETCH]);
        expect(platform.files[BREADCRUMB_PATH]).toBe(TOKEN_FILE);
      }),
    );

    // Sign-in claims the token in the process's working directory, so these put one there too.
    const SIGN_IN_BREADCRUMB = `${process.cwd()}/.clerk/keyless.json`;

    it.effect("signed out, --app leaves claiming to sign-in, as before", () =>
      Effect.gen(function* () {
        yield* output;
        const { connect, ...signIn } = signingIn();
        const platform = claimSetup({ ...signIn, files: { [SIGN_IN_BREADCRUMB]: TOKEN_FILE } });
        connect(platform);

        expect(yield* claimLink(platform, { app: "app_123" })).toStrictEqual(
          Exit.succeed(undefined),
        );

        // Sign-in claims with its default, unchecked; link's own claim step doesn't run.
        expect(claims(platform)).toHaveLength(1);
        expect(platform.files[SIGN_IN_BREADCRUMB]).toBeUndefined();
        expect(platform.files[BREADCRUMB_PATH]).toBe(TOKEN_FILE);
        expect(savedProfiles(platform)[REMOTE]?.appId).toBe("app_123");
      }),
    );

    it.effect(
      "signed out, relinking an already linked folder leaves claiming to sign-in, as before",
      () =>
        Effect.gen(function* () {
          yield* output;
          const { connect, ...signIn } = signingIn();
          const platform = claimSetup({
            ...signIn,
            files: { [SIGN_IN_BREADCRUMB]: TOKEN_FILE },
            profiles: { [REMOTE]: EXISTING_PROFILE },
            confirms: [true],
            selects: ["app_123"],
          });
          connect(platform);

          expect(yield* claimLink(platform)).toStrictEqual(Exit.succeed(undefined));

          expect(claims(platform)).toHaveLength(1);
          expect(platform.files[SIGN_IN_BREADCRUMB]).toBeUndefined();
          expect(platform.files[BREADCRUMB_PATH]).toBe(TOKEN_FILE);
          expect(savedProfiles(platform)[REMOTE]?.appId).toBe("app_123");
        }),
    );

    it.effect("an existing link skips the claim", () =>
      Effect.gen(function* () {
        const { stderr } = yield* output;
        const platform = claimSetup({ profiles: { [REPO_ID]: EXISTING_PROFILE } });

        yield* claimLink(platform, {}, "agent");

        expect(claims(platform)).toStrictEqual([]);
        expect(stderr()).toContain("Already linked");
        expect(platform.files[BREADCRUMB_PATH]).toBe(TOKEN_FILE);
      }),
    );

    it.effect("clerk init's call (skipIfLinked, createIfMissing) never claims", () =>
      Effect.gen(function* () {
        yield* output;
        const created = { ...OTHER_APP, application_id: "app_new", name: "my-app" };
        const platform = claimSetup({ others: plapi([], created) });

        yield* runLink(platform, { skipIfLinked: true, createIfMissing: "my-app" }, "agent");

        expect(claims(platform)).toStrictEqual([]);
        expect(savedProfiles(platform)[REMOTE]?.appId).toBe("app_new");
        expect(platform.files[BREADCRUMB_PATH]).toBe(TOKEN_FILE);
      }),
    );

    it.effect("clerk doctor's and clerk migrate's calls never claim", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = claimSetup();

        expect(failureOf(yield* runLink(platform, {}, "agent"))).toBeInstanceOf(UsageError);
        yield* runLink(platform, { skipIfLinked: true }, "agent");

        expect(claims(platform)).toStrictEqual([]);
        expect(platform.files[BREADCRUMB_PATH]).toBe(TOKEN_FILE);
      }),
    );

    it.effect("a malformed token file doesn't claim and follows today's flow", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = claimSetup({
          files: { [BREADCRUMB_PATH]: JSON.stringify({ unexpected: true }) },
        });

        const error = failureOf(yield* claimLink(platform, {}, "agent"));

        expect(error).toBeInstanceOf(UsageError);
        expect(claims(platform)).toStrictEqual([]);
      }),
    );
  });
});

describe("replacedLink", () => {
  const WEB: Profile = { ...EXISTING_PROFILE, appId: "app_A", appName: "Web" };

  const replaced = (
    platform: ReturnType<typeof fakePlatform>,
    cwd: string,
    app: string,
    options?: { newProject?: boolean },
  ) => runCommand(replacedLink(cwd, app, options), platform.layer, "human");

  it.effect("names the repository-wide link another app would replace", () =>
    Effect.gen(function* () {
      const platform = setup({ profiles: { [REMOTE]: WEB } });

      expect(yield* replaced(platform, `${CWD}/apps/ios`, "app_B")).toStrictEqual(
        Exit.succeed({ appId: "app_A", appName: "Web", scope: CWD }),
      );
    }),
  );

  it.effect("a new project inside the repository replaces it too", () =>
    Effect.gen(function* () {
      const platform = setup({ profiles: { [REPO_ID]: WEB }, spawn: inRepo(undefined) });

      expect(yield* replaced(platform, CWD, "app_B", { newProject: true })).toStrictEqual(
        Exit.succeed({ appId: "app_A", appName: "Web", scope: CWD }),
      );
    }),
  );

  it.effect.each<{ name: string; profiles: Record<string, Profile> }>([
    { name: "no link", profiles: {} },
    { name: "the same app", profiles: { [REMOTE]: { ...WEB, appId: "app_B" } } },
  ] as const)("keeps $name", ({ profiles }) =>
    Effect.gen(function* () {
      const platform = setup({ profiles });

      expect(yield* replaced(platform, CWD, "app_B")).toStrictEqual(Exit.succeed(undefined));
    }),
  );

  it.effect("outside a repository, only a link stored for the folder itself is replaced", () =>
    Effect.gen(function* () {
      const platform = setup({ profiles: { "/work": WEB }, spawn: notARepo });

      expect(yield* replaced(platform, "/work", "app_B")).toStrictEqual(
        Exit.succeed({ appId: "app_A", appName: "Web", scope: "/work" }),
      );
      // A parent's link is inherited, not overwritten: the folder gets a link of its own.
      expect(yield* replaced(platform, "/work/ios", "app_B")).toStrictEqual(
        Exit.succeed(undefined),
      );
      expect(yield* replaced(platform, "/work", "app_B", { newProject: true })).toStrictEqual(
        Exit.succeed(undefined),
      );
    }),
  );
});
