import { describe, expect, it } from "@effect/vitest";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { Exit, Effect } from "effect";
import { fakePlatform } from "../../test/lib/platform.ts";
import { webhooksTokenProgram, type WebhooksTokenOptions } from "./token.ts";

const TOKEN_RE = /^c_[0-9A-Za-z]{10}$/;

function runToken(options: WebhooksTokenOptions, mode: "human" | "agent" = "human") {
  const platform = fakePlatform();
  return runCommand(webhooksTokenProgram(options), platform.layer, mode).pipe(
    Effect.map((exit) => ({
      exit,
      platform,
    })),
  );
}

describe("webhooks token", () => {
  it.effect("prints the bare token on stdout and a Next steps block on stderr (human)", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { exit } = yield* runToken({});

      expect(Exit.isSuccess(exit)).toBe(true);
      const token = captured.out.trim();
      expect(token).toMatch(TOKEN_RE);
      expect(captured.err).toContain("Next steps");
      expect(captured.err).toContain("That's your relay token (above)"); // labels the bare stdout token
      expect(captured.err).toContain(`--token ${token}`); // step references the same token
      expect(captured.err).toContain("dashboard.clerk.com/last-active?path=webhooks"); // links to register the endpoint
    }),
  );

  it.effect("--json prints a { token } object and no Next steps", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* runToken({ json: true });

      const parsed = JSON.parse(captured.out) as { token: string };
      expect(parsed.token).toMatch(TOKEN_RE);
      expect(captured.err).toBe("");
    }),
  );

  it.effect("agent mode still prints the BARE token (pipeable) with no Next steps", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      // Command substitution `$(clerk webhooks token)` runs non-interactively, so
      // the bare token — not JSON — must be the default stdout output.
      yield* runToken({}, "agent");

      expect(captured.out.trim()).toMatch(TOKEN_RE);
      expect(captured.err).toBe("");
    }),
  );

  it.effect("successive calls produce different tokens", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* runToken({});
      const first = captured.out.trim().split("\n")[0];
      captured.clear();
      yield* runToken({});
      const second = captured.out.trim().split("\n")[0];

      expect(first).toMatch(TOKEN_RE);
      expect(second).toMatch(TOKEN_RE);
      expect(first).not.toBe(second);
    }),
  );

  it.effect("does not touch the config file", () =>
    Effect.gen(function* () {
      yield* captureLog;
      // `listen` owns the stored relay token; `token` only prints a fresh one.
      const { platform } = yield* runToken({});

      expect(platform.files).toStrictEqual({});
    }),
  );
});
