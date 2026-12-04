import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import { captureLog, runCommand } from "../test/lib/effect.ts";
import {
  fakePlatform,
  failureOf,
  jsonResponse,
  type RecordedRequest,
} from "../test/lib/platform.ts";
import { BapiRequestError, BapiResponseError, BapiTimeoutError } from "./errors.ts";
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

/**
 * Runs `program` over a fake platform, with the log captured. Returns the
 * exit, the platform and the captured log.
 */
const run = <A, E>(
  program: Effect.Effect<A, E, Keyless>,
  options: Parameters<typeof fakePlatform>[0] = {},
) =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const platform = fakePlatform({ env: { CLERK_DASHBOARD_URL: DASHBOARD }, ...options });
    const exit = yield* runCommand(program, platform.layer);
    return { exit, platform, captured };
  });

const claimDestination = Keyless.use((keyless) => keyless.claimDestination(PROJECT));

describe("Keyless", () => {
  describe("write", () => {
    const write = Keyless.use((keyless) => keyless.write(PROJECT, "token_abc"));

    it.effect("writes the claim token and when it was created", () =>
      Effect.gen(function* () {
        const { platform } = yield* run(write);

        expect(platform.files[BREADCRUMB_PATH]).toBe(
          `${JSON.stringify({ claimToken: "token_abc", createdAt: "1970-01-01T00:00:00.000Z" }, null, 2)}\n`,
        );
      }),
    );

    it.effect("reads back as the same breadcrumb", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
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
      }),
    );

    it.effect("adds .clerk/ to a new .gitignore", () =>
      Effect.gen(function* () {
        const { platform } = yield* run(write);

        expect(platform.files[GITIGNORE_PATH]).toBe(".clerk/\n");
      }),
    );

    it.effect("appends .clerk/ to an existing .gitignore on its own line", () =>
      Effect.gen(function* () {
        const { platform } = yield* run(write, {
          files: { [GITIGNORE_PATH]: "node_modules" },
        });

        expect(platform.files[GITIGNORE_PATH]).toBe("node_modules\n.clerk/\n");
      }),
    );

    it.effect.each([".clerk/", "/.clerk/", ".clerk", "/.clerk", ".clerk/*", ".clerk/**"])(
      "does not duplicate an equivalent %j entry already listed",
      (existing) =>
        Effect.gen(function* () {
          const before = `node_modules\n${existing}\n`;
          const { platform } = yield* run(write, { files: { [GITIGNORE_PATH]: before } });

          expect(platform.files[GITIGNORE_PATH]).toBe(before);
        }),
    );

    it.effect("appends .clerk/ when a later negation re-includes the folder", () =>
      Effect.gen(function* () {
        const before = ".clerk/\n!.clerk/\n";
        const { platform } = yield* run(write, { files: { [GITIGNORE_PATH]: before } });

        expect(platform.files[GITIGNORE_PATH]).toBe(`${before}.clerk/\n`);
      }),
    );

    it.effect("fails with the path when the breadcrumb can't be written", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(write, { unwritable: [BREADCRUMB_PATH] });

        expect(failureOf(exit)).toMatchObject({
          _tag: "ProjectFileError",
          path: BREADCRUMB_PATH,
        });
      }),
    );
  });

  describe("peek", () => {
    const peek = Keyless.use((keyless) => keyless.peek(PROJECT));

    it.effect("reads the breadcrumb", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(peek, {
          files: { [BREADCRUMB_PATH]: breadcrumb("token_abc") },
        });

        expect(exit).toStrictEqual(
          Exit.succeed(
            Option.some({ claimToken: "token_abc", createdAt: "2026-10-15T00:00:00.000Z" }),
          ),
        );
      }),
    );

    it.effect("leaves a breadcrumb of the wrong shape in place, without a warning", () =>
      Effect.gen(function* () {
        const { exit, platform, captured } = yield* run(peek, {
          files: { [BREADCRUMB_PATH]: JSON.stringify({ unexpected: true }) },
        });

        expect(exit).toStrictEqual(Exit.succeed(Option.none()));
        expect(platform.files[BREADCRUMB_PATH]).toBe(JSON.stringify({ unexpected: true }));
        expect(captured.err).toBe("");
      }),
    );

    it.effect("is none when there is no breadcrumb", () =>
      Effect.gen(function* () {
        expect((yield* run(peek)).exit).toStrictEqual(Exit.succeed(Option.none()));
      }),
    );
  });

  describe("clear", () => {
    const clear = Keyless.use((keyless) => keyless.clear(PROJECT));

    it.effect("removes the breadcrumb file", () =>
      Effect.gen(function* () {
        const { exit, platform } = yield* run(clear, {
          files: { [BREADCRUMB_PATH]: breadcrumb("token_abc") },
        });

        expect(exit).toStrictEqual(Exit.succeed(undefined));
        expect(platform.files[BREADCRUMB_PATH]).toBeUndefined();
      }),
    );

    it.effect("succeeds when the breadcrumb is already gone", () =>
      Effect.gen(function* () {
        expect((yield* run(clear)).exit).toStrictEqual(Exit.succeed(undefined));
      }),
    );
  });

  describe("claimDestination", () => {
    it.effect("uses the SDK's own claim URL verbatim", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(claimDestination, {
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
      }),
    );

    it.effect("rebuilds the claim URL from the breadcrumb's token on the active dashboard", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(claimDestination, {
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
      }),
    );

    it.effect.each([
      ["a non-https claim URL", sdkFile("javascript:alert(1)")],
      ["a claim URL that isn't a URL", sdkFile("not a url")],
      ["no claim URL", sdkFile(undefined)],
      ["a half-written file", '{"claimUrl": "https://'],
    ] as const)("ignores %s in the SDK file and falls back to the breadcrumb", ([, contents]) =>
      Effect.gen(function* () {
        const { exit } = yield* run(claimDestination, {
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
      }),
    );

    it.effect(
      "percent-encodes a quote and spaces in an https claimUrl, so no raw quote reaches cmd.exe",
      () =>
        Effect.gen(function* () {
          const { exit } = yield* run(claimDestination, {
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
        }),
    );

    it.effect("is none when neither file has a claim link", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(claimDestination, {
          files: { [SDK_FILE_PATH]: sdkFile("http://insecure.test/claim") },
        });

        expect(exit).toStrictEqual(Exit.succeed(Option.none()));
      }),
    );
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

    it.effect("creates the application from the CLI with the framework and template", () =>
      Effect.gen(function* () {
        const { exit, platform } = yield* run(
          create("next", "b2b-saas"),
          respondWith(() => jsonResponse(APP)),
        );

        expect(exit).toStrictEqual(Exit.succeed(APP));
        const [request] = platform.requests;
        expect(request?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
        expect(request?.headers["clerk-framework"]).toBe("next");
        expect(request?.headers.accept).toBe("application/json");
        expect(request?.body).toBe("source=cli&template=b2b-saas");
      }),
    );

    it.effect("leaves out the framework header and template when there are none", () =>
      Effect.gen(function* () {
        const { platform } = yield* run(
          create(),
          respondWith(() => jsonResponse(APP)),
        );

        const [request] = platform.requests;
        expect(request?.headers["clerk-framework"]).toBeUndefined();
        expect(request?.body).toBe("source=cli");
      }),
    );

    it.effect.each<readonly [string, string]>([
      ["clerk-eval", "clerk-eval"],
      ["  clerk-eval\n", "clerk-eval"],
      ["   ", "cli"],
    ])("sends CLERK_ACCOUNTLESS_SOURCE=%j as source=%s", ([value, expected]) =>
      Effect.gen(function* () {
        const base = respondWith(() => jsonResponse(APP));
        const { platform } = yield* run(create("next"), {
          ...base,
          env: { ...base.env, CLERK_ACCOUNTLESS_SOURCE: value },
        });

        const [request] = platform.requests;
        expect(new URLSearchParams(request?.body).get("source")).toBe(expected);
      }),
    );

    it.effect("fails with the response when BAPI refuses", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          create(),
          respondWith(() => jsonResponse({ errors: [{ message: "nope" }] }, 422)),
        );

        expect(failureOf(exit)).toBeInstanceOf(BapiRequestError);
        expect((failureOf(exit) as BapiRequestError).status).toBe(422);
      }),
    );

    it.effect.each([
      ["a list", []],
      ["a key that isn't a string", { publishable_key: 1, secret_key: "sk_test_new" }],
    ])("fails when the response is %s, not an application", ([, body]) =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          create(),
          respondWith(() => jsonResponse(body)),
        );

        expect(failureOf(exit)).toBeInstanceOf(BapiResponseError);
      }),
    );

    // `clerk init` names the missing key, so the decode leaves that to it.
    it.effect("returns an application that is missing a key", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          create(),
          respondWith(() => jsonResponse({ publishable_key: "pk_only" })),
        );

        expect(exit).toStrictEqual(Exit.succeed({ publishable_key: "pk_only" }));
      }),
    );

    it.effect("gives up after 15 seconds", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const platform = fakePlatform({
          ...respondWith(() => jsonResponse(APP)),
          respond: async () => new Promise<Response>(() => {}),
        });
        const exit = yield* runCommand(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(create());
            yield* TestClock.adjust("15 seconds");
            return yield* Fiber.join(fiber);
          }),
          platform.layer,
        );

        expect(failureOf(exit)).toBeInstanceOf(BapiTimeoutError);
      }),
    );
  });

  describe("writeKeys", () => {
    const KEYS = { publishableKey: "pk_test_new", secretKey: "sk_test_new" };
    const writeKeys = Keyless.use((keyless) => keyless.writeKeys(PROJECT, KEYS));

    it.effect("writes generic key names to .env.local when no framework is detected", () =>
      Effect.gen(function* () {
        const { platform, captured } = yield* run(writeKeys);

        expect(platform.files[`${PROJECT}/.env.local`]).toBe(
          "CLERK_PUBLISHABLE_KEY=pk_test_new\nCLERK_SECRET_KEY=sk_test_new\n",
        );
        expect(captured.err).toContain("Environment variables written to .env.local");
      }),
    );

    it.effect("uses the framework's key names and preferred env file", () =>
      Effect.gen(function* () {
        const { platform } = yield* run(writeKeys, {
          files: {
            [`${PROJECT}/package.json`]: JSON.stringify({ dependencies: { astro: "5.0.0" } }),
          },
        });

        expect(platform.files[`${PROJECT}/.env`]).toBe(
          "PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_new\nCLERK_SECRET_KEY=sk_test_new\n",
        );
      }),
    );

    it.effect("keeps what the env file already holds", () =>
      Effect.gen(function* () {
        const { platform } = yield* run(writeKeys, {
          files: { [`${PROJECT}/.env.local`]: "# mine\nOTHER=1\nCLERK_SECRET_KEY=sk_old\n" },
        });

        expect(platform.files[`${PROJECT}/.env.local`]).toBe(
          "# mine\nOTHER=1\nCLERK_SECRET_KEY=sk_test_new\nCLERK_PUBLISHABLE_KEY=pk_test_new\n",
        );
      }),
    );
  });
});
