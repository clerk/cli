import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Exit, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import { _resetMode } from "../startup/mode.ts";
import { runCommandEffect } from "../test/lib/command.ts";
import {
  fakePlatform,
  failureOf,
  jsonResponse,
  type RecordedRequest,
} from "../test/lib/platform.ts";
import { BapiRequestError, BapiResponseError, BapiTimeoutError } from "./errors.ts";
import { useCaptureLog } from "../test/lib/stubs.ts";
import { Keyless } from "./keyless.ts";

const PROJECT = "/projects/my-app";
const BREADCRUMB_PATH = `${PROJECT}/.clerk/keyless.json`;
const SDK_FILE_PATH = `${PROJECT}/.clerk/.tmp/keyless.json`;
const GITIGNORE_PATH = `${PROJECT}/.gitignore`;
const DASHBOARD = "https://dashboard.clerk.test";

const breadcrumb = (claimToken: string) =>
  JSON.stringify({ claimToken, createdAt: "2026-10-15T00:00:00.000Z" });

const sdkFile = (claimUrl: unknown) =>
  JSON.stringify({ publishableKey: "pk_test_x", secretKey: "sk_test_x", claimUrl });

async function run<A, E>(
  program: Effect.Effect<A, E, Keyless>,
  options: Parameters<typeof fakePlatform>[0] = {},
) {
  const platform = fakePlatform({ env: { CLERK_DASHBOARD_URL: DASHBOARD }, ...options });
  const exit = await runCommandEffect(program, platform.layer, "human");
  return { exit, platform };
}

const claimDestination = Keyless.use((keyless) => keyless.claimDestination(PROJECT));

describe("Keyless", () => {
  const captured = useCaptureLog();

  afterEach(() => {
    _resetMode();
  });

  describe("write", () => {
    const write = Keyless.use((keyless) => keyless.write(PROJECT, "token_abc"));

    test("writes the claim token and when it was created", async () => {
      const { platform } = await run(write);

      expect(platform.files[BREADCRUMB_PATH]).toBe(
        `${JSON.stringify({ claimToken: "token_abc", createdAt: "1970-01-01T00:00:00.000Z" }, null, 2)}\n`,
      );
    });

    test("reads back as the same breadcrumb", async () => {
      const { exit } = await run(
        Effect.andThen(
          write,
          Keyless.use((keyless) => keyless.read(PROJECT)),
        ),
      );

      expect(exit).toStrictEqual(
        Exit.succeed(
          Option.some({ claimToken: "token_abc", createdAt: "1970-01-01T00:00:00.000Z" }),
        ),
      );
    });

    test("adds .clerk/ to a new .gitignore", async () => {
      const { platform } = await run(write);

      expect(platform.files[GITIGNORE_PATH]).toBe(".clerk/\n");
    });

    test("appends .clerk/ to an existing .gitignore on its own line", async () => {
      const { platform } = await run(write, {
        files: { [GITIGNORE_PATH]: "node_modules" },
      });

      expect(platform.files[GITIGNORE_PATH]).toBe("node_modules\n.clerk/\n");
    });

    test.each([".clerk/", "/.clerk/", ".clerk", "/.clerk", ".clerk/*", ".clerk/**"])(
      "does not duplicate an equivalent %p entry already listed",
      async (existing) => {
        const before = `node_modules\n${existing}\n`;
        const { platform } = await run(write, { files: { [GITIGNORE_PATH]: before } });

        expect(platform.files[GITIGNORE_PATH]).toBe(before);
      },
    );

    test("appends .clerk/ when a later negation re-includes the folder", async () => {
      const before = ".clerk/\n!.clerk/\n";
      const { platform } = await run(write, { files: { [GITIGNORE_PATH]: before } });

      expect(platform.files[GITIGNORE_PATH]).toBe(`${before}.clerk/\n`);
    });

    test("fails with the path when the breadcrumb can't be written", async () => {
      const { exit } = await run(write, { unwritable: [BREADCRUMB_PATH] });

      expect(failureOf(exit)).toMatchObject({
        _tag: "ProjectFileError",
        path: BREADCRUMB_PATH,
      });
    });
  });

  describe("peek", () => {
    const peek = Keyless.use((keyless) => keyless.peek(PROJECT));

    test("reads the breadcrumb", async () => {
      const { exit } = await run(peek, { files: { [BREADCRUMB_PATH]: breadcrumb("token_abc") } });

      expect(exit).toStrictEqual(
        Exit.succeed(
          Option.some({ claimToken: "token_abc", createdAt: "2026-10-15T00:00:00.000Z" }),
        ),
      );
    });

    test("leaves a breadcrumb of the wrong shape in place, without a warning", async () => {
      const { exit, platform } = await run(peek, {
        files: { [BREADCRUMB_PATH]: JSON.stringify({ unexpected: true }) },
      });

      expect(exit).toStrictEqual(Exit.succeed(Option.none()));
      expect(platform.files[BREADCRUMB_PATH]).toBe(JSON.stringify({ unexpected: true }));
      expect(captured.err).toBe("");
    });

    test("is none when there is no breadcrumb", async () => {
      expect((await run(peek)).exit).toStrictEqual(Exit.succeed(Option.none()));
    });
  });

  describe("clear", () => {
    const clear = Keyless.use((keyless) => keyless.clear(PROJECT));

    test("removes the breadcrumb file", async () => {
      const { exit, platform } = await run(clear, {
        files: { [BREADCRUMB_PATH]: breadcrumb("token_abc") },
      });

      expect(exit).toStrictEqual(Exit.succeed(undefined));
      expect(platform.files[BREADCRUMB_PATH]).toBeUndefined();
    });

    test("succeeds when the breadcrumb is already gone", async () => {
      expect((await run(clear)).exit).toStrictEqual(Exit.succeed(undefined));
    });
  });

  describe("claimDestination", () => {
    test("uses the SDK's own claim URL verbatim", async () => {
      const { exit } = await run(claimDestination, {
        files: {
          [SDK_FILE_PATH]: sdkFile("https://dashboard.clerk.com/apps/claim?token=sdk"),
          [BREADCRUMB_PATH]: breadcrumb("crumb"),
        },
      });

      expect(exit).toStrictEqual(
        Exit.succeed(
          Option.some({
            url: "https://dashboard.clerk.com/apps/claim?token=sdk",
            source: ".clerk/.tmp/keyless.json",
          }),
        ),
      );
    });

    test("rebuilds the claim URL from the breadcrumb's token on the active dashboard", async () => {
      const { exit } = await run(claimDestination, {
        files: { [BREADCRUMB_PATH]: breadcrumb("tok en") },
      });

      expect(exit).toStrictEqual(
        Exit.succeed(
          Option.some({
            url: `${DASHBOARD}/apps/claim?token=tok%20en`,
            source: ".clerk/keyless.json",
          }),
        ),
      );
    });

    test.each([
      ["a non-https claim URL", sdkFile("javascript:alert(1)")],
      ["a claim URL that isn't a URL", sdkFile("not a url")],
      ["no claim URL", sdkFile(undefined)],
      ["a half-written file", '{"claimUrl": "https://'],
    ])("ignores %s in the SDK file and falls back to the breadcrumb", async (_, contents) => {
      const { exit } = await run(claimDestination, {
        files: { [SDK_FILE_PATH]: contents, [BREADCRUMB_PATH]: breadcrumb("crumb") },
      });

      expect(exit).toStrictEqual(
        Exit.succeed(
          Option.some({
            url: `${DASHBOARD}/apps/claim?token=crumb`,
            source: ".clerk/keyless.json",
          }),
        ),
      );
    });

    test("percent-encodes a quote and spaces in an https claimUrl, so no raw quote reaches cmd.exe", async () => {
      const { exit } = await run(claimDestination, {
        files: { [SDK_FILE_PATH]: sdkFile('https://a.com/" & calc & "') },
      });

      expect(exit).toStrictEqual(
        Exit.succeed(
          Option.some({
            url: "https://a.com/%22%20&%20calc%20&%20%22",
            source: ".clerk/.tmp/keyless.json",
          }),
        ),
      );
    });

    test("is none when neither file has a claim link", async () => {
      const { exit } = await run(claimDestination, {
        files: { [SDK_FILE_PATH]: sdkFile("http://insecure.test/claim") },
      });

      expect(exit).toStrictEqual(Exit.succeed(Option.none()));
    });
  });

  describe("createAccountlessApp", () => {
    const BAPI = "https://bapi.clerk.test";
    const APP = {
      publishable_key: "pk_test_new",
      secret_key: "sk_test_new",
      claim_url: "/apps/claim?token=tok_new",
    };
    const isCreate = (request: RecordedRequest) =>
      request.method === "POST" && request.url === `${BAPI}/v1/accountless_applications`;
    const create = (framework?: string, template?: "b2b-saas") =>
      Keyless.use((keyless) => keyless.createAccountlessApp(framework, template));
    const respondWith = (response: () => Response) => ({
      env: { CLERK_DASHBOARD_URL: DASHBOARD, CLERK_BACKEND_API_URL: BAPI },
      respond: (request: RecordedRequest) => (isCreate(request) ? response() : undefined),
    });

    test("creates the application from the CLI with the framework and template", async () => {
      const { exit, platform } = await run(
        create("next", "b2b-saas"),
        respondWith(() => jsonResponse(APP)),
      );

      expect(exit).toStrictEqual(Exit.succeed(APP));
      const [request] = platform.requests;
      expect(request?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
      expect(request?.headers["clerk-framework"]).toBe("next");
      expect(request?.headers.accept).toBe("application/json");
      expect(request?.body).toBe("source=cli&template=b2b-saas");
    });

    test("leaves out the framework header and template when there are none", async () => {
      const { platform } = await run(
        create(),
        respondWith(() => jsonResponse(APP)),
      );

      const [request] = platform.requests;
      expect(request?.headers["clerk-framework"]).toBeUndefined();
      expect(request?.body).toBe("source=cli");
    });

    test.each([
      ["clerk-eval", "clerk-eval"],
      ["  clerk-eval\n", "clerk-eval"],
      ["   ", "cli"],
    ])("sends CLERK_ACCOUNTLESS_SOURCE=%j as source=%s", async (value, expected) => {
      const base = respondWith(() => jsonResponse(APP));
      const { platform } = await run(create("next"), {
        ...base,
        env: { ...base.env, CLERK_ACCOUNTLESS_SOURCE: value },
      });

      const [request] = platform.requests;
      expect(new URLSearchParams(request?.body).get("source")).toBe(expected);
    });

    test("fails with the response when BAPI refuses", async () => {
      const { exit } = await run(
        create(),
        respondWith(() => jsonResponse({ errors: [{ message: "nope" }] }, 422)),
      );

      expect(failureOf(exit)).toBeInstanceOf(BapiRequestError);
      expect((failureOf(exit) as BapiRequestError).status).toBe(422);
    });

    test.each([
      ["a list", []],
      ["a key that isn't a string", { publishable_key: 1, secret_key: "sk_test_new" }],
    ])("fails when the response is %s, not an application", async (_, body) => {
      const { exit } = await run(
        create(),
        respondWith(() => jsonResponse(body)),
      );

      expect(failureOf(exit)).toBeInstanceOf(BapiResponseError);
    });

    // `clerk init` names the missing key, so the decode leaves that to it.
    test("returns an application that is missing a key", async () => {
      const { exit } = await run(
        create(),
        respondWith(() => jsonResponse({ publishable_key: "pk_only" })),
      );

      expect(exit).toStrictEqual(Exit.succeed({ publishable_key: "pk_only" }));
    });

    test("gives up after 15 seconds", async () => {
      const platform = fakePlatform({
        ...respondWith(() => jsonResponse(APP)),
        respond: async () => new Promise<Response>(() => {}),
      });
      const exit = await runCommandEffect(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(create());
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
          yield* TestClock.adjust("15 seconds");
          return yield* Fiber.join(fiber);
        }),
        platform.layer,
        "human",
      );

      expect(failureOf(exit)).toBeInstanceOf(BapiTimeoutError);
    });
  });

  describe("writeKeys", () => {
    const KEYS = { publishableKey: "pk_test_new", secretKey: "sk_test_new" };
    const writeKeys = Keyless.use((keyless) => keyless.writeKeys(PROJECT, KEYS));

    test("writes generic key names to .env.local when no framework is detected", async () => {
      const { platform } = await run(writeKeys);

      expect(platform.files[`${PROJECT}/.env.local`]).toBe(
        "CLERK_PUBLISHABLE_KEY=pk_test_new\nCLERK_SECRET_KEY=sk_test_new\n",
      );
      expect(captured.err).toContain("Environment variables written to .env.local");
    });

    test("uses the framework's key names and preferred env file", async () => {
      const { platform } = await run(writeKeys, {
        files: {
          [`${PROJECT}/package.json`]: JSON.stringify({ dependencies: { astro: "5.0.0" } }),
        },
      });

      expect(platform.files[`${PROJECT}/.env`]).toBe(
        "PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_new\nCLERK_SECRET_KEY=sk_test_new\n",
      );
    });

    test("keeps what the env file already holds", async () => {
      const { platform } = await run(writeKeys, {
        files: { [`${PROJECT}/.env.local`]: "# mine\nOTHER=1\nCLERK_SECRET_KEY=sk_old\n" },
      });

      expect(platform.files[`${PROJECT}/.env.local`]).toBe(
        "# mine\nOTHER=1\nCLERK_SECRET_KEY=sk_test_new\nCLERK_PUBLISHABLE_KEY=pk_test_new\n",
      );
    });
  });
});
