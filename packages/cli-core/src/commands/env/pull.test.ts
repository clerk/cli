import { test, expect, describe, beforeEach, afterEach, spyOn, mock } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { lookupFramework, type FrameworkInfo } from "../../lib/framework.ts";
import {
  credentialStoreStubs,
  gitStubs,
  configStubs,
  stubFetch,
  useCaptureLog,
} from "../../test/lib/stubs.ts";

mock.module("../../lib/credential-store.ts", () => credentialStoreStubs);
const ensureGitignoredFileMock = mock(async (_cwd: string, _relativePath: string) => {});
mock.module("../../lib/git.ts", () => ({
  ...gitStubs,
  ensureGitignoredFile: ensureGitignoredFileMock,
}));
mock.module("../../lib/spinner.ts", () => ({
  intro: () => {},
  outro: () => {},
  pausedOutro: () => {},
  bar: () => {},
  withGutter: async (
    _title: string,
    fn: (controls: { setNextSteps: (steps: readonly string[]) => void }) => Promise<unknown>,
  ) => fn({ setNextSteps: () => {} }),
  withSpinner: async (msg: string, fn: () => Promise<unknown>) => {
    console.error(msg);
    return fn();
  },
}));

type Profile = { workspaceId: string; appId: string; instances: Record<string, string> };
const _profiles: Record<string, Profile> = {};
const INSTANCE_ALIASES: Record<string, string> = {
  dev: "development",
  development: "development",
  prod: "production",
  production: "production",
};

mock.module("../../lib/config.ts", () => ({
  ...configStubs,
  setProfile: async (path: string, profile: Profile) => {
    _profiles[path] = profile;
  },
  resolveProfile: async (cwd: string) => {
    if (_profiles[cwd])
      return { path: cwd, profile: _profiles[cwd], resolvedVia: "directory" as const };
    return undefined;
  },
  resolveInstanceId: (profile: Profile, flag?: string) => {
    if (!flag) return { id: profile.instances.development, label: "development" };
    const env = INSTANCE_ALIASES[flag];
    if (!env) return { id: flag, label: flag };
    const id = profile.instances[env];
    if (!id) throw new Error(`No ${env} instance configured. Run \`clerk link\` to set one up.`);
    return { id, label: env };
  },
  resolveAppContext: async (options: { app?: string; instance?: string; cwd?: string }) => {
    if (options.app) {
      const app = {
        application_id: "app_1",
        instances: [
          {
            instance_id: "ins_dev",
            environment_type: "development",
            publishable_key: "pk_test_abc123",
            secret_key: "sk_test_xyz789",
          },
          {
            instance_id: "ins_prod",
            environment_type: "production",
            publishable_key: "pk_live_abc123",
            secret_key: "sk_live_xyz789",
          },
        ],
      };
      if (options.instance) {
        const env = INSTANCE_ALIASES[options.instance];
        if (env) {
          const matched = app.instances.find((i) => i.environment_type === env);
          if (!matched) throw new Error(`No ${env} instance found for application ${options.app}.`);
          return {
            appId: options.app,
            appLabel: options.app,
            instanceId: matched.instance_id,
            instanceLabel: env,
          };
        }
        return {
          appId: options.app,
          appLabel: options.app,
          instanceId: options.instance,
          instanceLabel: options.instance,
        };
      }
      return {
        appId: options.app,
        appLabel: options.app,
        instanceId: "ins_dev",
        instanceLabel: "development",
      };
    }

    const profile = _profiles[options.cwd ?? process.cwd()];
    if (!profile) throw new Error("No Clerk project linked");
    const instance = !options.instance
      ? { id: profile.instances.development, label: "development" }
      : (() => {
          const env = INSTANCE_ALIASES[options.instance];
          if (!env) return { id: options.instance, label: options.instance };
          const id = profile.instances[env];
          if (!id)
            throw new Error(`No ${env} instance configured. Run \`clerk link\` to set one up.`);
          return { id, label: env };
        })();

    return {
      appId: profile.appId,
      appLabel: profile.appId,
      instanceId: instance.id,
      instanceLabel: instance.label,
    };
  },
}));

const { _setConfigDir, setProfile } = (await import("../../lib/config.ts")) as any;

describe("env pull", () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  const originalCwd = process.cwd;
  let tempDir: string;
  let errorSpy: ReturnType<typeof spyOn>;
  let logSpy: ReturnType<typeof spyOn>;
  let exitSpy: ReturnType<typeof spyOn>;
  const captured = useCaptureLog();

  const mockApplication = {
    application_id: "app_1",
    instances: [
      {
        instance_id: "ins_dev",
        environment_type: "development",
        publishable_key: "pk_test_abc123",
        secret_key: "sk_test_xyz789",
      },
      {
        instance_id: "ins_prod",
        environment_type: "production",
        publishable_key: "pk_live_abc123",
        secret_key: "sk_live_xyz789",
      },
    ],
  };

  beforeEach(async () => {
    ensureGitignoredFileMock.mockClear();
    Object.keys(_profiles).forEach((k) => delete _profiles[k]);
    tempDir = await mkdtemp(join(tmpdir(), "clerk-env-pull-test-"));
    _setConfigDir(tempDir);
    process.env.CLERK_PLATFORM_API_KEY = "test_key";
    process.env.CLERK_PLATFORM_API_URL = "https://test-api.clerk.com";

    // Write a package.json so framework detection works (fallback)
    await Bun.write(
      join(tempDir, "package.json"),
      JSON.stringify({ dependencies: { express: "4.0.0" } }),
    );

    // Mock cwd to tempDir so file resolution works
    process.cwd = () => tempDir;

    errorSpy = spyOn(console, "error").mockImplementation(() => {});
    logSpy = spyOn(console, "log").mockImplementation(() => {});
    exitSpy = spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit");
    });
    stubFetch(async () => new Response(JSON.stringify(mockApplication), { status: 200 }));
  });

  afterEach(async () => {
    _setConfigDir(undefined);
    process.env = { ...originalEnv };
    process.cwd = originalCwd;
    globalThis.fetch = originalFetch;
    errorSpy.mockRestore();
    logSpy.mockRestore();
    exitSpy.mockRestore();
    await rm(tempDir, { recursive: true, force: true });
  });

  async function runEnvPull(
    options: {
      app?: string;
      instance?: string;
      file?: string;
      cwd?: string;
      print?: boolean;
      framework?: FrameworkInfo;
    } = {},
  ) {
    const { pull } = await import("./pull.ts");
    return pull(options);
  }

  test("errors when no profile is linked", async () => {
    await expect(runEnvPull()).rejects.toThrow("No Clerk project linked");
  });

  test("errors when CLERK_PLATFORM_API_KEY is missing", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    delete process.env.CLERK_PLATFORM_API_KEY;

    await expect(runEnvPull()).rejects.toThrow("Not authenticated");
  });

  test("creates .env.local with keys when no env file exists", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });

    await runEnvPull();

    const content = await Bun.file(join(tempDir, ".env.local")).text();
    expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
    expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    expect(ensureGitignoredFileMock).toHaveBeenCalledWith(tempDir, ".env.local");
  });

  test.each([
    ["react", "VITE_CLERK_PUBLISHABLE_KEY", ".env.local"],
    ["hono", "CLERK_PUBLISHABLE_KEY", ".env"],
  ])(
    "uses the framework selected by init in a mixed project: %s",
    async (framework, keyName, envFile) => {
      await setProfile(tempDir, {
        workspaceId: "org_1",
        appId: "app_1",
        instances: { development: "ins_dev" },
      });
      await Bun.write(
        join(tempDir, "package.json"),
        JSON.stringify({ dependencies: { react: "19", vite: "7", hono: "5" } }),
      );
      await runEnvPull({ framework: lookupFramework(framework)! });
      const content = await Bun.file(join(tempDir, envFile)).text();
      expect(content).toContain(`${keyName}=pk_test_abc123`);
      expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    },
  );

  test("updates existing .env.local preserving other vars", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(join(tempDir, ".env.local"), "DB_URL=postgres://localhost\nAPP_NAME=myapp\n");

    await runEnvPull();

    const content = await Bun.file(join(tempDir, ".env.local")).text();
    expect(content).toContain("DB_URL=postgres://localhost");
    expect(content).toContain("APP_NAME=myapp");
    expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
    expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
  });

  test("updates existing Clerk keys in-place", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(
      join(tempDir, ".env.local"),
      "CLERK_PUBLISHABLE_KEY=old_pk\nOTHER=val\nCLERK_SECRET_KEY=old_sk\n",
    );

    await runEnvPull();

    const content = await Bun.file(join(tempDir, ".env.local")).text();
    expect(content).toBe(
      "CLERK_PUBLISHABLE_KEY=pk_test_abc123\nOTHER=val\nCLERK_SECRET_KEY=sk_test_xyz789\n",
    );
  });

  test("falls back to .env when .env.local does not exist and .env has Clerk keys", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(join(tempDir, ".env"), "EXISTING=value\nCLERK_SECRET_KEY=old_sk\n");

    await runEnvPull();

    const content = await Bun.file(join(tempDir, ".env")).text();
    expect(content).toContain("EXISTING=value");
    expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    // Should not have created .env.local since .env already had Clerk keys
    expect(await Bun.file(join(tempDir, ".env.local")).exists()).toBe(false);
  });

  test("falls back to .env when it contains NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(
      join(tempDir, "package.json"),
      JSON.stringify({ dependencies: { next: "14.0.0" } }),
    );
    await Bun.write(
      join(tempDir, ".env"),
      "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=old_pk\nCLERK_SECRET_KEY=old_sk\n",
    );

    await runEnvPull();

    const content = await Bun.file(join(tempDir, ".env")).text();
    expect(content).toContain("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_abc123");
    expect(await Bun.file(join(tempDir, ".env.local")).exists()).toBe(false);
  });

  test("falls back to .env when it contains VITE_CLERK_PUBLISHABLE_KEY", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(
      join(tempDir, "package.json"),
      JSON.stringify({ dependencies: { react: "19.0.0" } }),
    );
    await Bun.write(
      join(tempDir, ".env"),
      "VITE_CLERK_PUBLISHABLE_KEY=old_pk\nCLERK_SECRET_KEY=old_sk\n",
    );

    await runEnvPull();

    const content = await Bun.file(join(tempDir, ".env")).text();
    expect(content).toContain("VITE_CLERK_PUBLISHABLE_KEY=pk_test_abc123");
    expect(await Bun.file(join(tempDir, ".env.local")).exists()).toBe(false);
  });

  test("creates preferred file when .env exists but has no Clerk keys", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(join(tempDir, ".env"), "EXISTING=value\n");

    await runEnvPull();

    // Express prefers .env.local; .env exists but has no Clerk keys,
    // so keys go to the preferred file
    const content = await Bun.file(join(tempDir, ".env.local")).text();
    expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
  });

  test("falls back to .env when Clerk keys are indented, spaced, or use CRLF", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(join(tempDir, ".env"), "EXISTING=value\r\n  CLERK_SECRET_KEY = old_sk\r\n");

    await runEnvPull();

    const content = await Bun.file(join(tempDir, ".env")).text();
    expect(content).toContain("EXISTING=value\n");
    expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789\n");
    expect(content).not.toContain("old_sk");
    expect(content).not.toContain("# Clerk");
    expect(await Bun.file(join(tempDir, ".env.local")).exists()).toBe(false);
  });

  test("ignores commented-out Clerk keys when deciding fallback file", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(join(tempDir, ".env"), "# CLERK_SECRET_KEY=old_sk\nEXISTING=value\n");

    await runEnvPull();

    expect(await Bun.file(join(tempDir, ".env.local")).exists()).toBe(true);
    const content = await Bun.file(join(tempDir, ".env.local")).text();
    expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
  });

  test("falls back to .env when it contains prefixed secret key like NUXT_CLERK_SECRET_KEY", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(join(tempDir, ".env"), "EXISTING=value\nNUXT_CLERK_SECRET_KEY=old_sk\n");

    await runEnvPull();

    const content = await Bun.file(join(tempDir, ".env")).text();
    expect(content).toContain("EXISTING=value");
    expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    expect(await Bun.file(join(tempDir, ".env.local")).exists()).toBe(false);
  });

  test("writes to .env.development.local when it exists (highest priority)", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(join(tempDir, ".env.local"), "OTHER=1\n");
    await Bun.write(join(tempDir, ".env.development.local"), "DEV_LOCAL=1\n");

    await runEnvPull();

    const content = await Bun.file(join(tempDir, ".env.development.local")).text();
    expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    // .env.local should be untouched
    expect(await Bun.file(join(tempDir, ".env.local")).text()).toBe("OTHER=1\n");
  });

  test("writes to .env.development.local even when preferred file does not exist", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(join(tempDir, ".env.development.local"), "DEV_LOCAL=1\n");

    await runEnvPull();

    const content = await Bun.file(join(tempDir, ".env.development.local")).text();
    expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    expect(await Bun.file(join(tempDir, ".env.local")).exists()).toBe(false);
  });

  test("uses --file flag to target specific file", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });

    await runEnvPull({ file: ".env.development" });

    const content = await Bun.file(join(tempDir, ".env.development")).text();
    expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
  });

  test("writes --file to an absolute path outside cwd", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });

    const outsideDir = await mkdtemp(join(tmpdir(), "clerk-env-pull-outside-"));
    const absoluteTarget = join(outsideDir, "clerk-dev.env");
    try {
      await runEnvPull({ file: absoluteTarget });

      // File must land at the absolute path the user specified, not joined under cwd
      const content = await Bun.file(absoluteTarget).text();
      expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
      expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");

      // Default fallback location inside cwd must not have been touched
      expect(await Bun.file(join(tempDir, ".env.local")).exists()).toBe(false);
      expect(captured.err).toContain(`Environment variables written to ${absoluteTarget}`);
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  test("writes --file to absolute path when package.json is absent", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await rm(join(tempDir, "package.json"));

    const outsideDir = await mkdtemp(join(tmpdir(), "clerk-env-pull-noframework-"));
    const absoluteTarget = join(outsideDir, "clerk-dev.env");
    try {
      await runEnvPull({ file: absoluteTarget });

      const content = await Bun.file(absoluteTarget).text();
      expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
      expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  test("uses --instance prod to target production", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev", production: "ins_prod" },
    });

    await runEnvPull({ instance: "prod" });

    const content = await Bun.file(join(tempDir, ".env.local")).text();
    expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_live_abc123");
    expect(content).toContain("CLERK_SECRET_KEY=sk_live_xyz789");
  });

  test("uses --app without a linked profile", async () => {
    await runEnvPull({ app: "app_1" });

    const content = await Bun.file(join(tempDir, ".env.local")).text();
    expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
    expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
  });

  test("shows instance label in status message", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });

    await runEnvPull();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("Pulling env vars from development instance"),
    );
  });

  test("shows written file in status message", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });

    await runEnvPull();
    expect(captured.err).toContain("Environment variables written to");
  });

  test("errors when instance not found in API response", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_unknown" },
    });

    await expect(runEnvPull()).rejects.toThrow("Instance ins_unknown not found");
  });

  test("handles API errors gracefully", async () => {
    stubFetch(async () => new Response("Unauthorized", { status: 401 }));

    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });

    await expect(runEnvPull()).rejects.toThrow("Unauthorized");
  });

  test("sends include_secret_keys=true in API request", async () => {
    let requestedUrl = "";
    stubFetch(async (input) => {
      requestedUrl = input.toString();
      return new Response(JSON.stringify(mockApplication), { status: 200 });
    });

    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });

    await runEnvPull();
    expect(requestedUrl).toContain("include_secret_keys=true");
  });

  test("omits CLERK_SECRET_KEY when API does not return it", async () => {
    const appWithoutSecret = {
      application_id: "app_1",
      instances: [
        {
          instance_id: "ins_dev",
          environment_type: "development",
          publishable_key: "pk_test_abc123",
        },
      ],
    };
    stubFetch(async () => new Response(JSON.stringify(appWithoutSecret), { status: 200 }));

    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });

    await runEnvPull();

    const content = await Bun.file(join(tempDir, ".env.local")).text();
    expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
    expect(content).not.toContain("CLERK_SECRET_KEY");
  });

  test("detects Next.js and uses NEXT_PUBLIC_* key name", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(
      join(tempDir, "package.json"),
      JSON.stringify({ dependencies: { next: "14.0.0" } }),
    );

    await runEnvPull();

    // Next.js prefers .env.local (always gitignored, per Next.js convention for secrets)
    const content = await Bun.file(join(tempDir, ".env.local")).text();
    expect(content).toContain("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_abc123");
    // Should NOT have created .env
    expect(await Bun.file(join(tempDir, ".env")).exists()).toBe(false);
  });

  test("Next.js writes to existing .env.local if it already has Clerk keys", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(
      join(tempDir, "package.json"),
      JSON.stringify({ dependencies: { next: "16.0.0" } }),
    );
    // Simulate a project that already ran env pull before this change
    await Bun.write(
      join(tempDir, ".env.local"),
      "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=old_pk\nCLERK_SECRET_KEY=old_sk\n",
    );

    await runEnvPull();

    // Should update .env.local (backwards compat) not create .env
    const content = await Bun.file(join(tempDir, ".env.local")).text();
    expect(content).toContain("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_abc123");
    expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
  });

  test("Nuxt writes to .env", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(
      join(tempDir, "package.json"),
      JSON.stringify({ dependencies: { nuxt: "4.0.0" } }),
    );

    await runEnvPull();

    const content = await Bun.file(join(tempDir, ".env")).text();
    expect(content).toContain("NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_abc123");
    expect(await Bun.file(join(tempDir, ".env.local")).exists()).toBe(false);
  });

  test("Vite React writes to .env.local", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(
      join(tempDir, "package.json"),
      JSON.stringify({ dependencies: { react: "19.0.0" } }),
    );

    await runEnvPull();

    const content = await Bun.file(join(tempDir, ".env.local")).text();
    expect(content).toContain("VITE_CLERK_PUBLISHABLE_KEY=pk_test_abc123");
    expect(await Bun.file(join(tempDir, ".env")).exists()).toBe(false);
  });

  test("writes to options.cwd, not process.cwd(), when cwd is passed", async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "clerk-env-pull-project-"));
    try {
      await Bun.write(
        join(projectDir, "package.json"),
        JSON.stringify({ dependencies: { express: "4.0.0" } }),
      );
      await setProfile(projectDir, {
        workspaceId: "org_1",
        appId: "app_1",
        instances: { development: "ins_dev" },
      });

      await runEnvPull({ cwd: projectDir });

      const projectEnv = await Bun.file(join(projectDir, ".env.local")).text();
      expect(projectEnv).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
      // The process.cwd() directory (tempDir) must not have received keys.
      expect(await Bun.file(join(tempDir, ".env.local")).exists()).toBe(false);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  test("detects Nuxt and uses NUXT_CLERK_SECRET_KEY", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await Bun.write(
      join(tempDir, "package.json"),
      JSON.stringify({ dependencies: { nuxt: "4.0.0" } }),
    );

    await runEnvPull();

    const content = await Bun.file(join(tempDir, ".env")).text();
    expect(content).toContain("NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_abc123");
    expect(content).toContain("NUXT_CLERK_SECRET_KEY=sk_test_xyz789");
    expect(content).not.toMatch(/^CLERK_SECRET_KEY=/m);
  });

  test("native framework (iOS) omits the secret key entirely", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    // Replace beforeEach's Express package.json with a native Xcode project marker.
    await rm(join(tempDir, "package.json"), { force: true });
    await mkdir(join(tempDir, "MyApp.xcodeproj"), { recursive: true });

    await runEnvPull();

    const content = await Bun.file(join(tempDir, ".env")).text();
    expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
    expect(content).not.toContain("CLERK_SECRET_KEY");
  });

  test("--print writes KEY=value lines to stdout and no env file", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev", production: "ins_prod" },
    });

    await runEnvPull({ instance: "prod", print: true });

    expect(captured.out.trim()).toBe(
      "CLERK_PUBLISHABLE_KEY=pk_live_abc123\nCLERK_SECRET_KEY=sk_live_xyz789",
    );
    expect(await Bun.file(join(tempDir, ".env.local")).exists()).toBe(false);
  });

  test("--print includes the secret key for native frameworks", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });
    await rm(join(tempDir, "package.json"), { force: true });
    await mkdir(join(tempDir, "MyApp.xcodeproj"), { recursive: true });

    await runEnvPull({ print: true });

    expect(captured.out).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
    expect(captured.out).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    expect(await Bun.file(join(tempDir, ".env")).exists()).toBe(false);
  });

  // A host handed only the publishable key keeps whatever secret key it
  // already has, usually development's, and the pair no longer matches.
  test("--print fails and prints nothing when the API returns no secret key", async () => {
    stubFetch(
      async () =>
        new Response(
          JSON.stringify({
            application_id: "app_1",
            instances: [
              {
                instance_id: "ins_prod",
                environment_type: "production",
                publishable_key: "pk_live_abc123",
              },
            ],
          }),
          { status: 200 },
        ),
    );
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev", production: "ins_prod" },
    });

    await expect(runEnvPull({ instance: "prod", print: true })).rejects.toMatchObject({
      code: "no_secret_key",
    });
    expect(captured.out).toBe("");
  });

  test("--print and --file cannot be combined", async () => {
    await setProfile(tempDir, {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_dev" },
    });

    await expect(runEnvPull({ file: ".env", print: true })).rejects.toThrow(
      "--print and --file cannot be combined",
    );
  });

  describe("keyless", () => {
    // Encodes `<host>.clerk.accounts.dev$` the way a real publishable key
    // would, so `decodePublishableKey` (used by the pairing check) sees the
    // same shape it would in production instead of a fixture-only format.
    const encodeFapiHost = (host: string) =>
      `pk_test_${Buffer.from(`${host}.clerk.accounts.dev$`).toString("base64").replace(/=+$/, "")}`;
    const MATCHING_PK = encodeFapiHost("match");
    const MISMATCHED_PK = encodeFapiHost("other");

    function stubDomains(frontendApiUrl: string): void {
      stubFetch(async (input) => {
        const url = input.toString();
        if (url.includes("/v1/domains")) {
          return new Response(JSON.stringify({ data: [{ frontend_api_url: frontendApiUrl }] }), {
            status: 200,
          });
        }
        throw new Error(`unexpected fetch in keyless test: ${url}`);
      });
    }

    beforeEach(() => {
      // No linked profile and no --app is what routes env pull to the keyless
      // path (see lib/keyless-target.ts); CLERK_PLATFORM_API_KEY would only
      // matter for the account path.
      delete process.env.CLERK_PLATFORM_API_KEY;
      process.env.CLERK_BACKEND_API_URL = "https://test-bapi.clerk.com";
      process.env.CLERK_SECRET_KEY = "sk_test_keyless";
    });

    test("writes a matching pair", async () => {
      process.env.CLERK_PUBLISHABLE_KEY = MATCHING_PK;
      stubDomains("https://match.clerk.accounts.dev");

      await runEnvPull();

      const content = await Bun.file(join(tempDir, ".env.local")).text();
      expect(content).toContain("CLERK_SECRET_KEY=sk_test_keyless");
      expect(content).toContain(`CLERK_PUBLISHABLE_KEY=${MATCHING_PK}`);
    });

    test("--print prints the local pair and writes nothing", async () => {
      process.env.CLERK_PUBLISHABLE_KEY = MATCHING_PK;
      stubDomains("https://match.clerk.accounts.dev");

      await runEnvPull({ print: true });

      expect(captured.out).toContain("CLERK_SECRET_KEY=sk_test_keyless");
      expect(captured.out).toContain(`CLERK_PUBLISHABLE_KEY=${MATCHING_PK}`);
      expect(await Bun.file(join(tempDir, ".env.local")).exists()).toBe(false);
    });

    test("refuses to write a publishable key that addresses a different application", async () => {
      process.env.CLERK_PUBLISHABLE_KEY = MISMATCHED_PK;
      stubDomains("https://match.clerk.accounts.dev");

      await expect(runEnvPull()).rejects.toThrow(/doesn't belong to the application/);

      // Nothing should have been written — a partial or wrong pair on disk is
      // worse than the command simply refusing.
      expect(await Bun.file(join(tempDir, ".env.local")).exists()).toBe(false);
    });

    test("writes the secret key alone, with a warning, when no publishable key is found locally", async () => {
      await runEnvPull();

      const content = await Bun.file(join(tempDir, ".env.local")).text();
      expect(content).toContain("CLERK_SECRET_KEY=sk_test_keyless");
      expect(content).not.toContain("CLERK_PUBLISHABLE_KEY");
      expect(captured.err).toContain("No publishable key found locally");
    });
  });
});
