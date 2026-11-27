import { afterEach, describe, expect, test } from "bun:test";
import { Exit } from "effect";
import { runCommandEffect } from "../../test/lib/command.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import { _resetMode } from "../../startup/mode.ts";
import { webhooksTokenProgram, type WebhooksTokenOptions } from "./token.ts";

const TOKEN_RE = /^c_[0-9A-Za-z]{10}$/;

function runToken(options: WebhooksTokenOptions, mode: "human" | "agent" = "human") {
  const platform = fakePlatform();
  return runCommandEffect(webhooksTokenProgram(options), platform.layer, mode).then((exit) => ({
    exit,
    platform,
  }));
}

describe("webhooks token", () => {
  const captured = useCaptureLog();

  afterEach(() => {
    _resetMode();
  });

  test("prints the bare token on stdout and a Next steps block on stderr (human)", async () => {
    const { exit } = await runToken({});

    expect(Exit.isSuccess(exit)).toBe(true);
    const token = captured.out.trim();
    expect(token).toMatch(TOKEN_RE);
    expect(captured.err).toContain("Next steps");
    expect(captured.err).toContain("That's your relay token (above)"); // labels the bare stdout token
    expect(captured.err).toContain(`--token ${token}`); // step references the same token
    expect(captured.err).toContain("dashboard.clerk.com/last-active?path=webhooks"); // links to register the endpoint
  });

  test("--json prints a { token } object and no Next steps", async () => {
    await runToken({ json: true });

    const parsed = JSON.parse(captured.out) as { token: string };
    expect(parsed.token).toMatch(TOKEN_RE);
    expect(captured.err).toBe("");
  });

  test("agent mode still prints the BARE token (pipeable) with no Next steps", async () => {
    // Command substitution `$(clerk webhooks token)` runs non-interactively, so
    // the bare token — not JSON — must be the default stdout output.
    await runToken({}, "agent");

    expect(captured.out.trim()).toMatch(TOKEN_RE);
    expect(captured.err).toBe("");
  });

  test("successive calls produce different tokens", async () => {
    await runToken({});
    const first = captured.out.trim().split("\n")[0];
    captured.clear();
    await runToken({});
    const second = captured.out.trim().split("\n")[0];

    expect(first).toMatch(TOKEN_RE);
    expect(second).toMatch(TOKEN_RE);
    expect(first).not.toBe(second);
  });

  test("does not touch the config file", async () => {
    // `listen` owns the stored relay token; `token` only prints a fresh one.
    const { platform } = await runToken({});

    expect(platform.files).toStrictEqual({});
  });
});
