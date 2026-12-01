import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Exit } from "effect";
import { _resetMode } from "../../startup/mode.ts";
import { CODEX_ENV_VARS } from "../../startup/env-signals.ts";
import { ERROR_CODE, EXIT_CODE } from "../../startup/errors.ts";
import { CommandFailure } from "../../startup/failure.ts";
import { reportError } from "../../cli-program.ts";
import { isInsideGutter, popPrefix } from "../../startup/log.ts";
import { asCliFailure, jsonResponse, type SpawnedCommand } from "../../test/lib/platform.ts";
import {
  ACCOUNTLESS_APP,
  APP,
  BAPI_URL,
  commandLines,
  type InitScenario,
  type InitWorld,
  LINKED_PROFILE,
  makeInitWorld,
  requestLines,
  runInit,
} from "../../test/lib/init-platform.ts";
import { captureTelemetryPayload, useCaptureLog } from "../../test/lib/stubs.ts";
import { _setConfigDir } from "../../startup/config.ts";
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

let world: InitWorld;
const captured = useCaptureLog();

beforeEach(() => {
  world = makeInitWorld();
});

afterEach(async () => {
  _resetMode();
  await world.cleanup();
});

/**
 * Point the legacy config at a scratch directory for each test. The telemetry
 * capture marks its notice shown there, through the disk rather than the
 * platform, so it can't live in the in-memory world.
 */
function useLegacyConfigDir() {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "clerk-init-config-"));
    _setConfigDir(dir);
  });

  afterEach(async () => {
    _setConfigDir(undefined);
    await rm(dir, { recursive: true, force: true });
  });
}

const init = (options: InitOptions = {}, scenario: InitScenario = {}) =>
  runInit(world, options, scenario);

const succeeded = (result: Awaited<ReturnType<typeof init>>) =>
  expect(result.exit).toStrictEqual(Exit.succeed(undefined));

const created = (result: Awaited<ReturnType<typeof init>>) =>
  requestLines(result.requests).filter((line) => line === ACCOUNTLESS_REQUEST).length;

const signedInThroughBrowser = (result: Awaited<ReturnType<typeof init>>) =>
  requestLines(result.requests).includes(LOGIN_REQUEST);

const linked = (result: Awaited<ReturnType<typeof init>>) =>
  requestLines(result.requests).includes(LINK_REQUEST);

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
    test("installs the SDK, scaffolds, links the app, and pulls its keys", async () => {
      await world.write(framework.files);

      const result = await init(
        { app: APP.application_id },
        { mode: "agent", apiKey: "ak_test", onPath: ["npm"] },
      );

      succeeded(result);
      expect(commandLines(result.spawned)).toEqual([
        `npm install --ignore-scripts ${framework.install}`,
      ]);
      for (const path of framework.written) {
        expect(await world.read(path)).toMatch(/clerk|<Sign(In|Up) \/>/i);
      }
      const env = await world.read(framework.envFile);
      expect(env).toContain(`${framework.publishableKey}=pk_test_linked\n`);
      expect(env).toContain(`${framework.secretKey ?? "CLERK_SECRET_KEY"}=sk_test_linked\n`);
      expect(await world.profiles()).toEqual({ [world.project]: LINKED_PROFILE });
      expect(result.stage).toBe("done");
    });

    test(
      framework.accountless
        ? "an unauthenticated agent gets accountless keys"
        : "an unauthenticated agent gets manual setup steps",
      async () => {
        await world.write(framework.files);

        const result = await init({}, { mode: "agent", onPath: ["npm"] });

        succeeded(result);
        expect(created(result)).toBe(framework.accountless ? 1 : 0);
        const env = (await world.read(framework.envFile)) ?? "";
        if (framework.accountless) {
          expect(env).toContain(`${framework.publishableKey}=${ACCOUNTLESS_APP.publishable_key}\n`);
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
      },
    );
  });

  describe("accountless setup", () => {
    test("writes the claim breadcrumb and gitignores it", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init({}, { mode: "agent", onPath: ["npm"] });

      succeeded(result);
      expect(JSON.parse((await world.read(".clerk/keyless.json"))!)).toMatchObject({
        claimToken: "claim_tok",
      });
      expect(await world.read(".gitignore")).toContain(".clerk/\n");
    });

    test("--template creates the application from the template, for the framework", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init({ template: "b2b-saas" }, { mode: "agent" });

      const request = result.requests.find(
        (r) => r.url === `${BAPI_URL}/v1/accountless_applications`,
      );
      expect(request?.body).toBe("source=cli&template=b2b-saas");
      expect(request?.headers["clerk-framework"]).toBe("next");
    });

    test.each([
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
    ])("%s warns and finishes the rest of init", async (_, response, warning) => {
      await world.write(NEXT_PROJECT);

      const result = await init(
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
      expect(await world.read(".clerk/keyless.json")).toBeUndefined();
      expect(result.stage).toBe("done");
    });

    describe("an application without its keys", () => {
      const message = (field: string) =>
        `Clerk returned an incomplete keyless application (missing ${field}). No keys were written to .env.local. Try again, or run \`clerk init\` with an account.`;
      const partial = (body: Record<string, string>) => (mode: "agent" | "human") =>
        init(mode === "human" ? { accountless: true, yes: true } : {}, {
          mode,
          respond: (r) =>
            r.url === `${BAPI_URL}/v1/accountless_applications`
              ? new Response(JSON.stringify({ ...body, claim_url: ACCOUNTLESS_APP.claim_url }))
              : undefined,
        });
      const cases = [
        ["publishable_key", { secret_key: ACCOUNTLESS_APP.secret_key }],
        ["secret_key", { publishable_key: ACCOUNTLESS_APP.publishable_key }],
        ["publishable_key and secret_key", {}],
      ] as const;

      test.each([...cases])(
        "missing %s, agent mode reports the JSON error envelope and writes no keys",
        async (field, body) => {
          await world.write(NEXT_PROJECT);

          const result = await partial(body)("agent");
          captured.clear();
          const exitCode = reportError(new CommandFailure(result.error!), false);

          expect(exitCode).toBe(EXIT_CODE.GENERAL);
          expect(JSON.parse(captured.err.trim())).toEqual({
            error: { code: ERROR_CODE.KEYLESS_APP_INCOMPLETE, message: message(field) },
          });
          expect(await world.read(".env.local")).not.toMatch(/PUBLISHABLE_KEY|SECRET_KEY/);
          expect(await world.read(".clerk/keyless.json")).toBeUndefined();
        },
      );

      test.each([...cases])(
        "missing %s, human mode prints the error and writes no keys",
        async (field, body) => {
          await world.write(NEXT_PROJECT);

          const result = await partial(body)("human");
          captured.clear();
          const exitCode = reportError(new CommandFailure(result.error!), false);

          expect(asCliFailure(result.error).code).toBe(ERROR_CODE.KEYLESS_APP_INCOMPLETE);
          expect(exitCode).toBe(EXIT_CODE.GENERAL);
          expect(captured.err).toContain(message(field));
          expect(captured.err).not.toContain("Could not set up development keys");
          expect(await world.read(".env.local")).not.toMatch(/PUBLISHABLE_KEY|SECRET_KEY/);
          expect(await world.read(".clerk/keyless.json")).toBeUndefined();
        },
      );
    });

    test("a response without a claim URL still writes the keys, then warns", async () => {
      await world.write(NEXT_PROJECT);
      const { claim_url: _claimUrl, ...keysOnly } = ACCOUNTLESS_APP;

      const result = await init(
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
      const env = (await world.read(".env.local")) ?? "";
      expect(env).toContain(
        `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=${ACCOUNTLESS_APP.publishable_key}\n`,
      );
      expect(env).toContain(`CLERK_SECRET_KEY=${ACCOUNTLESS_APP.secret_key}\n`);
      expect(captured.err).toContain(
        "Could not set up development keys. Run `clerk auth login` then `clerk link` to connect your app manually.",
      );
      expect(await world.read(".clerk/keyless.json")).toBeUndefined();
      expect(result.stage).toBe("done");
    });

    test("--template implies --accountless for a signed-in user", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init({ template: "b2b-saas", yes: true }, { session: "valid" });

      succeeded(result);
      expect(created(result)).toBe(1);
      expect(signedInThroughBrowser(result)).toBe(false);
      expect(linked(result)).toBe(false);
      expect(await world.read(".env.local")).toContain("pk_test_accountless");
    });

    test("--template implies --accountless with CLERK_PLATFORM_API_KEY set", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init({ template: "b2b-saas" }, { mode: "agent", apiKey: "ak_test" });

      succeeded(result);
      expect(created(result)).toBe(1);
      expect(linked(result)).toBe(false);
    });

    test("--template in agent mode ignores a linked profile, like --accountless", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init(
        { template: "b2b-saas" },
        { mode: "agent", session: "valid", profiles: { [world.project]: LINKED_PROFILE } },
      );

      succeeded(result);
      expect(created(result)).toBe(1);
      expect(linked(result)).toBe(false);
    });

    test("--template still creates the app when the project is already set up", async () => {
      await world.write(SET_UP_NEXT_PROJECT);

      const result = await init({ template: "b2b-saas" }, { mode: "agent" });

      succeeded(result);
      expect(created(result)).toBe(1);
      expect(captured.err).not.toContain("Clerk is already set up in this project.");
    });

    test("--accountless takes precedence over a signed-in user", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init({ accountless: true, yes: true }, { session: "valid" });

      succeeded(result);
      expect(created(result)).toBe(1);
      expect(linked(result)).toBe(false);
    });

    test("--accountless on a framework without accountless support is a usage error", async () => {
      await world.write(VUE_PROJECT);

      const result = await init({ accountless: true }, { mode: "agent" });

      expect(result.error).toMatchObject({ kind: "cli" });
      expect(result.error?.message).toContain("--accountless is not supported for Vue");
      expect(asCliFailure(result.error).exitCode).toBe(EXIT_CODE.USAGE);
      expect(created(result)).toBe(0);
    });

    test("deprecated --keyless behaves as --accountless and warns", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init({ keyless: true }, { mode: "agent" });

      expect(created(result)).toBe(1);
      expect(captured.err).toContain("`--keyless` is deprecated. Use `--accountless` instead.");
    });
  });

  describe("an unclaimed accountless application that already exists", () => {
    test("an agent keeps it without prompting or minting a new one", async () => {
      await world.write({ ...NEXT_PROJECT, ".clerk/keyless.json": EXISTING_BREADCRUMB });

      const result = await init({}, { mode: "agent" });

      succeeded(result);
      expect(created(result)).toBe(0);
      expect(result.prompted).toEqual([]);
      expect(captured.err).toContain(
        "This project already has an unclaimed accountless application (keys in .env.local).",
      );
    });

    test("-y keeps it without prompting", async () => {
      await world.write({ ...NEXT_PROJECT, ".clerk/keyless.json": EXISTING_BREADCRUMB });

      const result = await init({ accountless: true, yes: true });

      expect(created(result)).toBe(0);
      expect(result.prompted.filter((m) => m.includes("Replace"))).toEqual([]);
    });

    test("a human is asked first, and declining keeps it", async () => {
      await world.write({ ...NEXT_PROJECT, ".clerk/keyless.json": EXISTING_BREADCRUMB });

      const result = await init({ accountless: true }, { confirms: [true, false, false] });

      succeeded(result);
      expect(result.prompted[1]).toBe(
        "This project already has an unclaimed accountless application (created 2026-01-01T00:00:00.000Z). Replace it with a new one?",
      );
      expect(created(result)).toBe(0);
    });

    test("a human who confirms gets a fresh one", async () => {
      await world.write({ ...NEXT_PROJECT, ".clerk/keyless.json": EXISTING_BREADCRUMB });

      const result = await init({ accountless: true }, { confirms: [true, true, false] });

      expect(created(result)).toBe(1);
      expect(JSON.parse((await world.read(".clerk/keyless.json"))!)).toMatchObject({
        claimToken: "claim_tok",
      });
    });

    test("an application the SDK minted for itself counts too, and the prompt names its file", async () => {
      await world.write({
        ...NEXT_PROJECT,
        ".clerk/.tmp/keyless.json": JSON.stringify({
          publishableKey: "pk_sdk",
          secretKey: "sk_sdk",
        }),
      });

      const result = await init({ accountless: true }, { confirms: [true, false, false] });

      expect(result.prompted[1]).toBe(
        "This project already has an unclaimed accountless application (minted by its Clerk SDK in `.clerk/.tmp/keyless.json`). Replace it with a new one?",
      );
      expect(created(result)).toBe(0);
    });

    test("--fresh mints a new one without asking, even for an agent", async () => {
      await world.write({ ...NEXT_PROJECT, ".clerk/keyless.json": EXISTING_BREADCRUMB });

      const result = await init({ fresh: true }, { mode: "agent" });

      expect(created(result)).toBe(1);
      expect(result.prompted).toEqual([]);
    });
  });

  describe("flags", () => {
    test.each<[string, InitOptions, string]>([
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
    ])("%s is rejected before anything runs", async (_, options, message) => {
      const result = await init(options);

      expect(result.error?.message).toContain(message);
      expect(asCliFailure(result.error).exitCode).toBe(EXIT_CODE.USAGE);
      expect(result.spawned).toEqual([]);
      expect(result.requests).toEqual([]);
      expect(result.stage).toBe("flags");
    });

    test("an agent's --login while signed out is a usage error", async () => {
      const result = await init({ login: true }, { mode: "agent" });

      expect(result.error?.message).toContain("--login requires an interactive terminal");
      expect(result.stage).toBe("flags");
    });

    test("an agent's --login validates the stored session instead of trusting it", async () => {
      const result = await init({ login: true }, { mode: "agent", session: "rejected" });

      expect(result.error?.message).toContain("--login requires an interactive terminal");
    });

    test.each<[string, Record<string, string>, InitOptions, string]>([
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
    ])("%s is rejected for a web framework", async (_, files, options, message) => {
      await world.write(files);

      const result = await init(options);

      expect(result.error?.message).toBe(message);
    });

    test.each<[InitOptions, string]>([
      [{ json: true }, "--json needs an existing project, and none was detected here."],
      [
        { xcodeTarget: "MyApp" },
        "--xcode-target needs an existing project, and none was detected here.",
      ],
      [
        { dryRun: true, json: true },
        "--dry-run, --json need an existing project, and none was detected here.",
      ],
    ])("%o never bootstraps a new project", async (options, message) => {
      const result = await init(options);

      expect(result.error?.message).toBe(message);
      expect(asCliFailure(result.error).code).toBe(ERROR_CODE.FRAMEWORK_UNDETECTED);
      expect(result.spawned).toEqual([]);
    });

    test("an Apple-only flag on a web --framework stops before any project is created", async () => {
      const result = await init({ framework: "react", xcodeTarget: "MyApp" });

      expect(result.error?.message).toBe("--xcode-target applies only to iOS (Swift) projects.");
      expect(result.prompted).toEqual([]);
      expect(result.spawned).toEqual([]);
    });

    describe("--template and --fresh when the run isn't accountless", () => {
      test("--fresh with an API key names the authenticated flow", async () => {
        await world.write(NEXT_PROJECT);

        const result = await init({ fresh: true }, { mode: "agent", apiKey: "ak_test" });

        expect(result.error?.message).toContain("--fresh only applies to accountless applications");
      });

      test.each<["human" | "agent"]>([["human"], ["agent"]])(
        "--template on a framework without accountless support says so (%s)",
        async (mode) => {
          await world.write(VUE_PROJECT);

          const result = await init(
            { template: "b2b-saas", yes: true },
            { mode, apiKey: "ak_test" },
          );

          expect(result.error?.message).toBe(
            "--template only applies to accountless applications, but this framework does not support accountless setup; drop --template.",
          );
        },
      );
    });
  });

  describe("signing in and linking", () => {
    test("a human without credentials signs in through the browser, then links", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init(
        {},
        { search: async () => APP.application_id, confirms: [true, false], onPath: ["npm"] },
      );

      succeeded(result);
      expect(signedInThroughBrowser(result)).toBe(true);
      expect(captured.err).toContain("Logged in as test@example.com");
      // Login's own next steps are left out mid-init.
      expect(captured.err).not.toContain("Run `clerk init` to set up Clerk");
      expect(await world.read(".env.local")).toContain(
        "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_linked",
      );
      expect(created(result)).toBe(0);
    });

    test("an existing project stays authenticated even when not signed in (no accountless default)", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init(
        { yes: true },
        { search: async () => APP.application_id, onPath: ["npm"] },
      );

      succeeded(result);
      expect(signedInThroughBrowser(result)).toBe(true);
      expect(linked(result)).toBe(true);
      expect(created(result)).toBe(0);
      expect(await world.profiles()).toEqual({ [world.project]: LINKED_PROFILE });
    });

    test("an env pull that is init's last step leaves one closing bracket", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init(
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
    });

    test("a signed-in human links without signing in again", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init(
        { app: APP.application_id, yes: true },
        { session: "valid", onPath: ["npm"] },
      );

      succeeded(result);
      expect(signedInThroughBrowser(result)).toBe(false);
      expect(captured.err).toContain("Logged in as test@example.com");
      expect(await world.profiles()).toEqual({ [world.project]: LINKED_PROFILE });
    });

    // As main did: only an email reads as signed in for the label, so a
    // session whose userinfo has none signs in again.
    test("a signed-in human whose userinfo has no email signs in again", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init(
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
    });

    test("an already-linked project reports the link instead of linking again", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init(
        { yes: true },
        { apiKey: "ak_test", profiles: { [world.project]: LINKED_PROFILE } },
      );

      succeeded(result);
      expect(captured.err).toContain(`Using API key · Linked to ${APP.application_id}`);
    });

    test("an authenticated agent creates and links an application named for the project", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init({}, { mode: "agent", session: "valid" });

      succeeded(result);
      const create = result.requests.find(
        (r) => r.method === "POST" && new URL(r.url).pathname === "/v1/platform/applications",
      );
      expect(JSON.parse(create!.body)).toMatchObject({ name: "web" });
      expect(created(result)).toBe(0);
    });

    test("an agent's linked profile is the app it pulls keys for", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init(
        {},
        { mode: "agent", session: "valid", profiles: { [world.project]: LINKED_PROFILE } },
      );

      succeeded(result);
      expect(captured.err).toContain(
        `Logged in as test@example.com · Linked to ${APP.application_id}`,
      );
      expect(requestLines(result.requests)).not.toContain("POST /v1/platform/applications");
      expect(await world.read(".env.local")).toContain("pk_test_linked");
    });

    test("an agent whose stored session doesn't validate falls back to accountless keys", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init({}, { mode: "agent", session: "rejected" });

      succeeded(result);
      expect(created(result)).toBe(1);
      expect(signedInThroughBrowser(result)).toBe(false);
    });

    test("an agent with --login and a valid session runs the authenticated flow", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init({ login: true }, { mode: "agent", session: "valid" });

      succeeded(result);
      expect(created(result)).toBe(0);
      expect(await world.read(".env.local")).toContain("pk_test_linked");
    });

    test("an agent with --app and no credentials signs in", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init({ app: APP.application_id }, { mode: "agent" });

      expect(signedInThroughBrowser(result)).toBe(true);
    });

    describe("an agent's --app naming another application", () => {
      const OTHER_PROFILE = { ...LINKED_PROFILE, appId: "app_A", appName: "Web" };

      /** A Git repository at the project root, linked to app_A through its Git directory. */
      const inLinkedRepository = (): InitScenario => ({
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

      test("stops before relinking the repository", async () => {
        await world.write(NEXT_PROJECT);

        const result = await init({ app: APP.application_id }, inLinkedRepository());

        expect(result.error?.message).toBe(
          `${world.project} is linked to Web (app_A). Linking it to ${APP.application_id} switches every Clerk CLI command in ${world.project} to ${APP.application_id}. Rerun with --relink to switch it, or pass --app app_A to keep the current link.`,
        );
        expect(asCliFailure(result.error).exitCode).toBe(EXIT_CODE.USAGE);
        expect(linked(result)).toBe(false);
      });

      test("--relink switches it", async () => {
        await world.write(NEXT_PROJECT);

        const result = await init({ app: APP.application_id, relink: true }, inLinkedRepository());

        succeeded(result);
        expect(linked(result)).toBe(true);
      });

      test("a folder's own link outside a repository is replaced only for that folder", async () => {
        await world.write(NEXT_PROJECT);

        const result = await init(
          { app: APP.application_id },
          { mode: "agent", session: "valid", profiles: { [world.project]: OTHER_PROFILE } },
        );

        expect(result.error?.message).toContain(
          `${world.project} is linked to Web (app_A). Linking it to ${APP.application_id}`,
        );
      });

      test("a link it wouldn't replace links as before", async () => {
        await world.write(NEXT_PROJECT);

        const result = await init(
          { app: APP.application_id },
          { mode: "agent", session: "valid", profiles: { [world.project]: LINKED_PROFILE } },
        );

        succeeded(result);
      });

      test("a project init generates in a blank directory is checked before linking", async () => {
        const repository = inLinkedRepository();
        const newProject = join(world.project, "my-clerk-next-app");

        const result = await init(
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
        expect(await world.read("my-clerk-next-app/package.json")).toBeDefined();
        expect(result.error?.message).toBe(
          `${world.project} is linked to Web (app_A). Linking it to ${APP.application_id} switches every Clerk CLI command in ${world.project} to ${APP.application_id}. Rerun with --relink to switch it, or pass --app app_A to keep the current link.`,
        );
        expect(linked(result)).toBe(false);
        expect(await world.profiles()).not.toHaveProperty(newProject);
      });

      test("a new --starter app is checked before anything is written", async () => {
        const result = await init(
          { starter: true, framework: "next", app: APP.application_id },
          inLinkedRepository(),
        );

        expect(result.error?.message).toBe(
          `${world.project} is linked to Web (app_A). Linking a new app here to ${APP.application_id} switches every Clerk CLI command in ${world.project} to ${APP.application_id}. Rerun with --relink to switch it, pass --app app_A to share its application, or create the new app outside this repository.`,
        );
        expect(commandLines(result.spawned)).toEqual([]);
      });
    });
  });

  describe("scaffolding", () => {
    test("a human is shown the plan and asked to proceed", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init(
        { app: APP.application_id },
        { apiKey: "ak_test", confirms: [true, false] },
      );

      succeeded(result);
      expect(result.prompted[0]).toBe("Proceed?");
      expect(captured.err).toContain("clerk init will make the following changes:");
    });

    test("declining the plan writes nothing and stops at the scaffold stage", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init(
        { app: APP.application_id },
        { apiKey: "ak_test", confirms: [false] },
      );

      expect(result.error).toMatchObject({ kind: "abort" });
      expect(await world.read("middleware.ts")).toBeUndefined();
      expect(result.stage).toBe("scaffold");
    });

    test("a re-run on a set-up project skips keys and skills", async () => {
      await world.write(VUE_PROJECT);
      const scenario: InitScenario = { mode: "agent", apiKey: "ak_test", onPath: ["npm", "npx"] };
      await init({ app: APP.application_id }, scenario);
      // As the first run's SDK install would have left it.
      await world.write({
        "package.json": pkg({ vue: "3.5.0", vite: "6.0.0", "@clerk/vue": "1.0.0" }),
      });
      captured.clear();

      const result = await init({}, scenario);

      succeeded(result);
      expect(captured.err).toContain("Clerk is already set up in this project.");
      expect(commandLines(result.spawned)).toEqual([]);
      expect(requestLines(result.requests)).toEqual([]);
      expect(result.stage).toBe("already_set_up");
    });

    test("an SDK that is already installed isn't installed again", async () => {
      await world.write({ ...NEXT_PROJECT, "package.json": SET_UP_NEXT_PROJECT["package.json"] });

      const result = await init({}, { mode: "agent", onPath: ["npm"] });

      expect(commandLines(result.spawned)).toEqual([]);
      expect(captured.err).toContain("@clerk/nextjs is already installed");
    });

    test("--pm overrides the lockfile's package manager", async () => {
      await world.write({ ...NEXT_PROJECT, "bun.lock": "" });

      const result = await init({ pm: "pnpm" }, { mode: "agent", onPath: ["pnpm", "bun"] });

      expect(commandLines(result.spawned)[0]).toBe(
        "pnpm add --ignore-pnpmfile --ignore-scripts @clerk/nextjs",
      );
    });

    test("a package manager that isn't installed warns with the manual command", async () => {
      await world.write({ ...NEXT_PROJECT, "yarn.lock": "" });

      const result = await init({}, { mode: "agent" });

      succeeded(result);
      expect(captured.err).toContain(
        "yarn is not installed (detected from lockfile — install yarn or switch package managers). Install manually: yarn add --ignore-scripts @clerk/nextjs",
      );
    });

    test("a failed SDK install warns and carries on", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init(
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
    });

    test("a package manager that can't be spawned warns with the missing executable", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init(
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
    });

    test("uncommitted changes are pointed out before writing", async () => {
      await world.write(NEXT_PROJECT);

      await init(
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
    });

    test("the written files are formatted with the project's formatter", async () => {
      await world.write({
        ...NEXT_PROJECT,
        "package.json": pkg({ next: "15.0.0", react: "19.0.0", prettier: "3.0.0" }),
      });

      const result = await init({}, { mode: "agent", onPath: ["npm", "npx"] });

      const format = commandLines(result.spawned).find((line) => line.includes("prettier"));
      expect(format).toStartWith(
        "npx --package prettier@latest -- prettier --ignore-unknown --write ",
      );
      expect(format).toContain("middleware.ts");
    });

    test("issues in the project are reported after writing", async () => {
      await world.write({
        ...NEXT_PROJECT,
        "lib/auth.ts": 'import NextAuth from "next-auth";\n',
      });

      await init({}, { mode: "agent" });

      expect(captured.out).toContain("NextAuth import still in use");
    });

    test("a project file the scan can't read fails the run after writing", async () => {
      await world.write({ ...NEXT_PROJECT, "lib/locked.ts": "export {};\n" });
      const locked = join(world.project, "lib/locked.ts");

      const result = await init({}, { mode: "agent", unreadable: [locked] });

      expect(await world.read("middleware.ts")).toBeDefined();
      expect(result.error?.kind).toBe("unexpected");
      expect(result.error?.message).toBe(`PermissionDenied: FileSystem.readFileString (${locked})`);
    });

    test("a native framework skips the npm install and skills but still pulls keys", async () => {
      await world.write(ANDROID_PROJECT);

      const result = await init(
        { app: APP.application_id },
        { mode: "agent", apiKey: "ak_test", onPath: ["npm", "npx"] },
      );

      succeeded(result);
      expect(commandLines(result.spawned)).toEqual([]);
      expect(await world.read(".env")).toContain("CLERK_PUBLISHABLE_KEY=pk_test_linked");
    });

    test("--framework android in a directory without package.json doesn't bootstrap", async () => {
      await world.write({ "README.md": "# app\n" });

      const result = await init(
        { framework: "android", app: APP.application_id },
        { mode: "agent", apiKey: "ak_test" },
      );

      // Native setup runs on what's there instead: with no Gradle module, it falls back to the key.
      succeeded(result);
      expect(result.spawned.filter((c) => c.command !== "git")).toEqual([]);
      expect(await world.read(".env")).toContain("CLERK_PUBLISHABLE_KEY=pk_test_linked");
    });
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

    const err = () => Bun.stripANSI(captured.err);

    // A failed human run leaves its frame open, as it does for the error that
    // follows; close any an earlier test left so the output here is exact.
    beforeEach(() => {
      while (isInsideGutter()) popPrefix();
    });

    test("an agent's run wraps the entry in ClerkProvider and prints the manual key steps", async () => {
      await world.write(REACT_PROJECT);

      const result = await init({}, { mode: "agent", onPath: ["npm"] });

      succeeded(result);
      expect(await world.read("src/main.tsx")).toBe(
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
      expect(commandLines(result.spawned)).toEqual(["npm install --ignore-scripts @clerk/react"]);
      expect(requestLines(result.requests)).toEqual([]);
      expect(result.stage).toBe("done");
    });

    test("a human is shown the plan before the entry is written", async () => {
      await world.write(REACT_PROJECT);

      const result = await init(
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
      expect(await world.read("src/main.tsx")).toContain('<ClerkProvider afterSignOutUrl="/">');
      expect(result.stage).toBe("done");
    });

    test("an entry that already has ClerkProvider is left alone", async () => {
      const entry = 'import { ClerkProvider } from "@clerk/react";\n';
      await world.write({ ...REACT_PROJECT, "src/main.tsx": entry });

      const result = await init({}, { mode: "agent", onPath: ["npm"] });

      succeeded(result);
      expect(await world.read("src/main.tsx")).toBe(entry);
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
    });

    test("a project without an entry file is told to add ClerkProvider itself", async () => {
      await world.write({ "package.json": REACT_PROJECT["package.json"] });

      const result = await init({}, { mode: "agent", onPath: ["npm"] });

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
    });

    test("an entry file that can't be read fails with the system error at the scaffold stage", async () => {
      await world.write({ "package.json": REACT_PROJECT["package.json"], "src/main.jsx": "" });
      const entry = join(world.project, "src/main.jsx");

      const result = await init({}, { mode: "agent", onPath: ["npm"], unreadable: [entry] });

      expect(result.error).toEqual({
        kind: "unexpected",
        message: `PermissionDenied: FileSystem.readFileString (${entry})`,
      });
      expect(err()).toBe("\nDetected React\n\nInstalling @clerk/react for React...");
      expect(result.stage).toBe("scaffold");
    });

    test.each([
      [{ dryRun: true }, "--dry-run isn't supported for React yet."],
      [{ json: true }, "--json isn't supported for React yet."],
    ] satisfies [InitOptions, string][])(
      "%o is a usage error before anything runs",
      async (options, message) => {
        await world.write(REACT_PROJECT);

        const result = await init(options, { mode: "agent", onPath: ["npm"] });

        expect(result.error).toEqual({
          kind: "cli",
          message,
          code: ERROR_CODE.USAGE_ERROR,
          exitCode: EXIT_CODE.USAGE,
        });
        expect(captured.out).toBe("");
        expect(captured.err).toBe("");
        expect(result.spawned.filter((c) => c.command !== "git")).toEqual([]);
        expect(await world.read("src/main.tsx")).toBe(REACT_PROJECT["src/main.tsx"]);
        expect(result.stage).toBe("detect");
      },
    );

    describe("telemetry", () => {
      useLegacyConfigDir();

      test("a completed run is a success at done", async () => {
        await world.write(REACT_PROJECT);

        const { payload } = await captureTelemetryPayload(
          "init",
          async () => {
            const { error } = await init({}, { mode: "agent", onPath: ["npm"] });
            if (error) throw new CommandFailure(error);
          },
          { captureError: true },
        );

        expect({
          outcome: payload.outcome,
          stage: payload.stage,
          error_code: payload.error_code,
        }).toEqual({ outcome: "success", stage: "done", error_code: null });
      });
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

    const err = () => Bun.stripANSI(captured.err);
    const run = () => init({}, { mode: "agent", onPath: ["npm"] });

    // A failed human run leaves its frame open, as it does for the error that
    // follows; close any an earlier test left so the output here is exact.
    beforeEach(() => {
      while (isInsideGutter()) popPrefix();
    });

    test("an App Router project gets middleware, a wrapped layout, auth pages, and route vars", async () => {
      await world.write(APP_PROJECT);

      const result = await run();

      succeeded(result);
      expect(await world.read("middleware.ts")).toBe(MIDDLEWARE);
      expect(await world.read("app/layout.tsx")).toBe(WRAPPED_LAYOUT);
      expect(await world.read("app/sign-in/[[...sign-in]]/page.tsx")).toBe(SIGN_IN_PAGE);
      expect(await world.read("app/sign-up/[[...sign-up]]/page.tsx")).toContain("<SignUp />");
      expect(await world.read(".env.local")).toBe(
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
      expect(commandLines(result.spawned)).toEqual(["npm install --ignore-scripts @clerk/nextjs"]);
      expect(requestLines(result.requests)).toEqual([ACCOUNTLESS_REQUEST]);
      expect(result.stage).toBe("done");
    });

    test("a JavaScript Pages Router project under src/ gets src/ files and a created _app", async () => {
      await world.write({
        "package.json": pkg({ next: "14.2.0", react: "18.0.0" }),
        "src/pages/index.jsx": "export default function Home() {}\n",
      });

      const result = await run();

      succeeded(result);
      expect(await world.read("src/middleware.js")).toBe(MIDDLEWARE);
      expect(await world.read("src/pages/_app.jsx")).toBe(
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
      expect(await world.read("src/pages/sign-in/[[...sign-in]].jsx")).toBe(PAGES_SIGN_IN_PAGE);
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
    });

    test("Next.js 16 gets proxy.ts instead of middleware.ts", async () => {
      await world.write({
        ...APP_PROJECT,
        "package.json": pkg({ next: "16.0.0", react: "19.0.0" }),
      });

      const result = await run();

      succeeded(result);
      expect(await world.read("proxy.ts")).toBe(MIDDLEWARE);
      expect(await world.read("middleware.ts")).toBeUndefined();
      expect(err()).toContain("  CREATE  proxy.ts\n");
      expect(err()).toContain("  + proxy.ts\n");
      expect(result.stage).toBe("done");
    });

    test("a next-intl project gets composed middleware and auth pages under its locale", async () => {
      await world.write({
        ...APP_PROJECT,
        "package.json": pkg({ next: "15.0.0", react: "19.0.0", "next-intl": "4.0.0" }),
        "app/[locale]/layout.tsx": LAYOUT,
        "i18n/routing.ts": "export const routing = {};\n",
      });

      const result = await run();

      succeeded(result);
      expect(await world.read("middleware.ts")).toBe(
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
      expect(await world.read("app/[locale]/sign-in/[[...sign-in]]/page.tsx")).toBe(SIGN_IN_PAGE);
      expect(await world.read("app/sign-in/[[...sign-in]]/page.tsx")).toBeUndefined();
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
    });

    test("a project that already has Clerk's files has nothing scaffolded", async () => {
      const existing = {
        "app/layout.tsx": 'import { ClerkProvider } from "@clerk/nextjs";\n',
        "middleware.ts":
          'import { clerkMiddleware } from "@clerk/nextjs/server";\nexport default clerkMiddleware();\n',
        "app/sign-in/[[...sign-in]]/page.tsx": "export default function Page() {}\n",
        "app/sign-up/[[...sign-up]]/page.tsx": "export default function Page() {}\n",
      };
      await world.write({ ...APP_PROJECT, ...existing, ".env.local": ROUTE_ENV });

      const result = await run();

      succeeded(result);
      const left = await Promise.all(
        Object.keys(existing).map(async (path) => [path, await world.read(path)]),
      );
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
    });

    test("a new project's layout gets the starter auth header", async () => {
      const result = await init(
        { framework: "next", yes: true, name: "shop" },
        {
          mode: "agent",
          spawn: generator("create-next-app@latest", APP_PROJECT),
          onPath: ["npm"],
        },
      );

      succeeded(result);
      expect(await world.read("shop/app/layout.tsx")).toBe(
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
    });
  });

  describe("agent skills", () => {
    test("an agent installs them unattended through the project's runner", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init({}, { mode: "agent", onPath: ["npx"] });

      const skills = result.spawned.find((c) => c.args.includes("skills@latest"));
      expect(skills).toMatchObject({ command: "npx", cwd: world.project });
      expect(skills?.args).toContain("clerk-nextjs-patterns");
      expect(skills?.args.slice(-2)).toEqual(["-y", "-g"]);
      expect(result.stage).toBe("done");
    });

    test("a human is asked first and can decline", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init(
        { app: APP.application_id },
        { apiKey: "ak_test", confirms: [true, false], onPath: ["npx"] },
      );

      expect(result.prompted.at(-1)).toBe(
        "Install agent skills? (clerk-cli + core + features + nextjs-patterns)",
      );
      expect(result.spawned.some((c) => c.args.includes("skills@latest"))).toBe(false);
    });

    test("--no-skills skips them", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init({ skills: false }, { mode: "agent", onPath: ["npx"] });

      expect(result.spawned.some((c) => c.args.includes("skills@latest"))).toBe(false);
      expect(result.stage).toBe("done");
    });
  });

  describe("starting a new project", () => {
    test("a blank directory offers to create one, then sets up accountless keys", async () => {
      const result = await init(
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
        { command: "npm", args: ["install", "--ignore-scripts", "@clerk/nextjs"], cwd: projectDir },
      ]);
      expect(await world.read("my-app/.env.local")).toContain(
        `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=${ACCOUNTLESS_APP.publishable_key}`,
      );
      // Bootstrapping is consent, so the scaffold isn't confirmed again.
      expect(result.prompted).not.toContain("Proceed?");
      expect(captured.err).toContain("cd my-app");
      expect(captured.err).toContain(
        "clerk auth login  (when you're ready to connect your Clerk account)",
      );
    });

    test("declining to create one aborts", async () => {
      const result = await init({}, { confirms: [false] });

      expect(result.error).toMatchObject({ kind: "abort" });
      expect(result.spawned.filter((c) => c.command !== "git")).toEqual([]);
      expect(result.stage).toBe("bootstrap");
    });

    test("a non-empty directory with no framework is an error, not a bootstrap", async () => {
      await world.write({ "package.json": pkg({ lodash: "4.0.0" }) });

      const result = await init();

      expect(result.error?.message).toBe(
        "Could not detect a framework. Install the appropriate Clerk SDK manually: https://clerk.com/docs",
      );
      expect(asCliFailure(result.error).code).toBe(ERROR_CODE.FRAMEWORK_UNDETECTED);
      expect(result.prompted).toEqual([]);
    });

    test("--framework in a blank directory bootstraps that framework without asking", async () => {
      const result = await init(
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
    });

    test("--pm and --name are used as given", async () => {
      const result = await init(
        { framework: "next", yes: true, pm: "bun", name: "shop" },
        { spawn: nextGenerator, onPath: ["bun", "bunx"] },
      );

      succeeded(result);
      expect(commandLines(result.spawned)[0]).toBe(
        "bunx create-next-app@latest shop --yes --skip-install --disable-git",
      );
    });

    test("--pm and --name answer their prompts at a terminal", async () => {
      const result = await init(
        { framework: "next", pm: "bun", name: "shop" },
        { confirms: [true, false], spawn: nextGenerator, onPath: ["bun", "bunx"] },
      );

      succeeded(result);
      expect(result.prompted).not.toContain("Which package manager?");
      expect(result.prompted).not.toContain("Project name:");
      expect(commandLines(result.spawned)[0]).toBe(
        "bunx create-next-app@latest shop --yes --skip-install --disable-git",
      );
    });

    test.each([[true], [false]])(
      "a --name that is taken keeps project_dir_exists (--yes: %p)",
      async (yes) => {
        await world.write({ "shop/notes.txt": "" });

        const result = await init(
          { framework: "next", pm: "bun", name: "shop", yes },
          { confirms: [true], spawn: nextGenerator, onPath: ["bun", "bunx"] },
        );

        expect(result.error?.message).toBe(
          "Directory 'shop' already exists. Pick a different name or remove it first.",
        );
        expect(asCliFailure(result.error).code).toBe("project_dir_exists");
        expect(result.spawned.filter((c) => c.command !== "git")).toEqual([]);
      },
    );

    test("--framework answers the framework picker, and the other prompts still ask", async () => {
      const result = await init(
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
    });

    const NEEDS_FRAMEWORK =
      "Non-interactive mode requires --framework for new projects. Example: clerk init --starter --framework next";
    const JSON_NEEDS_NATIVE_FRAMEWORK =
      "--json works with --starter only for a new iOS, macOS, or Android app: add --framework ios, --framework macos, or --framework android.";

    test.each([
      ["a blank directory", {}, NEEDS_FRAMEWORK],
      ["--starter", { starter: true }, NEEDS_FRAMEWORK],
      ["--starter with --json", { starter: true, json: true }, JSON_NEEDS_NATIVE_FRAMEWORK],
    ] satisfies [string, InitOptions, string][])(
      "%s in agent mode without --framework is a usage error naming it, without prompting",
      async (_, options, message) => {
        const result = await init(options, { mode: "agent", onPath: ["npm"] });

        expect(result.error).toEqual({
          kind: "cli",
          message,
          code: ERROR_CODE.USAGE_ERROR,
          exitCode: EXIT_CODE.USAGE,
        });
        expect(result.prompted).toEqual([]);
        expect(captured.out).toBe("");
        expect(result.spawned.filter((c) => c.command !== "git")).toEqual([]);
      },
    );

    test("-y without --framework is a usage error", async () => {
      const result = await init({ yes: true });

      expect(result.error?.message).toBe(
        "Non-interactive mode requires --framework for new projects. Example: clerk init --starter --framework next",
      );
      expect(result.stage).toBe("bootstrap");
    });

    test("an existing directory name skips to the next free one", async () => {
      await world.write({ "my-clerk-next-app/README.md": "" });

      const result = await init(
        { starter: true, framework: "next" },
        { mode: "agent", spawn: nextGenerator, onPath: ["npm", "npx"] },
      );

      succeeded(result);
      expect(commandLines(result.spawned)[0]).toContain(
        "create-next-app@latest my-clerk-next-app-2",
      );
    });

    test("an explicit --name that exists is an error", async () => {
      await world.write({ "shop/README.md": "" });

      const result = await init({ framework: "next", yes: true, name: "shop" });

      expect(result.error?.message).toBe(
        "Directory 'shop' already exists. Pick a different name or remove it first.",
      );
      expect(asCliFailure(result.error).code).toBe(ERROR_CODE.PROJECT_DIR_EXISTS);
    });

    test("a generator that fails stops at the bootstrap stage", async () => {
      const result = await init(
        { framework: "next", yes: true },
        { onPath: ["npm"], spawn: (c) => (c.command === "npx" ? { exitCode: 1 } : undefined) },
      );

      expect(result.error?.message).toBe("Project generation failed (exit code 1).");
      expect(asCliFailure(result.error).code).toBe(ERROR_CODE.GENERATOR_FAILED);
      expect(result.stage).toBe("bootstrap");
    });

    test("a generator runner that isn't installed names the missing executable", async () => {
      const result = await init(
        { framework: "next", yes: true, pm: "pnpm" },
        { spawn: (c) => (c.command === "pnpm" ? { notFound: true } : undefined) },
      );

      expect(result.error).toMatchObject({
        kind: "unexpected",
        message: 'Executable not found in $PATH: "pnpm"',
      });
      expect(result.stage).toBe("bootstrap");
    });

    test("a generator that leaves no package.json is an error", async () => {
      const result = await init({ framework: "next", yes: true });

      expect(result.error?.message).toBe("Generator did not create a package.json.");
    });

    test("a framework without a starter can't be bootstrapped", async () => {
      const result = await init({ framework: "express", yes: true });

      expect(result.error?.message).toStartWith(
        "Bootstrap is not supported for Express. Supported:",
      );
      expect(asCliFailure(result.error).code).toBe(ERROR_CODE.BOOTSTRAP_UNSUPPORTED);
    });

    test("--starter in a directory with a package.json asks before overwriting", async () => {
      await world.write({ "package.json": pkg({ lodash: "4.0.0" }) });

      const result = await init({ starter: true }, { confirms: [false] });

      expect(result.prompted).toEqual([
        "This directory already has a package.json. Proceed anyway?",
      ]);
      expect(result.error).toMatchObject({ kind: "abort" });
      expect(result.stage).toBe("bootstrap");
    });

    test("--starter skips the 'create a new one?' question", async () => {
      const result = await init(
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
    });

    test("an agent's --starter needs no prompts", async () => {
      const result = await init(
        { starter: true, framework: "next" },
        { mode: "agent", spawn: nextGenerator, onPath: ["npm", "npx"] },
      );

      succeeded(result);
      expect(result.prompted).toEqual([]);
      expect(created(result)).toBe(1);
    });

    test.each<[string, InitScenario]>([
      ["while signed in", { session: "valid" }],
      ["with CLERK_PLATFORM_API_KEY set", { apiKey: "ak_test" }],
    ])(
      "a human bootstrapping %s links the new project instead of creating an accountless app",
      async (_, scenario) => {
        const result = await init(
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
        expect(await world.profiles()).toEqual({
          [join(world.project, "my-clerk-next-app")]: LINKED_PROFILE,
        });
      },
    );

    test("-y on an unauthenticated bootstrap of a framework without accountless support signs in", async () => {
      const result = await init(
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
    });

    test("--login on an unauthenticated bootstrap forces sign-in instead of accountless keys", async () => {
      const result = await init(
        { framework: "next", yes: true, login: true },
        { search: async () => APP.application_id, spawn: nextGenerator, onPath: ["npm"] },
      );

      succeeded(result);
      expect(signedInThroughBrowser(result)).toBe(true);
      expect(linked(result)).toBe(true);
      expect(created(result)).toBe(0);
    });

    test("next steps print after skills install, which runs in the new project", async () => {
      const result = await init(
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
    });
  });

  describe("telemetry", () => {
    test("a failed link stops at the link stage", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init({ app: "app_missing" }, { mode: "agent", apiKey: "ak_test" });

      expect(result.error).toBeDefined();
      expect(result.stage).toBe("link");
    });

    test("a failed key pull stops at the keys stage", async () => {
      await world.write(NEXT_PROJECT);

      const result = await init(
        {},
        {
          mode: "agent",
          apiKey: "ak_test",
          profiles: { [world.project]: { ...LINKED_PROFILE, appId: "app_gone" } },
        },
      );

      expect(result.error).toBeDefined();
      expect(result.stage).toBe("keys");
    });

    // What the warehouse sees for each way a run can end: the outcome and
    // error code travel on the error, the stage through the telemetry context.
    describe("what each ending records", () => {
      useLegacyConfigDir();

      const recorded = async (options: InitOptions, scenario: InitScenario) => {
        await world.write(NEXT_PROJECT);
        const { payload } = await captureTelemetryPayload(
          "init",
          async () => {
            const { error } = await init(options, scenario);
            if (error) throw new CommandFailure(error);
          },
          { captureError: true },
        );
        return { outcome: payload.outcome, stage: payload.stage, error_code: payload.error_code };
      };

      test("a completed run is a success at done", async () => {
        expect(await recorded({}, { mode: "agent" })).toEqual({
          outcome: "success",
          stage: "done",
          error_code: null,
        });
      });

      test("an accountless app that couldn't be created still completes", async () => {
        const result = await recorded(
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
      });

      test("a declined plan is an abort at scaffold", async () => {
        expect(
          await recorded({ app: APP.application_id }, { apiKey: "ak_test", confirms: [false] }),
        ).toEqual({ outcome: "abort", stage: "scaffold", error_code: null });
      });

      test("a rejected flag combination is a usage error at flags", async () => {
        expect(await recorded({ accountless: true, login: true }, {})).toEqual({
          outcome: "error",
          stage: "flags",
          error_code: "usage_error",
        });
      });
    });
  });
});

describe("clerk init with a TTY under Codex (GROW-1260)", () => {
  // Codex gives every command a pseudo-terminal, so TTY detection alone read
  // it as a human and `init` blocked on a browser login no one could finish.
  // These leave the mode unforced so the env marker decides it.
  const MODE_ENV_VARS = [...CODEX_ENV_VARS, "CLERK_MODE"];
  const savedEnv: Record<string, string | undefined> = {};
  const savedIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

  beforeEach(() => {
    for (const envVar of MODE_ENV_VARS) {
      savedEnv[envVar] = process.env[envVar];
      delete process.env[envVar];
    }
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  });

  afterEach(() => {
    for (const envVar of MODE_ENV_VARS) {
      if (savedEnv[envVar] === undefined) delete process.env[envVar];
      else process.env[envVar] = savedEnv[envVar];
    }
    // Under `bun test` stdout is a pipe and `isTTY` is not an own property, so
    // the delete branch is the usual path; the restore branch covers a real TTY.
    if (savedIsTTY) Object.defineProperty(process.stdout, "isTTY", savedIsTTY);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  });

  test("under Codex, an unauthenticated project gets accountless keys without a login or a prompt", async () => {
    process.env.CODEX_THREAD_ID = "thread_123";
    await world.write(NEXT_PROJECT);

    const result = await init({}, { mode: "detect" });

    succeeded(result);
    expect(created(result)).toBe(1);
    expect(signedInThroughBrowser(result)).toBe(false);
    expect(result.prompted).toEqual([]);
  });

  test("with no agent markers, the same TTY run is a human run that signs in", async () => {
    await world.write(NEXT_PROJECT);

    const result = await init(
      { app: APP.application_id },
      { mode: "detect", confirms: [true, false] },
    );

    expect(signedInThroughBrowser(result)).toBe(true);
    expect(created(result)).toBe(0);
    // After login's paste-back prompt, which the browser redirect closed.
    expect(result.prompted).toContain("Proceed?");
  });
});
