import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { captureLog, runCommand } from "../test/lib/effect.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../test/lib/platform.ts";
import { AppPicker, CREATE_NEW_APP } from "./app-picker.ts";
import { UserAbortError as StartupUserAbortError } from "../startup/errors.ts";
import { PlapiRequestError, UsageError, UserAbortError } from "./errors.ts";
import type { Application } from "./plapi.ts";
import type { SelectChoice, TextOptions } from "./prompts.ts";

const BASE = "https://api.clerk.com";
const APPS_URL = `${BASE}/v1/platform/applications`;

const app = (id: string, name?: string): Application => ({
  application_id: id,
  ...(name ? { name } : {}),
  instances: [
    {
      instance_id: `ins_${id}`,
      environment_type: "development",
      publishable_key: `pk_${id}`,
      secret_key: `sk_${id}`,
    },
  ],
});

const APPS = [app("app_1", "Web App"), app("app_2", "Mobile"), app("app_3")];

function setup(options: FakePlatformOptions = {}) {
  return fakePlatform({
    spawn: notARepo,
    env: { CLERK_CONFIG_DIR: "/clerk", CLERK_PLATFORM_API_KEY: "ak_test" },
    ...options,
  });
}

const run = <A, E>(
  platform: ReturnType<typeof fakePlatform>,
  program: Effect.Effect<A, E, AppPicker>,
  mode: "human" | "agent" = "human",
) => runCommand(program, platform.layer, mode);

const pick = (apps: ReadonlyArray<Application>) =>
  AppPicker.use((picker) => picker.pickOrCreate({ apps, message: "Select an application" }));

describe("AppPicker.apps", () => {
  const apps = AppPicker.use((picker) => picker.apps);

  it.effect("lists the account's applications", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = setup({ respond: () => jsonResponse(APPS) });

      expect(yield* run(platform, apps)).toStrictEqual(Exit.succeed(APPS));
      expect(platform.requests.map(({ method, url }) => `${method} ${url}`)).toStrictEqual([
        `GET ${APPS_URL}`,
      ]);
    }),
  );

  it.effect("a degraded API (5xx) reads as no applications, so one can still be created", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const platform = setup({ respond: () => jsonResponse({ errors: [] }, 503) });

      expect(yield* run(platform, apps)).toStrictEqual(Exit.succeed([]));
      expect(captured.err).toContain(
        "Could not fetch your applications, you can still create a new one",
      );
    }),
  );

  it.effect("any other failure fails with its context", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const body = '{"errors":[{"message":"Forbidden"}]}';
      const platform = setup({ respond: () => new Response(body, { status: 403 }) });

      expect(failureOf(yield* run(platform, apps))).toStrictEqual(
        new PlapiRequestError({
          status: 403,
          body,
          url: APPS_URL,
          context: "Failed to fetch applications",
        }),
      );
    }),
  );
});

describe("AppPicker.pickOrCreate", () => {
  it.effect("resolves with the chosen application", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = setup({ selects: ["app_2"] });

      expect(yield* run(platform, pick(APPS))).toStrictEqual(Exit.succeed(APPS[1]!));
      expect(platform.prompted).toStrictEqual(["Select an application"]);
      expect(platform.requests).toStrictEqual([]);
    }),
  );

  describe("search source", () => {
    let source: (term: string | undefined) => ReadonlyArray<SelectChoice<unknown>> = () => [];
    const capture = () =>
      setup({
        search: async (options) => {
          // The picker's source is synchronous, so the terminal gets it as is.
          source = (term) => options.source(term) as ReadonlyArray<SelectChoice<unknown>>;
          return "app_1";
        },
      });

    const names = (term: string | undefined) => source(term).map((choice) => choice.name);

    it.effect("lists the create option first, then every application", () =>
      Effect.gen(function* () {
        yield* captureLog;
        yield* run(capture(), pick(APPS));

        expect(names(undefined)).toStrictEqual([
          expect.stringContaining("+ Create a new application"),
          "Web App (app_1)",
          "Mobile (app_2)",
          "app_3",
        ]);
        expect(source(undefined)[0]!.value).toBe(CREATE_NEW_APP);
      }),
    );

    it.effect.each<[string, ReadonlyArray<string>]>([
      ["web", ["Web App (app_1)"]],
      ["MOBILE", ["Mobile (app_2)"]],
      ["app_3", ["app_3"]],
      ["nothing", []],
    ])("filters %s by label, case-insensitively, keeping the create option", ([term, labels]) =>
      Effect.gen(function* () {
        yield* captureLog;
        yield* run(capture(), pick(APPS));

        expect(names(term)).toStrictEqual([
          expect.stringContaining("+ Create a new application"),
          ...labels,
        ]);
      }),
    );
  });

  it.effect("creating an application asks for a trimmed name, creates it, and fetches it", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const created = app("app_new", "Brand New");
      const platform = setup({
        selects: [CREATE_NEW_APP],
        texts: ["  Brand New  "],
        respond: ({ method }) =>
          method === "POST" ? jsonResponse({ application_id: "app_new" }) : jsonResponse(created),
      });

      expect(yield* run(platform, pick([]))).toStrictEqual(Exit.succeed(created));
      expect(platform.prompted).toStrictEqual(["Select an application", "Application name:"]);
      expect(
        platform.requests.map(({ method, url, body }: RecordedRequest) => [method, url, body]),
      ).toStrictEqual([
        ["POST", APPS_URL, '{"name":"Brand New","from_source":"cli"}'],
        ["GET", `${APPS_URL}/app_new?include_secret_keys=true`, ""],
      ]);
    }),
  );

  it.effect("the name prompt rejects an empty name", () =>
    Effect.gen(function* () {
      yield* captureLog;
      let validate: TextOptions["validate"];
      const platform = setup({
        selects: [CREATE_NEW_APP],
        text: async (options) => {
          validate = options.validate;
          return "App";
        },
        respond: ({ method }) =>
          method === "POST" ? jsonResponse({ application_id: "app_new" }) : jsonResponse(APPS[0]),
      });

      yield* run(platform, pick([]));

      expect(validate?.("")).toBe("Application name cannot be empty");
      expect(validate?.("   ")).toBe("Application name cannot be empty");
      expect(validate?.(undefined)).toBe("Application name cannot be empty");
      expect(validate?.("App")).toBeUndefined();
    }),
  );

  it.effect.each([
    ["creating", "POST", 422, "Failed to create application", 1],
    ["fetching the new application", "GET", 404, "Failed to fetch application", 2],
  ] as const)("a failure %s fails with its context", ([, failing, status, context, requests]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = setup({
        selects: [CREATE_NEW_APP],
        texts: ["App"],
        respond: ({ method }) =>
          method === failing
            ? new Response("{}", { status })
            : jsonResponse({ application_id: "app_new" }),
      });

      const error = failureOf(yield* run(platform, pick([])));

      expect(error).toBeInstanceOf(PlapiRequestError);
      expect(error).toMatchObject({ status, context });
      expect(platform.requests).toHaveLength(requests);
    }),
  );

  it.effect("cancelling the picker fails with UserAbortError", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = setup({ search: () => Promise.reject(new StartupUserAbortError()) });

      expect(failureOf(yield* run(platform, pick(APPS)))).toStrictEqual(new UserAbortError());
    }),
  );

  it.effect("fails without prompting in agent mode, naming --app", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = setup();

      expect(failureOf(yield* run(platform, pick(APPS), "agent"))).toStrictEqual(
        new UsageError({
          message: 'Cannot prompt in agent mode: "Select an application". Pass --app.',
        }),
      );
      expect(platform.prompted).toStrictEqual([]);
    }),
  );
});
