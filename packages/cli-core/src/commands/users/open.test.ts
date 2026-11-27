import { test, expect, describe, afterEach, beforeEach, mock } from "bun:test";
import { setMode } from "../../startup/mode.ts";
import { setCurrentEnv } from "../../lib/environment.ts";
import { CliError, ERROR_CODE } from "../../lib/errors.ts";
import { configStubs, keylessTargetStubs, useCaptureLog } from "../../test/lib/stubs.ts";

const mockResolveAppContext = mock();
const mockResolveProfile = mock();
const mockResolveInstanceId = mock();
// Spread the full stub set: a partial module mock only stays valid while
// nothing else in the import graph reaches for the exports it left out.
mock.module("../../lib/config.ts", () => ({
  ...configStubs,
  resolveAppContext: (...args: unknown[]) => mockResolveAppContext(...args),
  resolveProfile: (...args: unknown[]) => mockResolveProfile(...args),
  resolveInstanceId: (...args: unknown[]) => mockResolveInstanceId(...args),
}));

const mockResolveUsersInstanceContext = mock();
mock.module("./interactive/instance-context.ts", () => ({
  resolveUsersInstanceContext: (...args: unknown[]) => mockResolveUsersInstanceContext(...args),
}));

const mockPickUser = mock();
mock.module("./interactive/pick-user.ts", () => ({
  pickUser: (...args: unknown[]) => mockPickUser(...args),
}));

const mockOpenBrowser = mock();
mock.module("../../lib/open.ts", () => ({
  openBrowser: (...args: unknown[]) => mockOpenBrowser(...args),
}));

const mockResolveKeylessTarget = mock();
const mockKeyAccess = mock();
mock.module("../../lib/keyless-target.ts", () => ({
  ...keylessTargetStubs,
  resolveKeylessTarget: (...args: unknown[]) => mockResolveKeylessTarget(...args),
  keyAccess: (...args: unknown[]) => mockKeyAccess(...args),
}));

mock.module("../../lib/spinner.ts", () => ({
  intro: () => {},
  outro: () => {},
  pausedOutro: () => {},
  withSpinner: (_msg: string, fn: () => Promise<unknown>) => fn(),
}));

const { open } = await import("./open.ts");

const CTX = {
  secretKey: "sk_test_123",
  appId: "app_abc123",
  appLabel: "My App",
  instanceId: "ins_prod789",
  instanceLabel: "production",
};

describe("users open", () => {
  const captured = useCaptureLog();

  beforeEach(() => {
    setMode("human");
    setCurrentEnv("production");
    mockResolveAppContext.mockResolvedValue({
      appId: CTX.appId,
      appLabel: CTX.appLabel,
      instanceId: CTX.instanceId,
      instanceLabel: CTX.instanceLabel,
    });
    mockResolveProfile.mockResolvedValue(undefined);
    mockResolveInstanceId.mockReturnValue({
      id: CTX.instanceId,
      label: CTX.instanceLabel,
    });
    mockResolveUsersInstanceContext.mockResolvedValue(CTX);
    mockOpenBrowser.mockResolvedValue({ ok: true, launcher: "open" });
    mockResolveKeylessTarget.mockResolvedValue(undefined);
    mockKeyAccess.mockResolvedValue({ claimed: false, source: ".env.local" });
  });

  afterEach(() => {
    mockResolveAppContext.mockReset();
    mockResolveProfile.mockReset();
    mockResolveInstanceId.mockReset();
    mockResolveUsersInstanceContext.mockReset();
    mockPickUser.mockReset();
    mockOpenBrowser.mockReset();
    mockResolveKeylessTarget.mockReset();
    mockKeyAccess.mockReset();
  });

  describe("on an unclaimed keyless application", () => {
    beforeEach(() => {
      // Nothing linked and no account context — the state `clerk init` leaves
      // behind before anyone claims the app.
      mockResolveAppContext.mockRejectedValue(
        new Error("No Clerk project linked to this directory."),
      );
      mockResolveKeylessTarget.mockResolvedValue({
        secretKey: "sk_test_keyless",
        source: ".env.local",
      });
    });

    test("says the application is unclaimed rather than that nothing is linked", async () => {
      await expect(open({ userId: "user_abc" })).rejects.toThrow(
        /secret key from \.env\.local belongs to an unclaimed accountless application.*no Dashboard page/s,
      );
    });

    test("suggests claiming, and a command that works right now", async () => {
      const error = await open({ userId: "user_abc" }).catch((thrown: unknown) => thrown);
      // `clerk users get` does not exist; `clerk api` is the reader that does.
      expect((error as Error).message).toContain("clerk auth login");
      expect((error as Error).message).toContain("clerk api /users/user_abc");
    });

    // Any `sk_` key lands here, so a claimed application's key does too.
    test("points a claimed application at `clerk link`, without calling it unclaimed", async () => {
      mockKeyAccess.mockResolvedValue({ claimed: true, source: ".env.local" });

      const error = (await open({ userId: "user_abc" }).catch(
        (thrown: unknown) => thrown,
      )) as CliError;

      expect(error.message).toContain("This application belongs to a Clerk account");
      expect(error.message).toContain("Run `clerk link` (or pass `--app <id>`)");
      expect(error.message).toContain("clerk api /users/user_abc");
      expect(error.message).not.toContain("unclaimed");
      expect(error.code).toBe(ERROR_CODE.NOT_LINKED);
    });

    test("covers both cases when Clerk can't say whether the application is claimed", async () => {
      mockKeyAccess.mockResolvedValue({ claimed: undefined, source: ".env.local" });

      const error = await open({ userId: "user_abc" }).catch((thrown: unknown) => thrown);

      const message = (error as Error).message;
      expect(message).toContain("If this application is unclaimed, run `clerk auth login`");
      expect(message).toContain("If it belongs to a Clerk account, run `clerk link`");
    });

    test("does not hijack an explicit --app target", async () => {
      // Naming an application says the user isn't asking about the keyless one
      // sitting in this directory, so that resolution must run untouched.
      await open({ userId: "user_abc", app: "app_other", print: true });

      expect(mockResolveKeylessTarget).not.toHaveBeenCalled();
      expect(captured.out).toContain(`/apps/${CTX.appId}`);
    });
  });

  test("explicit user-id + linked profile: opens dashboard URL for that user", async () => {
    await open({ userId: "user_2x9k" });

    expect(mockResolveAppContext).toHaveBeenCalledWith({
      instance: undefined,
    });
    expect(mockResolveUsersInstanceContext).not.toHaveBeenCalled();
    expect(mockPickUser).not.toHaveBeenCalled();
    expect(mockOpenBrowser).toHaveBeenCalledWith(
      "https://dashboard.clerk.com/apps/app_abc123/instances/ins_prod789/users/user_2x9k",
    );
    expect(captured.err).toContain("Opening");
    expect(captured.err).toContain("users/user_2x9k");
    expect(captured.err).toContain("My App");
    expect(captured.err).toContain("(production)");
  });

  test("--print: plain URL only on stdout, no browser, no intro/outro", async () => {
    await open({ userId: "user_2x9k", print: true });

    expect(captured.out).toBe(
      "https://dashboard.clerk.com/apps/app_abc123/instances/ins_prod789/users/user_2x9k",
    );
    expect(mockOpenBrowser).not.toHaveBeenCalled();
  });

  test("agent mode without --print: emits structured JSON, no browser", async () => {
    setMode("agent");

    await open({ userId: "user_2x9k" });

    const payload = JSON.parse(captured.out);
    expect(payload).toEqual({
      url: "https://dashboard.clerk.com/apps/app_abc123/instances/ins_prod789/users/user_2x9k",
      appId: "app_abc123",
      appName: "My App",
      instanceId: "ins_prod789",
      instanceLabel: "production",
      userId: "user_2x9k",
    });
    expect(mockOpenBrowser).not.toHaveBeenCalled();
  });

  test("agent mode with --print still wins: URL only, no JSON", async () => {
    setMode("agent");

    await open({ userId: "user_2x9k", print: true });

    expect(captured.out).toBe(
      "https://dashboard.clerk.com/apps/app_abc123/instances/ins_prod789/users/user_2x9k",
    );
    expect(() => JSON.parse(captured.out)).toThrow();
    expect(mockOpenBrowser).not.toHaveBeenCalled();
  });

  test("--secret-key alone: uses linked app context and direct BAPI auth", async () => {
    await open({ secretKey: "sk_test_loose", userId: "user_2x9k", print: true });

    expect(mockResolveAppContext).toHaveBeenCalledWith({
      instance: undefined,
    });
    expect(mockResolveUsersInstanceContext).not.toHaveBeenCalled();
    expect(captured.out).toBe(
      "https://dashboard.clerk.com/apps/app_abc123/instances/ins_prod789/users/user_2x9k",
    );
  });

  describe("--secret-key without a resolvable dashboard target", () => {
    beforeEach(() => {
      setMode("agent");
      mockResolveAppContext.mockRejectedValue(
        new CliError("Not linked.", { code: ERROR_CODE.NOT_LINKED }),
      );
      mockResolveUsersInstanceContext.mockRejectedValue(
        new CliError("Not linked.", { code: ERROR_CODE.NOT_LINKED }),
      );
      // A different key in this directory must not speak for the one passed.
      mockResolveKeylessTarget.mockResolvedValue({
        secretKey: "sk_test_local",
        source: ".env.local",
      });
    });

    test("classifies the passed key, not the directory's", async () => {
      mockKeyAccess.mockResolvedValue({ claimed: false, source: "the `--secret-key` flag" });

      await expect(open({ secretKey: "sk_test_loose", userId: "user_2x9k" })).rejects.toThrow(
        /secret key from the `--secret-key` flag belongs to an unclaimed/,
      );
      expect(mockKeyAccess).toHaveBeenCalledWith({
        secretKey: "sk_test_loose",
        source: "the `--secret-key` flag",
      });
      expect(mockResolveKeylessTarget).not.toHaveBeenCalled();
      expect(mockOpenBrowser).not.toHaveBeenCalled();
    });

    test("points a claimed passed key at `--app`, as not_linked", async () => {
      mockKeyAccess.mockResolvedValue({ claimed: true, source: "the `--secret-key` flag" });

      const error = (await open({ secretKey: "sk_test_loose", userId: "user_2x9k" }).catch(
        (thrown: unknown) => thrown,
      )) as CliError;

      expect(error.message).toContain("or pass `--app <id>`");
      expect(error.code).toBe(ERROR_CODE.NOT_LINKED);
    });

    test("rejects a passed key that isn't a secret key before asking Clerk", async () => {
      await expect(open({ secretKey: "ak_test_wrong", userId: "user_2x9k" })).rejects.toThrow(
        /Expected a Secret key/,
      );
      expect(mockKeyAccess).not.toHaveBeenCalled();
    });
  });

  test("no user-id + human mode: invokes pickUser and uses returned id", async () => {
    mockPickUser.mockResolvedValue("user_picked");

    await open({ print: true });

    expect(mockPickUser).toHaveBeenCalledWith({
      secretKey: CTX.secretKey,
      message: "Pick a user to open in the dashboard:",
    });
    expect(captured.out).toBe(
      "https://dashboard.clerk.com/apps/app_abc123/instances/ins_prod789/users/user_picked",
    );
  });

  test("no user-id + agent mode: throws usage error, does not invoke pickUser", async () => {
    setMode("agent");

    await expect(open({})).rejects.toThrow(/User ID is required/);
    expect(mockPickUser).not.toHaveBeenCalled();
    expect(mockOpenBrowser).not.toHaveBeenCalled();
  });

  describe("no user-id + --secret-key without a resolvable dashboard target", () => {
    beforeEach(() => {
      mockResolveUsersInstanceContext.mockResolvedValue({ secretKey: "sk_test_loose" });
    });

    test("refuses an unclaimed key before the picker, pointing at claiming it", async () => {
      mockKeyAccess.mockResolvedValue({ claimed: false, source: "the `--secret-key` flag" });

      const error = await open({ secretKey: "sk_test_loose" }).catch((thrown: unknown) => thrown);

      expect((error as Error).message).toContain(
        "secret key from the `--secret-key` flag belongs to an unclaimed accountless application",
      );
      expect((error as Error).message).toContain("clerk auth login");
      expect(mockKeyAccess).toHaveBeenCalledWith({
        secretKey: "sk_test_loose",
        source: "the `--secret-key` flag",
      });
      expect(mockPickUser).not.toHaveBeenCalled();
    });

    test("refuses a claimed key before the picker, pointing at `--app`, as not_linked", async () => {
      mockKeyAccess.mockResolvedValue({ claimed: true, source: "the `--secret-key` flag" });

      const error = (await open({ secretKey: "sk_test_loose" }).catch(
        (thrown: unknown) => thrown,
      )) as CliError;

      expect(error.message).toContain("or pass `--app <id>`");
      expect(error.code).toBe(ERROR_CODE.NOT_LINKED);
      expect(mockPickUser).not.toHaveBeenCalled();
    });

    // `--instance` skips the claim check, but `--app` is still missing.
    test("with --instance, refuses before the picker with the usage error", async () => {
      await expect(open({ secretKey: "sk_test_loose", instance: "dev" })).rejects.toThrow(
        /Cannot build a dashboard URL from --secret-key alone/,
      );
      expect(mockKeyAccess).not.toHaveBeenCalled();
      expect(mockPickUser).not.toHaveBeenCalled();
    });
  });

  test("forwards --app and --instance to the resolver", async () => {
    mockResolveProfile.mockResolvedValue(undefined);

    await open({ userId: "user_2x9k", app: "app_other", instance: "prod", print: true });

    expect(mockResolveUsersInstanceContext).toHaveBeenCalledWith({
      app: "app_other",
      instance: "prod",
    });
  });

  test("accepts --secret-key combined with --app and --instance", async () => {
    mockResolveProfile.mockResolvedValue(undefined);
    mockResolveUsersInstanceContext.mockReset();
    mockResolveUsersInstanceContext
      .mockRejectedValueOnce(new Error("Not authenticated"))
      .mockResolvedValueOnce(CTX);

    await open({
      userId: "user_2x9k",
      print: true,
      secretKey: "sk_test_direct",
      app: "app_other",
      instance: "prod",
    });

    expect(mockResolveUsersInstanceContext).toHaveBeenCalledWith({
      app: "app_other",
      instance: "prod",
    });
    expect(mockResolveUsersInstanceContext).toHaveBeenCalledWith({
      secretKey: "sk_test_direct",
      app: "app_other",
      instance: "prod",
    });
  });

  test("propagates NOT_LINKED when resolver throws (agent mode, no targeting)", async () => {
    setMode("agent");
    const { CliError, ERROR_CODE } = await import("../../lib/errors.ts");
    mockResolveAppContext.mockRejectedValueOnce(
      new CliError("Not linked.", {
        code: ERROR_CODE.NOT_LINKED,
      }),
    );
    mockResolveUsersInstanceContext.mockRejectedValueOnce(
      new CliError("Not linked.", {
        code: ERROR_CODE.NOT_LINKED,
      }),
    );

    await expect(open({ userId: "user_2x9k" })).rejects.toThrow(/Not linked/);
  });

  test("registers an action in the users registry", async () => {
    const { listUsersActions } = await import("./registry.ts");
    const actions = listUsersActions();
    const action = actions.find((a) => a.key === "open");
    expect(action).toBeDefined();
    expect(action?.label).toBe("Open user in dashboard");
  });

  test("rejects malformed user IDs with a usage error", async () => {
    await expect(open({ userId: "../foo", print: true })).rejects.toThrow(/Invalid user ID/);

    await expect(open({ userId: "not-a-user-id", print: true })).rejects.toThrow(/Invalid user ID/);

    expect(mockResolveUsersInstanceContext).not.toHaveBeenCalled();
  });
});
