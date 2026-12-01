import { describe, expect, it, layer } from "@effect/vitest";
import { join } from "node:path";
import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { Effect, Exit, Fiber, FileSystem, Layer } from "effect";
import { TestClock } from "effect/testing";
import { toFailure } from "../../../lib/errors.ts";
import { captureLog, runCommand } from "../../../test/lib/effect.ts";
import {
  binPath,
  DEFAULT_MCP_URL,
  homePath,
  type McpPlatformOptions,
  mcpPlatform,
  readJson,
} from "../../../test/lib/mcp-platform.ts";
import { failureOf, type ProcessResult, type SpawnedCommand } from "../../../test/lib/platform.ts";
import { McpClients, toSpawnArgv } from "../mcp-clients.ts";
import { resolveClients } from "../shared.ts";
import { claudeClient } from "./claude.ts";
import { codexClient } from "./codex.ts";
import { cursorClient } from "./cursor.ts";
import { fxClient } from "./fx.ts";
import { geminiClient } from "./gemini.ts";
import { hermesClient } from "./hermes.ts";
import { openclawClient } from "./openclaw.ts";
import { opencodeClient } from "./opencode.ts";
import type { McpClient } from "./types.ts";
import { vscodeClient } from "./vscode.ts";
import { warpClient } from "./warp.ts";
import { windsurfClient } from "./windsurf.ts";

const ENTRY = { name: "clerk", url: DEFAULT_MCP_URL };

// The clerk 3.x stdio bridge entry. Nothing writes it anymore; it is seeded
// here as the stale entry that list/uninstall must still find.
const LEGACY_SHAPE = { command: "clerk", args: ["mcp", "run"] };

const CLAUDE_CONFIG = homePath(".claude.json");
const CODEX_CONFIG = homePath(".codex", "config.toml");
const FX_CONFIG = homePath(".fx", "mcp.json");
// No VS Code dir exists in the fake filesystem, so the XDG fallback applies.
const VSCODE_CONFIG = homePath(".config", "Code", "User", "mcp.json");

type Service = McpClients["Service"];

type RunOptions = Omit<McpPlatformOptions, "spawn"> & {
  /** Scripted client CLIs; `files` is the live fake filesystem, for CLIs that edit their config. */
  spawn?: (command: SpawnedCommand, files: Record<string, string>) => ProcessResult | undefined;
};

/** Run `use` against the McpClients service over a fake platform. */
const withClients = Effect.fnUntraced(function* <A, E>(
  use: (clients: Service) => Effect.Effect<A, E>,
  { spawn, ...rest }: RunOptions = {},
) {
  let files: Record<string, string> = {};
  const platform = mcpPlatform({ ...rest, spawn: spawn && ((command) => spawn(command, files)) });
  files = platform.files;
  const program = McpClients.use(use).pipe(Effect.provide(McpClients.layer));
  const exit = yield* runCommand(program, platform.layer, "agent");
  return { exit, ...platform };
});

const valueOf = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isSuccess(exit)) return exit.value;
  throw new Error(`expected success, got ${String(toFailure(failureOf(exit)))}`);
};

const reportedFailure = (exit: Exit.Exit<unknown, unknown>) => toFailure(failureOf(exit));

// Seeds a clerk entry the way each client's CLI would store it.
const SEEDED: Record<string, { path: string; text: string }> = {
  claude: { path: CLAUDE_CONFIG, text: JSON.stringify({ mcpServers: { clerk: ENTRY } }) },
  gemini: {
    path: homePath(".gemini", "settings.json"),
    text: JSON.stringify({ mcpServers: { clerk: { httpUrl: DEFAULT_MCP_URL } } }),
  },
  openclaw: {
    path: homePath(".openclaw", "openclaw.json"),
    text: JSON.stringify({ mcp: { servers: { clerk: { url: DEFAULT_MCP_URL } } } }),
  },
  hermes: {
    path: homePath(".hermes", "config.yaml"),
    text: `mcp_servers:\n  clerk:\n    url: ${DEFAULT_MCP_URL}\n    auth: oauth\n`,
  },
  codex: { path: CODEX_CONFIG, text: `[mcp_servers.clerk]\nurl = "${DEFAULT_MCP_URL}"\n` },
};

const seeded = (id: string) => ({ [SEEDED[id]!.path]: SEEDED[id]!.text });

// File-backed clients: we write the entry ourselves (opencode's `mcp add` is
// an interactive wizard, Warp has none, and fx's is skipped for version
// coverage — see the README's fx note). Each is its documented remote-server
// dialect.
const fileCases = [
  { name: "cursor", client: cursorClient, topKey: "mcpServers", shape: { url: DEFAULT_MCP_URL } },
  {
    name: "windsurf",
    client: windsurfClient,
    topKey: "mcpServers",
    shape: { serverUrl: DEFAULT_MCP_URL },
  },
  { name: "warp", client: warpClient, topKey: "mcpServers", shape: { url: DEFAULT_MCP_URL } },
  {
    name: "opencode",
    client: opencodeClient,
    topKey: "mcp",
    shape: { type: "remote", url: DEFAULT_MCP_URL },
  },
  { name: "fx", client: fxClient, topKey: "mcp", shape: { type: "http", url: DEFAULT_MCP_URL } },
];

// CLI-backed clients: registration is delegated to the client's own CLI. The
// argv below (after the resolved binary path) is the public contract.
type CliCase = {
  name: string;
  client: McpClient;
  binary: string;
  addArgv: string[];
  removeArgv: string[];
  addStdin?: string;
};
const cliAddCases: CliCase[] = [
  {
    name: "claude",
    client: claudeClient,
    binary: "claude",
    addArgv: ["mcp", "add", "--scope", "user", "--transport", "http", "clerk", DEFAULT_MCP_URL],
    removeArgv: ["mcp", "remove", "--scope", "user", "clerk"],
  },
  {
    name: "gemini",
    client: geminiClient,
    binary: "gemini",
    addArgv: ["mcp", "add", "--scope", "user", "--transport", "http", "clerk", DEFAULT_MCP_URL],
    removeArgv: ["mcp", "remove", "--scope", "user", "clerk"],
  },
  {
    name: "openclaw",
    client: openclawClient,
    binary: "openclaw",
    // `--no-probe`: skip OpenClaw's test-connect on add — the hosted server
    // needs OAuth the user hasn't completed yet, so probing would fail an
    // otherwise valid registration.
    addArgv: [
      "mcp",
      "add",
      "clerk",
      "--url",
      DEFAULT_MCP_URL,
      "--transport",
      "streamable-http",
      "--auth",
      "oauth",
      "--no-probe",
    ],
    removeArgv: ["mcp", "unset", "clerk"],
  },
  {
    name: "hermes",
    client: hermesClient,
    binary: "hermes",
    addArgv: ["mcp", "add", "clerk", "--url", DEFAULT_MCP_URL, "--auth", "oauth"],
    // Hermes' add ends in a confirm prompt and cancels (exit 0!) on EOF, so
    // the answer is piped in.
    addStdin: "y\n",
    removeArgv: ["mcp", "remove", "clerk"],
  },
];

// Codex removes through its CLI but adds by appending to config.toml: its
// `mcp add --url` starts a blocking browser login (see codex.ts).
const cliRemoveCases: CliCase[] = [
  ...cliAddCases,
  {
    name: "codex",
    client: codexClient,
    binary: "codex",
    addArgv: [],
    removeArgv: ["mcp", "remove", "clerk"],
  },
];

describe("McpClients", () => {
  describe("config paths", () => {
    it.effect("follow the env vars that relocate them", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients(
          (clients) =>
            Effect.all([
              clients.configPath(claudeClient),
              clients.configPath(codexClient),
              clients.configPath(hermesClient),
            ]),
          {
            env: {
              CLAUDE_CONFIG_DIR: " /claude ",
              CODEX_HOME: "/codex",
              HERMES_HOME: "$HERMES_ROOT/hermes",
              HERMES_ROOT: "/data",
            },
          },
        );

        expect(valueOf(exit)).toEqual([
          "/claude/.claude.json",
          "/codex/config.toml",
          "/data/hermes/config.yaml",
        ]);
      }),
    );

    it.effect("an empty relocating env var falls back to the default", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.configPath(claudeClient), {
          env: { CLAUDE_CONFIG_DIR: "  " },
        });

        expect(valueOf(exit)).toBe(CLAUDE_CONFIG);
      }),
    );

    it.effect("vscode uses the first VS Code user dir that exists", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const flatpak = homePath(".var", "app", "com.visualstudio.code", "config", "Code", "User");
        const { exit } = yield* withClients((clients) => clients.configPath(vscodeClient), {
          files: { [join(flatpak, "settings.json")]: "{}" },
        });

        expect(valueOf(exit)).toBe(join(flatpak, "mcp.json"));
      }),
    );
  });

  describe("file-backed clients", () => {
    it.effect.each(fileCases)(
      "$name writes the documented entry shape",
      ({ client, topKey, shape }) =>
        Effect.gen(function* () {
          yield* captureLog;
          const { exit, files } = yield* withClients((clients) =>
            Effect.flatMap(clients.upsert(client, ENTRY), () => clients.configPath(client)),
          );

          expect(readJson(files, valueOf(exit))).toEqual({ [topKey]: { clerk: shape } });
        }),
    );

    it.effect.each(fileCases)("$name detects via its config dir", ({ client }) =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients(
          (clients) =>
            Effect.flatMap(clients.configPath(client), (path) =>
              Effect.map(clients.detect(client), (detected) => ({ path, detected })),
            ),
          {},
        );
        expect(valueOf(exit).detected).toBe(false);

        const configDir = join(valueOf(exit).path, "..");
        const { exit: installed } = yield* withClients((clients) => clients.detect(client), {
          files: { [join(configDir, "other")]: "" },
        });
        expect(valueOf(installed)).toBe(true);
      }),
    );

    it.effect("upsert preserves unrelated keys and overwrites the named entry", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const path = homePath(".cursor", "mcp.json");
        const { files } = yield* withClients((clients) => clients.upsert(cursorClient, ENTRY), {
          files: {
            [path]: JSON.stringify({
              theme: "dark",
              mcpServers: { clerk: LEGACY_SHAPE, other: { url: "https://x.test/mcp" } },
            }),
          },
        });

        expect(readJson(files, path)).toEqual({
          theme: "dark",
          mcpServers: { clerk: { url: DEFAULT_MCP_URL }, other: { url: "https://x.test/mcp" } },
        });
      }),
    );

    it.effect("writes an entry whose name shadows an inherited Object property", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const path = homePath(".cursor", "mcp.json");
        const { files } = yield* withClients((clients) =>
          clients.upsert(cursorClient, { name: "constructor", url: DEFAULT_MCP_URL }),
        );

        expect(readJson(files, path)).toEqual({
          mcpServers: { constructor: { url: DEFAULT_MCP_URL } },
        });
      }),
    );

    it.effect("remove does not false-remove an inherited Object property name", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.remove(cursorClient, "toString"));

        expect(valueOf(exit).removed).toBe(false);
      }),
    );

    it.effect.each<[string, string, string]>([
      ["malformed JSON", "{ not json", "Could not parse"],
      ["a non-object top level", "[]", "is not a JSON object"],
      ["a non-object server map", JSON.stringify({ mcpServers: [] }), '"mcpServers"'],
    ])("rejects %s with mcp_client_config_invalid", ([_label, text, message]) =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.list(cursorClient), {
          files: { [homePath(".cursor", "mcp.json")]: text },
        });

        expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_config_invalid" });
        expect(reportedFailure(exit).message).toContain(message);
      }),
    );

    it.effect("an unreadable config is mcp_client_config_invalid naming the file", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const path = homePath(".cursor", "mcp.json");
        const { exit } = yield* withClients((clients) => clients.list(cursorClient), {
          files: { [path]: "{}" },
          unreadable: [path],
        });

        expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_config_invalid" });
        expect(reportedFailure(exit).message).toContain(`Could not read ${path}`);
      }),
    );

    it.effect("refuses to modify a config that is not writable", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const path = homePath(".cursor", "mcp.json");
        const { exit, files } = yield* withClients(
          (clients) => clients.upsert(cursorClient, ENTRY),
          {
            files: { [path]: "{}" },
            unwritable: [path],
          },
        );

        expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_config_invalid" });
        expect(reportedFailure(exit).message).toContain("not writable");
        expect(files[path]).toBe("{}");
      }),
    );

    it.effect("a YAML config is parsed and listed", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.list(hermesClient), {
          files: seeded("hermes"),
        });

        expect(valueOf(exit)).toEqual([
          expect.objectContaining({ client: "hermes", name: "clerk", url: DEFAULT_MCP_URL }),
        ]);
      }),
    );

    it.effect("an absent YAML config lists nothing", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.list(hermesClient));

        expect(valueOf(exit)).toEqual([]);
      }),
    );

    it.effect.each<[string, string]>([
      ["malformed YAML", "mcp_servers:\n  clerk: [unclosed\n"],
      ["a non-object top level", "- just\n- a\n- list\n"],
    ])("rejects %s with mcp_client_config_invalid", ([_label, text]) =>
      Effect.gen(function* () {
        yield* captureLog;
        const path = SEEDED.hermes!.path;
        const { exit } = yield* withClients((clients) => clients.list(hermesClient), {
          files: { [path]: text },
        });

        expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_config_invalid" });
        expect(reportedFailure(exit).message).toContain(path);
      }),
    );

    // Configs a client's own CLI owns are never rewritten by us; a write
    // reaching one is a wiring bug, refused loudly.
    it.effect.each([
      {
        name: "a read-only JSON config",
        client: { ...cursorClient, config: { ...cursorClient.config, writable: false } },
        path: homePath(".cursor", "mcp.json"),
        text: JSON.stringify({ mcpServers: { clerk: { url: DEFAULT_MCP_URL } } }),
      },
      {
        name: "a YAML config",
        client: { ...hermesClient, cli: undefined },
        path: SEEDED.hermes!.path,
        text: SEEDED.hermes!.text,
      },
    ])("refuses to upsert or remove through $name", ({ client, path, text }) =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, files } = yield* withClients(
          (clients) =>
            Effect.all([
              Effect.flip(clients.upsert(client, ENTRY)),
              Effect.flip(clients.remove(client, "clerk")),
            ]),
          { files: { [path]: text } },
        );

        const refusal = {
          code: "mcp_client_config_invalid",
          message: expect.stringContaining("delegated to the client's own CLI"),
        };
        const [upsertError, removeError] = valueOf(exit);
        expect(toFailure(upsertError)).toMatchObject(refusal);
        expect(toFailure(removeError)).toMatchObject(refusal);
        expect(files[path]).toBe(text);
      }),
    );
  });

  describe("list", () => {
    it.effect("returns clerk-named, clerk-host, and legacy entries, ignoring unrelated ones", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const path = homePath(".cursor", "mcp.json");
        const { exit } = yield* withClients((clients) => clients.list(cursorClient), {
          files: {
            [path]: JSON.stringify({
              mcpServers: {
                clerk: { url: "http://localhost:9000/mcp" },
                staging: { url: "https://mcp.staging.clerk.com/mcp" },
                bridge: LEGACY_SHAPE,
                unrelated: { url: "https://example.com/mcp" },
                notAUrl: { command: "npx" },
              },
            }),
          },
        });

        expect(valueOf(exit)).toEqual([
          {
            client: "cursor",
            configPath: path,
            name: "clerk",
            url: "http://localhost:9000/mcp",
            legacy: false,
          },
          {
            client: "cursor",
            configPath: path,
            name: "staging",
            url: "https://mcp.staging.clerk.com/mcp",
            legacy: false,
          },
          // A legacy entry stores no URL; it reports the one it would have resolved to.
          {
            client: "cursor",
            configPath: path,
            name: "bridge",
            url: DEFAULT_MCP_URL,
            legacy: true,
          },
        ]);
      }),
    );

    it.effect.each([
      { name: "cursor", client: cursorClient, path: homePath(".cursor", "mcp.json") },
      {
        name: "windsurf",
        client: windsurfClient,
        path: homePath(".codeium", "windsurf", "mcp_config.json"),
      },
      { name: "warp", client: warpClient, path: homePath(".warp", ".mcp.json") },
    ])(
      "$name lists a legacy bridge entry under any name and install replaces it",
      ({ client, path }) =>
        Effect.gen(function* () {
          yield* captureLog;
          const { exit } = yield* withClients(
            (clients) =>
              Effect.gen(function* () {
                const before = yield* clients.list(client);
                yield* clients.upsert(client, { name: "custom", url: DEFAULT_MCP_URL });
                const after = yield* clients.list(client);
                return { before, after };
              }),
            { files: { [path]: JSON.stringify({ mcpServers: { custom: LEGACY_SHAPE } }) } },
          );

          const { before, after } = valueOf(exit);
          expect(before).toEqual([
            {
              client: client.id,
              configPath: path,
              name: "custom",
              url: DEFAULT_MCP_URL,
              legacy: true,
            },
          ]);
          expect(after).toEqual([expect.objectContaining({ name: "custom", legacy: false })]);
        }),
    );

    it.effect("reports a legacy entry at the URL the bridge would have resolved", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const override = "http://localhost:8787/mcp";
        const path = homePath(".cursor", "mcp.json");
        const { exit } = yield* withClients((clients) => clients.list(cursorClient), {
          env: { CLERK_MCP_URL: override },
          files: { [path]: JSON.stringify({ mcpServers: { clerk: LEGACY_SHAPE } }) },
        });

        expect(valueOf(exit)).toEqual([
          { client: "cursor", configPath: path, name: "clerk", url: override, legacy: true },
        ]);
      }),
    );

    it.effect("returns nothing when no config file exists", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.list(cursorClient));

        expect(valueOf(exit)).toEqual([]);
      }),
    );

    // URL entries carry no other marker, so provenance rides on the URL: a
    // custom-name entry pointing at the active `CLERK_MCP_URL` override must
    // stay visible to list/doctor/uninstall while that override is set.
    // Install stores the canonical `URL.href`, so a raw override differing
    // only in case must still match.
    it.effect.each<[string]>([["http://localhost:8787/mcp"], ["HTTP://LOCALHOST:8787/mcp"]])(
      "lists a custom-name entry matching the CLERK_MCP_URL override %s",
      ([override]) =>
        Effect.gen(function* () {
          yield* captureLog;
          const { exit } = yield* withClients((clients) => clients.list(fxClient), {
            env: { CLERK_MCP_URL: override },
            files: {
              [FX_CONFIG]: JSON.stringify({
                mcp: { local: { type: "http", url: "http://localhost:8787/mcp" } },
              }),
            },
          });

          expect(valueOf(exit)).toEqual([
            expect.objectContaining({ name: "local", url: "http://localhost:8787/mcp" }),
          ]);
        }),
    );

    it.effect.each([
      {
        shape: "{ url, type: http } (current Gemini CLIs)",
        entry: { url: DEFAULT_MCP_URL, type: "http" },
      },
      { shape: "{ httpUrl } (older Gemini CLIs)", entry: { httpUrl: DEFAULT_MCP_URL } },
    ])("gemini lists an entry saved as $shape", ({ entry }) =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.list(geminiClient), {
          files: { [SEEDED.gemini!.path]: JSON.stringify({ mcpServers: { clerk: entry } }) },
        });

        expect(valueOf(exit)).toEqual([
          expect.objectContaining({ name: "clerk", url: DEFAULT_MCP_URL, legacy: false }),
        ]);
      }),
    );

    it.effect("opencode lists its remote dialect and flags a legacy local bridge", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.list(opencodeClient), {
          files: {
            [homePath(".config", "opencode", "opencode.json")]: JSON.stringify({
              mcp: {
                clerk: { type: "local", command: ["clerk", "mcp", "run"] },
                hosted: { type: "remote", url: DEFAULT_MCP_URL },
                unrelated: { type: "remote", url: "https://example.com/mcp" },
              },
            }),
          },
        });

        expect(valueOf(exit).map((e) => [e.name, e.legacy])).toEqual([
          ["clerk", true],
          ["hosted", false],
        ]);
      }),
    );

    it.effect("codex flags a legacy bridge table", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.list(codexClient), {
          files: {
            [CODEX_CONFIG]: '[mcp_servers.dev]\ncommand = "clerk"\nargs = ["mcp", "run"]\n',
          },
        });

        expect(valueOf(exit)).toEqual([expect.objectContaining({ name: "dev", legacy: true })]);
      }),
    );
  });

  describe("nested server maps (OpenClaw's mcp.servers)", () => {
    const OPENCLAW_CONFIG = homePath(".openclaw", "openclaw.json");

    it.effect("lists entries under the nested path", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.list(openclawClient), {
          files: seeded("openclaw"),
        });

        expect(valueOf(exit)).toEqual([expect.objectContaining({ name: "clerk" })]);
      }),
    );

    it.effect("rejects an intermediate key that is not an object", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.list(openclawClient), {
          files: { [OPENCLAW_CONFIG]: JSON.stringify({ mcp: "nope" }) },
        });

        expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_config_invalid" });
      }),
    );

    // OpenClaw's own CLI does its writes, so the nested-path file writes run
    // on a writable stand-in: they must keep sibling keys at every level and
    // prune only the empty objects they own.
    const nested: McpClient = {
      ...cursorClient,
      config: { ...cursorClient.config, topKey: ["mcp", "servers"] },
    };
    const NESTED_CONFIG = homePath(".cursor", "mcp.json");
    const CLERK_SHAPE = { url: DEFAULT_MCP_URL };

    it.effect("upsert writes the entry under the nested path", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, files } = yield* withClients((clients) => clients.upsert(nested, ENTRY));

        expect(valueOf(exit).status).toBe("installed");
        expect(readJson(files, NESTED_CONFIG)).toEqual({
          mcp: { servers: { clerk: CLERK_SHAPE } },
        });
      }),
    );

    it.effect("upsert preserves sibling keys at both levels", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { files } = yield* withClients((clients) => clients.upsert(nested, ENTRY), {
          files: {
            [NESTED_CONFIG]: JSON.stringify({
              agents: { keep: true },
              mcp: { timeout: 5, servers: { other: { url: "https://example.com/mcp" } } },
            }),
          },
        });

        expect(readJson(files, NESTED_CONFIG)).toEqual({
          agents: { keep: true },
          mcp: {
            timeout: 5,
            servers: { other: { url: "https://example.com/mcp" }, clerk: CLERK_SHAPE },
          },
        });
      }),
    );

    it.effect("remove prunes empty maps up the path but keeps non-empty ancestors", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, files } = yield* withClients((clients) => clients.remove(nested, "clerk"), {
          files: {
            [NESTED_CONFIG]: JSON.stringify({
              mcp: { timeout: 5, servers: { clerk: CLERK_SHAPE } },
            }),
          },
        });

        expect(valueOf(exit).removed).toBe(true);
        // `servers` became empty and is dropped; `mcp` still holds `timeout`.
        expect(readJson(files, NESTED_CONFIG)).toEqual({ mcp: { timeout: 5 } });
      }),
    );

    it.effect("remove drops the whole chain when nothing else remains", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { files } = yield* withClients((clients) =>
          Effect.andThen(clients.upsert(nested, ENTRY), clients.remove(nested, "clerk")),
        );

        expect(readJson(files, NESTED_CONFIG)).toEqual({});
      }),
    );
  });

  describe("CLI-backed clients", () => {
    it.effect.each(cliAddCases)(
      "$name registers through its own CLI",
      ({ client, binary, addArgv, addStdin }) =>
        Effect.gen(function* () {
          yield* captureLog;
          // Seeded so post-add verification (hermes) sees the entry saved; the
          // pre-clean remove this triggers runs first.
          const { exit, spawned } = yield* withClients((clients) => clients.upsert(client, ENTRY), {
            binaries: [binary],
            files: seeded(client.id),
          });

          expect(valueOf(exit).status).toBe("installed");
          expect(spawned.at(-1)).toEqual({
            command: binPath(binary),
            args: addArgv,
            ...(addStdin !== undefined && { stdin: addStdin }),
          });
        }),
    );

    it.effect.each(cliRemoveCases)(
      "$name removes through its own CLI",
      ({ client, binary, removeArgv }) =>
        Effect.gen(function* () {
          yield* captureLog;
          const { exit, spawned } = yield* withClients(
            (clients) => clients.remove(client, "clerk"),
            {
              binaries: [binary],
              files: seeded(client.id),
              // The CLI mutates its own config; the removal is re-read and verified.
              spawn: (_command, files) => {
                delete files[SEEDED[client.id]!.path];
                return {};
              },
            },
          );

          expect(valueOf(exit).removed).toBe(true);
          expect(spawned).toEqual([{ command: binPath(binary), args: removeArgv }]);
        }),
    );

    it.effect.each(cliRemoveCases)(
      "$name detects via its binary on PATH, not the config dir",
      ({ client, binary }) =>
        Effect.gen(function* () {
          yield* captureLog;
          const { exit: missing } = yield* withClients((clients) => clients.detect(client), {
            files: seeded(client.id),
          });
          expect(valueOf(missing)).toBe(false);

          const { exit: present } = yield* withClients((clients) => clients.detect(client), {
            binaries: [binary],
          });
          expect(valueOf(present)).toBe(true);
        }),
    );

    it.effect(
      "upsert fails with mcp_client_cli_not_found and the install hint when the binary is missing",
      () =>
        Effect.gen(function* () {
          yield* captureLog;
          const { exit, spawned } = yield* withClients((clients) =>
            clients.upsert(claudeClient, ENTRY),
          );

          expect(reportedFailure(exit)).toMatchObject({
            code: "mcp_client_cli_not_found",
            // Agent mode links the raw markdown docs.
            docsUrl: "https://clerk.com/docs/guides/ai/mcp/clerk-mcp-server.md",
          });
          expect(reportedFailure(exit).message).toContain("Install Claude Code");
          expect(spawned).toEqual([]);
        }),
    );

    it.effect("runs only the add command when no entry exists yet", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { spawned } = yield* withClients((clients) => clients.upsert(claudeClient, ENTRY), {
          binaries: ["claude"],
        });

        expect(spawned.map((s) => s.args[1])).toEqual(["add"]);
      }),
    );

    it.effect("ignores a failing best-effort remove and still adds", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, spawned } = yield* withClients(
          (clients) => clients.upsert(claudeClient, ENTRY),
          {
            binaries: ["claude"],
            files: seeded("claude"),
            spawn: ({ args }) =>
              args[1] === "remove" ? { exitCode: 1, stderr: "no such server" } : {},
          },
        );

        expect(valueOf(exit).status).toBe("installed");
        expect(spawned.map((s) => s.args[1])).toEqual(["remove", "add"]);
      }),
    );

    it.effect("still runs add when the config is unreadable (the CLI owns its format)", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, spawned } = yield* withClients(
          (clients) => clients.upsert(claudeClient, ENTRY),
          {
            binaries: ["claude"],
            files: { [CLAUDE_CONFIG]: "{ not json" },
          },
        );

        expect(valueOf(exit).status).toBe("installed");
        expect(spawned.map((s) => s.args[1])).toEqual(["remove", "add"]);
      }),
    );

    it.effect("fails with mcp_client_cli_failed and the CLI's stderr when add exits non-zero", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.upsert(claudeClient, ENTRY), {
          binaries: ["claude"],
          spawn: () => ({ exitCode: 1, stderr: "unexpected flag" }),
        });

        expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_cli_failed" });
        expect(reportedFailure(exit).message).toBe(
          "failed to register the MCP server — unexpected flag",
        );
      }),
    );

    it.effect.each([
      { case: "the pre-clean removed it", preCleanRemoves: true, claimsRemoved: true },
      { case: "the pre-clean also failed", preCleanRemoves: false, claimsRemoved: false },
    ])(
      "a failed add says the old entry is gone only when $case",
      ({ preCleanRemoves, claimsRemoved }) =>
        Effect.gen(function* () {
          yield* captureLog;
          const { exit } = yield* withClients((clients) => clients.upsert(claudeClient, ENTRY), {
            binaries: ["claude"],
            files: seeded("claude"),
            spawn: ({ args }, files) => {
              if (args[1] === "remove" && preCleanRemoves) {
                files[CLAUDE_CONFIG] = JSON.stringify({ mcpServers: {} });
                return {};
              }
              return { exitCode: 1, stderr: "boom" };
            },
          });

          expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_cli_failed" });
          expect(reportedFailure(exit).message.includes("was already removed")).toBe(claimsRemoved);
        }),
    );

    it.effect("verifyAdd fails when the CLI exits 0 without saving the entry", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.upsert(hermesClient, ENTRY), {
          binaries: ["hermes"],
        });

        expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_cli_failed" });
        expect(reportedFailure(exit).message).toContain("did not save the entry");
      }),
    );

    it.effect("verifyAdd trusts the CLI when the config is unreadable", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.upsert(hermesClient, ENTRY), {
          binaries: ["hermes"],
          files: { [SEEDED.hermes!.path]: "mcp_servers: [unclosed" },
        });

        expect(valueOf(exit).status).toBe("installed");
      }),
    );

    it.effect("kills a CLI that hangs and fails naming the command", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const program = (clients: Service) =>
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(clients.upsert(claudeClient, ENTRY));
            yield* TestClock.adjust("15 seconds");
            return yield* Fiber.join(fiber);
          });
        const { exit } = yield* withClients(program, {
          binaries: ["claude"],
          spawn: () => ({ hang: true }),
        });

        expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_cli_failed" });
        expect(reportedFailure(exit).message).toContain(
          `\`${binPath("claude")} mcp add --scope user --transport http clerk ${DEFAULT_MCP_URL}\` timed out after 15s`,
        );
      }),
    );

    it.effect(
      "remove reports removed:false without invoking the CLI when the entry is absent",
      () =>
        Effect.gen(function* () {
          yield* captureLog;
          const { exit, spawned } = yield* withClients((clients) =>
            clients.remove(claudeClient, "clerk"),
          );

          expect(valueOf(exit).removed).toBe(false);
          expect(spawned).toEqual([]);
        }),
    );

    it.effect("remove fails when the CLI exits 0 but the entry is still present", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.remove(claudeClient, "clerk"), {
          binaries: ["claude"],
          files: seeded("claude"),
        });

        expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_cli_failed" });
        expect(reportedFailure(exit).message).toContain("the entry is still present");
      }),
    );

    it.effect(
      "remove fails with mcp_client_cli_not_found when the entry is present but the binary is missing",
      () =>
        Effect.gen(function* () {
          yield* captureLog;
          const { exit } = yield* withClients((clients) => clients.remove(claudeClient, "clerk"), {
            files: seeded("claude"),
          });

          expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_cli_not_found" });
        }),
    );

    it.effect("remove fails with mcp_client_cli_failed when the CLI exits non-zero", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.remove(claudeClient, "clerk"), {
          binaries: ["claude"],
          files: seeded("claude"),
          spawn: () => ({ exitCode: 1, stderr: "locked" }),
        });

        expect(reportedFailure(exit).message).toBe("failed to remove the MCP entry — locked");
      }),
    );

    it.effect("remove runs the CLI when the config is unreadable (presence unknown)", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, spawned } = yield* withClients(
          (clients) => clients.remove(claudeClient, "clerk"),
          {
            binaries: ["claude"],
            files: { [CLAUDE_CONFIG]: "{ not json" },
          },
        );

        expect(valueOf(exit).removed).toBe(true);
        expect(spawned).toHaveLength(1);
      }),
    );
  });

  describe("codex", () => {
    it.effect("appends its table to config.toml, keeping the user's comments", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const original = '# my settings\nmodel = "o3" # inline note\n';
        const { exit, files, spawned } = yield* withClients(
          (clients) => clients.upsert(codexClient, ENTRY),
          { binaries: ["codex"], files: { [CODEX_CONFIG]: original } },
        );

        expect(valueOf(exit).status).toBe("installed");
        expect(spawned).toEqual([]);
        expect(files[CODEX_CONFIG]).toBe(
          `${original}\n[mcp_servers.clerk]\nurl = "${DEFAULT_MCP_URL}"\n`,
        );
      }),
    );

    it.effect("appends under CODEX_HOME", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { files } = yield* withClients((clients) => clients.upsert(codexClient, ENTRY), {
          binaries: ["codex"],
          env: { CODEX_HOME: "/relocated-codex" },
        });

        expect(files["/relocated-codex/config.toml"]).toBe(
          `[mcp_servers.clerk]\nurl = "${DEFAULT_MCP_URL}"\n`,
        );
      }),
    );

    it.effect("includes the failed pre-clean's stderr when the entry can't be replaced", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, files } = yield* withClients(
          (clients) => clients.upsert(codexClient, ENTRY),
          {
            binaries: ["codex"],
            files: seeded("codex"),
            spawn: () => ({ exitCode: 1, stderr: "Error: config.toml is locked" }),
          },
        );

        expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_cli_failed" });
        expect(reportedFailure(exit).message).toContain(
          "could not replace the existing `clerk` entry",
        );
        expect(reportedFailure(exit).message).toContain("config.toml is locked");
        expect(files[CODEX_CONFIG]).toBe(SEEDED.codex!.text);
      }),
    );

    it.effect("reports a pre-clean that left the entry instead of appending a duplicate", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, files } = yield* withClients(
          (clients) => clients.upsert(codexClient, ENTRY),
          {
            binaries: ["codex"],
            files: seeded("codex"),
          },
        );

        expect(reportedFailure(exit).message).toContain(
          "could not replace the existing `clerk` entry",
        );
        expect(files[CODEX_CONFIG]).toBe(SEEDED.codex!.text);
      }),
    );

    it.effect("refuses a TOML key that would need quoting", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients(
          (clients) => clients.upsert(codexClient, { name: "a.b", url: DEFAULT_MCP_URL }),
          { binaries: ["codex"] },
        );

        expect(reportedFailure(exit).message).toBe(
          `Refusing to write TOML key "a.b" to ${CODEX_CONFIG}.`,
        );
      }),
    );
  });

  describe("vscode", () => {
    it.effect("registers through `code --add-mcp` with the entry JSON", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { spawned } = yield* withClients((clients) => clients.upsert(vscodeClient, ENTRY), {
          binaries: ["code"],
        });

        expect(spawned).toEqual([
          {
            command: binPath("code"),
            args: [
              "--add-mcp",
              JSON.stringify({ name: "clerk", type: "http", url: DEFAULT_MCP_URL }),
            ],
          },
        ]);
      }),
    );

    it.effect("removes by editing its mcp.json (no removal CLI exists)", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, files, spawned } = yield* withClients(
          (clients) => clients.remove(vscodeClient, "clerk"),
          {
            binaries: ["code"],
            files: {
              [VSCODE_CONFIG]: JSON.stringify({
                servers: { clerk: { type: "http", url: DEFAULT_MCP_URL } },
              }),
            },
          },
        );

        expect(valueOf(exit).removed).toBe(true);
        expect(spawned).toEqual([]);
        expect(readJson(files, VSCODE_CONFIG)).toEqual({});
      }),
    );

    it.effect("falls back to a file-based pre-clean before re-adding", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { files, spawned } = yield* withClients(
          (clients) => clients.upsert(vscodeClient, ENTRY),
          {
            binaries: ["code"],
            files: {
              [VSCODE_CONFIG]: JSON.stringify({ servers: { clerk: LEGACY_SHAPE, other: {} } }),
            },
          },
        );

        expect(readJson(files, VSCODE_CONFIG)).toEqual({ servers: { other: {} } });
        expect(spawned.map((s) => s.args[0])).toEqual(["--add-mcp"]);
      }),
    );
  });

  describe("fx", () => {
    // fx accepts `mcpServers` as a profile alias for `mcp` and ignores the
    // alias whenever `mcp` exists — so installing a fresh `mcp` next to an
    // alias-form profile would shadow every aliased server. The client
    // migrates alias-only profiles to canonical `mcp` instead.
    it.effect("install migrates an alias-form profile without dropping its servers", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { files } = yield* withClients((clients) => clients.upsert(fxClient, ENTRY), {
          files: {
            [FX_CONFIG]: JSON.stringify({
              mcpServers: { existing: { type: "http", url: "https://example.com/mcp" } },
              theme: "dark",
            }),
          },
        });

        expect(readJson(files, FX_CONFIG)).toEqual({
          theme: "dark",
          mcp: {
            existing: { type: "http", url: "https://example.com/mcp" },
            clerk: { type: "http", url: DEFAULT_MCP_URL },
          },
        });
      }),
    );

    it.effect("list and remove see a clerk entry stored under the alias key", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients(
          (clients) => Effect.all([clients.list(fxClient), clients.remove(fxClient, "clerk")]),
          {
            files: {
              [FX_CONFIG]: JSON.stringify({
                mcpServers: { clerk: { type: "http", url: DEFAULT_MCP_URL } },
              }),
            },
          },
        );

        const [entries, removed] = valueOf(exit);
        expect(entries).toEqual([expect.objectContaining({ client: "fx", name: "clerk" })]);
        expect(removed.removed).toBe(true);
      }),
    );

    it.effect("leaves the ignored alias alone when canonical `mcp` exists", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const shadowed = { shadowed: { type: "http", url: "https://example.com/mcp" } };
        const { files } = yield* withClients((clients) => clients.upsert(fxClient, ENTRY), {
          files: { [FX_CONFIG]: JSON.stringify({ mcp: {}, mcpServers: shadowed }) },
        });

        expect(readJson(files, FX_CONFIG)).toEqual({
          mcp: { clerk: { type: "http", url: DEFAULT_MCP_URL } },
          mcpServers: shadowed,
        });
      }),
    );

    // Normalization migrates by key presence, not value shape, so a malformed
    // profile still fails validation the way fx itself would reject it.
    it.effect.each([
      ["invalid canonical key beside the alias", { mcp: null, mcpServers: { a: {} } }],
      ["invalid alias key alone", { mcpServers: null }],
    ])("rejects a profile with an %s", ([_label, profile]) =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withClients((clients) => clients.list(fxClient), {
          files: { [FX_CONFIG]: JSON.stringify(profile) },
        });

        expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_config_invalid" });
      }),
    );
  });

  layer(BunFileSystem.layer)("on a real filesystem", (it) => {
    /** A temp dir, removed when the test ends, with an executable `codex` in its `bin/`. */
    const withCodexBinary = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "clerk-mcp-clients-" });
      yield* fs.makeDirectory(join(dir, "bin"));
      yield* fs.writeFileString(join(dir, "bin", "codex"), "#!/bin/sh\n", { mode: 0o755 });
      return { dir, fs };
    });

    const install = (dir: string, codexHome: string) =>
      Effect.gen(function* () {
        return yield* withClients((clients) => clients.upsert(codexClient, ENTRY), {
          binaries: [],
          fileSystem: yield* FileSystem.FileSystem,
          // `codex` resolves on PATH through a real executable in the temp dir.
          env: { CODEX_HOME: codexHome, PATH: join(dir, "bin") },
        });
      });

    it.effect("codex writes through a symlinked config.toml, keeping the link", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { dir, fs } = yield* withCodexBinary;
        const codexHome = join(dir, "codex");
        const target = join(dir, "dotfiles", "config.toml");
        yield* fs.makeDirectory(join(dir, "dotfiles"));
        yield* fs.makeDirectory(codexHome);
        yield* fs.writeFileString(target, 'model = "o3"\n');
        yield* fs.symlink(target, join(codexHome, "config.toml"));

        const { exit } = yield* install(dir, codexHome);

        expect(valueOf(exit).status).toBe("installed");
        expect(yield* fs.readLink(join(codexHome, "config.toml"))).toBe(target);
        expect(yield* fs.readFileString(target)).toBe(
          `model = "o3"\n\n[mcp_servers.clerk]\nurl = "${DEFAULT_MCP_URL}"\n`,
        );
      }),
    );

    it.effect("codex refuses to replace a read-only config.toml", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { dir, fs } = yield* withCodexBinary;
        const codexHome = join(dir, "codex");
        yield* fs.makeDirectory(codexHome);
        yield* fs.writeFileString(join(codexHome, "config.toml"), 'model = "o3"\n');
        yield* fs.chmod(join(codexHome, "config.toml"), 0o444);

        const { exit } = yield* install(dir, codexHome);

        expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_config_invalid" });
        expect(yield* fs.readFileString(join(codexHome, "config.toml"))).toBe('model = "o3"\n');
      }),
    );

    it.effect("a fresh config is created owner-only", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { dir, fs } = yield* withCodexBinary;
        const codexHome = join(dir, "codex");

        yield* install(dir, codexHome);

        expect((yield* fs.stat(join(codexHome, "config.toml"))).mode & 0o777).toBe(0o600);
      }),
    );
  });

  // The live spawner and real `/bin/sh` scripts on a temp PATH: what agent
  // mode relies on is that a client CLI never blocks the run.
  describe.skipIf(process.platform === "win32")("on a real child process", () => {
    const liveSpawner = BunChildProcessSpawner.layer.pipe(
      Layer.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer)),
    );

    layer(BunFileSystem.layer)((it) => {
      /** A temp dir, removed when the test ends, whose `bin/` is the only PATH entry. */
      const liveBin = Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "clerk-mcp-exec-" });
        yield* fs.makeDirectory(join(dir, "bin"));

        const script = (binary: string, body: string, mode = 0o755) =>
          fs.writeFileString(join(dir, "bin", binary), `#!/bin/sh\n${body}\n`, { mode });

        const live = <A, E>(use: (clients: Service) => Effect.Effect<A, E>) =>
          runCommand(
            McpClients.use(use).pipe(
              Effect.provide(McpClients.layer.pipe(Layer.provide(liveSpawner))),
            ),
            mcpPlatform({
              fileSystem: fs,
              env: {
                PATH: join(dir, "bin"),
                CLAUDE_CONFIG_DIR: join(dir, "claude"),
                HERMES_HOME: join(dir, "hermes"),
              },
            }).layer,
            "agent",
          );

        return { dir, fs, script, live };
      });

      it.effect("resolves an executable on PATH and misses an absent or non-executable one", () =>
        Effect.gen(function* () {
          yield* captureLog;
          const { script, live } = yield* liveBin;
          yield* script("claude", "exit 0");
          yield* script("gemini", "exit 0", 0o644);

          const exit = yield* live((clients) =>
            Effect.all([
              clients.detect(claudeClient),
              clients.detect(geminiClient),
              clients.detect(hermesClient),
            ]),
          );

          expect(valueOf(exit)).toEqual([true, false, false]);
        }),
      );

      it.effect("runs the add command with its argv, stdin closed so a prompt sees EOF", () =>
        Effect.gen(function* () {
          yield* captureLog;
          const { dir, fs, script, live } = yield* liveBin;
          // `cat` returns at once on a closed stdin; on an open one it would block.
          yield* script("claude", `printf '%s\\n' "$@" > '${dir}/argv'\ncat > '${dir}/stdin'`);

          const exit = yield* live((clients) => clients.upsert(claudeClient, ENTRY));

          expect(valueOf(exit).status).toBe("installed");
          expect((yield* fs.readFileString(join(dir, "argv"))).trim().split("\n")).toEqual(
            cliAddCases[0]!.addArgv,
          );
          expect(yield* fs.readFileString(join(dir, "stdin"))).toBe("");
        }),
      );

      it.effect("feeds the add command's stdin to the child, then EOF", () =>
        Effect.gen(function* () {
          yield* captureLog;
          const { dir, fs, script, live } = yield* liveBin;
          // Hermes saves only when its confirm prompt reads "y"; verifyAdd checks the file.
          yield* script(
            "hermes",
            [
              `cat > '${dir}/stdin'`,
              `if [ "$(cat '${dir}/stdin')" = y ]; then`,
              `  mkdir -p '${dir}/hermes'`,
              `  printf 'mcp_servers:\\n  clerk:\\n    url: ${DEFAULT_MCP_URL}\\n' > '${dir}/hermes/config.yaml'`,
              "fi",
            ].join("\n"),
          );

          const exit = yield* live((clients) => clients.upsert(hermesClient, ENTRY));

          expect(valueOf(exit).status).toBe("installed");
          expect(yield* fs.readFileString(join(dir, "stdin"))).toBe("y\n");
        }),
      );

      it.effect("captures a failing CLI's exit code and stderr", () =>
        Effect.gen(function* () {
          yield* captureLog;
          const { script, live } = yield* liveBin;
          yield* script("claude", "echo 'partial output'\necho 'boom: not logged in' >&2\nexit 3");

          const exit = yield* live((clients) => clients.upsert(claudeClient, ENTRY));

          expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_cli_failed" });
          expect(reportedFailure(exit).message).toContain("boom: not logged in");
        }),
      );

      it.effect("kills a CLI that hangs past the timeout and names the command", () =>
        Effect.gen(function* () {
          yield* captureLog;
          const { dir, fs, script, live } = yield* liveBin;
          yield* script("claude", `echo $$ > '${dir}/pid'\nexec sleep 30`);
          const pidFile = join(dir, "pid");

          const exit = yield* live((clients) =>
            Effect.gen(function* () {
              const fiber = yield* Effect.forkChild(clients.upsert(claudeClient, ENTRY));
              // Wait (in real time) for the child to start before moving the clock.
              yield* Effect.promise(async () => {
                const deadline = Date.now() + 5_000;
                while (!(await Bun.file(pidFile).exists()) && Date.now() < deadline) {
                  await Bun.sleep(10);
                }
              });
              yield* TestClock.adjust("15 seconds");
              return yield* Fiber.join(fiber);
            }),
          );

          expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_cli_failed" });
          expect(reportedFailure(exit).message).toContain(
            `\`${join(dir, "bin", "claude")} mcp add --scope user --transport http clerk ${DEFAULT_MCP_URL}\` timed out after 15s`,
          );
          const pid = Number((yield* fs.readFileString(pidFile)).trim());
          const alive = () => {
            try {
              process.kill(pid, 0);
              return true;
            } catch {
              return false;
            }
          };
          // The kill lands in real time, outside the test clock.
          yield* Effect.promise(async () => {
            const deadline = Date.now() + 2_000;
            while (alive() && Date.now() < deadline) await Bun.sleep(10);
          });
          expect(alive()).toBe(false);
        }),
      );
    });
  });
});

describe("toSpawnArgv", () => {
  // Windows npm shims are cmd.exe scripts that can't be spawned directly.
  it.each([["claude.cmd"], ["C:\\npm\\gemini.CMD"], ["hermes.bat"]])(
    "wraps the win32 shim %s in cmd.exe /c",
    (bin) => {
      expect(toSpawnArgv([bin, "mcp", "add"], "win32")).toEqual([
        "cmd.exe",
        "/c",
        bin,
        "mcp",
        "add",
      ]);
    },
  );

  it("leaves a win32 .exe untouched", () => {
    expect(toSpawnArgv(["code.exe", "--add-mcp"], "win32")).toEqual(["code.exe", "--add-mcp"]);
  });

  it("leaves POSIX binaries untouched even with a .cmd-looking name", () => {
    expect(toSpawnArgv(["/bin/tool.cmd", "x"], "linux")).toEqual(["/bin/tool.cmd", "x"]);
  });
});

describe("resolveClients", () => {
  it.effect("`copilot` resolves to the same client as `vscode`", () =>
    Effect.gen(function* () {
      expect(yield* resolveClients(["copilot"])).toEqual([vscodeClient]);
    }),
  );

  it.effect("dedupes an alias and its canonical id to one client", () =>
    Effect.gen(function* () {
      expect(yield* resolveClients(["copilot", "vscode"])).toEqual([vscodeClient]);
      expect(yield* resolveClients(["cursor", "cursor"])).toEqual([cursorClient]);
    }),
  );
});
