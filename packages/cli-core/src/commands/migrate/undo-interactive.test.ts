/**
 * `clerk migrate undo` with a human at the prompt.
 */
import fs from "node:fs";
import { expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { toFailure } from "../../lib/errors.ts";
import { captureLog } from "../../test/lib/effect.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import { startRun } from "./lib/run-store.ts";
import { drive, realFileSystem } from "./test-helpers.ts";
import { undoProgram } from "./undo.ts";

const realFs = realFileSystem();

const BAPI_URL = "https://api.clerk.test";
const IMPORT_STARTED = "2026-09-01T00:00:00.000Z";
const AFTER_IMPORT = Date.parse("2026-09-02T00:00:00.000Z");

/**
 * A stubbed instance holding `instanceUsers` (Clerk IDs, each with its last
 * sign-in), recording the IDs it deletes.
 */
const fakeClerk =
  (instanceUsers: Map<string, number | null>, deletes: string[]) =>
  (request: RecordedRequest): Response => {
    const url = new URL(request.url);
    if (url.pathname === "/v1/instance") {
      return jsonResponse({ object: "instance", id: "ins_1", environment_type: "development" });
    }
    if (request.method === "GET" && url.pathname === "/v1/users") {
      return jsonResponse(
        url.searchParams
          .getAll("user_id")
          .filter((id) => instanceUsers.has(id))
          .map((id) => ({ id, last_sign_in_at: instanceUsers.get(id) })),
      );
    }
    if (request.method === "DELETE") {
      const id = url.pathname.split("/").pop() as string;
      deletes.push(id);
      instanceUsers.delete(id);
      return jsonResponse({ id, deleted: true });
    }
    return new Response("unexpected", { status: 500 });
  };

// The prompt warned about user_a. While it waited, user_a was deleted
// elsewhere and user_b signed in: one signed in either way, so a count would
// match, and user_b would be deleted with nobody agreeing to it.
it.effect(
  "refuses a user who signed in while the prompt waited, though the count is the same",
  () =>
    Effect.gen(function* () {
      yield* captureLog;
      const runsDir = fs.realpathSync(yield* realFs.makeTempDirectoryScoped());
      const deletes: string[] = [];
      const instanceUsers = new Map<string, number | null>([
        ["user_a", AFTER_IMPORT],
        ["user_b", null],
      ]);
      const platform = (confirm?: () => Promise<boolean>) =>
        fakePlatform({
          env: { CLERK_BACKEND_API_URL: BAPI_URL },
          fileSystem: realFs,
          spawn: notARepo,
          respond: fakeClerk(instanceUsers, deletes),
          ...(confirm ? { confirm } : {}),
        }).layer;

      const seeded = yield* drive(
        Effect.gen(function* () {
          const run = yield* startRun(runsDir, {
            kind: "import",
            target: { instanceId: "ins_1", env: "development" },
            source: "clerk",
          });
          yield* run.update({ startedAt: IMPORT_STARTED });
          yield* run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
          yield* run.append({ sourceId: "b", status: "created", clerkId: "user_b" });
          return yield* run.finish();
        }),
        platform(),
        { mode: "agent" },
      );
      if (!Exit.isSuccess(seeded)) throw new Error("could not seed the import run");

      const exit = yield* drive(
        undoProgram(seeded.value.id, { secretKey: "sk_test_x", runsDir, cwd: runsDir }),
        platform(async () => {
          instanceUsers.delete("user_a");
          instanceUsers.set("user_b", AFTER_IMPORT);
          return true;
        }),
        { mode: "human" },
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(toFailure(failureOf(exit)).message).toMatch(
        /1 more user the import created signed in after the preview/,
      );
      expect(deletes).toEqual([]);
    }),
);
