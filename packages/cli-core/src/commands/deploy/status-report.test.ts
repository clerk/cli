import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { _setCliPrefix } from "../../lib/cli-invocation.ts";
import {
  agentNextAction,
  buildDeployStatusReport,
  buildInterruptedDeployStatusReport,
  deployNextStep,
  type LiveDeploySnapshot,
} from "./status-report.ts";
import { bareShell } from "../../test/lib/shell.ts";

// The test process isn't a clerk install, so commands would start with bun
// and the test runner. Tests that cover the prefix pass one explicitly.
_setCliPrefix("clerk");

describe("buildDeployStatusReport", () => {
  // A CLI prefix as the report writes one when `clerk` on PATH isn't this
  // install: the running CLI's absolute path, single-quoted.
  const quoted = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`;
  const pathPrefix = quoted("/opt/clerk cli/bin/clerk");
  // `clerk` run as a command word, rather than as part of a path.
  const bareClerk = /(^|[\s(;$`])clerk\s/;

  const activeSnapshot = {
    appId: "app_1",
    developmentInstanceId: "ins_dev",
    productionInstanceId: "ins_prod",
    productionDomainId: "dmn_1",
    domain: "example.com",
    oauthProviders: ["google", "github"],
    oauthProviderDescriptors: [],
    completedOAuthProviders: ["google"],
    cnameTargets: [
      { host: "clerk.example.com", value: "frontend-api.clerk.services", required: true },
      { host: "clkmail.example.com", value: "mail.clerk.services", required: true },
    ],
    domainComplete: false,
    live: true,
    componentStatus: { dns: false, ssl: false, mail: false },
    unsupportedOAuthProviderCount: 0,
    unsupportedOAuthProviders: [],
    pending: { type: "oauth" as const, provider: "github" },
  } satisfies LiveDeploySnapshot;

  test("not_started reports incomplete with deploy next action", () => {
    const report = buildDeployStatusReport({ kind: "not_started" }, null);

    expect(report.complete).toBe(false);
    expect(report.state).toBe("not_started");
    expect(report.domain).toBeNull();
    expect(report.productionInstanceId).toBeNull();
    expect(report.domainStatus).toBeNull();
    // Creating is hard to undo and the domain is the user's to pick, so asking
    // comes before the command.
    expect(report.nextAction).toContain("Ask the user which domain they own");
    expect(report.nextAction).toContain("clerk deploy --domain <domain>");
    expect(report.nextAction).not.toContain("human terminal");
  });

  test("domain_provisioning reports production instance", () => {
    const report = buildDeployStatusReport(
      { kind: "domain_provisioning", appId: "app_1", productionInstanceId: "ins_prod" },
      null,
    );

    expect(report.state).toBe("domain_provisioning");
    expect(report.complete).toBe(false);
    expect(report.productionInstanceId).toBe("ins_prod");
    expect(report.nextAction).toContain(
      "https://dashboard.clerk.com/apps/app_1/instances/ins_prod/domains",
    );
  });

  test("active with pending domain gives domain precedence over OAuth", () => {
    const report = buildDeployStatusReport(
      { kind: "active", snapshot: activeSnapshot },
      { verified: false, status: { dns: false, ssl: true, mail: true } },
    );

    expect(report.state).toBe("domain_pending");
    expect(report.complete).toBe(false);
    expect(report.nextAction).toContain(
      "https://dashboard.clerk.com/apps/app_1/instances/ins_prod/domains",
    );
    expect(report.nextAction).toContain("Ask the user to visit");
    expect(report.nextAction).toContain("offer to open it");
    expect(report.domainStatus).toEqual({ dns: "pending", ssl: "complete", mail: "complete" });
    expect(report.pendingDnsRecords).toContainEqual({
      type: "CNAME",
      host: "clerk.example.com",
      value: "frontend-api.clerk.services",
      required: true,
    });
    expect(report.oauth.pending).toEqual(["github"]);
  });

  test("active with pending email DNS reports only email CNAME records", () => {
    const report = buildDeployStatusReport(
      { kind: "active", snapshot: activeSnapshot },
      { verified: false, status: { dns: true, ssl: true, mail: false } },
    );

    expect(report.pendingDnsRecords).toEqual([
      {
        type: "CNAME",
        host: "clkmail.example.com",
        value: "mail.clerk.services",
        required: true,
      },
    ]);
  });

  test("active with complete domain but pending OAuth reports oauth_pending", () => {
    const report = buildDeployStatusReport(
      { kind: "active", snapshot: activeSnapshot },
      { verified: true, status: { dns: true, ssl: true, mail: true } },
    );

    expect(report.state).toBe("oauth_pending");
    expect(report.complete).toBe(false);
    expect(report.nextAction).toContain("missing production credentials: github");
    // The domain is verified, so there is nothing to monitor on the Domains page.
    expect(report.nextAction).not.toContain("/domains");
    expect(report.oauth).toMatchObject({
      complete: false,
      configured: ["google"],
      pending: ["github"],
    });
  });

  test("oauth_pending hands over what each pending provider needs", () => {
    const apple = {
      provider: "apple",
      configKey: "connection_oauth_apple",
      label: "Apple",
      docsUrl: "https://clerk.com/docs/apple",
      credentialLabel: "",
      redirectLabel: "Return URL",
      setupCopy: "",
      gotcha: "Save the .p8 file.",
      fields: [
        {
          key: "client_id",
          label: "Apple Services ID",
          type: "text",
          secret: false,
          filePath: false,
        },
        {
          key: "client_secret",
          // The wizard's prompt asks for a path; the config field takes the key itself.
          label: "Apple Private Key - path to .p8 file",
          description: "Apple Private Key",
          type: "password",
          secret: true,
          filePath: true,
        },
        {
          key: "actor",
          label: "Actor",
          type: "select",
          options: ["user", "application"],
          secret: false,
          filePath: false,
        },
      ],
      requiredCredentialKeys: ["client_id", "client_secret"],
      credentialSources: ["manual"],
    } satisfies LiveDeploySnapshot["oauthProviderDescriptors"][number];
    const report = buildDeployStatusReport(
      {
        kind: "active",
        snapshot: {
          ...activeSnapshot,
          frontendApiUrl: "https://clerk.example.com",
          oauthProviders: ["google", "apple"],
          // A configured provider gets no entry even though it has a descriptor.
          oauthProviderDescriptors: [{ ...apple, provider: "google" }, apple],
          completedOAuthProviders: ["google"],
        },
      },
      { verified: true, status: { dns: true, ssl: true, mail: true } },
    );

    expect(report.oauth.setup).toEqual([
      {
        provider: "apple",
        label: "Apple",
        configKey: "connection_oauth_apple",
        fields: [
          { key: "client_id", label: "Apple Services ID", required: true, secret: false },
          {
            key: "client_secret",
            label: "Apple Private Key",
            required: true,
            secret: true,
            fileContents: true,
          },
          {
            key: "actor",
            label: "Actor",
            required: false,
            secret: false,
            options: ["user", "application"],
          },
        ],
        authorizedOrigins: ["https://example.com", "https://www.example.com"],
        redirectUri: "https://clerk.example.com/v1/oauth_callback",
        docsUrl: "https://clerk.com/docs/apple",
        note: "Save the .p8 file.",
        // Required fields only: a placeholder for an optional one would be
        // sent as its value.
        payload: {
          connection_oauth_apple: {
            enabled: true,
            client_id: "<client_id>",
            client_secret: "<client_secret>",
          },
        },
        // A file, not `--json`: secrets on a command line end up in process
        // listings. The id, not `prod`: that alias needs the local profile.
        command: "clerk config patch --instance ins_prod --file <file> --yes",
      },
    ]);
    // Apple's private key is the only entry, so it goes to the wizard, never
    // through a file the agent writes.
    expect(report.nextAction).toContain("Apple's entry in `oauth.setup`");
    expect(report.nextAction).not.toContain("For each entry in `oauth.setup`");
  });

  // A client secret pasted into chat ends up in the agent's transcript, so the
  // person types the values into the file and the agent never reads them.
  describe("who fills in OAuth credentials", () => {
    const descriptor = (
      provider: string,
      label: string,
      fileField: boolean,
    ): LiveDeploySnapshot["oauthProviderDescriptors"][number] => ({
      provider,
      configKey: `connection_oauth_${provider}`,
      label,
      docsUrl: "",
      credentialLabel: "",
      redirectLabel: "",
      setupCopy: "",
      gotcha: null,
      fields: [
        { key: "client_id", label: "Client ID", type: "text", secret: false, filePath: false },
        {
          key: "client_secret",
          label: fileField ? "Private key - path to .p8 file" : "Client secret",
          type: "password",
          secret: true,
          filePath: fileField,
        },
      ],
      requiredCredentialKeys: ["client_id", "client_secret"],
      credentialSources: ["manual"],
    });
    const oauthPendingReport = (
      descriptors: LiveDeploySnapshot["oauthProviderDescriptors"],
      cli = "clerk",
    ): ReturnType<typeof buildDeployStatusReport> =>
      buildDeployStatusReport(
        {
          kind: "active",
          snapshot: {
            ...activeSnapshot,
            oauthProviders: descriptors.map((entry) => entry.provider),
            oauthProviderDescriptors: descriptors,
            completedOAuthProviders: [],
          },
        },
        { verified: true, status: { dns: true, ssl: true, mail: true } },
        cli,
      );

    test("the agent writes the placeholders and the user replaces them", () => {
      const report = oauthPendingReport([descriptor("github", "GitHub", false)]);

      expect(report.state).toBe("oauth_pending");
      // Outside the project, readable only by the user, and removed even when
      // the command fails, so a typed-in secret can't end up committed.
      expect(report.nextAction).toContain(
        "Create a file for the entry outside the project with `mktemp` (it prints the path, and " +
          "only your user can read the file), and write the entry's `payload` into it with a shell " +
          "command rather than a file tool, as it is, placeholders included: " +
          "`printf '%s' '<payload>' > <path>`. Ask the user to replace each `<placeholder>` with the " +
          "real value; don't ask for the values or read the file. Then run " +
          '`( rc=0; <command> || rc=$?; rm -f "<path>"; exit "$rc" )`, with the entry\'s `command` ' +
          "as `<command>` and that path as its `<file>`: it keeps the command's exit status and " +
          "removes the file whether or not the command succeeds.",
      );
      expect(report.nextAction).not.toContain("with the real values to a JSON file");
      expect(report.nextAction).not.toContain("in a terminal first");
    });

    // The cleanup wrapper, run in bash as the report words it: a failed save
    // must still fail, and the secrets file must go either way.
    test.each([
      { command: "sh -c 'exit 7'", exitCode: 7 },
      { command: "true", exitCode: 0 },
    ])("the cleanup keeps exit $exitCode and removes the file", async ({ command, exitCode }) => {
      const report = oauthPendingReport([descriptor("github", "GitHub", false)]);
      const wrapper = /`(\( rc=0; [^`]+\))`/.exec(report.nextAction)?.[1];
      expect(wrapper).toBeDefined();
      const dir = await mkdtemp(join(tmpdir(), "clerk-oauth-cleanup-"));
      const file = join(dir, "payload.json");
      await Bun.write(file, "{}");
      try {
        const proc = Bun.spawn(
          ["bash", "-c", wrapper!.replace("<command>", command).replace("<path>", file)],
          { env: process.env, stdout: "pipe", stderr: "pipe" },
        );

        expect(await proc.exited).toBe(exitCode);
        expect(await Bun.file(file).exists()).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    // With no `clerk` on PATH, the entry's command names the CLI by its quoted
    // path, and the wrapper still keeps its exit code and removes the file.
    test("the cleanup wrapper runs the entry's command by the CLI's quoted path", async () => {
      const dir = await mkdtemp(join(tmpdir(), "clerk-oauth-cli-"));
      const stub = join(dir, "clerk stub's dir", "clerk");
      await mkdir(join(dir, "clerk stub's dir"));
      await Bun.write(stub, '#!/bin/sh\nprintf \'%s\\n\' "$*" > "$ARGS"\nexit 7\n');
      await chmod(stub, 0o755);
      const file = join(dir, "payload.json");
      await Bun.write(file, "{}");
      const report = oauthPendingReport([descriptor("github", "GitHub", false)], quoted(stub));
      const wrapper = /`(\( rc=0; [^`]+\))`/.exec(report.nextAction)?.[1];
      const command = report.oauth.setup[0]!.command.replace("<file>", () => file);
      try {
        const bash = bareShell("bash");
        expect(Bun.which("clerk", { PATH: bash.PATH })).toBeNull();
        const proc = Bun.spawn(
          [
            bash.command,
            "-c",
            wrapper!.replace("<command>", () => command).replace("<path>", () => file),
          ],
          {
            env: { PATH: bash.PATH, ARGS: join(dir, "args") },
            stdout: "pipe",
            stderr: "pipe",
          },
        );

        expect(await proc.exited).toBe(7);
        expect(await Bun.file(file).exists()).toBe(false);
        expect((await Bun.file(join(dir, "args")).text()).trim()).toBe(
          `config patch --instance ins_prod --file ${file} --yes`,
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("oauth.setup commands start with the CLI prefix", () => {
      const report = oauthPendingReport(
        [descriptor("github", "GitHub", false), descriptor("google", "Google", false)],
        pathPrefix,
      );

      expect(report.oauth.setup.map((entry) => entry.command)).toEqual([
        `${pathPrefix} config patch --instance ins_prod --file <file> --yes`,
        `${pathPrefix} config patch --instance ins_prod --file <file> --yes`,
      ]);
      for (const entry of report.oauth.setup) expect(entry.command).not.toMatch(bareClerk);
    });

    test("an entry holding a file's contents sends the user to the wizard first", () => {
      const report = oauthPendingReport([
        descriptor("github", "GitHub", false),
        descriptor("apple", "Apple", true),
      ]);

      expect(report.nextAction).toContain(
        "Apple's entry takes a file's contents (a private key), which is easy to break when pasted " +
          "into JSON. Save the other `oauth.setup` entries first, then send the user to " +
          "`clerk deploy` in a terminal for Apple: the wizard reads the key from its file.",
      );
      expect(report.nextAction).toContain("For each entry in `oauth.setup` other than Apple's:");
    });

    // The private key would go through the file the agent writes, and there
    // are no other entries to save first.
    test("an only entry holding a file's contents never goes through a file", () => {
      const report = oauthPendingReport([descriptor("apple", "Apple", true)]);

      expect(report.nextAction).toBe(
        "Domain verified, but these OAuth providers are missing production credentials: apple. " +
          "Apple's entry in `oauth.setup` takes a file's contents (a private key), which is easy to " +
          "break when pasted into JSON, so don't write it to a file. Send the user to `clerk deploy` " +
          "in a terminal for Apple: the wizard reads the key from its file. " +
          "Then run `clerk deploy status`.",
      );
    });
  });

  test("setup entries are there while the domain is still pending", () => {
    const report = buildDeployStatusReport(
      {
        kind: "active",
        snapshot: {
          ...activeSnapshot,
          oauthProviderDescriptors: [
            {
              provider: "github",
              configKey: "connection_oauth_github",
              label: "GitHub",
              docsUrl: "",
              credentialLabel: "",
              redirectLabel: "",
              setupCopy: "",
              gotcha: null,
              fields: [],
              requiredCredentialKeys: [],
              credentialSources: ["manual"],
            },
          ],
        },
      },
      null,
    );

    expect(report.state).toBe("domain_pending");
    expect(report.oauth.setup.map((entry) => entry.provider)).toEqual(["github"]);
  });

  test("a report with nothing pending has no setup entries", () => {
    expect(buildDeployStatusReport({ kind: "not_started" }, null).oauth.setup).toEqual([]);
    expect(buildInterruptedDeployStatusReport().oauth.setup).toEqual([]);
  });

  test("active with complete domain and OAuth reports complete", () => {
    const allDone = {
      ...activeSnapshot,
      completedOAuthProviders: ["google", "github"],
    } satisfies LiveDeploySnapshot;
    const report = buildDeployStatusReport(
      { kind: "active", snapshot: allDone },
      { verified: true, status: { dns: true, ssl: true, mail: true } },
    );

    expect(report.state).toBe("complete");
    expect(report.complete).toBe(true);
    expect(report.domainStatus).toEqual({ dns: "complete", ssl: "complete", mail: "complete" });
    expect(report.nextAction).toContain("https://example.com");
    // Nothing left to monitor on the Domains page once complete; the pointer
    // is the instance root, where users, settings, and billing live.
    expect(report.nextAction).toContain(
      "Manage users, settings, and billing for this instance: https://dashboard.clerk.com/apps/app_1/instances/ins_prod",
    );
    expect(report.nextAction).not.toContain("/domains");
    expect(report.nextAction).not.toContain("Ask the user to visit");
  });

  test("complete next action says the keys still have to reach the host", () => {
    // Complete on Clerk's side only: the app runs on development keys until
    // the production keys are set on the host, and the report can't tell
    // whether that happened — so "if you haven't already", never "no action".
    const allDone = {
      ...activeSnapshot,
      completedOAuthProviders: ["google", "github"],
    } satisfies LiveDeploySnapshot;
    const report = buildDeployStatusReport(
      { kind: "active", snapshot: allDone },
      { verified: true, status: { dns: true, ssl: true, mail: true } },
    );

    expect(report.nextAction).toContain(
      "Clerk's production setup for https://example.com is verified. If you haven't already:",
    );
    // A bare `env pull` would write the production keys over the local
    // development ones.
    expect(report.nextAction).toContain("clerk env pull --instance ins_prod --print");
    expect(report.nextAction).toContain("alongside the other Clerk variables from your env file");
    expect(report.nextAction).toContain("sign up at https://example.com to confirm");
    expect(report.nextAction).not.toContain("No action needed");
  });

  test.each([
    { appleProject: true, field: true },
    { appleProject: false, field: false },
  ])(
    "complete next action points an Apple project at clerk doctor: $appleProject",
    ({ appleProject, field }) => {
      const allDone = {
        ...activeSnapshot,
        completedOAuthProviders: ["google", "github"],
        appleProject,
      } satisfies LiveDeploySnapshot;
      const report = buildDeployStatusReport(
        { kind: "active", snapshot: allDone },
        { verified: true, status: { dns: true, ssl: true, mail: true } },
      );
      expect("appleProject" in report).toBe(field);
      expect(report.nextAction.includes("run `clerk doctor` in its Xcode project")).toBe(field);
      expect(report.nextAction).toContain("clerk env pull --instance ins_prod --print");
    },
  );

  test("complete next action moves the keys to the host without the agent reading them", () => {
    // The secret key ends up in the agent's transcript if it reads `--print`
    // output, so the sentence hands it a pipe that never shows the values.
    const allDone = {
      ...activeSnapshot,
      completedOAuthProviders: ["google", "github"],
    } satisfies LiveDeploySnapshot;
    const report = buildDeployStatusReport(
      { kind: "active", snapshot: allDone },
      { verified: true, status: { dns: true, ssl: true, mail: true } },
    );

    expect(report.nextAction).toContain("put the production keys on the host without reading them");
    // The command is a report field the agent copies whole, not text it has
    // to cut out of this sentence.
    // "Verbatim" once, for the first run: the consent rerun below changes one
    // token of it.
    expect(report.nextAction).toContain(
      "For Vercel, run the `command` from the `hostSetup` entry whose `host` is `vercel` " +
        "in bash or zsh, copied verbatim from the field.",
    );
    expect(report.nextAction).not.toContain("exactly as given");
    expect(report.nextAction).not.toContain("vercel env add");
    expect(report.nextAction).not.toContain("allow_shared=0;");
    // Whether `--force` on production rewrites a variable Vercel shares with
    // preview and development is unverified, so a shared one needs a person,
    // and the consent stays in the one command they approved.
    expect(report.nextAction).toContain(
      "If a key is already set as a production variable that also targets another environment " +
        "(Preview, Development, or a custom one), it stops with exit 3 and names it: ask the user " +
        "before replacing it, because `--force` may rewrite that shared variable and put the " +
        "production secret key in those deployments. " +
        "If they agree, run the command again with its `allow_shared=0` changed to " +
        "`allow_shared=1`.",
    );
    expect(report.nextAction).toContain("it stops with exit 1 if it can't read that list");
    expect(report.nextAction).not.toContain("export");
    expect(report.nextAction).toContain("redeploy only after it exits 0");
    // A host without a CLI needs a person to paste the values, not the agent,
    // and run from the agent's own session (e.g. Claude Code's `!`) the keys
    // would land in its transcript.
    expect(report.nextAction).toContain(
      "For a host without a CLI, ask the user to run `clerk env pull --instance ins_prod --print` " +
        "in a separate terminal, not through this session (a shell escape such as Claude Code's " +
        "`!` would put the keys in your transcript), and add each line as a production " +
        "environment variable. On macOS, `clerk env pull --instance ins_prod --print | pbcopy` " +
        "copies the lines to the clipboard without showing them.",
    );
  });

  // `hostSetup` holds the key-copying commands, one per host the CLI has a
  // recipe for, and only once Clerk's side is complete.
  test("complete hands over the Vercel command in hostSetup", () => {
    const report = buildDeployStatusReport(
      {
        kind: "active",
        snapshot: { ...activeSnapshot, completedOAuthProviders: ["google", "github"] },
      },
      { verified: true, status: { dns: true, ssl: true, mail: true } },
    );

    expect(report.hostSetup).toEqual([
      { host: "vercel", label: "Vercel", shells: ["bash", "zsh"], command: expect.any(String) },
    ]);
    const command = report.hostSetup[0]!.command;
    const start =
      "( set +x; allow_shared=0; set -o pipefail; keys=$(clerk env pull --instance ins_prod --print) || exit 1; ";
    expect(command.slice(0, start.length)).toBe(start);
    expect(command).toContain("FORCE_COLOR=0 FORCE_HYPERLINK=0 vercel env ls --no-color");
    const end = 'vercel env add "$key" production --force || exit 1; done )';
    expect(command.slice(-end.length)).toBe(end);
  });

  test("hostSetup and the no-CLI pull name the CLI by the prefix", () => {
    const report = buildDeployStatusReport(
      {
        kind: "active",
        snapshot: { ...activeSnapshot, completedOAuthProviders: ["google", "github"] },
      },
      { verified: true, status: { dns: true, ssl: true, mail: true } },
      pathPrefix,
    );

    const command = report.hostSetup[0]!.command;
    expect(command).toContain(
      `keys=$(${pathPrefix} env pull --instance ins_prod --print) || exit 1;`,
    );
    expect(command).not.toMatch(bareClerk);
    expect(report.nextAction).toContain(
      `ask the user to run \`${pathPrefix} env pull --instance ins_prod --print\` in a separate terminal`,
    );
    expect(report.nextAction).toContain(
      `\`${pathPrefix} env pull --instance ins_prod --print | pbcopy\``,
    );
    expect(report.nextAction).not.toContain("clerk env pull");
  });

  test.each([
    { state: "not_started", report: buildDeployStatusReport({ kind: "not_started" }, null) },
    {
      state: "domain_provisioning",
      report: buildDeployStatusReport(
        { kind: "domain_provisioning", appId: "app_1", productionInstanceId: "ins_prod" },
        null,
      ),
    },
    {
      state: "domain_pending",
      report: buildDeployStatusReport({ kind: "active", snapshot: activeSnapshot }, null),
    },
    {
      state: "oauth_pending",
      report: buildDeployStatusReport(
        { kind: "active", snapshot: activeSnapshot },
        { verified: true, status: { dns: true, ssl: true, mail: true } },
      ),
    },
    { state: "interrupted", report: buildInterruptedDeployStatusReport() },
  ])("hostSetup is empty at $state", ({ state, report }) => {
    expect(report.state as string).toBe(state);
    expect(report.hostSetup).toEqual([]);
  });

  // The command an agent copies from the `complete` report, run as written in
  // the shells agents use, against stub `clerk` and `vercel` commands. Its exit
  // status is what tells the agent whether it may redeploy, so every failure
  // has to show up there, and no key may reach the agent's output. The
  // `vercel env ls` output follows Vercel's own formatting (env/ls.ts).
  describe.each(["bash", "zsh"])("the key-copying command in %s", (shell) => {
    // Skipped only off CI: the CI workflow installs zsh, so a missing shell
    // there fails these tests instead of silently skipping them.
    const installed = Bun.which(shell) !== null || Boolean(process.env.CI);
    const bare = bareShell(shell);
    const clerkStub = `
clerk() {
  case "$SCENARIO" in
    pull_fails) echo "error: not signed in" >&2; return 1 ;;
    pull_prints_then_fails) printf '%s\n' 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_live_FAKE'; return 1 ;;
    trailing_equals) printf '%s\n' 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_live_FAKE=' 'CLERK_SECRET_KEY=sk_live_FAKE=' ;;
    *) printf '%s\n' 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_live_FAKE' 'CLERK_SECRET_KEY=sk_live_FAKE=with=equals' ;;
  esac
}
`;
    // The link modes copy Vercel's link check (supports-hyperlinks) as it runs
    // inside the command, where stderr is a pipe and color is off. Links are
    // OSC 8 ended by BEL, as ansi-escapes writes them, or by the other ending, `ESC \`.
    const vercelStub = `
vercel_env() {
  if [ "$links" = 1 ]; then
    esc=$(printf '\\033')
    if [ "$SCENARIO" = always_linked_st ]; then close="$esc\\\\"; else close=$(printf '\\007'); fi
    printf '%s]8;;https://vercel.com/team/project/settings/environments/%s%s%s%s]8;;%s' "$esc" "$1" "$close" "$2" "$esc" "$close"
  else
    printf '%s' "$2"
  fi
}
vercel() {
  if [ "$1 $2" = "env ls" ]; then
    echo "FORCE_COLOR=$FORCE_COLOR FORCE_HYPERLINK=$FORCE_HYPERLINK $*" >> "$RECEIVED.ls"
    case "$SCENARIO" in
      ls_fails) echo "Error: no linked project" >&2; return 1 ;;
      unrecognized) echo "Vercel CLI 99.0.0"; echo "Something we have never seen" ;;
      none) echo "> No Environment Variables found for team/project [120ms]" >&2 ;;
      *)
        echo "> Environment Variables found for team/project [120ms]" >&2
        echo ""
        echo " name                value      type       environments                        created"
        case "$SCENARIO" in
          unrelated) echo " OTHER_VAR           Encrypted  Sensitive  Production, Preview, Development    1d ago" ;;
          production_only) echo " CLERK_SECRET_KEY    Encrypted  Sensitive  Production                          1d ago" ;;
          preview_dev_only) echo " CLERK_SECRET_KEY    Encrypted  Sensitive  Preview, Development                1d ago" ;;
          shared) echo " CLERK_SECRET_KEY    Encrypted  Sensitive  Production, Preview, Development    1d ago" ;;
          custom_env) echo " CLERK_SECRET_KEY    Encrypted  Sensitive  Production, staging                 1d ago" ;;
          large)
            i=0
            while [ $i -lt 1000 ]; do
              echo " OTHER_VAR_$i    Encrypted  Sensitive  Production, Preview, Development    1d ago"
              i=$((i + 1))
            done
            ;;
          colored_shared) printf ' \\033[1mCLERK_SECRET_KEY\\033[22m    \\033[90mEncrypted\\033[39m  Sensitive  \\033[1mProduction\\033[22m, \\033[1mPreview\\033[22m, \\033[1mDevelopment\\033[22m    1d ago\\n' ;;
          linked_*|always_linked*)
            links=0
            if [ -n "$FORCE_HYPERLINK" ]; then
              if [ "$FORCE_HYPERLINK" != 0 ]; then links=1; fi
            elif [ -n "$NETLIFY" ]; then
              links=1
            fi
            case "$SCENARIO" in always_linked*) links=1 ;; esac
            case "$SCENARIO" in
              linked_production_last) environments="$(vercel_env preview Preview), $(vercel_env production Production)" ;;
              always_linked_unshared) environments=$(vercel_env production Production) ;;
              *) environments="$(vercel_env production Production), $(vercel_env preview Preview), $(vercel_env development Development)" ;;
            esac
            printf ' CLERK_SECRET_KEY    Encrypted  Sensitive  %s    1d ago\\n' "$environments"
            ;;
        esac
        ;;
    esac
    return 0
  fi
  value=$(cat)
  if [ "$SCENARIO" = first_upload_fails ] && [ "$3" = NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ]; then
    echo "Error: upload failed" >&2
    return 1
  fi
  printf '%s|%s\n' "$*" "$value" >> "$RECEIVED"
}
`;

    function keyCopyCommand(cli = "clerk"): string {
      const report = buildDeployStatusReport(
        {
          kind: "active",
          snapshot: { ...activeSnapshot, completedOAuthProviders: ["google", "github"] },
        },
        { verified: true, status: { dns: true, ssl: true, mail: true } },
        cli,
      );
      const entry = report.hostSetup.find((candidate) => candidate.host === "vercel");
      if (!entry)
        throw new Error(`No Vercel entry in hostSetup: ${JSON.stringify(report.hostSetup)}`);
      return entry.command;
    }

    async function run(
      scenario: string,
      options: {
        command?: string;
        env?: Record<string, string>;
        errexit?: boolean;
        xtrace?: boolean;
        /** No `clerk` function, and a PATH that holds no `clerk` either. */
        withoutClerk?: boolean;
      } = {},
    ): Promise<{
      exitCode: number;
      output: string;
      stderr: string;
      uploads: string[];
      listings: string[];
      pulls: string[];
    }> {
      const dir = await mkdtemp(join(tmpdir(), "clerk-key-copy-"));
      const received = join(dir, "received");
      const lines = async (path: string): Promise<string[]> => {
        const file = Bun.file(path);
        return (await file.exists()) ? (await file.text()).trim().split("\n") : [];
      };
      try {
        // `-f` keeps zsh from reading the developer's startup files.
        // `-e` and `-x`: the caller's shell may have `set -e` or `set -x` on,
        // which the command inherits.
        const flags = [...(options.errexit ? ["-e"] : []), ...(options.xtrace ? ["-x"] : [])];
        // With no `clerk`, the shell runs on the bare PATH, so it is spawned by path.
        const command = options.withoutClerk ? bare.command : shell;
        const args = shell === "zsh" ? [command, "-f", ...flags, "-c"] : [command, ...flags, "-c"];
        const stubs = options.withoutClerk ? vercelStub : clerkStub + vercelStub;
        const proc = Bun.spawn([...args, `${stubs}\n${options.command ?? keyCopyCommand()}`], {
          env: {
            PATH: options.withoutClerk ? bare.PATH : (process.env.PATH ?? ""),
            SCENARIO: scenario,
            RECEIVED: received,
            ...options.env,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return {
          exitCode,
          output: stdout + stderr,
          stderr,
          uploads: await lines(received),
          listings: await lines(`${received}.ls`),
          pulls: await lines(`${received}.pulls`),
        };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    const bothUploaded = [
      "env add NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY production --force|pk_live_FAKE",
      "env add CLERK_SECRET_KEY production --force|sk_live_FAKE=with=equals",
    ];

    // An agent that ran the CLI through npx has no `clerk` on PATH, so the
    // report names the running CLI by its quoted path, spaces and quotes
    // included.
    test.skipIf(!installed).each([
      { label: "no flags", errexit: false, xtrace: false },
      { label: "set -e", errexit: true, xtrace: false },
      { label: "set -x", errexit: false, xtrace: true },
    ])(
      "with no clerk on PATH, runs the CLI by its quoted path ($label)",
      async ({ errexit, xtrace }) => {
        const dir = await mkdtemp(join(tmpdir(), "clerk-cli-"));
        const stub = join(dir, "clerk stub's dir", "clerk");
        await mkdir(join(dir, "clerk stub's dir"));
        await Bun.write(
          stub,
          "#!/bin/sh\n" +
            'printf \'%s\\n\' "$*" >> "$RECEIVED.pulls"\n' +
            "printf '%s\\n' 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_live_FAKE' 'CLERK_SECRET_KEY=sk_live_FAKE=with=equals'\n",
        );
        await chmod(stub, 0o755);
        try {
          expect(Bun.which("clerk", { PATH: bare.PATH })).toBeNull();
          const result = await run("none", {
            command: keyCopyCommand(quoted(stub)),
            withoutClerk: true,
            errexit,
            xtrace,
          });

          expect(result.exitCode).toBe(0);
          expect(result.pulls).toEqual(["env pull --instance ins_prod --print"]);
          expect(result.uploads).toEqual(bothUploaded);
          expect(result.output).not.toContain("FAKE");
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    );

    // A Preview or Development-only variable has no production target for
    // `--force` to rewrite, so it doesn't need the user. `large`, 1,000 rows,
    // fails in bash if a `grep -q` exits early and closes the pipe.
    test
      .skipIf(!installed)
      .each(["none", "unrelated", "production_only", "preview_dev_only", "large"])(
      "replaces both production keys and exits 0 when %s",
      async (scenario) => {
        const result = await run(scenario);

        expect(result.exitCode).toBe(0);
        expect(result.uploads).toEqual(bothUploaded);
        expect(result.output).not.toContain("FAKE");
      },
    );

    // The value is everything after the first `=`. Split with IFS='=', bash's
    // `read` drops a single trailing `=` (zsh keeps it), which would upload a
    // truncated key and still exit 0.
    test.skipIf(!installed)("uploads a value ending in a single = intact", async () => {
      const result = await run("trailing_equals");

      expect(result.exitCode).toBe(0);
      expect(result.uploads).toEqual([
        "env add NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY production --force|pk_live_FAKE=",
        "env add CLERK_SECRET_KEY production --force|sk_live_FAKE=",
      ]);
      expect(result.output).not.toContain("FAKE");
    });

    // An agent may run the command from a shell with `set -e` on. Each run has
    // to end the way the command decides, not at a check that found nothing.
    test
      .skipIf(!installed)
      .each([
        "none",
        "unrelated",
        "trailing_equals",
        "shared",
        "unrecognized",
        "always_linked",
        "pull_fails",
        "ls_fails",
        "first_upload_fails",
      ])("under set -e, %s ends as it does without it", async (scenario) => {
      const without = await run(scenario);
      const withErrexit = await run(scenario, { errexit: true });

      expect(withErrexit.exitCode).toBe(without.exitCode);
      expect(withErrexit.uploads).toEqual(without.uploads);
      expect(withErrexit.output).toBe(without.output);
    });

    // With `set -x` on, the shell would trace every line that holds a key to
    // stderr, which the agent reads.
    test
      .skipIf(!installed)
      .each(["none", "trailing_equals", "shared", "ls_fails", "first_upload_fails"])(
      "under set -x, %s prints no key and ends as it does without it",
      async (scenario) => {
        const without = await run(scenario);
        const traced = await run(scenario, { xtrace: true });

        expect(traced.output).not.toContain("FAKE");
        expect(traced.exitCode).toBe(without.exitCode);
        expect(traced.uploads).toEqual(without.uploads);
      },
    );

    test.skipIf(!installed)("under set -e, replaces both production keys and exits 0", async () => {
      const result = await run("none", { errexit: true });

      expect(result.exitCode).toBe(0);
      expect(result.uploads).toEqual(bothUploaded);
    });

    test.skipIf(!installed)("lists the variables with color and links turned off", async () => {
      const result = await run("none");

      expect(result.listings).toEqual(["FORCE_COLOR=0 FORCE_HYPERLINK=0 env ls --no-color"]);
    });

    // A link's codes sit between an environment name and the comma beside it,
    // on either side, where the shared check looks.
    test.skipIf(!installed).each<{ label: string; scenario: string; env: Record<string, string> }>([
      { label: "FORCE_HYPERLINK=1", scenario: "linked_shared", env: { FORCE_HYPERLINK: "1" } },
      { label: "NETLIFY=true", scenario: "linked_shared", env: { NETLIFY: "true" } },
      {
        label: "FORCE_HYPERLINK=1, Production last",
        scenario: "linked_production_last",
        env: { FORCE_HYPERLINK: "1" },
      },
      {
        label: "NETLIFY=true, Production last",
        scenario: "linked_production_last",
        env: { NETLIFY: "true" },
      },
    ])(
      "stops with exit 3 before uploading when $label would link environment names",
      async ({ scenario, env }) => {
        const result = await run(scenario, { env });

        expect(result.exitCode).toBe(3);
        expect(result.uploads).toEqual([]);
        expect(result.output).toContain(
          "Also set for an environment other than Production: CLERK_SECRET_KEY",
        );
        expect(result.output).not.toContain("FAKE");
      },
    );

    // Codes the command can't read stop it even where no variable is shared,
    // since it can't tell what they hide.
    test.skipIf(!installed).each([
      { label: "links ended by BEL", scenario: "always_linked" },
      { label: "links ended by ESC \\", scenario: "always_linked_st" },
      { label: "links and no shared variable", scenario: "always_linked_unshared" },
    ])("stops with exit 1 when the variable list holds $label", async ({ scenario }) => {
      const result = await run(scenario);

      expect(result.exitCode).toBe(1);
      expect(result.uploads).toEqual([]);
      expect(result.stderr).toContain(
        "vercel env ls printed escape codes this command can't read; check the project's variables before replacing any.",
      );
      expect(result.output).not.toContain("FAKE");
    });

    // Any environment besides Production on the variable's line, custom ones included.
    test.skipIf(!installed).each(["shared", "colored_shared", "custom_env"])(
      "stops with exit 3 before uploading when %s",
      async (scenario) => {
        const result = await run(scenario);

        expect(result.exitCode).toBe(3);
        expect(result.uploads).toEqual([]);
        expect(result.output).toContain(
          "Also set for an environment other than Production: CLERK_SECRET_KEY",
        );
        expect(result.output).not.toContain("FAKE");
      },
    );

    test.skipIf(!installed)("stops with exit 1 when it can't read the variable list", async () => {
      const result = await run("unrecognized");

      expect(result.exitCode).toBe(1);
      expect(result.uploads).toEqual([]);
      expect(result.output).toContain("Couldn't read the variable list from vercel env ls");
    });

    // Consent lives in the command the user sees, for that one run.
    test.skipIf(!installed)("replaces a shared key when rerun with allow_shared=1", async () => {
      const command = keyCopyCommand();
      expect(command.slice(0, 26)).toBe("( set +x; allow_shared=0; ");

      const result = await run("shared", {
        command: command.replace("allow_shared=0", "allow_shared=1"),
      });

      expect(result.exitCode).toBe(0);
      expect(result.uploads).toEqual(bothUploaded);
      expect(result.output).not.toContain("FAKE");
    });

    test.skipIf(!installed).each([
      {
        label: "allow_shared=1 exported in the environment",
        value: "0",
        env: { allow_shared: "1" },
      },
      { label: "allow_shared=yes", value: "yes", env: {} },
      { label: "allow_shared=2", value: "2", env: {} },
    ])("still stops with $label", async ({ value, env }) => {
      const result = await run("shared", {
        command: keyCopyCommand().replace("allow_shared=0", `allow_shared=${value}`),
        env: env as Record<string, string>,
      });

      expect(result.exitCode).toBe(3);
      expect(result.uploads).toEqual([]);
    });

    // Vercel not installed, not logged in, or the project not linked: its own
    // error is what tells the user to run `vercel login` or `vercel link`.
    test.skipIf(!installed)("shows Vercel's error when it can't list the variables", async () => {
      const result = await run("ls_fails");

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Error: no linked project");
      expect(result.output).not.toContain("FAKE");
      expect(result.uploads).toEqual([]);
    });

    test
      .skipIf(!installed)
      .each(["pull_fails", "pull_prints_then_fails", "ls_fails", "first_upload_fails"])(
      "exits non-zero and uploads nothing more when %s",
      async (scenario) => {
        const result = await run(scenario);

        expect(result.exitCode).not.toBe(0);
        expect(result.uploads).toEqual([]);
        expect(result.output).not.toContain("FAKE");
      },
    );
  });

  test("pending DNS records tell the agent to add them, not to keep polling", () => {
    const report = buildDeployStatusReport(
      { kind: "active", snapshot: activeSnapshot },
      { verified: false, status: { dns: false, ssl: false, mail: true } },
    );

    expect(report.state).toBe("domain_pending");
    expect(report.nextAction).toContain("DNS records not found yet for example.com.");
    expect(report.nextAction).toContain("Add the records in `pendingDnsRecords`");
    expect(report.nextAction).toContain("re-run `clerk deploy status --wait`");
    expect(report.nextAction).not.toContain("still provisioning");
  });

  test("pending email DNS records are named on their own when the Frontend API is verified", () => {
    const report = buildDeployStatusReport(
      { kind: "active", snapshot: activeSnapshot },
      { verified: false, status: { dns: true, ssl: true, mail: false } },
    );

    expect(report.nextAction).toContain("Email DNS records not found yet for example.com.");
    expect(report.nextAction).not.toContain("email DNS records not found");
    expect(report.nextAction).not.toContain("DNS and email DNS");
  });

  test("SSL-only pending keeps the wait instruction, since there is nothing to add", () => {
    const report = buildDeployStatusReport(
      { kind: "active", snapshot: activeSnapshot },
      { verified: false, status: { dns: true, ssl: false, mail: true } },
    );

    expect(report.state).toBe("domain_pending");
    expect(report.nextAction).toContain(
      "SSL certificate still pending for example.com. Clerk issues it automatically now that DNS is verified; re-run `clerk deploy status` in a few minutes.",
    );
    expect(report.nextAction).not.toContain("not found yet");
    // DNS is verified in this state, so the old "DNS propagation can take
    // time" clause would be wrong here.
    expect(report.nextAction).not.toContain("DNS propagation");
  });

  test("pending DNS with no record list says so instead of pointing at an empty array", () => {
    // cname_targets is optional on the API's domain object. When it's absent,
    // "add the records in pendingDnsRecords" would send the agent to [].
    const noTargets = { ...activeSnapshot, cnameTargets: [] } satisfies LiveDeploySnapshot;
    const report = buildDeployStatusReport(
      { kind: "active", snapshot: noTargets },
      { verified: false, status: { dns: false, ssl: false, mail: true } },
    );

    expect(report.state).toBe("domain_pending");
    expect(report.pendingDnsRecords).toEqual([]);
    expect(report.nextAction).toContain(
      "DNS records not found yet for example.com, but this report has no record list.",
    );
    expect(report.nextAction).toContain("Find the records to add on the Domains page");
    expect(report.nextAction).toContain("re-run `clerk deploy status --wait`");
    expect(report.nextAction).not.toContain("Add the records in `pendingDnsRecords`");
    expect(report.nextAction).not.toContain("still provisioning");
    // The Dashboard URL appears once, via the shared trailing clause.
    expect(report.nextAction.match(/\/domains/g)).toHaveLength(1);
  });

  test("all components verified but not yet complete says Clerk is still finalizing", () => {
    const report = buildDeployStatusReport(
      { kind: "active", snapshot: activeSnapshot },
      { verified: false, status: { dns: true, ssl: true, mail: true } },
    );

    expect(report.state).toBe("domain_pending");
    expect(report.pendingDnsRecords).toEqual([]);
    expect(report.nextAction).toContain(
      "Production setup for example.com is still finalizing on Clerk's side.",
    );
    expect(report.nextAction).not.toContain("not found yet");
    expect(report.nextAction).not.toContain("SSL");
  });

  test("unsupported OAuth providers surface without blocking completion", () => {
    const withUnsupported = {
      ...activeSnapshot,
      completedOAuthProviders: ["google", "github"],
      unsupportedOAuthProviders: ["discord"],
      unsupportedOAuthProviderCount: 1,
    } satisfies LiveDeploySnapshot;
    const report = buildDeployStatusReport(
      { kind: "active", snapshot: withUnsupported },
      { verified: true, status: { dns: true, ssl: true, mail: true } },
    );

    expect(report.complete).toBe(true);
    expect(report.oauth.unsupported).toEqual(["discord"]);
  });

  test.each<{ label: string; completed: string[] }>([
    { label: "complete", completed: ["google", "github"] },
    { label: "oauth_pending", completed: ["google"] },
  ])(
    "names providers the CLI could not configure so the agent does not call OAuth done ($label)",
    ({ completed }) => {
      // In development Clerk supplies shared OAuth credentials; in production
      // it doesn't. A provider the CLI skipped has a sign-in button that fails
      // for real users, and `oauth.complete` only covers what the CLI manages.
      const withUnsupported = {
        ...activeSnapshot,
        completedOAuthProviders: completed,
        unsupportedOAuthProviders: ["discord"],
        unsupportedOAuthProviderCount: 1,
      } satisfies LiveDeploySnapshot;
      const report = buildDeployStatusReport(
        { kind: "active", snapshot: withUnsupported },
        { verified: true, status: { dns: true, ssl: true, mail: true } },
      );

      expect(report.nextAction).toContain(
        "These providers are enabled in development but the CLI could not configure them for production: discord.",
      );
      expect(report.nextAction).toContain("users signing in with them will fail");
    },
  );

  test("does not mention unsupported providers when there are none", () => {
    const report = buildDeployStatusReport(
      {
        kind: "active",
        snapshot: { ...activeSnapshot, completedOAuthProviders: ["google", "github"] },
      },
      { verified: true, status: { dns: true, ssl: true, mail: true } },
    );

    expect(report.nextAction).not.toContain("could not configure");
  });

  test.each([
    { label: "complete", verified: true, status: { dns: true, ssl: true, mail: true } },
    { label: "records pending", verified: false, status: { dns: false, ssl: false, mail: false } },
    { label: "SSL pending", verified: false, status: { dns: true, ssl: false, mail: true } },
  ])(
    "omits Dashboard links cleanly when the production instance id is unknown ($label)",
    ({ verified, status }) => {
      const noInstance = {
        ...activeSnapshot,
        productionInstanceId: undefined,
        completedOAuthProviders: ["google", "github"],
      } satisfies LiveDeploySnapshot;
      const report = buildDeployStatusReport(
        { kind: "active", snapshot: noInstance },
        { verified, status },
      );

      expect(report.productionInstanceId).toBeNull();
      expect(report.nextAction).not.toContain("dashboard.clerk.com");
      expect(report.nextAction).not.toContain("undefined");
      expect(report.nextAction).not.toContain("Clerk Dashboard domains page");
    },
  );
});

describe("report urls", () => {
  const snapshot = {
    appId: "app_1",
    developmentInstanceId: "ins_dev",
    productionInstanceId: "ins_prod",
    productionDomainId: "dmn_1",
    domain: "example.com",
    oauthProviders: [],
    oauthProviderDescriptors: [],
    completedOAuthProviders: [],
    cnameTargets: [],
    domainComplete: false,
    live: true,
    componentStatus: { dns: false, ssl: false, mail: false },
    unsupportedOAuthProviderCount: 0,
    unsupportedOAuthProviders: [],
    pending: undefined,
  } satisfies LiveDeploySnapshot;

  test("carries the instance and Domains page URLs once a production instance exists", () => {
    // Agents used to have to pull the URL out of the `nextAction` prose.
    const report = buildDeployStatusReport({ kind: "active", snapshot }, null);
    expect(report.urls).toEqual({
      instance: "https://dashboard.clerk.com/apps/app_1/instances/ins_prod",
      domains: "https://dashboard.clerk.com/apps/app_1/instances/ins_prod/domains",
    });
    expect(
      buildDeployStatusReport(
        { kind: "domain_provisioning", appId: "app_1", productionInstanceId: "ins_prod" },
        null,
      ).urls,
    ).toEqual(report.urls);
  });

  test("is null when there is no production instance to point at", () => {
    expect(buildDeployStatusReport({ kind: "not_started" }, null).urls).toBeNull();
    expect(buildInterruptedDeployStatusReport().urls).toBeNull();
    expect(
      buildDeployStatusReport(
        { kind: "active", snapshot: { ...snapshot, productionInstanceId: undefined } },
        null,
      ).urls,
    ).toBeNull();
  });
});

describe("deployNextStep", () => {
  // The step is derived from the report's own fields, so a report and the
  // sentence stored in it can't describe different situations.
  const base = {
    complete: false,
    state: "domain_pending" as const,
    domain: "example.com",
    productionInstanceId: "ins_prod",
    domainStatus: { dns: "pending", ssl: "pending", mail: "pending" } as const,
    pendingDnsRecords: [
      { type: "CNAME" as const, host: "clerk.example.com", value: "v", required: true },
    ],
    oauth: { complete: true, configured: [], pending: [], unsupported: [], setup: [] },
    urls: {
      domains: "https://dashboard.clerk.com/apps/app_1/instances/ins_prod/domains",
      instance: "https://dashboard.clerk.com/apps/app_1/instances/ins_prod",
    },
    hostSetup: [],
  };

  test.each([
    {
      label: "records to add",
      domainStatus: { dns: "pending", ssl: "pending", mail: "pending" } as const,
      records: 1,
      kind: "records_available",
      phrase: "DNS and email DNS",
    },
    {
      label: "records missing from the report",
      domainStatus: { dns: "pending", ssl: "pending", mail: "complete" } as const,
      records: 0,
      kind: "records_unavailable",
      phrase: "DNS",
    },
    {
      label: "only SSL pending",
      domainStatus: { dns: "complete", ssl: "pending", mail: "complete" } as const,
      records: 0,
      kind: "ssl_pending",
      phrase: "",
    },
    {
      label: "everything verified, Clerk finalizing",
      domainStatus: { dns: "complete", ssl: "complete", mail: "complete" } as const,
      records: 0,
      kind: "finalizing",
      phrase: "",
    },
  ])("classifies a pending domain: $label", ({ domainStatus, records, kind, phrase }) => {
    const step = deployNextStep({
      ...base,
      domainStatus,
      pendingDnsRecords: base.pendingDnsRecords.slice(0, records),
    });
    expect(step.kind).toBe(kind);
    if (step.kind === "records_available" || step.kind === "records_unavailable") {
      expect(step.records).toBe(phrase);
      expect(step.domainsUrl).toBe(base.urls.domains);
    }
  });

  test("the agent sentence is rendered from the step the report classifies", () => {
    const report = buildDeployStatusReport({ kind: "not_started" }, null);
    expect(report.nextAction).toBe(agentNextAction(deployNextStep(report), "clerk"));
  });
});
