/**
 * Reading and writing MCP client configs, and running client CLIs, over the
 * platform FileSystem and process spawner.
 *
 * The clients themselves are data (`clients/*.ts`); this service performs
 * their I/O:
 *
 * - File-backed clients (Cursor, Windsurf, Warp, opencode, fx, and VS Code's
 *   removal) get their JSON config rewritten directly, through an atomic
 *   temp-file rename.
 * - CLI-backed clients (Claude Code, Gemini, Codex, VS Code, OpenClaw,
 *   Hermes) have registration delegated to their own CLI, while their config
 *   stays ours to read for `list`, `doctor`, and presence checks.
 *
 * CLI-backed semantics:
 * - detection = "is the client's binary on PATH", not "does the config dir
 *   exist" — the picker only offers clients we can actually drive.
 * - No fallback: a missing binary or failing CLI is that client's failure,
 *   surfaced with the CLI's own stderr. We never write these configs
 *   ourselves, except Codex's add, whose CLI add can't run headless.
 * - Install always converges: any existing entry under the name — Clerk's or
 *   not — is removed (via the client's own remove command, best-effort)
 *   before adding, so re-install works no matter how the CLI treats
 *   duplicate names.
 *
 * Two guardrails keep CLI delegation from breaking the agent-mode "never
 * blocks" guarantee: by default stdin is closed so a CLI that tries to prompt
 * sees EOF and errors instead of waiting (a client can opt into piped stdin
 * instead, as Hermes does via `addStdin`), and a hard timeout kills a CLI
 * that hangs anyway (e.g. polling for a TTY).
 */

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { Context, Duration, Effect, FileSystem, Layer, Option, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Environment, optionalEnv } from "../../lib/environment.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { McpConfigFileError, McpError, failureMessage } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import {
  appendTomlTable,
  configInvalid,
  hasServer,
  parseConfig,
  serializeJsonConfig,
  serverMap,
  withServerMap,
} from "./clients/config-file.ts";
import { isLegacyBridgeEntry } from "./clients/legacy-bridge.ts";
import {
  expandHermesHome,
  hermesHomeVariables,
  type McpPaths,
  vscodeUserDirCandidates,
} from "./clients/paths.ts";
import { CLIENTS } from "./clients/registry.ts";
import {
  type ClientCliSpec,
  type ConfigRecord,
  type ListEntry,
  MCP_DOCS_URL,
  type McpClient,
  type McpServerEntry,
  type RemoveResult,
  type UpsertResult,
} from "./clients/types.ts";

/**
 * A failure confined to one client, which the commands report per client.
 */
export type ClientError = McpError | McpConfigFileError;

/**
 * The text a client failure is reported with: the system error itself for a
 * failed write, as the global handler would print it.
 */
export const clientErrorMessage = (error: unknown): string => failureMessage(error);

/**
 * A client CLI run to completion. Non-zero exits are returned, not failed —
 * interpreting failure (and naming the client in the message) is the
 * caller's job.
 */
export interface ClientCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const CLIENT_CLI_TIMEOUT = Duration.seconds(15);

/**
 * Adapt an argv for the host platform. On Windows, npm-installed client CLIs
 * (`claude`, `gemini`, …) resolve to `.cmd`/`.bat` shims — cmd.exe scripts that
 * can't be spawned directly and must run through `cmd.exe /c`.
 */
export function toSpawnArgv(
  argv: [string, ...string[]],
  platform: NodeJS.Platform = process.platform,
): [string, ...string[]] {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(argv[0])) {
    return ["cmd.exe", "/c", ...argv];
  }
  return argv;
}

/** Single source of truth for "is this host under clerk.com". */
function isClerkHost(hostname: string): boolean {
  return hostname === "mcp.clerk.com" || hostname.endsWith(".clerk.com");
}

function canonicalUrl(url: string): string | undefined {
  try {
    return new URL(url).href;
  } catch {
    return undefined;
  }
}

/** The most useful line of a failed CLI run: its stderr, else stdout, else the exit code. */
function failureDetail(result: ClientCliResult): string {
  return result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
}

const cliFailed = (message: string) =>
  new McpError({ message, code: ERROR_CODE.MCP_CLIENT_CLI_FAILED, docsUrl: MCP_DOCS_URL });

const decodeText = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Stream.mkString(Stream.decodeText(stream));

const textEncoder = new TextEncoder();

/**
 * Config reads and writes, detection, and CLI delegation for every client in
 * the registry.
 */
export class McpClients extends Context.Service<McpClients>()("clerk-cli/commands/mcp/McpClients", {
  make: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const log = yield* Log;
    const { mcpUrl } = yield* Environment;
    const platform = process.platform;

    const env = (name: string) => Effect.map(optionalEnv(name), Option.getOrUndefined);
    const trimmedEnv = (name: string) =>
      Effect.map(env(name), (value) => value?.trim() || undefined);

    // Resolved on first use, not when the layer is built, so commands that
    // never touch a client pay for no env reads or directory probes.
    const paths = yield* Effect.cached(
      Effect.gen(function* () {
        const home = homedir();
        const rawHermesHome = yield* trimmedEnv("HERMES_HOME");
        const hermesEnv = Object.fromEntries(
          yield* Effect.forEach(
            rawHermesHome ? hermesHomeVariables(rawHermesHome, platform) : [],
            (name) => Effect.map(env(name), (value) => [name, value] as const),
          ),
        );
        const base = {
          home,
          platform,
          claudeConfigDir: yield* trimmedEnv("CLAUDE_CONFIG_DIR"),
          codexHome: yield* trimmedEnv("CODEX_HOME"),
          geminiCliHome: yield* trimmedEnv("GEMINI_CLI_HOME"),
          hermesHome: rawHermesHome && expandHermesHome(rawHermesHome, hermesEnv, home, platform),
          hermesDataDirSuffix: yield* env("HERMES_DATA_DIR_SUFFIX"),
          appData: yield* trimmedEnv("APPDATA"),
          localAppData: yield* trimmedEnv("LOCALAPPDATA"),
          xdgConfigHome: yield* trimmedEnv("XDG_CONFIG_HOME"),
        };
        // Probed once, so detection and the write path resolve to the same
        // directory.
        const candidates = vscodeUserDirCandidates(base);
        const existing = yield* Effect.findFirst(candidates, (dir) =>
          fs.exists(dir).pipe(Effect.orElseSucceed(() => false)),
        );
        return {
          ...base,
          vscodeUserDir: Option.getOrElse(existing, () => candidates[0]),
        } satisfies McpPaths;
      }),
    );

    const configPath = (client: McpClient) => Effect.map(paths, client.config.path);

    /**
     * Is this URL ours: a clerk.com host, or the currently resolved MCP URL —
     * the latter keeps a `--name` install against a `CLERK_MCP_URL` override
     * (local worker dev) visible to `list`/`doctor`/uninstall while the override
     * is active. Install stores `resolveUrl()`'s normalized `URL.href` but the
     * environment holds the raw env/profile value, so both sides are
     * canonicalized before comparing.
     */
    const isClerkUrl = (url: string) => {
      const canonical = canonicalUrl(url);
      if (canonical === undefined) return false;
      return isClerkHost(new URL(canonical).hostname) || canonical === canonicalUrl(mcpUrl);
    };

    /** A config file's text, `None` if absent. An unreadable file (e.g. EACCES) is MCP_CLIENT_CONFIG_INVALID. */
    const readText = (path: string) =>
      Effect.gen(function* () {
        if (!(yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false)))) {
          return Option.none<string>();
        }
        return Option.some(yield* fs.readFileString(path));
      }).pipe(
        Effect.mapError((error) =>
          configInvalid(`Could not read ${path}: ${clientErrorMessage(error)}`),
        ),
      );

    /**
     * A client's config and the server map inside it. An absent file reads
     * as `{}`; a half-written or structurally-invalid one is
     * MCP_CLIENT_CONFIG_INVALID.
     */
    const readConfig = Effect.fnUntraced(function* (client: McpClient) {
      const path = yield* configPath(client);
      const text = yield* readText(path);
      const parsed = Option.isSome(text)
        ? yield* parseConfig(client.config.format, path, text.value)
        : {};
      const config = client.config.normalize?.(parsed) ?? parsed;
      const servers = yield* serverMap(config, client.config.topKey, path);
      return { path, config, servers };
    });

    /**
     * Atomically replace a config file's contents: write a sibling temp file,
     * then rename it over the target, so a concurrent reader (e.g. the client
     * itself) never sees a partial file. This prevents a torn read but not a
     * lost update — if the client rewrites the file between our read and the
     * rename, our rename clobbers that write; install/uninstall is safest with
     * the client closed.
     *
     * A symlinked config (stow, chezmoi, home-manager) is written through to
     * its target, so the link survives; renaming over the link itself would
     * silently detach the user's dotfile. A file without write permission is
     * refused rather than replaced, since a rename only needs write access to
     * the directory.
     */
    const writeText = Effect.fnUntraced(function* (path: string, text: string) {
      // Absent (or a dangling link): nothing to preserve, create it at `path`.
      const resolved = yield* Effect.option(fs.realPath(path));
      if (Option.isSome(resolved)) {
        yield* fs
          .access(resolved.value, { writable: true })
          .pipe(
            Effect.mapError(() =>
              configInvalid(`Refusing to modify ${resolved.value}: the file is not writable.`),
            ),
          );
      }
      const target = Option.getOrElse(resolved, () => path);
      yield* log.debug(`mcp: write ${target}${target === path ? "" : ` (via symlink ${path})`}`);
      // Unique per call: two configs symlinked to one file resolve to the same
      // target, and a shared temp name would let one write rename the other's.
      const tmp = `${target}.clerk-tmp-${process.pid}-${randomUUID()}`;
      yield* fs.makeDirectory(dirname(target), { recursive: true, mode: 0o700 }).pipe(
        Effect.andThen(
          fs.writeFileString(tmp, text, { mode: 0o600 }).pipe(
            Effect.andThen(fs.rename(tmp, target)),
            Effect.tapError(() => Effect.ignore(fs.remove(tmp))),
          ),
        ),
        Effect.mapError((cause) => new McpConfigFileError({ path: target, cause })),
      );
      // Owner-only (0600) perms so editor-written OAuth tokens can't land in a
      // world-readable file on shared hosts. Best-effort: ignored without POSIX modes.
      yield* fs
        .chmod(target, 0o600)
        .pipe(
          Effect.catch((error) =>
            log.debug(`mcp: chmod ${target} failed — ${clientErrorMessage(error)}`),
          ),
        );
    });

    /**
     * Rewrite a JSON config we own. A config whose client CLI performs every
     * mutation is refused loudly — a write reaching it is a wiring bug, not a
     * user error — rather than silently rewriting a file the client owns.
     */
    const writeConfig = (client: McpClient, path: string, config: ConfigRecord) => {
      if (!client.config.writable || client.config.format !== "json") {
        return Effect.fail(
          configInvalid(
            `Refusing to rewrite ${path} — config edits are delegated to the client's own CLI.`,
          ),
        );
      }
      return writeText(path, serializeJsonConfig(config));
    };

    const fileUpsert = Effect.fnUntraced(function* (client: McpClient, entry: McpServerEntry) {
      const { path, config, servers } = yield* readConfig(client);
      // Install always converges: whatever descriptor sits under this name
      // (a legacy `clerk mcp run` bridge, a stale URL, a user's own entry) is
      // overwritten with the URL entry — the same semantics the CLI-backed
      // clients get from their remove-then-add.
      const next = withServerMap(config, client.config.topKey, {
        ...servers,
        [entry.name]: client.config.encode(entry.url),
      });
      yield* writeConfig(client, path, next);
      yield* log.debug(`mcp: ${client.id} installed "${entry.name}"`);
      return { client: client.id, configPath: path, status: "installed" } satisfies UpsertResult;
    });

    const fileRemove = Effect.fnUntraced(function* (client: McpClient, name: string) {
      const { path, config, servers } = yield* readConfig(client);
      if (!hasServer(servers, name)) {
        return { client: client.id, configPath: path, removed: false } satisfies RemoveResult;
      }
      const { [name]: _removed, ...rest } = servers;
      // An emptied map is pruned (no `{ "mcpServers": {} }` husk) — nested
      // ancestors emptied by the pruning go with it.
      yield* writeConfig(client, path, withServerMap(config, client.config.topKey, rest));
      yield* log.debug(`mcp: ${client.id} removed "${name}"`);
      return { client: client.id, configPath: path, removed: true } satisfies RemoveResult;
    });

    /**
     * Does the config hold *any* entry under `name`, Clerk's or not? Unlike
     * `list`, this doesn't filter to Clerk entries — install must clear
     * whatever occupies the name before adding, or the add collides with it.
     */
    const hasEntry = (client: McpClient, name: string) =>
      Effect.map(readConfig(client), ({ servers }) => hasServer(servers, name));

    /**
     * Append the entry's table to a TOML config (Codex), creating the file if
     * needed and leaving the user's comments and formatting in place.
     */
    const appendEntry = Effect.fnUntraced(function* (client: McpClient, entry: McpServerEntry) {
      const path = yield* configPath(client);
      const existing = Option.getOrElse(yield* readText(path), () => "");
      const table = [...client.config.topKey, entry.name];
      // Codex's descriptor is `{ url }`: every value is a string.
      const values = client.config.encode(entry.url) as Record<string, string>;
      const next = yield* appendTomlTable(existing, path, table, values);
      yield* log.debug(`mcp: append [${table.join(".")}] to ${path}`);
      yield* writeText(path, next);
    });

    /**
     * A binary on PATH, as `Bun.which` resolves it: the first directory
     * holding an executable file of that name (on Windows, with a `PATHEXT`
     * extension). `None` when the CLI isn't installed.
     */
    const which = Effect.fnUntraced(function* (binary: string) {
      const searchPath = Option.getOrElse(yield* optionalEnv("PATH"), () => "");
      const extensions =
        platform === "win32"
          ? Option.getOrElse(yield* optionalEnv("PATHEXT"), () => ".COM;.EXE;.BAT;.CMD").split(";")
          : [""];
      const candidates = searchPath
        .split(delimiter)
        .filter((dir) => dir !== "")
        .flatMap((dir) => extensions.map((extension) => join(dir, binary + extension)));
      return yield* Effect.findFirst(candidates, (candidate) =>
        fs.stat(candidate).pipe(
          Effect.map(
            (info) => info.type === "File" && (platform === "win32" || (info.mode & 0o111) !== 0),
          ),
          Effect.orElseSucceed(() => false),
        ),
      );
    });

    // No display-name prefix in failure messages: the commands prefix the
    // client name when warning, so embedding it here would print it twice.
    const requireBinary = (cli: ClientCliSpec) =>
      Effect.flatMap(which(cli.binary), (bin) =>
        Option.isSome(bin)
          ? Effect.succeed(bin.value)
          : Effect.fail(
              new McpError({
                message: `\`${cli.binary}\` CLI not found on PATH — registration is delegated to it. ${cli.installHint}`,
                code: ERROR_CODE.MCP_CLIENT_CLI_NOT_FOUND,
                docsUrl: MCP_DOCS_URL,
              }),
            ),
      );

    /**
     * Run a client CLI to completion and capture its output. Only a timeout
     * (or a failed spawn) fails, because there is no exit result to return
     * once the process is killed.
     *
     * `stdin` pipes the given text to the child then closes (for CLIs whose
     * command ends in a y/N prompt, e.g. Hermes' `mcp add`); by default stdin is
     * closed immediately so a prompting CLI sees EOF instead of blocking.
     */
    const runCli = Effect.fnUntraced(function* (argv: [string, ...string[]], stdin?: string) {
      const [command, ...args] = toSpawnArgv(argv, platform);
      const run = Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(command, args, {
              stdin: stdin === undefined ? "ignore" : Stream.make(textEncoder.encode(stdin)),
              stdout: "pipe",
              stderr: "pipe",
            }),
          );
          const [exitCode, stdout, stderr] = yield* Effect.all(
            [handle.exitCode, decodeText(handle.stdout), decodeText(handle.stderr)],
            { concurrency: "unbounded" },
          );
          return { exitCode: Number(exitCode), stdout, stderr } satisfies ClientCliResult;
        }),
      );
      // Closing the scope on timeout kills the process.
      const result = yield* run.pipe(
        Effect.mapError((error) =>
          cliFailed(`could not run \`${argv.join(" ")}\` — ${clientErrorMessage(error)}`),
        ),
        Effect.timeoutOption(CLIENT_CLI_TIMEOUT),
      );
      if (Option.isNone(result)) {
        return yield* cliFailed(
          `\`${argv.join(" ")}\` timed out after ${Duration.toSeconds(CLIENT_CLI_TIMEOUT)}s — the client CLI may be waiting for input.`,
        );
      }
      const { exitCode, stdout, stderr } = result.value;
      // On failure, include the CLI's output so `--verbose` leaves a full trail
      // even when the caller swallows the result (e.g. the best-effort pre-clean).
      const detail = exitCode === 0 ? "" : ` — ${(stderr.trim() || stdout.trim()).slice(0, 500)}`;
      yield* log.debug(`mcp: exec \`${argv.join(" ")}\` → exit ${exitCode}${detail}`);
      return result.value;
    });

    const runOrFail = Effect.fnUntraced(function* (
      argv: [string, ...string[]],
      action: string,
      stdin?: string,
    ) {
      const result = yield* runCli(argv, stdin);
      if (result.exitCode === 0) return;
      return yield* cliFailed(`failed to ${action} — ${failureDetail(result)}`);
    });

    /**
     * Presence via our own read-only parse of the client's config — reads stay
     * ours; only writes are delegated. Any entry under the name counts, not just
     * a Clerk-flavored one: a user's own `clerk` server (say, an `mcp-remote`
     * command) still blocks the add. "unknown" = config unreadable, in which case
     * the CLI (which owns the format) gets the final say.
     */
    const presenceOf = (client: McpClient, name: string) =>
      hasEntry(client, name).pipe(
        Effect.map((present) => (present ? ("present" as const) : ("absent" as const))),
        Effect.catch((error) =>
          log
            .debug(`mcp: ${client.id} presence check failed — ${clientErrorMessage(error)}`)
            .pipe(Effect.as("unknown" as const)),
        ),
      );

    const cliUpsert = Effect.fnUntraced(function* (
      client: McpClient,
      cli: ClientCliSpec,
      entry: McpServerEntry,
    ) {
      const bin = yield* requireBinary(cli);
      const presence = yield* presenceOf(client, entry.name);
      // Why the pre-clean failed, kept for the error if the old entry survives.
      let preCleanFailure: string | undefined;
      if (presence !== "absent" && cli.removeArgs) {
        // Best-effort pre-clean: duplicate-name behavior varies per CLI, so a
        // failed remove (e.g. "no such server") just means add decides. A
        // non-zero exit is already debug-logged by runCli; only a timeout
        // fails, which we log here before discarding.
        preCleanFailure = yield* runCli([bin, ...cli.removeArgs(entry.name)]).pipe(
          Effect.map((result) => (result.exitCode === 0 ? undefined : failureDetail(result))),
          Effect.catch((error) =>
            log
              .debug(`mcp: ${client.id} pre-clean remove failed — ${error.message}`)
              .pipe(Effect.as(error.message)),
          ),
        );
      } else if (presence === "present") {
        yield* fileRemove(client, entry.name);
      }
      if (!cli.addArgs) {
        // A direct write can't overwrite: if the pre-clean didn't take, say
        // so instead of surfacing the format's duplicate-key error.
        if (presence === "present" && (yield* presenceOf(client, entry.name)) === "present") {
          const reason = preCleanFailure
            ? ` — \`${cli.binary}\` could not remove it: ${preCleanFailure}`
            : "";
          return yield* cliFailed(
            `could not replace the existing \`${entry.name}\` entry${reason}. Remove it from ${yield* configPath(client)}, then re-run \`clerk mcp install\`.`,
          );
        }
        yield* appendEntry(client, entry);
      } else {
        const addArgs = cli.addArgs(entry);
        yield* runOrFail([bin, ...addArgs], "register the MCP server", cli.addStdin).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              // Only when the pre-clean actually took the old entry did the
              // failed add leave the client with none; say so rather than
              // implying nothing changed. A pre-clean that also failed left it
              // in place.
              if (presence !== "present" || (yield* presenceOf(client, entry.name)) !== "absent") {
                return yield* error;
              }
              return yield* cliFailed(
                `${error.message}. The previous \`${entry.name}\` entry was already removed; re-run \`clerk mcp install\` once the problem is fixed.`,
              );
            }),
          ),
        );
      }
      if (cli.verifyAdd && (yield* presenceOf(client, entry.name)) === "absent") {
        return yield* cliFailed(
          `the \`${cli.binary}\` CLI reported success but did not save the entry — it may have prompted for input it didn't get. Register manually instead.`,
        );
      }
      return {
        client: client.id,
        configPath: yield* configPath(client),
        status: "installed",
      } satisfies UpsertResult;
    });

    const cliRemove = Effect.fnUntraced(function* (
      client: McpClient,
      cli: ClientCliSpec,
      name: string,
    ) {
      const removeArgs = cli.removeArgs;
      if (!removeArgs) return yield* fileRemove(client, name);
      const path = yield* configPath(client);
      if ((yield* presenceOf(client, name)) === "absent") {
        return { client: client.id, configPath: path, removed: false } satisfies RemoveResult;
      }
      const bin = yield* requireBinary(cli);
      yield* runOrFail([bin, ...removeArgs(name)], "remove the MCP entry");
      // Mirror `verifyAdd`: an exit code 0 alone doesn't prove the entry is
      // gone (a CLI can no-op successfully). Re-read the config and refuse to
      // report a removal that didn't happen; "unknown" (unreadable config)
      // keeps the CLI's final say, same as the add side.
      if ((yield* presenceOf(client, name)) === "present") {
        return yield* cliFailed(
          `the \`${cli.binary}\` CLI reported success but the entry is still present. Remove it manually instead.`,
        );
      }
      return { client: client.id, configPath: path, removed: true } satisfies RemoveResult;
    });

    /**
     * Is this client usable on this machine? File-backed clients check for their
     * well-known config dir; CLI-backed clients check for their binary on PATH.
     * A client with neither is never offered by the picker.
     */
    const detect = (client: McpClient): Effect.Effect<boolean> => {
      if (client.cli) return Effect.map(which(client.cli.binary), Option.isSome);
      const detectDir = client.detectDir;
      if (!detectDir) return Effect.succeed(false);
      return Effect.flatMap(paths, (resolved) =>
        fs.exists(detectDir(resolved)).pipe(Effect.orElseSucceed(() => false)),
      );
    };

    return {
      configPath,
      detect,
      /**
       * Every client {@link detect} finds, in registry order.
       */
      detectInstalled: Effect.map(
        Effect.forEach(CLIENTS, detect, { concurrency: "unbounded" }),
        (flags) => CLIENTS.filter((_, i) => flags[i]),
      ),
      hasEntry,
      /**
       * The `clerk`-flavored entries a client has registered: those named
       * `clerk` or pointing at a Clerk URL, plus clerk 3.x bridge entries.
       */
      list: Effect.fnUntraced(function* (client: McpClient) {
        const { path, servers } = yield* readConfig(client);
        const entries: ListEntry[] = [];
        for (const [name, descriptor] of Object.entries(servers)) {
          // A legacy `clerk mcp run` bridge is ours no matter what it's named,
          // so it stays listable and removable. It stores no URL; report the
          // one it would have resolved to.
          if (isLegacyBridgeEntry(descriptor)) {
            entries.push({ client: client.id, configPath: path, name, url: mcpUrl, legacy: true });
            continue;
          }
          const url = client.config.extractUrl(descriptor);
          if (!url) continue;
          if (name === "clerk" || isClerkUrl(url)) {
            entries.push({ client: client.id, configPath: path, name, url, legacy: false });
          }
        }
        return entries;
      }),
      /**
       * Register `entry`, replacing whatever the client holds under its name.
       */
      upsert: (client: McpClient, entry: McpServerEntry) =>
        client.cli ? cliUpsert(client, client.cli, entry) : fileUpsert(client, entry),
      /**
       * Remove the entry `name`; `removed: false` when there was none.
       */
      remove: (client: McpClient, name: string) =>
        client.cli ? cliRemove(client, client.cli, name) : fileRemove(client, name),
    } as const;
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
