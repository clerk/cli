import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Exit } from "effect";
import { toFailure, UserAbortError } from "../../../lib/errors.ts";
import type { TerminalSearchOptions } from "../../../lib/prompts.ts";
import { _setConfigDir, type Profile } from "../../../startup/config.ts";
import { ERROR_CODE, EXIT_CODE } from "../../../startup/errors.ts";
import { _resetMode } from "../../../startup/mode.ts";
import { runCommandEffect } from "../../../test/lib/command.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../../test/lib/platform.ts";
import { useCaptureLog } from "../../../test/lib/stubs.ts";
import { setAssumeYes } from "../lib/assume-yes.ts";
import { type ResolveClerkSourceOptions, resolveClerkSource } from "./clerk-source.ts";

const CONFIG_DIR = "/fake-clerk";
const CWD = "/projects/my-app";
const PROMPT = "What Clerk instance do you want to export users from?";

type Instance = {
  instance_id: string;
  environment_type: string;
  publishable_key: string;
  secret_key?: string;
};
type App = { application_id: string; name: string; instances: Instance[] };

const instance = (id: string, environment_type: string, secret_key?: string): Instance => ({
  instance_id: id,
  environment_type,
  publishable_key: "pk_test_x",
  ...(secret_key ? { secret_key } : {}),
});

const myApp: App = {
  application_id: "app_1",
  name: "my-app",
  instances: [
    instance("ins_1d", "development", "sk_test_1d"),
    instance("ins_1p", "production", "sk_live_1p"),
  ],
};
const otherApp: App = {
  application_id: "app_2",
  name: "other-app",
  instances: [instance("ins_2d", "development", "sk_test_2d")],
};

/** A profile linking `CWD` to `app`. */
const linkTo = (app: App): Profile => ({
  workspaceId: "org_1",
  appId: app.application_id,
  appName: app.name,
  instances: Object.fromEntries(
    app.instances.map((entry) => [entry.environment_type, entry.instance_id]),
  ) as Profile["instances"],
});

const pathOf = (request: RecordedRequest) => new URL(request.url).pathname;

interface SetupOptions {
  /** The application `CWD` is linked to, if any. */
  readonly linked?: App;
  /** The account's applications; `undefined` means nobody is signed in. */
  readonly apps?: App[];
  readonly env?: Record<string, string>;
  readonly files?: Record<string, string>;
  /** What the instance picker answers with. */
  readonly pick?: { app: string; instance: string };
  readonly confirms?: boolean[];
}

function setup({ linked, apps, env = {}, files = {}, pick, confirms }: SetupOptions = {}) {
  const searches: TerminalSearchOptions<unknown>[] = [];
  const platform = fakePlatform({
    env: { ...(apps ? { CLERK_PLATFORM_API_KEY: "ak_test_key" } : {}), ...env },
    files: {
      [`${CONFIG_DIR}/config.json`]: JSON.stringify({
        profiles: linked ? { [CWD]: linkTo(linked) } : {},
      }),
      ...files,
    },
    spawn: notARepo,
    confirms,
    search: async (options) => {
      searches.push(options);
      if (!pick) throw new Error(`unscripted search: ${options.message}`);
      return pick;
    },
    respond: (request) => {
      const path = pathOf(request);
      if (path === "/v1/platform/applications") return jsonResponse(apps ?? []);
      const appId = path.match(/^\/v1\/platform\/applications\/([^/]+)$/)?.[1];
      const app = apps?.find((entry) => entry.application_id === appId);
      if (app) return jsonResponse(app);
      return undefined;
    },
  } satisfies FakePlatformOptions);

  const run = (
    options: Omit<ResolveClerkSourceOptions, "cwd"> = {},
    mode: "human" | "agent" = "human",
  ) => runCommandEffect(resolveClerkSource({ cwd: CWD, ...options }), platform.layer, mode);

  /** Whether the instance picker was shown. */
  const searched = () => platform.prompted.includes(PROMPT);
  /** The instance picker's rows for a typed term. */
  const rows = async (term: string) => {
    const items = await searches[0]!.source(term);
    return items;
  };
  /** The applications fetched by ID, in order. */
  const fetchedApps = () =>
    platform.requests
      .map(pathOf)
      .filter((path) => /^\/v1\/platform\/applications\/[^/]+$/.test(path))
      .map((path) => path.split("/").at(-1));

  return { platform, run, searched, rows, fetchedApps };
}

/** What a failed resolution reports to the global handler. */
const errorOf = <A, E>(exit: Exit.Exit<A, E>) =>
  toFailure(failureOf(exit)) as ReturnType<typeof toFailure> & {
    code?: string | null;
    exitCode?: number;
  };

/** An accountless application's key, on disk in `CWD`. */
const KEYLESS_FILES = { [`${CWD}/.env.local`]: "CLERK_SECRET_KEY=sk_test_resolved\n" };

const captured = useCaptureLog();

beforeEach(() => {
  _setConfigDir(CONFIG_DIR);
  setAssumeYes(false);
});

afterEach(() => {
  _setConfigDir(undefined);
  _resetMode();
  setAssumeYes(false);
});

describe("resolveClerkSource", () => {
  test("--secret-key names the instance outright and is never questioned", async () => {
    const { run, searched, platform } = setup({ linked: myApp, apps: [myApp] });

    const exit = await run({ secretKey: "sk_test_explicit" });

    expect(exit).toEqual(Exit.succeed({ secretKey: "sk_test_explicit", target: undefined }));
    expect(searched()).toBe(false);
    expect(platform.requests).toHaveLength(0);
  });

  // An export has to be scriptable outside agent mode. Before this, `chosen`
  // keyed off `--secret-key` alone, so every other way of naming an instance
  // still stopped at a picker no flag could answer.
  test.each([
    ["--app", { app: "app_1", instance: undefined }, "my-app (development)", "sk_test_1d"],
    ["--instance", { app: undefined, instance: "prod" }, "my-app (production)", "sk_live_1p"],
    [
      "--app and --instance",
      { app: "app_1", instance: "prod" },
      "my-app (production)",
      "sk_live_1p",
    ],
  ])("%s names the instance, so nothing is asked", async (_label, options, target, secretKey) => {
    const { run, searched } = setup({ linked: myApp, apps: [myApp] });

    const exit = await run(options);

    expect(exit).toEqual(Exit.succeed({ secretKey, target }));
    expect(searched()).toBe(false);
  });

  // `resolveBapiSecretKey` puts an exported key above the linked profile for
  // every other command in this family. Opening a picker here — and then
  // overriding the key with whatever it returned — made this the one command
  // where exporting CLERK_SECRET_KEY did less than not exporting it.
  test("an exported CLERK_SECRET_KEY is not second-guessed in a linked directory", async () => {
    const { run, searched } = setup({
      linked: myApp,
      apps: [myApp],
      env: { CLERK_SECRET_KEY: "sk_test_from_env" },
    });

    const exit = await run();

    expect(exit).toEqual(
      Exit.succeed({ secretKey: "sk_test_from_env", target: "my-app (development)" }),
    );
    expect(searched()).toBe(false);
  });

  // Exporting the instance that is about to be imported *into* is the failure
  // this whole module exists to prevent, so a resolved instance is offered as
  // one choice among the account's applications rather than taken silently.
  // The linked application is usually the destination, and the first row is
  // what a reflexive Enter takes: it goes last, marked.
  test("offers every instance, flat, with the linked application's last and marked", async () => {
    const { run, rows, fetchedApps } = setup({
      linked: otherApp,
      apps: [otherApp, myApp],
      pick: { app: "app_1", instance: "ins_1p" },
    });

    const exit = await run();

    expect(exit).toEqual(Exit.succeed({ secretKey: "sk_live_1p", target: "my-app (production)" }));
    // One row per instance, not per application: dev and prod are different
    // user pools, and exporting the wrong one is silent.
    expect(await rows("")).toEqual([
      {
        name: "my-app - Development instance (ins_1d)",
        value: { app: "app_1", instance: "ins_1d" },
      },
      {
        name: "my-app - Production instance (ins_1p)",
        value: { app: "app_1", instance: "ins_1p" },
      },
      {
        name: "other-app - Development instance (ins_2d) (linked: usually the destination)",
        value: { app: "app_2", instance: "ins_2d" },
      },
    ]);
    // Both halves are handed on, so the secret-key lookup runs against exactly
    // the instance that was chosen and nothing prompts a second time.
    expect(fetchedApps().at(-1)).toBe("app_1");
    // Nothing but the application listing's spinner: no second prompt, no warning.
    expect(Bun.stripANSI(captured.err).replace(/[│◇\s]/g, "")).toBe("Fetchingapplications");
  });

  // The list is searched by its rendered label, so an application id typed from
  // a dashboard URL still finds its instances.
  test("filters on the rendered label", async () => {
    const prodOnly: App = { ...myApp, instances: [instance("ins_1p", "production", "sk_live_1p")] };
    const { run, rows } = setup({
      files: KEYLESS_FILES,
      apps: [prodOnly, otherApp],
      pick: { app: "app_1", instance: "ins_1p" },
    });

    await run();

    expect(await rows("ins_2d")).toEqual([
      {
        name: "other-app - Development instance (ins_2d)",
        value: { app: "app_2", instance: "ins_2d" },
      },
    ]);
    expect(await rows("production")).toHaveLength(1);
  });

  // An empty list is not a picker. PLAPI being degraded looks the same as an
  // account with no applications, and neither one has an instance to offer.
  test("no instances to offer is a usage error naming the flags", async () => {
    // An application with no instances is not an offer either.
    const empty = setup({
      files: KEYLESS_FILES,
      apps: [{ application_id: "app_3", name: "empty", instances: [] }],
    });

    const exit = await empty.run();

    expect(errorOf(exit).exitCode).toBe(EXIT_CODE.USAGE);
    expect(errorOf(exit).message).toContain("There are no instances to pick from");
    expect(errorOf(exit).message).toContain("--secret-key");
    expect(errorOf(exit).message).toContain("--app");
    expect(empty.searched()).toBe(false);
  });

  // An accountless app's key is resolved; listing applications needs a login.
  test("offers the resolved instance when applications can't be listed", async () => {
    const { run, platform } = setup({ files: KEYLESS_FILES, confirms: [true] });

    const exit = await run();

    expect(exit).toEqual(
      Exit.succeed({
        secretKey: "sk_test_resolved",
        target: "this accountless application (secret key from .env.local)",
      }),
    );
    expect(platform.prompted).toHaveLength(1);
  });

  test("a no to the resolved instance, when applications can't be listed, exports nothing", async () => {
    const { run } = setup({ files: KEYLESS_FILES, confirms: [false] });

    const exit = await run();

    expect(failureOf(exit)).toBeInstanceOf(UserAbortError);
  });

  // Nobody to ask, and the resolved instance is usually the destination: an
  // agent would export it and import it straight back.
  test.each([
    ["agent mode", "agent" as const, false, {}],
    ["-y", "human" as const, true, {}],
    ["--json", "human" as const, false, { json: true }],
  ])("%s refuses the resolved instance, naming the flags", async (_label, mode, yes, options) => {
    setAssumeYes(yes);
    const { run, searched } = setup({ linked: myApp, apps: [myApp] });

    const exit = await run(options, mode);

    expect(errorOf(exit).message).toContain("won't export my-app (development) without asking");
    expect(errorOf(exit).message).toContain("--secret-key");
    expect(errorOf(exit).exitCode).toBe(EXIT_CODE.USAGE);
    expect(searched()).toBe(false);
  });

  test("agent mode still takes a named source", async () => {
    const { run } = setup();

    const exit = await run({ secretKey: "sk_test_explicit" }, "agent");

    expect(exit).toEqual(Exit.succeed({ secretKey: "sk_test_explicit", target: undefined }));
  });

  // Unlinked with no key, the resolver says "not linked" before "no key". A
  // linked instance with no secret key is the "no key" half.
  test.each([
    ["-y", true, {}, undefined],
    ["--json", false, { json: true }, undefined],
    [
      "--json, no key",
      false,
      { json: true },
      { ...myApp, instances: [instance("ins_1d", "development")] } satisfies App,
    ],
  ])(
    "%s in an unlinked directory is a usage error naming the flags",
    async (_label, yes, options, linked) => {
      setAssumeYes(yes);
      const { run, searched } = setup({ linked, apps: linked ? [linked] : [] });

      const exit = await run(options);

      expect(errorOf(exit).message).toMatch(/has no source instance, and can't ask here/);
      expect(errorOf(exit).exitCode).toBe(EXIT_CODE.USAGE);
      expect(searched()).toBe(false);
    },
  );

  // What the real resolver fails with in an unlinked directory with no key. The
  // same flat list as the linked case, with no "create a new application" row.
  test("an unlinked directory offers every instance, flat, instead of failing", async () => {
    const prodOnly: App = {
      application_id: "app_1",
      name: "other-app",
      instances: [instance("ins_1p", "production", "sk_test_picked")],
    };
    const { run, rows, fetchedApps } = setup({
      apps: [prodOnly],
      pick: { app: "app_1", instance: "ins_1p" },
    });

    const exit = await run();

    expect(exit).toEqual(
      Exit.succeed({ secretKey: "sk_test_picked", target: "other-app (production)" }),
    );
    expect((await rows("")).map((choice) => (choice as { name: string }).name)).toEqual([
      "other-app - Production instance (ins_1p)",
    ]);
    expect(fetchedApps()).toEqual(["app_1"]);
  });

  test("an unlinked directory with no login is a usage error naming the flags", async () => {
    const { run, platform } = setup();

    const exit = await run();

    expect(errorOf(exit).exitCode).toBe(EXIT_CODE.USAGE);
    expect(errorOf(exit).message).toContain("Listing your applications needs `clerk auth login`");
    expect(errorOf(exit).message).toContain("--secret-key");
    expect(platform.prompted).toEqual([]);
  });

  // Only "can't list" offers the resolved instance. A failure after picking
  // another one is that failure, not a reason to offer the destination.
  test("a failure after picking an instance goes through, not to the fallback", async () => {
    const keyless: App = {
      application_id: "app_1",
      name: "other-app",
      instances: [instance("ins_1p", "production")],
    };
    const picked = setup({
      files: KEYLESS_FILES,
      apps: [keyless],
      pick: { app: "app_1", instance: "ins_1p" },
    });

    const exit = await picked.run();

    expect(errorOf(exit).code).toBe(ERROR_CODE.NO_SECRET_KEY);
    expect(errorOf(exit).message).toContain("No secret key found for production instance");
    expect(picked.platform.prompted).toEqual([PROMPT]);
  });

  test("names why it offers the resolved instance when applications can't be listed", async () => {
    const { run, platform } = setup({ files: KEYLESS_FILES, confirms: [true] });

    await run();

    expect(platform.prompted[0]).toContain("Listing your applications needs a login");
  });

  test("an explicit --app that fails to resolve surfaces the error, not the picker", async () => {
    const noKey: App = {
      ...myApp,
      application_id: "app_123",
      instances: [instance("ins_1d", "development")],
    };
    const { run, searched } = setup({ apps: [noKey] });

    const exit = await run({ app: "app_123" });

    expect(errorOf(exit).code).toBe(ERROR_CODE.NO_SECRET_KEY);
    expect(searched()).toBe(false);
  });
});
