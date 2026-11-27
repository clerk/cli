import { afterEach, describe, expect, test } from "bun:test";
import { type Effect, Exit } from "effect";
import { _resetMode } from "../startup/mode.ts";
import { runCommandEffect } from "../test/lib/command.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../test/lib/platform.ts";
import { useCaptureLog } from "../test/lib/stubs.ts";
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
) => runCommandEffect(program, platform.layer, mode);

const pick = (apps: ReadonlyArray<Application>) =>
  AppPicker.use((picker) => picker.pickOrCreate({ apps, message: "Select an application" }));

afterEach(() => {
  _resetMode();
});

describe("AppPicker.apps", () => {
  const captured = useCaptureLog();
  const apps = AppPicker.use((picker) => picker.apps);

  test("lists the account's applications", async () => {
    const platform = setup({ respond: () => jsonResponse(APPS) });

    expect(await run(platform, apps)).toStrictEqual(Exit.succeed(APPS));
    expect(platform.requests.map(({ method, url }) => `${method} ${url}`)).toStrictEqual([
      `GET ${APPS_URL}`,
    ]);
  });

  test("a degraded API (5xx) reads as no applications, so one can still be created", async () => {
    const platform = setup({ respond: () => jsonResponse({ errors: [] }, 503) });

    expect(await run(platform, apps)).toStrictEqual(Exit.succeed([]));
    expect(captured.err).toContain(
      "Could not fetch your applications, you can still create a new one",
    );
  });

  test("any other failure fails with its context", async () => {
    const body = '{"errors":[{"message":"Forbidden"}]}';
    const platform = setup({ respond: () => new Response(body, { status: 403 }) });

    expect(failureOf(await run(platform, apps))).toStrictEqual(
      new PlapiRequestError({
        status: 403,
        body,
        url: APPS_URL,
        context: "Failed to fetch applications",
      }),
    );
  });
});

describe("AppPicker.pickOrCreate", () => {
  useCaptureLog();

  test("resolves with the chosen application", async () => {
    const platform = setup({ selects: ["app_2"] });

    expect(await run(platform, pick(APPS))).toStrictEqual(Exit.succeed(APPS[1]!));
    expect(platform.prompted).toStrictEqual(["Select an application"]);
    expect(platform.requests).toStrictEqual([]);
  });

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

    test("lists the create option first, then every application", async () => {
      await run(capture(), pick(APPS));

      expect(names(undefined)).toStrictEqual([
        expect.stringContaining("+ Create a new application"),
        "Web App (app_1)",
        "Mobile (app_2)",
        "app_3",
      ]);
      expect(source(undefined)[0]!.value).toBe(CREATE_NEW_APP);
    });

    test.each([
      ["web", ["Web App (app_1)"]],
      ["MOBILE", ["Mobile (app_2)"]],
      ["app_3", ["app_3"]],
      ["nothing", []],
    ])(
      "filters %p by label, case-insensitively, keeping the create option",
      async (term, labels) => {
        await run(capture(), pick(APPS));

        expect(names(term)).toStrictEqual([
          expect.stringContaining("+ Create a new application"),
          ...labels,
        ]);
      },
    );
  });

  test("creating an application asks for a trimmed name, creates it, and fetches it", async () => {
    const created = app("app_new", "Brand New");
    const platform = setup({
      selects: [CREATE_NEW_APP],
      texts: ["  Brand New  "],
      respond: ({ method }) =>
        method === "POST" ? jsonResponse({ application_id: "app_new" }) : jsonResponse(created),
    });

    expect(await run(platform, pick([]))).toStrictEqual(Exit.succeed(created));
    expect(platform.prompted).toStrictEqual(["Select an application", "Application name:"]);
    expect(
      platform.requests.map(({ method, url, body }: RecordedRequest) => [method, url, body]),
    ).toStrictEqual([
      ["POST", APPS_URL, '{"name":"Brand New","from_source":"cli"}'],
      ["GET", `${APPS_URL}/app_new?include_secret_keys=true`, ""],
    ]);
  });

  test("the name prompt rejects an empty name", async () => {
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

    await run(platform, pick([]));

    expect(validate?.("")).toBe("Application name cannot be empty");
    expect(validate?.("   ")).toBe("Application name cannot be empty");
    expect(validate?.(undefined)).toBe("Application name cannot be empty");
    expect(validate?.("App")).toBeUndefined();
  });

  test.each([
    ["creating", "POST", 422, "Failed to create application", 1],
    ["fetching the new application", "GET", 404, "Failed to fetch application", 2],
  ])("a failure %s fails with its context", async (_, failing, status, context, requests) => {
    const platform = setup({
      selects: [CREATE_NEW_APP],
      texts: ["App"],
      respond: ({ method }) =>
        method === failing
          ? new Response("{}", { status })
          : jsonResponse({ application_id: "app_new" }),
    });

    const error = failureOf(await run(platform, pick([])));

    expect(error).toBeInstanceOf(PlapiRequestError);
    expect(error).toMatchObject({ status, context });
    expect(platform.requests).toHaveLength(requests);
  });

  test("cancelling the picker fails with UserAbortError", async () => {
    const platform = setup({ search: () => Promise.reject(new StartupUserAbortError()) });

    expect(failureOf(await run(platform, pick(APPS)))).toStrictEqual(new UserAbortError());
  });

  test("fails without prompting in agent mode, naming --app", async () => {
    const platform = setup();

    expect(failureOf(await run(platform, pick(APPS), "agent"))).toStrictEqual(
      new UsageError({
        message: 'Cannot prompt in agent mode: "Select an application". Pass --app.',
      }),
    );
    expect(platform.prompted).toStrictEqual([]);
  });
});
