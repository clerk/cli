/**
 * What each command group reports when Clerk answers with an error, or with
 * something it can't read: the exit code, the agent-mode output, and the
 * requests made. `clerk-errors.expected.json` was recorded with the CLI's
 * hand-built clients; re-record with `CLERK_RECORD_FAILURE_REPORT=1` only for
 * an intended user-visible change.
 */

import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { agentsMcpCheckProgram } from "../commands/agents/mcp/check.ts";
import { appsCreateProgram } from "../commands/apps/create.ts";
import { appsListProgram } from "../commands/apps/list.ts";
import { configPullProgram } from "../commands/config/pull.ts";
import { configPatchProgram } from "../commands/config/push.ts";
import { deployStatusProgram } from "../commands/deploy/status-command.ts";
import { doctorProgram } from "../commands/doctor/doctor.ts";
import { revokeProgram } from "../commands/impersonate/revoke.ts";
import { whoamiProgram } from "../commands/whoami/whoami.ts";
import { linkProgram } from "../commands/link/link.ts";
import { logsSchemaProgram } from "../commands/logs/schema.ts";
import { exportClerkProgram } from "../commands/migrate/export/clerk.ts";
import { drive } from "../commands/migrate/test-helpers.ts";
import { usersCreateProgram } from "../commands/users/create.ts";
import { usersListProgram } from "../commands/users/list.ts";
import { reportError } from "../cli-program.ts";
import { CommandFailure } from "../startup/failure.ts";
import { DEV_INSTANCE, LINKED_PROFILE } from "../test/lib/api.ts";
import { captureLogOnly, forceMode, preserveExitCode } from "../test/lib/effect.ts";
import { fakeClerk, type Scenario, scenarios, SECRET_KEY } from "../test/lib/fake-clerk.ts";
import {
  jsonResponse,
  reportedFailureOf,
  SESSION_KEYCHAIN_KEY,
  storedSession,
} from "../test/lib/platform.ts";
import { Plapi } from "./plapi.ts";
import type { MainServices } from "./runtime.ts";
import expected from "./clerk-errors.expected.json";

const params = <T>(value: T) => value as never;
const secretKey = SECRET_KEY;
const app = "app_1";

const COMMANDS: Record<string, Effect.Effect<unknown, unknown, MainServices>> = {
  "apps list": appsListProgram(params({})),
  "apps create": appsCreateProgram("My App", params({})),
  "config pull": configPullProgram(params({ app })),
  "config patch": configPatchProgram(
    params({ app, json: '{"session":{"lifetime":1}}', yes: true }),
  ),
  "deploy status": deployStatusProgram(params({ app })),
  link: linkProgram(params({ app })),
  "agents mcp check": agentsMcpCheckProgram(undefined, params({ app }), process.cwd()),
  "init: native settings": Effect.flatMap(Plapi, (api) => api.getNativeSettings(app, "ins_dev")),
  "init: iOS registrations": Effect.flatMap(Plapi, (api) =>
    api.listIOSApplications(app, "ins_dev"),
  ),
  "users list": usersListProgram(params({ secretKey })),
  "users create": usersCreateProgram(params({ secretKey, email: "a@x.dev", yes: true })),
  "impersonate revoke": revokeProgram(params({ actorTokenId: "act_1", secretKey, yes: true })),
  "init: OAuth resources": Effect.flatMap(Plapi, (api) => api.listOAuthResources(app, "ins_dev")),
  whoami: whoamiProgram(),
  "logs schema": logsSchemaProgram(undefined, { secretKey }),
  "migrate export": exportClerkProgram(params({ secretKey, output: "/out/users.json" })),
  doctor: doctorProgram(params({ json: true })),
};

const LINKS_CWD = new Set(["deploy status"]);

const SCENARIOS: Record<string, () => Scenario> = {
  notFound: () => scenarios.notFound(),
  validation: () => scenarios.validation(),
  rateLimited: () => scenarios.rateLimited(1),
  "serverError 500": () => scenarios.serverError(500),
  "serverError 599": () => scenarios.serverError(599),
  nonJson2xx: () => scenarios.nonJson2xx(),
  "empty 2xx": () => () => new Response("", { status: 200 }),
  "unexpected 2xx": () => scenarios.ok({}),
  "paginated, then a failure": () => {
    const first = scenarios.paginated([{ data: [{ id: "res_1" }], total_count: 2 }]);
    let calls = 0;
    return (request) => (calls++ === 0 ? first(request) : scenarios.serverError(502)(request));
  },
};

const report = (command: string, scenario: string) =>
  Effect.gen(function* () {
    yield* preserveExitCode;
    yield* forceMode("agent");
    const captured = yield* captureLogOnly;
    // Applications resolve, so the scenario answers the command's own calls.
    const cwd = process.cwd();
    const answer = SCENARIOS[scenario]!();
    // `impersonate` needs a login email before it calls the Backend API.
    const signedIn = command === "impersonate revoke";
    const scripted: Scenario = (request) =>
      signedIn && new URL(request.url).pathname.endsWith("/userinfo")
        ? jsonResponse({ sub: "user_op", email: "op@example.com" })
        : answer(request);
    const platform = fakeClerk(scripted, {
      ...(signedIn ? { keychain: { [SESSION_KEYCHAIN_KEY]: storedSession() } } : {}),
      apps: command === "link" ? {} : { app_1: [DEV_INSTANCE] },
      profiles: LINKS_CWD.has(command) ? { [cwd]: LINKED_PROFILE } : {},
      // `whoami` reads the project's own key when nobody is signed in.
      ...(command === "whoami"
        ? {
            env: { CLERK_PLATFORM_API_KEY: "" },
            files: { [`${cwd}/.env.local`]: `CLERK_SECRET_KEY=${SECRET_KEY}\n` },
          }
        : {}),
    });
    process.exitCode = 0;
    const exit = yield* drive(COMMANDS[command]!, platform.layer, { mode: "agent" });
    yield* forceMode("agent");
    const code = Exit.isFailure(exit)
      ? reportError(new CommandFailure(reportedFailureOf(exit)), false)
      : Number(process.exitCode ?? 0);
    return {
      exit: code,
      stdout: captured.out,
      // A migrate run's ID has the local time and a random suffix.
      stderr: captured.err.replace(/\d{8}-\d{6}-[0-9a-f]{4}/g, "<run>"),
      // The query's order is not part of the contract.
      requests: platform.requests.map(
        (request) => `${request.method} ${new URL(request.url).pathname}`,
      ),
    };
  });

const cases = Object.keys(COMMANDS).flatMap((command) =>
  Object.keys(SCENARIOS).map((scenario) => ({ command, scenario })),
);

describe("a Clerk API answer a command can't use", () => {
  if (process.env.CLERK_RECORD_FAILURE_REPORT === "1") {
    it.effect(
      "records the reports",
      () =>
        Effect.gen(function* () {
          const recorded: Record<string, unknown> = {};
          for (const { command, scenario } of cases) {
            recorded[`${command} / ${scenario}`] = yield* Effect.scoped(report(command, scenario));
          }
          yield* Effect.promise(async () =>
            Bun.write(
              new URL("./clerk-errors.expected.json", import.meta.url),
              `${JSON.stringify(recorded, null, 2)}\n`,
            ),
          );
        }),
      60_000,
    );
    return;
  }

  it("has a recording for every case", () => {
    expect(Object.keys(expected).toSorted()).toEqual(
      cases.map(({ command, scenario }) => `${command} / ${scenario}`).toSorted(),
    );
  });

  it.effect.each(cases)("$command / $scenario", ({ command, scenario }) =>
    Effect.gen(function* () {
      const actual = yield* report(command, scenario);
      expect(actual).toEqual(expected[`${command} / ${scenario}` as keyof typeof expected]);
    }),
  );
});
