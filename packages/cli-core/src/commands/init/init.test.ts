import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { vi } from "vitest";
import { CODEX_ENV_VARS } from "../../startup/env-signals.ts";
import { ERROR_CODE, EXIT_CODE } from "../../startup/errors.ts";
import { CommandFailure } from "../../startup/failure.ts";
import { reportError } from "../../cli-program.ts";
import { asCliFailure, jsonResponse, type SpawnedCommand } from "../../test/lib/platform.ts";
import {
  ACCOUNTLESS_APP,
  type InitWorld,
  APP,
  BAPI_URL,
  commandLines,
  type InitScenario,
  LINKED_PROFILE,
  makeInitWorld,
  requestLines,
  runInit,
} from "../../test/lib/init-platform.ts";
import { captureTelemetryPayload } from "../../test/lib/stubs.ts";
import { captureLog } from "../../test/lib/effect.ts";
import type { InitOptions } from "./init.ts";

const pkg = (deps: Record<string, string>) =>
  JSON.stringify({ name: "web", dependencies: deps }, null, 2);

const NEXT_LAYOUT =
  "export default function RootLayout({ children }) {\n  return <html><body>{children}</body></html>;\n}\n";

const NEXT_PROJECT = {
  "package.json": pkg({ next: "15.0.0", react: "19.0.0" }),
  "app/layout.tsx": NEXT_LAYOUT,
};

/** A Next.js project that already has everything init would scaffold. */
const SET_UP_NEXT_PROJECT = {
  "package.json": pkg({ next: "15.0.0", react: "19.0.0", "@clerk/nextjs": "6.0.0" }),
};

const VUE_PROJECT = {
  "package.json": pkg({ vue: "3.5.0", vite: "6.0.0" }),
  "src/main.ts":
    'import { createApp } from "vue";\nimport App from "./App.vue";\ncreateApp(App).mount("#app");\n',
};

const REACT_PROJECT = {
  "package.json": pkg({ react: "19.0.0", vite: "6.0.0" }),
  "tsconfig.json": "{}",
  "src/main.tsx":
    'import { createRoot } from "react-dom/client";\nimport App from "./App";\ncreateRoot(document.getElementById("root")!).render(<App />);\n',
};

const ANDROID_PROJECT = { "app/src/main/AndroidManifest.xml": "<manifest />\n" };

const ACCOUNTLESS_REQUEST = `POST /v1/accountless_applications`;
const LOGIN_REQUEST = "POST /oauth/token";
const LINK_REQUEST = `GET /v1/platform/applications/${APP.application_id}`;

const EXISTING_BREADCRUMB = JSON.stringify({
  claimToken: "old_tok",
  createdAt: "2026-01-01T00:00:00.000Z",
});

/**
 * A fresh in-memory world to run `clerk init` in, with `log.*` output
 * captured. Capturing starts with no frame open, so a failed human run of an
 * earlier test can't leave its frame in this one's output.
 */
const setup = Effect.gen(function* () {
  const captured = yield* captureLog;
  const world = makeInitWorld();
  return {
    captured,
    world,
    init: (options: InitOptions = {}, scenario: InitScenario = {}) =>
      runInit(world, options, scenario),
    err: () => Bun.stripANSI(captured.err),
  };
});

type InitResult = Effect.Success<ReturnType<typeof runInit>>;

/**
 * Point the legacy config at a scratch directory for the test. The telemetry
 * capture marks its notice shown there, through the disk rather than the
 * platform, so it can't live in the in-memory world. The directory is under
 * the test file's temp dir, which the test setup removes.
 */
const legacyConfigDir = Effect.promise(() => mkdtemp(join(tmpdir(), "clerk-init-config-"))).pipe(
  Effect.map((dir) => {
    vi.stubEnv("CLERK_CONFIG_DIR", dir);
  }),
);

/**
 * Run `init` inside a telemetry capture for `clerk init`, reporting its failure
 * as the global handler would, and return what the event records.
 */
const recordTelemetry = (run: Effect.Effect<InitResult>) =>
  Effect.gen(function* () {
    yield* legacyConfigDir;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    return yield* Effect.promise(() =>
      captureTelemetryPayload(
        "init",
        async () => {
          const { error } = await runPromise(run);
          if (error) throw new CommandFailure(error);
        },
        { captureError: true },
      ),
    );
  });

const succeeded = (result: InitResult) =>
  expect(result.exit).toStrictEqual(Exit.succeed(undefined));

const created = (result: InitResult) =>
  requestLines(result.requests).filter((line) => line === ACCOUNTLESS_REQUEST).length;

const signedInThroughBrowser = (result: InitResult) =>
  requestLines(result.requests).includes(LOGIN_REQUEST);

const linked = (result: InitResult) => requestLines(result.requests).includes(LINK_REQUEST);

/**
 * A project generator that creates `files` in the directory it was asked to
 * create, as `create-next-app` and friends do.
 */
const generator =
  (marker: string, files: Record<string, string>) =>
  ({ command, args, cwd }: SpawnedCommand, written: Record<string, string>) => {
    const all = [command, ...args];
    const index = all.findIndex((arg) => arg.includes(marker));
    if (index === -1) return undefined;
    const dir = join(cwd!, all[index + 1]!);
    for (const [path, contents] of Object.entries(files)) written[join(dir, path)] = contents;
    return {};
  };

const nextGenerator = generator("create-next-app@latest", NEXT_PROJECT);

interface FrameworkCase {
  readonly name: string;
  readonly files: Record<string, string>;
  readonly install: string;
  readonly written: ReadonlyArray<string>;
  readonly envFile: string;
  readonly publishableKey: string;
  readonly secretKey?: string;
  readonly accountless: boolean;
}

const FRAMEWORKS: FrameworkCase[] = [
  {
    name: "Next.js",
    files: NEXT_PROJECT,
    install: "@clerk/nextjs",
    written: [
      "middleware.ts",
      "app/sign-in/[[...sign-in]]/page.tsx",
      "app/sign-up/[[...sign-up]]/page.tsx",
    ],
    envFile: ".env.local",
    publishableKey: "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
    accountless: true,
  },
  {
    name: "React",
    files: {
      "package.json": pkg({ react: "19.0.0", vite: "6.0.0" }),
      "tsconfig.json": "{}",
      "src/main.tsx":
        'import { createRoot } from "react-dom/client";\nimport App from "./App";\ncreateRoot(document.getElementById("root")!).render(<App />);\n',
    },
    install: "@clerk/react",
    written: ["src/main.tsx"],
    envFile: ".env.local",
    publishableKey: "VITE_CLERK_PUBLISHABLE_KEY",
    accountless: false,
  },
  {
    name: "Vue",
    files: VUE_PROJECT,
    install: "@clerk/vue",
    written: ["src/main.ts", "src/views/sign-in.vue", "src/views/sign-up.vue"],
    envFile: ".env.local",
    publishableKey: "VITE_CLERK_PUBLISHABLE_KEY",
    accountless: false,
  },
  {
    name: "Nuxt",
    files: {
      "package.json": pkg({ nuxt: "3.0.0" }),
      "nuxt.config.ts": "export default defineNuxtConfig({});\n",
    },
    install: "@clerk/nuxt",
    written: ["pages/sign-in/[...slug].vue", "pages/sign-up/[...slug].vue"],
    envFile: ".env",
    publishableKey: "NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
    secretKey: "NUXT_CLERK_SECRET_KEY",
    accountless: true,
  },
  {
    name: "Astro",
    files: {
      "package.json": pkg({ astro: "5.0.0" }),
      "astro.config.mjs":
        'import { defineConfig } from "astro/config";\nexport default defineConfig({});\n',
    },
    install: "@clerk/astro",
    written: ["src/middleware.js", "src/pages/sign-in.astro", "src/pages/sign-up.astro"],
    envFile: ".env",
    publishableKey: "PUBLIC_CLERK_PUBLISHABLE_KEY",
    accountless: true,
  },
  {
    name: "React Router",
    files: { "package.json": pkg({ "react-router": "7.0.0", react: "19.0.0" }) },
    install: "@clerk/react-router",
    written: ["app/routes/sign-in.jsx", "app/routes/sign-up.jsx"],
    envFile: ".env.local",
    publishableKey: "VITE_CLERK_PUBLISHABLE_KEY",
    accountless: true,
  },
  {
    name: "TanStack Start",
    files: { "package.json": pkg({ "@tanstack/react-start": "1.0.0", react: "19.0.0" }) },
    install: "@clerk/tanstack-react-start",
    written: ["src/routes/sign-in.$.jsx", "src/routes/sign-up.$.jsx"],
    envFile: ".env.local",
    publishableKey: "VITE_CLERK_PUBLISHABLE_KEY",
    accountless: true,
  },
  {
    name: "Express",
    files: {
      "package.json": pkg({ express: "4.21.0" }),
      "index.ts": 'import express from "express";\nconst app = express();\napp.listen(3000);\n',
    },
    install: "@clerk/express",
    written: ["index.ts"],
    envFile: ".env.local",
    publishableKey: "CLERK_PUBLISHABLE_KEY",
    accountless: false,
  },
  {
    name: "Fastify",
    files: {
      "package.json": pkg({ fastify: "5.0.0" }),
      "index.ts":
        'import Fastify from "fastify";\nconst app = Fastify();\napp.listen({ port: 3000 });\n',
    },
    install: "@clerk/fastify",
    written: ["index.ts"],
    envFile: ".env.local",
    publishableKey: "CLERK_PUBLISHABLE_KEY",
    accountless: false,
  },
  {
    name: "Expo",
    files: {
      "package.json": pkg({ expo: "52.0.0" }),
      "app/_layout.tsx":
        'import { Stack } from "expo-router";\nexport default function RootLayout() {\n  return <Stack />;\n}\n',
    },
    install: "@clerk/expo",
    written: ["app/_layout.tsx"],
    envFile: ".env.local",
    publishableKey: "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
    accountless: false,
  },
  {
    name: "JavaScript (Vite)",
    files: {
      "package.json": pkg({ vite: "6.0.0" }),
      "tsconfig.json": "{}",
      "src/main.ts": 'import "./style.css";\nconsole.log("app");\n',
    },
    install: "@clerk/clerk-js",
    written: ["src/main.ts"],
    envFile: ".env.local",
    publishableKey: "VITE_CLERK_PUBLISHABLE_KEY",
    accountless: false,
  },
];

describe("clerk init", () => {
  describe.each(FRAMEWORKS)("in an existing $name project", (framework) => {
    it.effect("installs the SDK, scaffolds, links the app, and pulls its keys", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(framework.files);

        const result = yield* init(
          { app: APP.application_id },
          { mode: "agent", apiKey: "ak_test", onPath: ["npm"] },
        );

        succeeded(result);
        expect(commandLines(result.spawned)).toEqual([
          `npm install --ignore-scripts ${framework.install}`,
        ]);
        for (const path of framework.written) {
          expect(world.read(path)).toMatch(/clerk|<Sign(In|Up) \/>/i);
        }
        const env = world.read(framework.envFile);
        expect(env).toContain(`${framework.publishableKey}=pk_test_linked\n`);
        expect(env).toContain(`${framework.secretKey ?? "CLERK_SECRET_KEY"}=sk_test_linked\n`);
        expect(world.profiles()).toEqual({ [world.project]: LINKED_PROFILE });
        expect(result.stage).toBe("done");
      }),
    );

    it.effect(
      framework.accountless
        ? "an unauthenticated agent gets accountless keys"
        : "an unauthenticated agent gets manual setup steps",
      () =>
        Effect.gen(function* () {
          const { world, init, captured } = yield* setup;
          world.write(framework.files);

          const result = yield* init({}, { mode: "agent", onPath: ["npm"] });

          succeeded(result);
          expect(created(result)).toBe(framework.accountless ? 1 : 0);
          const env = world.read(framework.envFile) ?? "";
          if (framework.accountless) {
            expect(env).toContain(
              `${framework.publishableKey}=${ACCOUNTLESS_APP.publishable_key}\n`,
            );
            expect(env).toContain(
              `${framework.secretKey ?? "CLERK_SECRET_KEY"}=${ACCOUNTLESS_APP.secret_key}\n`,
            );
            expect(captured.err).toContain(
              `Your app is ready with development keys in ${framework.envFile}.`,
            );
          } else {
            expect(env).not.toContain(framework.publishableKey);
            expect(captured.err).toContain("clerk init --app <app_id>");
          }
          expect(signedInThroughBrowser(result)).toBe(false);
          expect(result.stage).toBe("done");
        }),
    );
  });

  describe("accountless setup", () => {
    it.effect("writes the claim breadcrumb and gitignores it", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init({}, { mode: "agent", onPath: ["npm"] });

        succeeded(result);
        expect(JSON.parse(world.read(".clerk/keyless.json")!)).toMatchObject({
          claimToken: "claim_tok",
        });
        expect(world.read(".gitignore")).toContain(".clerk/\n");
      }),
    );

    it.effect("--template creates the application from the template, for the framework", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init({ template: "b2b-saas" }, { mode: "agent" });

        const request = result.requests.find(
          (r) => r.url === `${BAPI_URL}/v1/accountless_applications`,
        );
        expect(request?.body).toBe("source=cli&template=b2b-saas");
        expect(request?.headers["clerk-framework"]).toBe("next");
      }),
    );

    it.effect.each<[string, () => Response, string]>([
      [
        "a refusal",
        () => new Response("{}", { status: 500 }),
        "Could not set up development keys.",
      ],
      [
        "a response that isn't an application",
        () => new Response("[]", { status: 200 }),
        "Could not set up development keys.",
      ],
    ])("%s warns and finishes the rest of init", ([, response, warning]) =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init(
          {},
          {
            mode: "agent",
            respond: (r) =>
              r.url === `${BAPI_URL}/v1/accountless_applications` ? response() : undefined,
          },
        );

        succeeded(result);
        expect(captured.err).toContain(
          `${warning} Run \`clerk auth login\` then \`clerk link\` to connect your app manually.`,
        );
        expect(world.read(".clerk/keyless.json")).toBeUndefined();
        expect(result.stage).toBe("done");
      }),
    );

    describe("an application without its keys", () => {
      const message = (field: string) =>
        `Clerk returned an incomplete keyless application (missing ${field}). No keys were written to .env.local. Try again, or run \`clerk init\` with an account.`;
      /** {@link setup}, with `partial`: a run that gets an accountless app with only `body`'s keys. */
      const setupPartial = Effect.map(setup, (world) => ({
        ...world,
        partial: (body: Record<string, string>) => (mode: "agent" | "human") =>
          world.init(mode === "human" ? { accountless: true, yes: true } : {}, {
            mode,
            respond: (r) =>
              r.url === `${BAPI_URL}/v1/accountless_applications`
                ? new Response(JSON.stringify({ ...body, claim_url: ACCOUNTLESS_APP.claim_url }))
                : undefined,
          }),
      }));
      const cases = [
        ["publishable_key", { secret_key: ACCOUNTLESS_APP.secret_key }],
        ["secret_key", { publishable_key: ACCOUNTLESS_APP.publishable_key }],
        ["publishable_key and secret_key", {}],
      ] as const;

      it.effect.each<(typeof cases)[number]>(cases)(
        "missing %s, agent mode reports the JSON error envelope and writes no keys",
        ([field, body]) =>
          Effect.gen(function* () {
            const { world, captured, partial } = yield* setupPartial;
            world.write(NEXT_PROJECT);

            const result = yield* partial(body)("agent");
            captured.clear();
            const exitCode = reportError(new CommandFailure(result.error!), false);

            expect(exitCode).toBe(EXIT_CODE.GENERAL);
            expect(JSON.parse(captured.err.trim())).toEqual({
              error: { code: ERROR_CODE.KEYLESS_APP_INCOMPLETE, message: message(field) },
            });
            expect(world.read(".env.local")).not.toMatch(/PUBLISHABLE_KEY|SECRET_KEY/);
            expect(world.read(".clerk/keyless.json")).toBeUndefined();
          }),
      );

      it.effect.each<(typeof cases)[number]>(cases)(
        "missing %s, human mode prints the error and writes no keys",
        ([field, body]) =>
          Effect.gen(function* () {
            const { world, captured, partial } = yield* setupPartial;
            world.write(NEXT_PROJECT);

            const result = yield* partial(body)("human");
            captured.clear();
            const exitCode = reportError(new CommandFailure(result.error!), false);

            expect(asCliFailure(result.error).code).toBe(ERROR_CODE.KEYLESS_APP_INCOMPLETE);
            expect(exitCode).toBe(EXIT_CODE.GENERAL);
            expect(captured.err).toContain(message(field));
            expect(captured.err).not.toContain("Could not set up development keys");
            expect(world.read(".env.local")).not.toMatch(/PUBLISHABLE_KEY|SECRET_KEY/);
            expect(world.read(".clerk/keyless.json")).toBeUndefined();
          }),
      );
    });

    it.effect("a response without a claim URL still writes the keys, then warns", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write(NEXT_PROJECT);
        const { claim_url: _claimUrl, ...keysOnly } = ACCOUNTLESS_APP;

        const result = yield* init(
          {},
          {
            mode: "agent",
            respond: (r) =>
              r.url === `${BAPI_URL}/v1/accountless_applications`
                ? new Response(JSON.stringify(keysOnly), { status: 200 })
                : undefined,
          },
        );

        succeeded(result);
        const env = world.read(".env.local") ?? "";
        expect(env).toContain(
          `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=${ACCOUNTLESS_APP.publishable_key}\n`,
        );
        expect(env).toContain(`CLERK_SECRET_KEY=${ACCOUNTLESS_APP.secret_key}\n`);
        expect(captured.err).toContain(
          "Could not set up development keys. Run `clerk auth login` then `clerk link` to connect your app manually.",
        );
        expect(world.read(".clerk/keyless.json")).toBeUndefined();
        expect(result.stage).toBe("done");
      }),
    );

    it.effect("--template implies --accountless for a signed-in user", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init({ template: "b2b-saas", yes: true }, { session: "valid" });

        succeeded(result);
        expect(created(result)).toBe(1);
        expect(signedInThroughBrowser(result)).toBe(false);
        expect(linked(result)).toBe(false);
        expect(world.read(".env.local")).toContain("pk_test_accountless");
      }),
    );

    it.effect("--template implies --accountless with CLERK_PLATFORM_API_KEY set", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init({ template: "b2b-saas" }, { mode: "agent", apiKey: "ak_test" });

        succeeded(result);
        expect(created(result)).toBe(1);
        expect(linked(result)).toBe(false);
      }),
    );

    it.effect("--template in agent mode ignores a linked profile, like --accountless", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init(
          { template: "b2b-saas" },
          { mode: "agent", session: "valid", profiles: { [world.project]: LINKED_PROFILE } },
        );

        succeeded(result);
        expect(created(result)).toBe(1);
        expect(linked(result)).toBe(false);
      }),
    );

    it.effect("--template still creates the app when the project is already set up", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write(SET_UP_NEXT_PROJECT);

        const result = yield* init({ template: "b2b-saas" }, { mode: "agent" });

        succeeded(result);
        expect(created(result)).toBe(1);
        expect(captured.err).not.toContain("Clerk is already set up in this project.");
      }),
    );

    it.effect("--accountless takes precedence over a signed-in user", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init({ accountless: true, yes: true }, { session: "valid" });

        succeeded(result);
        expect(created(result)).toBe(1);
        expect(linked(result)).toBe(false);
      }),
    );

    it.effect("--accountless on a framework without accountless support is a usage error", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(VUE_PROJECT);

        const result = yield* init({ accountless: true }, { mode: "agent" });

        expect(result.error).toMatchObject({ kind: "cli" });
        expect(result.error?.message).toContain("--accountless is not supported for Vue");
        expect(asCliFailure(result.error).exitCode).toBe(EXIT_CODE.USAGE);
        expect(created(result)).toBe(0);
      }),
    );

    it.effect("deprecated --keyless behaves as --accountless and warns", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init({ keyless: true }, { mode: "agent" });

        expect(created(result)).toBe(1);
        expect(captured.err).toContain("`--keyless` is deprecated. Use `--accountless` instead.");
      }),
    );
  });

  describe("an unclaimed accountless application that already exists", () => {
    it.effect("an agent keeps it without prompting or minting a new one", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write({ ...NEXT_PROJECT, ".clerk/keyless.json": EXISTING_BREADCRUMB });

        const result = yield* init({}, { mode: "agent" });

        succeeded(result);
        expect(created(result)).toBe(0);
        expect(result.prompted).toEqual([]);
        expect(captured.err).toContain(
          "This project already has an unclaimed accountless application (keys in .env.local).",
        );
      }),
    );

    it.effect("-y keeps it without prompting", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write({ ...NEXT_PROJECT, ".clerk/keyless.json": EXISTING_BREADCRUMB });

        const result = yield* init({ accountless: true, yes: true });

        expect(created(result)).toBe(0);
        expect(result.prompted.filter((m) => m.includes("Replace"))).toEqual([]);
      }),
    );

    it.effect("a human is asked first, and declining keeps it", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write({ ...NEXT_PROJECT, ".clerk/keyless.json": EXISTING_BREADCRUMB });

        const result = yield* init({ accountless: true }, { confirms: [true, false, false] });

        succeeded(result);
        expect(result.prompted[1]).toBe(
          "This project already has an unclaimed accountless application (created 2026-01-01T00:00:00.000Z). Replace it with a new one?",
        );
        expect(created(result)).toBe(0);
      }),
    );

    it.effect("a human who confirms gets a fresh one", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write({ ...NEXT_PROJECT, ".clerk/keyless.json": EXISTING_BREADCRUMB });

        const result = yield* init({ accountless: true }, { confirms: [true, true, false] });

        expect(created(result)).toBe(1);
        expect(JSON.parse(world.read(".clerk/keyless.json")!)).toMatchObject({
          claimToken: "claim_tok",
        });
      }),
    );

    it.effect(
      "an application the SDK minted for itself counts too, and the prompt names its file",
      () =>
        Effect.gen(function* () {
          const { world, init } = yield* setup;
          world.write({
            ...NEXT_PROJECT,
            ".clerk/.tmp/keyless.json": JSON.stringify({
              publishableKey: "pk_sdk",
              secretKey: "sk_sdk",
            }),
          });

          const result = yield* init({ accountless: true }, { confirms: [true, false, false] });

          expect(result.prompted[1]).toBe(
            "This project already has an unclaimed accountless application (minted by its Clerk SDK in `.clerk/.tmp/keyless.json`). Replace it with a new one?",
          );
          expect(created(result)).toBe(0);
        }),
    );

    it.effect("--fresh mints a new one without asking, even for an agent", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write({ ...NEXT_PROJECT, ".clerk/keyless.json": EXISTING_BREADCRUMB });

        const result = yield* init({ fresh: true }, { mode: "agent" });

        expect(created(result)).toBe(1);
        expect(result.prompted).toEqual([]);
      }),
    );
  });

  describe("flags", () => {
    it.effect.each<[string, InitOptions, string]>([
      [
        "--accountless --login",
        { accountless: true, login: true },
        "--accountless and --login cannot be combined.",
      ],
      [
        "--keyless --login",
        { keyless: true, login: true },
        "--accountless and --login cannot be combined.",
      ],
      [
        "--accountless --app",
        { accountless: true, app: "app_abc" },
        "--accountless cannot be combined with --app",
      ],
      [
        "--template --login",
        { template: "b2b-saas", login: true },
        "--template applies to accountless applications",
      ],
      [
        "--fresh --login",
        { fresh: true, login: true },
        "--fresh applies to accountless applications",
      ],
      [
        "--starter --json for a web app",
        { starter: true, json: true, framework: "next" },
        "--json works with --starter only for a new iOS, macOS, or Android app",
      ],
      [
        "--starter --dry-run",
        { starter: true, dryRun: true, framework: "ios" },
        "--dry-run works on an existing project, not with --starter.",
      ],
      [
        "--starter --xcode-target",
        { starter: true, framework: "ios", xcodeTarget: "App" },
        "--xcode-target selects an existing Xcode project and can't be combined with --starter.",
      ],
      [
        "--team-id without --starter",
        { teamId: "TEAM123456" },
        "--team-id applies to a new app with --starter.",
      ],
      [
        "--android-sdk core --prebuilt-auth-ui",
        { androidSdk: "core", prebuiltAuthUi: true },
        "--prebuilt-auth-ui needs clerk-android-ui",
      ],
      [
        "--starter --android-module",
        { starter: true, framework: "android", androidModule: "app" },
        "--android-module selects an existing Android project and can't be combined with --starter.",
      ],
      [
        "--google-client-id without --sign-in-with-google",
        { googleClientId: "id.apps.googleusercontent.com" },
        "--google-client-id and --google-client-secret-file apply with --sign-in-with-google.",
      ],
      [
        "--dry-run --google-client-secret-file",
        { dryRun: true, signInWithGoogle: true, googleClientSecretFile: "secret.json" },
        "--dry-run never configures Sign in with Google",
      ],
      [
        "--android-fingerprint that isn't SHA-256",
        { androidFingerprint: ["AB:CD"] },
        "--android-fingerprint must be a SHA-256 signing certificate fingerprint",
      ],
      ["--dry-run --app", { dryRun: true, app: "app_test" }, "--dry-run never signs in"],
      [
        "--template --dry-run",
        { template: "b2b-saas", dryRun: true },
        "--dry-run never signs in or changes your Clerk application",
      ],
      [
        "--template --app",
        { template: "b2b-saas", app: "app_abc" },
        "--template applies to accountless applications and cannot be combined with --app.",
      ],
      [
        "--relink without --app",
        { relink: true },
        "--relink applies with --app: it lets it replace a link to a different application.",
      ],
      ["--app-id-prefix short", { appIdPrefix: "short" }, "--app-id-prefix must be"],
      [
        "--apple-sdk core --prebuilt-auth-ui",
        { appleSdk: "core", prebuiltAuthUi: true },
        "--prebuilt-auth-ui needs ClerkKitUI",
      ],
    ])("%s is rejected before anything runs", ([, options, message]) =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init(options);

        expect(result.error?.message).toContain(message);
        expect(asCliFailure(result.error).exitCode).toBe(EXIT_CODE.USAGE);
        expect(result.spawned).toEqual([]);
        expect(result.requests).toEqual([]);
        expect(result.stage).toBe("flags");
      }),
    );

    it.effect("an agent's --login while signed out is a usage error", () =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init({ login: true }, { mode: "agent" });

        expect(result.error?.message).toContain("--login requires an interactive terminal");
        expect(result.stage).toBe("flags");
      }),
    );

    it.effect("an agent's --login validates the stored session instead of trusting it", () =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init({ login: true }, { mode: "agent", session: "rejected" });

        expect(result.error?.message).toContain("--login requires an interactive terminal");
      }),
    );

    it.effect.each<[string, Record<string, string>, InitOptions, string]>([
      [
        "--dry-run for React",
        FRAMEWORKS[1]!.files,
        { dryRun: true },
        "--dry-run isn't supported for React yet.",
      ],
      [
        "--json for React",
        FRAMEWORKS[1]!.files,
        { json: true },
        "--json isn't supported for React yet.",
      ],
      [
        "--apple-sdk for React",
        FRAMEWORKS[1]!.files,
        { appleSdk: "ui" },
        "--apple-sdk applies only to iOS (Swift) projects.",
      ],
    ])("%s is rejected for a web framework", ([, files, options, message]) =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(files);

        const result = yield* init(options);

        expect(result.error?.message).toBe(message);
      }),
    );

    it.effect.each<[InitOptions, string]>([
      [{ json: true }, "--json needs an existing project, and none was detected here."],
      [
        { xcodeTarget: "MyApp" },
        "--xcode-target needs an existing project, and none was detected here.",
      ],
      [
        { dryRun: true, json: true },
        "--dry-run, --json need an existing project, and none was detected here.",
      ],
    ])("%o never bootstraps a new project", ([options, message]) =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init(options);

        expect(result.error?.message).toBe(message);
        expect(asCliFailure(result.error).code).toBe(ERROR_CODE.FRAMEWORK_UNDETECTED);
        expect(result.spawned).toEqual([]);
      }),
    );

    it.effect("an Apple-only flag on a web --framework stops before any project is created", () =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init({ framework: "react", xcodeTarget: "MyApp" });

        expect(result.error?.message).toBe("--xcode-target applies only to iOS (Swift) projects.");
        expect(result.prompted).toEqual([]);
        expect(result.spawned).toEqual([]);
      }),
    );

    describe("--template and --fresh when the run isn't accountless", () => {
      it.effect("--fresh with an API key names the authenticated flow", () =>
        Effect.gen(function* () {
          const { world, init } = yield* setup;
          world.write(NEXT_PROJECT);

          const result = yield* init({ fresh: true }, { mode: "agent", apiKey: "ak_test" });

          expect(result.error?.message).toContain(
            "--fresh only applies to accountless applications",
          );
        }),
      );

      it.effect.each<["human" | "agent"]>([["human"], ["agent"]])(
        "--template on a framework without accountless support says so (%s)",
        ([mode]) =>
          Effect.gen(function* () {
            const { world, init } = yield* setup;
            world.write(VUE_PROJECT);

            const result = yield* init(
              { template: "b2b-saas", yes: true },
              { mode, apiKey: "ak_test" },
            );

            expect(result.error?.message).toBe(
              "--template only applies to accountless applications, but this framework does not support accountless setup; drop --template.",
            );
          }),
      );
    });
  });

  describe("signing in and linking", () => {
    it.effect("a human without credentials signs in through the browser, then links", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init(
          {},
          { search: async () => APP.application_id, confirms: [true, false], onPath: ["npm"] },
        );

        succeeded(result);
        expect(signedInThroughBrowser(result)).toBe(true);
        expect(captured.err).toContain("Logged in as test@example.com");
        // Login's own next steps are left out mid-init.
        expect(captured.err).not.toContain("Run `clerk init` to set up Clerk");
        expect(world.read(".env.local")).toContain(
          "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_linked",
        );
        expect(created(result)).toBe(0);
      }),
    );

    it.effect(
      "an existing project stays authenticated even when not signed in (no accountless default)",
      () =>
        Effect.gen(function* () {
          const { world, init } = yield* setup;
          world.write(NEXT_PROJECT);

          const result = yield* init(
            { yes: true },
            { search: async () => APP.application_id, onPath: ["npm"] },
          );

          succeeded(result);
          expect(signedInThroughBrowser(result)).toBe(true);
          expect(linked(result)).toBe(true);
          expect(created(result)).toBe(0);
          expect(world.profiles()).toEqual({ [world.project]: LINKED_PROFILE });
        }),
    );

    it.effect("an env pull that is init's last step leaves one closing bracket", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init(
          { app: APP.application_id, yes: true, skills: false },
          { session: "valid", onPath: ["npm"] },
        );

        succeeded(result);
        const err = Bun.stripANSI(captured.err);
        expect(err.slice(err.indexOf("┌  Pulling environment variables"))).toBe(
          "┌  Pulling environment variables\n\n\n" +
            "│\n\n" +
            "◇  Pulling env vars from development instance\n\n\n" +
            "│  Environment variables written to .env.local\n" +
            "│\n└  Done\n\n",
        );
      }),
    );

    it.effect("a signed-in human links without signing in again", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init(
          { app: APP.application_id, yes: true },
          { session: "valid", onPath: ["npm"] },
        );

        succeeded(result);
        expect(signedInThroughBrowser(result)).toBe(false);
        expect(captured.err).toContain("Logged in as test@example.com");
        expect(world.profiles()).toEqual({ [world.project]: LINKED_PROFILE });
      }),
    );

    // As main did: only an email reads as signed in for the label, so a
    // session whose userinfo has none signs in again.
    it.effect("a signed-in human whose userinfo has no email signs in again", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init(
          { app: APP.application_id, yes: true },
          {
            session: "valid",
            onPath: ["npm"],
            respond: (request) =>
              new URL(request.url).pathname === "/oauth/userinfo"
                ? jsonResponse({ sub: "user_1" })
                : undefined,
          },
        );

        succeeded(result);
        expect(signedInThroughBrowser(result)).toBe(true);
        expect(captured.err).not.toContain("Logged in as undefined ·");
      }),
    );

    it.effect("an already-linked project reports the link instead of linking again", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init(
          { yes: true },
          { apiKey: "ak_test", profiles: { [world.project]: LINKED_PROFILE } },
        );

        succeeded(result);
        expect(captured.err).toContain(`Using API key · Linked to ${APP.application_id}`);
      }),
    );

    it.effect("an authenticated agent creates and links an application named for the project", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init({}, { mode: "agent", session: "valid" });

        succeeded(result);
        const create = result.requests.find(
          (r) => r.method === "POST" && new URL(r.url).pathname === "/v1/platform/applications",
        );
        expect(JSON.parse(create!.body)).toMatchObject({ name: "web" });
        expect(created(result)).toBe(0);
      }),
    );

    it.effect("an agent's linked profile is the app it pulls keys for", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init(
          {},
          { mode: "agent", session: "valid", profiles: { [world.project]: LINKED_PROFILE } },
        );

        succeeded(result);
        expect(captured.err).toContain(
          `Logged in as test@example.com · Linked to ${APP.application_id}`,
        );
        expect(requestLines(result.requests)).not.toContain("POST /v1/platform/applications");
        expect(world.read(".env.local")).toContain("pk_test_linked");
      }),
    );

    it.effect("an agent whose stored session doesn't validate falls back to accountless keys", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init({}, { mode: "agent", session: "rejected" });

        succeeded(result);
        expect(created(result)).toBe(1);
        expect(signedInThroughBrowser(result)).toBe(false);
      }),
    );

    it.effect("an agent with --login and a valid session runs the authenticated flow", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init({ login: true }, { mode: "agent", session: "valid" });

        succeeded(result);
        expect(created(result)).toBe(0);
        expect(world.read(".env.local")).toContain("pk_test_linked");
      }),
    );

    it.effect("an agent with --app and no credentials signs in", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init({ app: APP.application_id }, { mode: "agent" });

        expect(signedInThroughBrowser(result)).toBe(true);
      }),
    );

    describe("an agent's --app naming another application", () => {
      const OTHER_PROFILE = { ...LINKED_PROFILE, appId: "app_A", appName: "Web" };

      /** A Git repository at the project root, linked to app_A through its Git directory. */
      const inLinkedRepository = (world: InitWorld): InitScenario => ({
        mode: "agent",
        session: "valid",
        profiles: { [join(world.project, ".git")]: OTHER_PROFILE },
        spawn: (command) => {
          if (command.command !== "git") return undefined;
          if (command.args[0] === "rev-parse")
            return { stdout: `${world.project}\n${join(world.project, ".git")}\n` };
          return { exitCode: 1 };
        },
      });

      it.effect("stops before relinking the repository", () =>
        Effect.gen(function* () {
          const { world, init } = yield* setup;
          world.write(NEXT_PROJECT);

          const result = yield* init({ app: APP.application_id }, inLinkedRepository(world));

          expect(result.error?.message).toBe(
            `${world.project} is linked to Web (app_A). Linking it to ${APP.application_id} switches every Clerk CLI command in ${world.project} to ${APP.application_id}. Rerun with --relink to switch it, or pass --app app_A to keep the current link.`,
          );
          expect(asCliFailure(result.error).exitCode).toBe(EXIT_CODE.USAGE);
          expect(linked(result)).toBe(false);
        }),
      );

      it.effect("--relink switches it", () =>
        Effect.gen(function* () {
          const { world, init } = yield* setup;
          world.write(NEXT_PROJECT);

          const result = yield* init(
            { app: APP.application_id, relink: true },
            inLinkedRepository(world),
          );

          succeeded(result);
          expect(linked(result)).toBe(true);
        }),
      );

      it.effect("a folder's own link outside a repository is replaced only for that folder", () =>
        Effect.gen(function* () {
          const { world, init } = yield* setup;
          world.write(NEXT_PROJECT);

          const result = yield* init(
            { app: APP.application_id },
            { mode: "agent", session: "valid", profiles: { [world.project]: OTHER_PROFILE } },
          );

          expect(result.error?.message).toContain(
            `${world.project} is linked to Web (app_A). Linking it to ${APP.application_id}`,
          );
        }),
      );

      it.effect("a link it wouldn't replace links as before", () =>
        Effect.gen(function* () {
          const { world, init } = yield* setup;
          world.write(NEXT_PROJECT);

          const result = yield* init(
            { app: APP.application_id },
            { mode: "agent", session: "valid", profiles: { [world.project]: LINKED_PROFILE } },
          );

          succeeded(result);
        }),
      );

      it.effect("a project init generates in a blank directory is checked before linking", () =>
        Effect.gen(function* () {
          const { world, init } = yield* setup;
          const repository = inLinkedRepository(world);
          const newProject = join(world.project, "my-clerk-next-app");

          const result = yield* init(
            { framework: "next", app: APP.application_id },
            {
              ...repository,
              onPath: ["npm"],
              spawn: (command, written) =>
                repository.spawn!(command, written) ?? nextGenerator(command, written),
            },
          );

          // Checked as the generated project itself, which the repository's link covers.
          expect(commandLines(result.spawned)[0]).toContain("create-next-app@latest");
          expect(world.read("my-clerk-next-app/package.json")).toBeDefined();
          expect(result.error?.message).toBe(
            `${world.project} is linked to Web (app_A). Linking it to ${APP.application_id} switches every Clerk CLI command in ${world.project} to ${APP.application_id}. Rerun with --relink to switch it, or pass --app app_A to keep the current link.`,
          );
          expect(linked(result)).toBe(false);
          expect(world.profiles()).not.toHaveProperty(newProject);
        }),
      );

      it.effect("a new --starter app is checked before anything is written", () =>
        Effect.gen(function* () {
          const { world, init } = yield* setup;
          const result = yield* init(
            { starter: true, framework: "next", app: APP.application_id },
            inLinkedRepository(world),
          );

          expect(result.error?.message).toBe(
            `${world.project} is linked to Web (app_A). Linking a new app here to ${APP.application_id} switches every Clerk CLI command in ${world.project} to ${APP.application_id}. Rerun with --relink to switch it, pass --app app_A to share its application, or create the new app outside this repository.`,
          );
          expect(commandLines(result.spawned)).toEqual([]);
        }),
      );
    });
  });

  describe("scaffolding", () => {
    it.effect("a human is shown the plan and asked to proceed", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init(
          { app: APP.application_id },
          { apiKey: "ak_test", confirms: [true, false] },
        );

        succeeded(result);
        expect(result.prompted[0]).toBe("Proceed?");
        expect(captured.err).toContain("clerk init will make the following changes:");
      }),
    );

    it.effect("declining the plan writes nothing and stops at the scaffold stage", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init(
          { app: APP.application_id },
          { apiKey: "ak_test", confirms: [false] },
        );

        expect(result.error).toMatchObject({ kind: "abort" });
        expect(world.read("middleware.ts")).toBeUndefined();
        expect(result.stage).toBe("scaffold");
      }),
    );

    it.effect("a re-run on a set-up project skips keys and skills", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write(VUE_PROJECT);
        const scenario: InitScenario = { mode: "agent", apiKey: "ak_test", onPath: ["npm", "npx"] };
        yield* init({ app: APP.application_id }, scenario);
        // As the first run's SDK install would have left it.
        world.write({
          "package.json": pkg({ vue: "3.5.0", vite: "6.0.0", "@clerk/vue": "1.0.0" }),
        });
        captured.clear();

        const result = yield* init({}, scenario);

        succeeded(result);
        expect(captured.err).toContain("Clerk is already set up in this project.");
        expect(commandLines(result.spawned)).toEqual([]);
        expect(requestLines(result.requests)).toEqual([]);
        expect(result.stage).toBe("already_set_up");
      }),
    );

    it.effect("an SDK that is already installed isn't installed again", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write({ ...NEXT_PROJECT, "package.json": SET_UP_NEXT_PROJECT["package.json"] });

        const result = yield* init({}, { mode: "agent", onPath: ["npm"] });

        expect(commandLines(result.spawned)).toEqual([]);
        expect(captured.err).toContain("@clerk/nextjs is already installed");
      }),
    );

    it.effect("--pm overrides the lockfile's package manager", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write({ ...NEXT_PROJECT, "bun.lock": "" });

        const result = yield* init({ pm: "pnpm" }, { mode: "agent", onPath: ["pnpm", "bun"] });

        expect(commandLines(result.spawned)[0]).toBe(
          "pnpm add --ignore-pnpmfile --ignore-scripts @clerk/nextjs",
        );
      }),
    );

    it.effect("a package manager that isn't installed warns with the manual command", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write({ ...NEXT_PROJECT, "yarn.lock": "" });

        const result = yield* init({}, { mode: "agent" });

        succeeded(result);
        expect(captured.err).toContain(
          "yarn is not installed (detected from lockfile — install yarn or switch package managers). Install manually: yarn add --ignore-scripts @clerk/nextjs",
        );
      }),
    );

    it.effect("a failed SDK install warns and carries on", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init(
          {},
          {
            mode: "agent",
            onPath: ["npm"],
            spawn: (c) => (c.command === "npm" ? { exitCode: 1 } : undefined),
          },
        );

        succeeded(result);
        expect(captured.err).toContain(
          "Failed to install @clerk/nextjs. Install manually: npm install --ignore-scripts @clerk/nextjs",
        );
      }),
    );

    it.effect("a package manager that can't be spawned warns with the missing executable", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init(
          {},
          {
            mode: "agent",
            onPath: ["npm"],
            spawn: (c) => (c.command === "npm" ? { notFound: true } : undefined),
          },
        );

        succeeded(result);
        expect(captured.err).toContain(
          'Failed to spawn npm install --ignore-scripts: Executable not found in $PATH: "npm". Install manually: npm install --ignore-scripts @clerk/nextjs',
        );
      }),
    );

    it.effect("uncommitted changes are pointed out before writing", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write(NEXT_PROJECT);

        yield* init(
          {},
          {
            mode: "agent",
            spawn: (c) =>
              c.command === "git" && c.args[0] === "status"
                ? { stdout: " M app/page.tsx\n" }
                : undefined,
          },
        );

        expect(captured.err).toContain("You have uncommitted changes");
      }),
    );

    it.effect("the written files are formatted with the project's formatter", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write({
          ...NEXT_PROJECT,
          "package.json": pkg({ next: "15.0.0", react: "19.0.0", prettier: "3.0.0" }),
        });

        const result = yield* init({}, { mode: "agent", onPath: ["npm", "npx"] });

        const format = commandLines(result.spawned).find((line) => line.includes("prettier"));
        expect(
          format?.startsWith("npx --package prettier@latest -- prettier --ignore-unknown --write "),
        ).toBe(true);
        expect(format).toContain("middleware.ts");
      }),
    );

    it.effect("issues in the project are reported after writing", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        world.write({
          ...NEXT_PROJECT,
          "lib/auth.ts": 'import NextAuth from "next-auth";\n',
        });

        yield* init({}, { mode: "agent" });

        expect(captured.out).toContain("NextAuth import still in use");
      }),
    );

    it.effect("a project file the scan can't read fails the run after writing", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write({ ...NEXT_PROJECT, "lib/locked.ts": "export {};\n" });
        const locked = join(world.project, "lib/locked.ts");

        const result = yield* init({}, { mode: "agent", unreadable: [locked] });

        expect(world.read("middleware.ts")).toBeDefined();
        expect(result.error?.kind).toBe("unexpected");
        expect(result.error?.message).toBe(
          `PermissionDenied: FileSystem.readFileString (${locked})`,
        );
      }),
    );

    it.effect("a native framework skips the npm install and skills but still pulls keys", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(ANDROID_PROJECT);

        const result = yield* init(
          { app: APP.application_id },
          { mode: "agent", apiKey: "ak_test", onPath: ["npm", "npx"] },
        );

        succeeded(result);
        expect(commandLines(result.spawned)).toEqual([]);
        expect(world.read(".env")).toContain("CLERK_PUBLISHABLE_KEY=pk_test_linked");
      }),
    );

    it.effect("--framework android in a directory without package.json doesn't bootstrap", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write({ "README.md": "# app\n" });

        const result = yield* init(
          { framework: "android", app: APP.application_id },
          { mode: "agent", apiKey: "ak_test" },
        );

        // Native setup runs on what's there instead: with no Gradle module, it falls back to the key.
        succeeded(result);
        expect(result.spawned.filter((c) => c.command !== "git")).toEqual([]);
        expect(world.read(".env")).toContain("CLERK_PUBLISHABLE_KEY=pk_test_linked");
      }),
    );
  });

  // React's whole run, pinned exactly so the scaffolder's move onto the
  // platform file system can't change what a user sees.
  describe("in a React (Vite) project", () => {
    const MANUAL_KEY_STEPS = [
      "",
      "  Set up Clerk for React:",
      "    React requires API keys — set them up manually:",
      "    clerk init --app <app_id>",
      "    clerk env pull",
      "",
      "No package runner found on PATH (looked for bunx, npx, pnpm, yarn). Install one and run `npx skills add <source>` manually.",
    ];
    const ENV_STEP =
      "Ensure VITE_CLERK_PUBLISHABLE_KEY is set in your .env.local (pulled via `clerk env pull`)";

    it.effect(
      "an agent's run wraps the entry in ClerkProvider and prints the manual key steps",
      () =>
        Effect.gen(function* () {
          const { world, init, captured, err } = yield* setup;
          world.write(REACT_PROJECT);

          const result = yield* init({}, { mode: "agent", onPath: ["npm"] });

          succeeded(result);
          expect(world.read("src/main.tsx")).toBe(
            [
              'import { ClerkProvider } from "@clerk/react";',
              'import { createRoot } from "react-dom/client";',
              'import App from "./App";',
              'createRoot(document.getElementById("root")!).render(<ClerkProvider afterSignOutUrl="/">',
              "      <App />",
              "    </ClerkProvider>);",
              "",
            ].join("\n"),
          );
          expect(captured.out).toBe("");
          expect(err()).toBe(
            [
              "",
              "Detected React",
              "",
              "Installing @clerk/react for React...",
              "",
              "clerk init will make the following changes:",
              "",
              "  MODIFY  src/main.tsx — Add ClerkProvider import and wrap app root",
              "",
              "  After scaffolding, you'll need to:",
              `  • ${ENV_STEP}`,
              "",
              "",
              "✓ Clerk has been set up in your project",
              "",
              "  ~ src/main.tsx",
              "",
              ...MANUAL_KEY_STEPS,
            ].join("\n"),
          );
          expect(commandLines(result.spawned)).toEqual([
            "npm install --ignore-scripts @clerk/react",
          ]);
          expect(requestLines(result.requests)).toEqual([]);
          expect(result.stage).toBe("done");
        }),
    );

    it.effect("a human is shown the plan before the entry is written", () =>
      Effect.gen(function* () {
        const { world, init, err } = yield* setup;
        world.write(REACT_PROJECT);

        const result = yield* init(
          { app: APP.application_id },
          { apiKey: "ak_test", confirms: [true, false], onPath: ["npm"] },
        );

        succeeded(result);
        expect(result.prompted[0]).toBe("Proceed?");
        expect(err()).toContain(
          [
            "│  clerk init will make the following changes:",
            "│  ",
            "│    MODIFY  src/main.tsx — Add ClerkProvider import and wrap app root",
            "│  ",
            "│    After scaffolding, you'll need to:",
            `│    • ${ENV_STEP}`,
          ].join("\n"),
        );
        expect(err()).toContain(
          [
            "│  ✓ Clerk has been set up in your project",
            "│  ",
            "│    ~ src/main.tsx",
            `│     → ${ENV_STEP}`,
          ].join("\n"),
        );
        expect(world.read("src/main.tsx")).toContain('<ClerkProvider afterSignOutUrl="/">');
        expect(result.stage).toBe("done");
      }),
    );

    it.effect("an entry that already has ClerkProvider is left alone", () =>
      Effect.gen(function* () {
        const { world, init, err } = yield* setup;
        const entry = 'import { ClerkProvider } from "@clerk/react";\n';
        world.write({ ...REACT_PROJECT, "src/main.tsx": entry });

        const result = yield* init({}, { mode: "agent", onPath: ["npm"] });

        succeeded(result);
        expect(world.read("src/main.tsx")).toBe(entry);
        expect(err()).toBe(
          [
            "",
            "Detected React",
            "",
            "Installing @clerk/react for React...",
            "",
            "No files to scaffold, but:",
            `  • ${ENV_STEP}`,
            ...MANUAL_KEY_STEPS,
          ].join("\n"),
        );
        expect(result.stage).toBe("done");
      }),
    );

    it.effect("a project without an entry file is told to add ClerkProvider itself", () =>
      Effect.gen(function* () {
        const { world, init, err } = yield* setup;
        world.write({ "package.json": REACT_PROJECT["package.json"] });

        const result = yield* init({}, { mode: "agent", onPath: ["npm"] });

        succeeded(result);
        expect(err()).toBe(
          [
            "",
            "Detected React",
            "",
            "Installing @clerk/react for React...",
            "",
            "No files to scaffold, but:",
            "  • Wrap your app root with <ClerkProvider> from @clerk/react in your entry file (e.g., main.tsx). See: https://clerk.com/docs/react/getting-started/quickstart",
            `  • ${ENV_STEP}`,
            ...MANUAL_KEY_STEPS,
          ].join("\n"),
        );
        expect(result.stage).toBe("done");
      }),
    );

    it.effect(
      "an entry file that can't be read fails with the system error at the scaffold stage",
      () =>
        Effect.gen(function* () {
          const { world, init, err } = yield* setup;
          world.write({ "package.json": REACT_PROJECT["package.json"], "src/main.jsx": "" });
          const entry = join(world.project, "src/main.jsx");

          const result = yield* init({}, { mode: "agent", onPath: ["npm"], unreadable: [entry] });

          expect(result.error).toEqual({
            kind: "unexpected",
            message: `PermissionDenied: FileSystem.readFileString (${entry})`,
          });
          expect(err()).toBe("\nDetected React\n\nInstalling @clerk/react for React...");
          expect(result.stage).toBe("scaffold");
        }),
    );

    it.effect.each([
      [{ dryRun: true }, "--dry-run isn't supported for React yet."],
      [{ json: true }, "--json isn't supported for React yet."],
    ] satisfies [InitOptions, string][])(
      "%o is a usage error before anything runs",
      ([options, message]) =>
        Effect.gen(function* () {
          const { world, init, captured } = yield* setup;
          world.write(REACT_PROJECT);

          const result = yield* init(options, { mode: "agent", onPath: ["npm"] });

          expect(result.error).toEqual({
            kind: "cli",
            message,
            code: ERROR_CODE.USAGE_ERROR,
            exitCode: EXIT_CODE.USAGE,
          });
          expect(captured.out).toBe("");
          expect(captured.err).toBe("");
          expect(result.spawned.filter((c) => c.command !== "git")).toEqual([]);
          expect(world.read("src/main.tsx")).toBe(REACT_PROJECT["src/main.tsx"]);
          expect(result.stage).toBe("detect");
        }),
    );

    describe("telemetry", () => {
      it.effect("a completed run is a success at done", () =>
        Effect.gen(function* () {
          const { world, init } = yield* setup;
          world.write(REACT_PROJECT);

          const { payload } = yield* recordTelemetry(init({}, { mode: "agent", onPath: ["npm"] }));

          expect({
            outcome: payload.outcome,
            stage: payload.stage,
            error_code: payload.error_code,
          }).toEqual({ outcome: "success", stage: "done", error_code: null });
        }),
      );
    });
  });

  // Next.js's whole run, pinned exactly so the scaffolders' move onto the
  // platform file system can't change what a user sees.
  describe("in a Next.js project", () => {
    const LAYOUT = [
      "export default function RootLayout({ children }) {",
      "  return (",
      '    <html lang="en">',
      "      <body>{children}</body>",
      "    </html>",
      "  );",
      "}",
      "",
    ].join("\n");
    const APP_PROJECT = {
      "package.json": pkg({ next: "15.0.0", react: "19.0.0" }),
      "tsconfig.json": "{}",
      "app/layout.tsx": LAYOUT,
    };
    const MIDDLEWARE_CONFIG = [
      "export const config = {",
      "  matcher: [",
      '    "/((?!_next|[^?]*\\\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",',
      '    "/(api|trpc)(.*)",',
      "  ],",
      "};",
      "",
    ];
    const MIDDLEWARE = [
      'import { clerkMiddleware } from "@clerk/nextjs/server";',
      "",
      "export default clerkMiddleware();",
      "",
      ...MIDDLEWARE_CONFIG,
    ].join("\n");
    const WRAPPED_LAYOUT = [
      'import { ClerkProvider } from "@clerk/nextjs";',
      "export default function RootLayout({ children }) {",
      "  return (",
      '    <html lang="en">',
      "      <body>",
      "        <ClerkProvider>",
      "          {children}",
      "        </ClerkProvider>",
      "      </body>",
      "    </html>",
      "  );",
      "}",
      "",
    ].join("\n");
    // App Router pages wrap the component in Suspense; Pages Router pages don't.
    const SIGN_IN_PAGE = [
      'import { SignIn } from "@clerk/nextjs";',
      'import { Suspense } from "react";',
      "",
      "export default function SignInPage() {",
      "  return (",
      '    <div style={{ display: "flex", minHeight: "100vh", alignItems: "center", justifyContent: "center" }}>',
      "      <Suspense>",
      "        <SignIn />",
      "      </Suspense>",
      "    </div>",
      "  );",
      "}",
      "",
    ].join("\n");
    const PAGES_SIGN_IN_PAGE = [
      'import { SignIn } from "@clerk/nextjs";',
      "",
      "export default function SignInPage() {",
      "  return (",
      '    <div style={{ display: "flex", minHeight: "100vh", alignItems: "center", justifyContent: "center" }}>',
      "      <SignIn />",
      "    </div>",
      "  );",
      "}",
      "",
    ].join("\n");
    const ROUTE_ENV = [
      "NEXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in",
      "NEXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up",
      "NEXT_PUBLIC_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL=/",
      "NEXT_PUBLIC_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL=/",
      "",
    ].join("\n");
    const APP_ROUTER_STEP =
      "Routes are public by default — protect pages, Route Handlers, and Server Actions individually with `await auth.protect()`. See: https://clerk.com/docs/reference/nextjs/auth";
    const PAGES_ROUTER_STEP =
      "Routes are public by default — protect pages and API routes individually with `getAuth()`. See: https://clerk.com/docs/reference/nextjs/pages-router/get-auth";
    const detected = (variant: string) => [
      "",
      `Detected Next.js (${variant})`,
      "",
      "Installing @clerk/nextjs for Next.js...",
      "",
    ];
    const ACCOUNTLESS_KEYS = [
      "Environment variables written to .env.local",
      "",
      "  Your app is ready with development keys in .env.local.",
      "  When you're ready, run clerk auth login and your app will be claimed automatically.",
      "",
      "",
      "No package runner found on PATH (looked for bunx, npx, pnpm, yarn). Install one and run `npx skills add <source>` manually.",
    ];
    /** The plan preview and the outro for `lines` of planned changes. */
    const planned = (step: string, lines: [preview: string, outro: string][]) => [
      "clerk init will make the following changes:",
      "",
      ...lines.map(([preview]) => `  ${preview}`),
      "",
      "  After scaffolding, you'll need to:",
      `  • ${step}`,
      "",
      "",
      "✓ Clerk has been set up in your project",
      "",
      ...lines.map(([, outro]) => `  ${outro}`),
      "",
    ];

    /** {@link setup}, with `run`: an agent's run with npm on PATH. */
    const setupRun = Effect.map(setup, (world) => ({
      ...world,
      run: () => world.init({}, { mode: "agent", onPath: ["npm"] }),
    }));

    it.effect(
      "an App Router project gets middleware, a wrapped layout, auth pages, and route vars",
      () =>
        Effect.gen(function* () {
          const { world, captured, err, run } = yield* setupRun;
          world.write(APP_PROJECT);

          const result = yield* run();

          succeeded(result);
          expect(world.read("middleware.ts")).toBe(MIDDLEWARE);
          expect(world.read("app/layout.tsx")).toBe(WRAPPED_LAYOUT);
          expect(world.read("app/sign-in/[[...sign-in]]/page.tsx")).toBe(SIGN_IN_PAGE);
          expect(world.read("app/sign-up/[[...sign-up]]/page.tsx")).toContain("<SignUp />");
          expect(world.read(".env.local")).toBe(
            `${ROUTE_ENV}\n# Clerk\nNEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_accountless\nCLERK_SECRET_KEY=sk_test_accountless\n`,
          );
          expect(captured.out).toBe("");
          expect(err()).toBe(
            [
              ...detected("app-router"),
              ...planned(APP_ROUTER_STEP, [
                ["CREATE  middleware.ts", "+ middleware.ts"],
                [
                  "MODIFY  app/layout.tsx — Add ClerkProvider import and wrap body contents",
                  "~ app/layout.tsx",
                ],
                [
                  "CREATE  app/sign-in/[[...sign-in]]/page.tsx",
                  "+ app/sign-in/[[...sign-in]]/page.tsx",
                ],
                [
                  "CREATE  app/sign-up/[[...sign-up]]/page.tsx",
                  "+ app/sign-up/[[...sign-up]]/page.tsx",
                ],
                ["MODIFY  .env.local — Add sign-in/sign-up route env vars", "~ .env.local"],
              ]),
              ...ACCOUNTLESS_KEYS,
            ].join("\n"),
          );
          expect(commandLines(result.spawned)).toEqual([
            "npm install --ignore-scripts @clerk/nextjs",
          ]);
          expect(requestLines(result.requests)).toEqual([ACCOUNTLESS_REQUEST]);
          expect(result.stage).toBe("done");
        }),
    );

    it.effect(
      "a JavaScript Pages Router project under src/ gets src/ files and a created _app",
      () =>
        Effect.gen(function* () {
          const { world, err, run } = yield* setupRun;
          world.write({
            "package.json": pkg({ next: "14.2.0", react: "18.0.0" }),
            "src/pages/index.jsx": "export default function Home() {}\n",
          });

          const result = yield* run();

          succeeded(result);
          expect(world.read("src/middleware.js")).toBe(MIDDLEWARE);
          expect(world.read("src/pages/_app.jsx")).toBe(
            [
              'import { ClerkProvider } from "@clerk/nextjs";',
              "",
              "export default function MyApp({ Component, pageProps }) {",
              "  return (",
              "    <ClerkProvider {...pageProps}>",
              "      <Component {...pageProps} />",
              "    </ClerkProvider>",
              "  );",
              "}",
              "",
            ].join("\n"),
          );
          expect(world.read("src/pages/sign-in/[[...sign-in]].jsx")).toBe(PAGES_SIGN_IN_PAGE);
          expect(err()).toBe(
            [
              ...detected("pages-router"),
              ...planned(PAGES_ROUTER_STEP, [
                ["CREATE  src/middleware.js", "+ src/middleware.js"],
                ["CREATE  src/pages/_app.jsx", "+ src/pages/_app.jsx"],
                [
                  "CREATE  src/pages/sign-in/[[...sign-in]].jsx",
                  "+ src/pages/sign-in/[[...sign-in]].jsx",
                ],
                [
                  "CREATE  src/pages/sign-up/[[...sign-up]].jsx",
                  "+ src/pages/sign-up/[[...sign-up]].jsx",
                ],
                ["MODIFY  .env.local — Add sign-in/sign-up route env vars", "~ .env.local"],
              ]),
              ...ACCOUNTLESS_KEYS,
            ].join("\n"),
          );
          expect(result.stage).toBe("done");
        }),
    );

    it.effect("Next.js 16 gets proxy.ts instead of middleware.ts", () =>
      Effect.gen(function* () {
        const { world, err, run } = yield* setupRun;
        world.write({
          ...APP_PROJECT,
          "package.json": pkg({ next: "16.0.0", react: "19.0.0" }),
        });

        const result = yield* run();

        succeeded(result);
        expect(world.read("proxy.ts")).toBe(MIDDLEWARE);
        expect(world.read("middleware.ts")).toBeUndefined();
        expect(err()).toContain("  CREATE  proxy.ts\n");
        expect(err()).toContain("  + proxy.ts\n");
        expect(result.stage).toBe("done");
      }),
    );

    it.effect("a next-intl project gets composed middleware and auth pages under its locale", () =>
      Effect.gen(function* () {
        const { world, err, run } = yield* setupRun;
        world.write({
          ...APP_PROJECT,
          "package.json": pkg({ next: "15.0.0", react: "19.0.0", "next-intl": "4.0.0" }),
          "app/[locale]/layout.tsx": LAYOUT,
          "i18n/routing.ts": "export const routing = {};\n",
        });

        const result = yield* run();

        succeeded(result);
        expect(world.read("middleware.ts")).toBe(
          [
            'import { clerkMiddleware } from "@clerk/nextjs/server";',
            'import createMiddleware from "next-intl/middleware";',
            'import { routing } from "./i18n/routing";',
            "",
            "const intlMiddleware = createMiddleware(routing);",
            "",
            "export default clerkMiddleware(async (auth, request) => {",
            "  return intlMiddleware(request);",
            "});",
            "",
            ...MIDDLEWARE_CONFIG,
          ].join("\n"),
        );
        expect(world.read("app/[locale]/sign-in/[[...sign-in]]/page.tsx")).toBe(SIGN_IN_PAGE);
        expect(world.read("app/sign-in/[[...sign-in]]/page.tsx")).toBeUndefined();
        expect(err()).toBe(
          [
            ...detected("app-router"),
            ...planned(APP_ROUTER_STEP, [
              ["CREATE  middleware.ts", "+ middleware.ts"],
              [
                "MODIFY  app/layout.tsx — Add ClerkProvider import and wrap body contents",
                "~ app/layout.tsx",
              ],
              [
                "CREATE  app/[locale]/sign-in/[[...sign-in]]/page.tsx",
                "+ app/[locale]/sign-in/[[...sign-in]]/page.tsx",
              ],
              [
                "CREATE  app/[locale]/sign-up/[[...sign-up]]/page.tsx",
                "+ app/[locale]/sign-up/[[...sign-up]]/page.tsx",
              ],
              ["MODIFY  .env.local — Add sign-in/sign-up route env vars", "~ .env.local"],
            ]),
            ...ACCOUNTLESS_KEYS,
          ].join("\n"),
        );
        expect(result.stage).toBe("done");
      }),
    );

    it.effect("a project that already has Clerk's files has nothing scaffolded", () =>
      Effect.gen(function* () {
        const { world, err, run } = yield* setupRun;
        const existing = {
          "app/layout.tsx": 'import { ClerkProvider } from "@clerk/nextjs";\n',
          "middleware.ts":
            'import { clerkMiddleware } from "@clerk/nextjs/server";\nexport default clerkMiddleware();\n',
          "app/sign-in/[[...sign-in]]/page.tsx": "export default function Page() {}\n",
          "app/sign-up/[[...sign-up]]/page.tsx": "export default function Page() {}\n",
        };
        world.write({ ...APP_PROJECT, ...existing, ".env.local": ROUTE_ENV });

        const result = yield* run();

        succeeded(result);
        const left = Object.keys(existing).map((path) => [path, world.read(path)]);
        expect(Object.fromEntries(left)).toEqual(existing);
        expect(err()).toBe(
          [
            ...detected("app-router"),
            "No files to scaffold, but:",
            `  • ${APP_ROUTER_STEP}`,
            ...ACCOUNTLESS_KEYS,
          ].join("\n"),
        );
        expect(result.stage).toBe("done");
      }),
    );

    it.effect("a new project's layout gets the starter auth header", () =>
      Effect.gen(function* () {
        const { world, init, err } = yield* setup;
        const result = yield* init(
          { framework: "next", yes: true, name: "shop" },
          {
            mode: "agent",
            spawn: generator("create-next-app@latest", APP_PROJECT),
            onPath: ["npm"],
          },
        );

        succeeded(result);
        expect(world.read("shop/app/layout.tsx")).toBe(
          [
            'import { ClerkProvider, Show, SignInButton, SignUpButton, UserButton } from "@clerk/nextjs";',
            'import { Suspense } from "react";',
            "export default function RootLayout({ children }) {",
            "  return (",
            '    <html lang="en">',
            "      <body>",
            "        <ClerkProvider>",
            '          <header style={{ display: "flex", height: "64px", alignItems: "center", justifyContent: "flex-end", gap: "16px", borderBottom: "1px solid #e5e7eb", padding: "0 16px" }}>',
            "            <Suspense>",
            '              <Show when="signed-out">',
            "                <SignInButton />",
            "                <SignUpButton />",
            "              </Show>",
            '              <Show when="signed-in">',
            "                <UserButton />",
            "              </Show>",
            "            </Suspense>",
            "          </header>",
            "          {children}",
            "        </ClerkProvider>",
            "      </body>",
            "    </html>",
            "  );",
            "}",
            "",
          ].join("\n"),
        );
        expect(err()).toContain(
          "  MODIFY  app/layout.tsx — Add ClerkProvider, wrap body contents, and add auth header\n",
        );
        expect(result.stage).toBe("done");
      }),
    );
  });

  describe("agent skills", () => {
    it.effect("an agent installs them unattended through the project's runner", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init({}, { mode: "agent", onPath: ["npx"] });

        const skills = result.spawned.find((c) => c.args.includes("skills@latest"));
        expect(skills).toMatchObject({ command: "npx", cwd: world.project });
        expect(skills?.args).toContain("clerk-nextjs-patterns");
        expect(skills?.args.slice(-2)).toEqual(["-y", "-g"]);
        expect(result.stage).toBe("done");
      }),
    );

    it.effect("a human is asked first and can decline", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init(
          { app: APP.application_id },
          { apiKey: "ak_test", confirms: [true, false], onPath: ["npx"] },
        );

        expect(result.prompted.at(-1)).toBe(
          "Install agent skills? (clerk-cli + core + features + nextjs-patterns)",
        );
        expect(result.spawned.some((c) => c.args.includes("skills@latest"))).toBe(false);
      }),
    );

    it.effect("--no-skills skips them", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init({ skills: false }, { mode: "agent", onPath: ["npx"] });

        expect(result.spawned.some((c) => c.args.includes("skills@latest"))).toBe(false);
        expect(result.stage).toBe("done");
      }),
    );
  });

  describe("starting a new project", () => {
    it.effect("a blank directory offers to create one, then sets up accountless keys", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        const result = yield* init(
          {},
          {
            confirms: [true, false],
            search: async ({ message }) => (message === "Which framework?" ? "next" : "npm"),
            texts: ["my-app"],
            spawn: nextGenerator,
            onPath: ["npm"],
          },
        );

        succeeded(result);
        const projectDir = join(world.project, "my-app");
        expect(result.prompted.slice(0, 4)).toEqual([
          "No project detected. Would you like to create a new one?",
          "Which framework?",
          "Which package manager?",
          "Project name:",
        ]);
        expect(result.spawned.filter((c) => c.command !== "git")).toEqual([
          {
            command: "npx",
            args: ["create-next-app@latest", "my-app", "--yes", "--skip-install", "--disable-git"],
            cwd: world.project,
          },
          { command: "npm", args: ["install", "--ignore-scripts"], cwd: projectDir },
          {
            command: "npm",
            args: ["install", "--ignore-scripts", "@clerk/nextjs"],
            cwd: projectDir,
          },
        ]);
        expect(world.read("my-app/.env.local")).toContain(
          `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=${ACCOUNTLESS_APP.publishable_key}`,
        );
        // Bootstrapping is consent, so the scaffold isn't confirmed again.
        expect(result.prompted).not.toContain("Proceed?");
        expect(captured.err).toContain("cd my-app");
        expect(captured.err).toContain(
          "clerk auth login  (when you're ready to connect your Clerk account)",
        );
      }),
    );

    it.effect("declining to create one aborts", () =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init({}, { confirms: [false] });

        expect(result.error).toMatchObject({ kind: "abort" });
        expect(result.spawned.filter((c) => c.command !== "git")).toEqual([]);
        expect(result.stage).toBe("bootstrap");
      }),
    );

    it.effect("a non-empty directory with no framework is an error, not a bootstrap", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write({ "package.json": pkg({ lodash: "4.0.0" }) });

        const result = yield* init();

        expect(result.error?.message).toBe(
          "Could not detect a framework. Install the appropriate Clerk SDK manually: https://clerk.com/docs",
        );
        expect(asCliFailure(result.error).code).toBe(ERROR_CODE.FRAMEWORK_UNDETECTED);
        expect(result.prompted).toEqual([]);
      }),
    );

    it.effect("--framework in a blank directory bootstraps that framework without asking", () =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init(
          { framework: "next", yes: true },
          { spawn: nextGenerator, onPath: ["pnpm"] },
        );

        succeeded(result);
        expect(result.prompted).toEqual([]);
        // `-y` picks the first package manager on PATH, and the next free name.
        expect(commandLines(result.spawned)[0]).toBe(
          "pnpm dlx create-next-app@latest my-clerk-next-app --yes --skip-install --disable-git",
        );
        // `-y` while signed out keeps the accountless default for a new project.
        expect(signedInThroughBrowser(result)).toBe(false);
        expect(created(result)).toBe(1);
      }),
    );

    it.effect("--pm and --name are used as given", () =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init(
          { framework: "next", yes: true, pm: "bun", name: "shop" },
          { spawn: nextGenerator, onPath: ["bun", "bunx"] },
        );

        succeeded(result);
        expect(commandLines(result.spawned)[0]).toBe(
          "bunx create-next-app@latest shop --yes --skip-install --disable-git",
        );
      }),
    );

    it.effect("--pm and --name answer their prompts at a terminal", () =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init(
          { framework: "next", pm: "bun", name: "shop" },
          { confirms: [true, false], spawn: nextGenerator, onPath: ["bun", "bunx"] },
        );

        succeeded(result);
        expect(result.prompted).not.toContain("Which package manager?");
        expect(result.prompted).not.toContain("Project name:");
        expect(commandLines(result.spawned)[0]).toBe(
          "bunx create-next-app@latest shop --yes --skip-install --disable-git",
        );
      }),
    );

    it.effect.each([[true], [false]])(
      "a --name that is taken keeps project_dir_exists (--yes: %j)",
      ([yes]) =>
        Effect.gen(function* () {
          const { world, init } = yield* setup;
          world.write({ "shop/notes.txt": "" });

          const result = yield* init(
            { framework: "next", pm: "bun", name: "shop", yes },
            { confirms: [true], spawn: nextGenerator, onPath: ["bun", "bunx"] },
          );

          expect(result.error?.message).toBe(
            "Directory 'shop' already exists. Pick a different name or remove it first.",
          );
          expect(asCliFailure(result.error).code).toBe("project_dir_exists");
          expect(result.spawned.filter((c) => c.command !== "git")).toEqual([]);
        }),
    );

    it.effect("--framework answers the framework picker, and the other prompts still ask", () =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init(
          { framework: "next" },
          {
            confirms: [true, false],
            search: async () => "npm",
            texts: ["my-app"],
            spawn: nextGenerator,
            onPath: ["npm"],
          },
        );

        succeeded(result);
        expect(result.prompted.slice(0, 3)).toEqual([
          "No project detected. Would you like to create a new one?",
          "Which package manager?",
          "Project name:",
        ]);
        expect(commandLines(result.spawned)[0]).toBe(
          "npx create-next-app@latest my-app --yes --skip-install --disable-git",
        );
      }),
    );

    const NEEDS_FRAMEWORK =
      "Non-interactive mode requires --framework for new projects. Example: clerk init --starter --framework next";
    const JSON_NEEDS_NATIVE_FRAMEWORK =
      "--json works with --starter only for a new iOS, macOS, or Android app: add --framework ios, --framework macos, or --framework android.";

    it.effect.each([
      ["a blank directory", {}, NEEDS_FRAMEWORK],
      ["--starter", { starter: true }, NEEDS_FRAMEWORK],
      ["--starter with --json", { starter: true, json: true }, JSON_NEEDS_NATIVE_FRAMEWORK],
    ] satisfies [string, InitOptions, string][])(
      "%s in agent mode without --framework is a usage error naming it, without prompting",
      ([, options, message]) =>
        Effect.gen(function* () {
          const { init, captured } = yield* setup;
          const result = yield* init(options, { mode: "agent", onPath: ["npm"] });

          expect(result.error).toEqual({
            kind: "cli",
            message,
            code: ERROR_CODE.USAGE_ERROR,
            exitCode: EXIT_CODE.USAGE,
          });
          expect(result.prompted).toEqual([]);
          expect(captured.out).toBe("");
          expect(result.spawned.filter((c) => c.command !== "git")).toEqual([]);
        }),
    );

    it.effect("-y without --framework is a usage error", () =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init({ yes: true });

        expect(result.error?.message).toBe(
          "Non-interactive mode requires --framework for new projects. Example: clerk init --starter --framework next",
        );
        expect(result.stage).toBe("bootstrap");
      }),
    );

    it.effect("an existing directory name skips to the next free one", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write({ "my-clerk-next-app/README.md": "" });

        const result = yield* init(
          { starter: true, framework: "next" },
          { mode: "agent", spawn: nextGenerator, onPath: ["npm", "npx"] },
        );

        succeeded(result);
        expect(commandLines(result.spawned)[0]).toContain(
          "create-next-app@latest my-clerk-next-app-2",
        );
      }),
    );

    it.effect("an explicit --name that exists is an error", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write({ "shop/README.md": "" });

        const result = yield* init({ framework: "next", yes: true, name: "shop" });

        expect(result.error?.message).toBe(
          "Directory 'shop' already exists. Pick a different name or remove it first.",
        );
        expect(asCliFailure(result.error).code).toBe(ERROR_CODE.PROJECT_DIR_EXISTS);
      }),
    );

    it.effect("a generator that fails stops at the bootstrap stage", () =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init(
          { framework: "next", yes: true },
          { onPath: ["npm"], spawn: (c) => (c.command === "npx" ? { exitCode: 1 } : undefined) },
        );

        expect(result.error?.message).toBe("Project generation failed (exit code 1).");
        expect(asCliFailure(result.error).code).toBe(ERROR_CODE.GENERATOR_FAILED);
        expect(result.stage).toBe("bootstrap");
      }),
    );

    it.effect("a generator runner that isn't installed names the missing executable", () =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init(
          { framework: "next", yes: true, pm: "pnpm" },
          { spawn: (c) => (c.command === "pnpm" ? { notFound: true } : undefined) },
        );

        expect(result.error).toMatchObject({
          kind: "unexpected",
          message: 'Executable not found in $PATH: "pnpm"',
        });
        expect(result.stage).toBe("bootstrap");
      }),
    );

    it.effect("a generator that leaves no package.json is an error", () =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init({ framework: "next", yes: true });

        expect(result.error?.message).toBe("Generator did not create a package.json.");
      }),
    );

    it.effect("a framework without a starter can't be bootstrapped", () =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init({ framework: "express", yes: true });

        expect(
          result.error?.message.startsWith("Bootstrap is not supported for Express. Supported:"),
        ).toBe(true);
        expect(asCliFailure(result.error).code).toBe(ERROR_CODE.BOOTSTRAP_UNSUPPORTED);
      }),
    );

    it.effect("--starter in a directory with a package.json asks before overwriting", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write({ "package.json": pkg({ lodash: "4.0.0" }) });

        const result = yield* init({ starter: true }, { confirms: [false] });

        expect(result.prompted).toEqual([
          "This directory already has a package.json. Proceed anyway?",
        ]);
        expect(result.error).toMatchObject({ kind: "abort" });
        expect(result.stage).toBe("bootstrap");
      }),
    );

    it.effect("--starter skips the 'create a new one?' question", () =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init(
          { starter: true, framework: "next" },
          {
            confirms: [false],
            texts: ["my-app"],
            search: async () => "npm",
            spawn: nextGenerator,
            onPath: ["npm"],
          },
        );

        succeeded(result);
        expect(result.prompted.slice(0, 2)).toEqual(["Which package manager?", "Project name:"]);
      }),
    );

    it.effect("an agent's --starter needs no prompts", () =>
      Effect.gen(function* () {
        const { init } = yield* setup;
        const result = yield* init(
          { starter: true, framework: "next" },
          { mode: "agent", spawn: nextGenerator, onPath: ["npm", "npx"] },
        );

        succeeded(result);
        expect(result.prompted).toEqual([]);
        expect(created(result)).toBe(1);
      }),
    );

    it.effect.each<[string, InitScenario]>([
      ["while signed in", { session: "valid" }],
      ["with CLERK_PLATFORM_API_KEY set", { apiKey: "ak_test" }],
    ])(
      "a human bootstrapping %s links the new project instead of creating an accountless app",
      ([, scenario]) =>
        Effect.gen(function* () {
          const { world, init } = yield* setup;
          const result = yield* init(
            { framework: "next", yes: true },
            {
              ...scenario,
              search: async () => APP.application_id,
              spawn: nextGenerator,
              onPath: ["npm"],
            },
          );

          succeeded(result);
          expect(signedInThroughBrowser(result)).toBe(false);
          expect(linked(result)).toBe(true);
          expect(created(result)).toBe(0);
          // The new project is linked, not the parent it was created in.
          expect(world.profiles()).toEqual({
            [join(world.project, "my-clerk-next-app")]: LINKED_PROFILE,
          });
        }),
    );

    it.effect(
      "-y on an unauthenticated bootstrap of a framework without accountless support signs in",
      () =>
        Effect.gen(function* () {
          const { init } = yield* setup;
          const result = yield* init(
            { framework: "vue", yes: true },
            {
              search: async () => APP.application_id,
              spawn: generator("create-vite@latest", VUE_PROJECT),
              onPath: ["npm"],
            },
          );

          succeeded(result);
          expect(signedInThroughBrowser(result)).toBe(true);
          expect(linked(result)).toBe(true);
          expect(created(result)).toBe(0);
        }),
    );

    it.effect(
      "--login on an unauthenticated bootstrap forces sign-in instead of accountless keys",
      () =>
        Effect.gen(function* () {
          const { init } = yield* setup;
          const result = yield* init(
            { framework: "next", yes: true, login: true },
            { search: async () => APP.application_id, spawn: nextGenerator, onPath: ["npm"] },
          );

          succeeded(result);
          expect(signedInThroughBrowser(result)).toBe(true);
          expect(linked(result)).toBe(true);
          expect(created(result)).toBe(0);
        }),
    );

    it.effect("next steps print after skills install, which runs in the new project", () =>
      Effect.gen(function* () {
        const { world, init, captured } = yield* setup;
        const result = yield* init(
          { framework: "next", yes: true },
          { spawn: nextGenerator, onPath: ["npm", "npx"] },
        );

        succeeded(result);
        const skills = result.spawned.find((c) => c.args.includes("skills@latest"));
        expect(skills?.cwd).toBe(join(world.project, "my-clerk-next-app"));
        const lines = [
          "Agent skills installed.",
          "cd my-clerk-next-app",
          "npm run dev",
          "clerk auth login  (when you're ready to connect your Clerk account)",
        ].map((line) => captured.err.indexOf(line));
        expect(lines.every((index) => index >= 0)).toBe(true);
        expect(lines).toEqual(lines.toSorted((a, b) => a - b));
      }),
    );
  });

  describe("telemetry", () => {
    it.effect("a failed link stops at the link stage", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init({ app: "app_missing" }, { mode: "agent", apiKey: "ak_test" });

        expect(result.error).toBeDefined();
        expect(result.stage).toBe("link");
      }),
    );

    it.effect("a failed key pull stops at the keys stage", () =>
      Effect.gen(function* () {
        const { world, init } = yield* setup;
        world.write(NEXT_PROJECT);

        const result = yield* init(
          {},
          {
            mode: "agent",
            apiKey: "ak_test",
            profiles: { [world.project]: { ...LINKED_PROFILE, appId: "app_gone" } },
          },
        );

        expect(result.error).toBeDefined();
        expect(result.stage).toBe("keys");
      }),
    );

    // What the warehouse sees for each way a run can end: the outcome and
    // error code travel on the error, the stage through the telemetry context.
    describe("what each ending records", () => {
      /** {@link setup}, with `recorded`: what a run with `options` and `scenario` records. */
      const setupRecorded = Effect.map(setup, ({ world, init }) => ({
        recorded: (options: InitOptions, scenario: InitScenario) =>
          Effect.gen(function* () {
            world.write(NEXT_PROJECT);
            const { payload } = yield* recordTelemetry(init(options, scenario));
            return {
              outcome: payload.outcome,
              stage: payload.stage,
              error_code: payload.error_code,
            };
          }),
      }));

      it.effect("a completed run is a success at done", () =>
        Effect.gen(function* () {
          const { recorded } = yield* setupRecorded;
          expect(yield* recorded({}, { mode: "agent" })).toEqual({
            outcome: "success",
            stage: "done",
            error_code: null,
          });
        }),
      );

      it.effect("an accountless app that couldn't be created still completes", () =>
        Effect.gen(function* () {
          const { recorded } = yield* setupRecorded;
          const result = yield* recorded(
            {},
            {
              mode: "agent",
              respond: (r) =>
                r.url === `${BAPI_URL}/v1/accountless_applications`
                  ? new Response("{}", { status: 503 })
                  : undefined,
            },
          );

          expect(result).toEqual({ outcome: "success", stage: "done", error_code: null });
        }),
      );

      it.effect("a declined plan is an abort at scaffold", () =>
        Effect.gen(function* () {
          const { recorded } = yield* setupRecorded;
          expect(
            yield* recorded({ app: APP.application_id }, { apiKey: "ak_test", confirms: [false] }),
          ).toEqual({ outcome: "abort", stage: "scaffold", error_code: null });
        }),
      );

      it.effect("a rejected flag combination is a usage error at flags", () =>
        Effect.gen(function* () {
          const { recorded } = yield* setupRecorded;
          expect(yield* recorded({ accountless: true, login: true }, {})).toEqual({
            outcome: "error",
            stage: "flags",
            error_code: "usage_error",
          });
        }),
      );
    });
  });
});

describe("clerk init with a TTY under Codex (GROW-1260)", () => {
  // Codex gives every command a pseudo-terminal, so TTY detection alone read
  // it as a human and `init` blocked on a browser login no one could finish.
  // These leave the mode unforced so the env marker decides it.
  const MODE_ENV_VARS = [...CODEX_ENV_VARS, "CLERK_MODE"];

  /**
   * {@link setup} on a TTY with no agent markers. The mode is read from
   * `process.env` and stdout, outside any layer, so they are stubbed.
   */
  const setupTty = Effect.gen(function* () {
    for (const envVar of MODE_ENV_VARS) vi.stubEnv(envVar, undefined);
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const saved = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
        Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
        return saved;
      }),
      // Under a test runner stdout is a pipe and `isTTY` is not an own property, so
      // the delete branch is the usual path; the restore branch covers a real TTY.
      (saved) =>
        Effect.sync(() => {
          if (saved) Object.defineProperty(process.stdout, "isTTY", saved);
          else delete (process.stdout as { isTTY?: boolean }).isTTY;
        }),
    );
    return yield* setup;
  });

  it.effect(
    "under Codex, an unauthenticated project gets accountless keys without a login or a prompt",
    () =>
      Effect.gen(function* () {
        const { world, init } = yield* setupTty;
        vi.stubEnv("CODEX_THREAD_ID", "thread_123");
        world.write(NEXT_PROJECT);

        const result = yield* init({}, { mode: "detect" });

        succeeded(result);
        expect(created(result)).toBe(1);
        expect(signedInThroughBrowser(result)).toBe(false);
        expect(result.prompted).toEqual([]);
      }),
  );

  it.effect("with no agent markers, the same TTY run is a human run that signs in", () =>
    Effect.gen(function* () {
      const { world, init } = yield* setupTty;
      world.write(NEXT_PROJECT);

      const result = yield* init(
        { app: APP.application_id },
        { mode: "detect", confirms: [true, false] },
      );

      expect(signedInThroughBrowser(result)).toBe(true);
      expect(created(result)).toBe(0);
      // After login's paste-back prompt, which the browser redirect closed.
      expect(result.prompted).toContain("Proceed?");
    }),
  );
});
