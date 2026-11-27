/**
 * `clerk migrate undo` with a human at the prompt.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Exit } from "effect";
import { toFailure } from "../../lib/errors.ts";
import { _resetMode } from "../../startup/mode.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import { startRun } from "./lib/run-store.ts";
import { driveEffect, realFileSystem } from "./test-helpers.ts";
import { undoProgram } from "./undo.ts";

useCaptureLog();
const realFs = realFileSystem();

const BAPI_URL = "https://api.clerk.test";
const IMPORT_STARTED = "2026-09-01T00:00:00.000Z";
const AFTER_IMPORT = Date.parse("2026-09-02T00:00:00.000Z");

let runsDir: string;
/** Clerk IDs the stubbed instance holds, with each one's last sign-in. */
let instanceUsers: Map<string, number | null>;
let deletes: string[];

const clerk = (request: RecordedRequest): Response => {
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

beforeEach(() => {
  runsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-undo-human-")));
  deletes = [];
});

afterEach(() => {
  _resetMode();
  fs.rmSync(runsDir, { recursive: true, force: true });
});

// The prompt warned about user_a. While it waited, user_a was deleted
// elsewhere and user_b signed in: one signed in either way, so a count would
// match, and user_b would be deleted with nobody agreeing to it.
test("refuses a user who signed in while the prompt waited, though the count is the same", async () => {
  instanceUsers = new Map([
    ["user_a", AFTER_IMPORT],
    ["user_b", null],
  ]);
  const platform = (confirm?: () => Promise<boolean>) =>
    fakePlatform({
      env: { CLERK_BACKEND_API_URL: BAPI_URL },
      fileSystem: realFs,
      spawn: notARepo,
      respond: clerk,
      ...(confirm ? { confirm } : {}),
    }).layer;

  const seeded = await driveEffect(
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

  const exit = await driveEffect(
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
});
