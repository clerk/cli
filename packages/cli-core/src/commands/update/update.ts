import { Effect, Option, Result } from "effect";
import { Mode } from "../../lib/mode.ts";
import { cyan, dim, green, yellow } from "../../startup/color.ts";
import { UPDATE_PACKAGE_NAME } from "../../startup/constants.ts";
import { optionalEnv } from "../../lib/environment.ts";
import { failureMessage } from "../../lib/errors.ts";
import { Installer, type InstallOwner, type InstallTarget } from "../../lib/installer.ts";
import { Log } from "../../lib/log.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { compareSemver, formatChannelLabel } from "../../startup/update-check.ts";

export type UpdateOptions = {
  channel?: string;
  yes?: boolean;
  all?: boolean;
};

// ── Skip predicates ──────────────────────────────────────────────────────────

/** Reason a target cannot be auto-updated (returns null if it can). */
function whyCantUpdate(target: InstallTarget, channel: string): string | null {
  if (target.owner === null) {
    return "unknown installer (not a package-manager-owned binary)";
  }
  if (target.owner === "homebrew" && channel !== "latest") {
    return `Homebrew has no ${channel} tap; update only works on the stable channel`;
  }
  return null;
}

// ── User-facing reporting ────────────────────────────────────────────────────

function formatTarget(target: InstallTarget): string {
  return `${target.displayPath} ${dim(`(${target.owner ?? "unknown"})`)}`;
}

const reportOtherInstalls = Effect.fn("update.reportOtherInstalls")(function* (
  others: ReadonlyArray<InstallTarget>,
  channel: string,
) {
  if (others.length === 0) return;
  const log = yield* Log;
  yield* log.blank;
  yield* log.info(
    `Also found ${others.length} other clerk install${others.length === 1 ? "" : "s"}:`,
  );
  for (const t of others) {
    const skip = whyCantUpdate(t, channel);
    const suffix = skip ? ` ${yellow(`- ${skip}`)}` : "";
    yield* log.info(`  ${formatTarget(t)}${suffix}`);
  }
  yield* log.info(`Run ${cyan("clerk update --all")} to update them too.`);
});

/** Hint for invalidating the current shell's command-hash cache after update. */
const hashHint = Effect.gen(function* () {
  // Windows native shells (cmd.exe, PowerShell) don't cache command paths.
  // On Windows, $SHELL is typically unset, so nothing below would match anyway —
  // but return early to be explicit.
  if (process.platform === "win32") return null;
  const shell = Option.getOrElse(yield* optionalEnv("SHELL"), () => "").toLowerCase();
  if (shell.endsWith("/fish") || Option.isSome(yield* optionalEnv("FISH_VERSION"))) return null; // auto-rehashes
  // pwsh can run on Linux/macOS via $SHELL=/usr/bin/pwsh; no command-hash cache.
  if (shell.endsWith("/pwsh")) return null;
  if (shell.endsWith("/tcsh") || shell.endsWith("/csh")) {
    return "If `clerk` still points to the old binary, run `rehash` or open a new shell.";
  }
  // bash, zsh, sh, dash, ksh all support `hash -r`.
  return "If `clerk` still points to the old binary, run `hash -r` or open a new shell.";
});

/**
 * Detect invocation via a package runner (npx/bunx). The binary lives in a
 * runner cache (e.g. `~/.npm/_npx/<hash>/...`) not on PATH, so `ownerOfBinary`
 * can't identify it.
 *
 * Detection is execpath-only: `npm_config_user_agent` alone is unreliable
 * because it's set for *every* npm/bun invocation (e.g. `npm run build` that
 * internally calls `clerk update` would look like npx). The execpath — the
 * actual binary that launched the process — is the only signal that
 * distinguishes a runner from a regular script invocation.
 */
const detectPackageRunner = Effect.gen(function* () {
  const npmExecPath = yield* optionalEnv("npm_execpath");
  const execPath = Option.getOrElse(npmExecPath, () => process.argv0 ?? "").toLowerCase();
  // Match the runner basename, not any substring (so `/home/npxyz/node` doesn't
  // misfire; `_npx/<hash>/…/npx-cli.js` and `…/npx` both end with `npx` after
  // stripping the optional `.js`).
  const stripped = execPath.replace(/\.(js|cjs|mjs|exe|cmd)$/, "");
  if (/(^|[\\/])npx$/.test(stripped) || execPath.includes("/_npx/")) return "npx" as const;
  if (/(^|[\\/])bunx$/.test(stripped)) return "bunx" as const;
  return null;
});

/**
 * Guidance when no install can be updated in place, keyed off the primary.
 */
const reportManualAction = Effect.fn("update.reportManualAction")(function* (
  primary: InstallTarget,
  primarySkip: string | null,
  latest: string,
) {
  const log = yield* Log;
  const runner = yield* detectPackageRunner;
  if (primary.owner === null && runner) {
    // npx/bunx runs land in a runner cache that isn't on PATH. There's
    // nothing to "update" in place — the user needs a global install.
    yield* log.warn(`Running via ${runner}; no installed clerk to update. Install globally first:`);
    yield* log.info(`    ${cyan(`bun add -g ${UPDATE_PACKAGE_NAME}@${latest}`)}`);
    yield* log.info(`    ${cyan(`npm install -g ${UPDATE_PACKAGE_NAME}@${latest}`)}`);
    return;
  }
  yield* log.warn(`Cannot auto-update: ${primarySkip}`);
  if (primary.owner === "homebrew") {
    yield* log.info(`  Run: ${cyan("brew upgrade clerk")}`);
  } else if (primary.owner === null) {
    yield* log.info(`  This binary appears to be installed outside any known package manager.`);
    yield* log.info(`  Reinstall via your preferred method, e.g.:`);
    yield* log.info(`    ${cyan(`bun add -g ${UPDATE_PACKAGE_NAME}@${latest}`)}`);
    yield* log.info(`    ${cyan(`npm install -g ${UPDATE_PACKAGE_NAME}@${latest}`)}`);
    yield* log.info(
      `    ${cyan(`curl -fsSL https://raw.githubusercontent.com/clerk/cli/main/install.sh | bash`)}`,
    );
  }
});

type InstallResult = { target: InstallTarget; ok: boolean; error?: string };

/**
 * The `--all` summary: each attempted install, then every skipped one.
 */
const reportSummary = Effect.fn("update.reportSummary")(function* (
  results: ReadonlyArray<InstallResult>,
  primary: InstallTarget,
  primarySkip: string | null,
  others: ReadonlyArray<InstallTarget>,
  channel: string,
) {
  const log = yield* Log;
  yield* log.blank;
  yield* log.info("Summary:");
  for (const r of results) {
    const icon = r.ok ? green("✓") : yellow("✗");
    const primaryTag = r.target === primary ? dim(" [primary]") : "";
    const suffix = r.ok ? "" : ` ${yellow(`- ${r.error}`)}`;
    yield* log.info(`  ${icon} ${formatTarget(r.target)}${primaryTag}${suffix}`);
  }
  // Skipped installs. Include the primary when it was blocked (so users
  // aren't left wondering why `clerk -v` didn't change after --all).
  if (primarySkip) {
    yield* log.info(
      `  ${yellow("⚠")} ${formatTarget(primary)}${dim(" [primary]")} ${yellow(`- skipped: ${primarySkip}`)}`,
    );
  }
  for (const t of others) {
    const skip = whyCantUpdate(t, channel);
    if (!skip) continue;
    yield* log.info(`  ${yellow("⚠")} ${formatTarget(t)} ${yellow(`- skipped: ${skip}`)}`);
  }
});

// ── Main ─────────────────────────────────────────────────────────────────────

/**
 * Check for a newer release and install it, returning the frame's closing
 * message.
 */
const checkAndUpdate = Effect.fn("update.checkAndUpdate")(function* (options: UpdateOptions) {
  const installer = yield* Installer;
  const output = yield* Output;
  const log = yield* Log;
  const mode = yield* Mode;
  const current = installer.running.version;
  const channel = options.channel ?? installer.channel;

  const [latest, installDirs] = yield* Effect.all(
    [
      output.withSpinner("Checking for updates...", installer.latestVersion(channel)),
      installer.packageDirs,
    ],
    { concurrency: "unbounded" },
  );

  const { primary, others } = yield* installer.discoverInstalls(installDirs);

  if (compareSemver(latest, current) <= 0) {
    yield* log.info(`${green("✓")} Already on latest (${current})`);
    yield* reportOtherInstalls(others, channel);
    return "Up to date";
  }

  yield* log.info(`  Current: ${current}`);
  yield* log.info(`  Latest:  ${cyan(latest)}${formatChannelLabel(channel)}`);
  yield* log.info(`  Target:  ${formatTarget(primary)}`);
  yield* log.blank;

  // Build the ordered updatable list. Without --all, only the primary counts;
  // with --all, include every on-PATH install whose owner we can update.
  const primarySkip = whyCantUpdate(primary, channel);
  const toUpdate: InstallTarget[] = [];
  if (!primarySkip) toUpdate.push(primary);
  if (options.all) {
    for (const t of others) {
      if (whyCantUpdate(t, channel) === null) toUpdate.push(t);
    }
  }

  // Nothing we can update: emit the refuse-path guidance keyed off the primary
  // (still the most useful target to talk about), then exit. The --all branch
  // shares this exit only when *every* install is blocked, which is the
  // intended refuse behavior.
  if (toUpdate.length === 0) {
    yield* reportManualAction(primary, primarySkip, latest);
    yield* reportOtherInstalls(others, channel);
    return "Update required manual action";
  }

  // --all with a blocked primary: tell the user before we proceed that we're
  // skipping their shell's effective `clerk` and updating other installs
  // instead. Without this, a user who runs `--all --channel canary` on a
  // Homebrew-primary machine would see no reason their `clerk -v` stays the
  // same until they read the summary.
  if (primarySkip && options.all) {
    yield* log.warn(`Skipping primary (${formatTarget(primary)}): ${primarySkip}`);
    yield* log.info(
      `Proceeding with ${toUpdate.length} other install${toUpdate.length === 1 ? "" : "s"}.`,
    );
    yield* log.blank;
  }

  // In agent/non-interactive mode, require explicit `--yes` rather than silently
  // running a global install the caller didn't confirm.
  if (mode.isAgent && !options.yes) {
    yield* log.info(`Run \`clerk update --yes\` to proceed.`);
    return undefined;
  }

  const shouldInstall = yield* (yield* Prompts).confirm({
    message: `Update clerk ${current} → ${latest}?`,
    default: true,
    answeredBy: answeredByYes(options.yes),
  });
  if (!shouldInstall) return "Update cancelled";

  const packageSpec = `${UPDATE_PACKAGE_NAME}@${latest}`;

  const results: InstallResult[] = [];
  for (const t of toUpdate) {
    // `owner` is non-null here because whyCantUpdate returned null for it.
    const owner = t.owner as InstallOwner;
    const install = output.withSpinner(
      `Installing ${packageSpec} via ${owner} (${t.displayPath})...`,
      installer.install(owner, packageSpec, latest),
      { doneMessage: `Updated ${owner}: ${t.displayPath}` },
    );
    // A single failure shouldn't block other installs with --all.
    if (!options.all) {
      yield* install;
      results.push({ target: t, ok: true });
      continue;
    }
    const result = yield* Effect.result(install);
    results.push(
      Result.isSuccess(result)
        ? { target: t, ok: true }
        : { target: t, ok: false, error: failureMessage(result.failure) },
    );
  }

  // Safety net: modern asdf-nodejs auto-reshims on npm install, older ones don't.
  const asdfPlugins = new Set<string>();
  for (const r of results) {
    if (!r.ok) continue;
    const plugin = installer.asdfPlugin(r.target.resolvedPath);
    if (Option.isSome(plugin)) asdfPlugins.add(plugin.value);
  }
  for (const plugin of asdfPlugins) {
    yield* installer.asdfReshim(plugin);
  }

  // Only refresh the update-notification cache when every attempted install
  // succeeded — otherwise a partial --all failure would silently mark the
  // latest version as cached.
  const anyFailed = results.some((r) => !r.ok);
  if (!anyFailed) yield* installer.writeUpdateCache(latest, channel);

  if (options.all) {
    yield* reportSummary(results, primary, primarySkip, others, channel);
  } else {
    yield* reportOtherInstalls(others, channel);
  }

  const hint = yield* hashHint;
  if (hint) {
    yield* log.blank;
    yield* log.info(hint);
  }

  return anyFailed ? "Update completed with errors" : `Successfully updated to ${latest}`;
});

/**
 * `clerk update` as an Effect program.
 */
export const updateProgram = Effect.fn("update")(function* (options: UpdateOptions) {
  const installer = yield* Installer;
  if (installer.running.isDevBuild) {
    yield* (yield* Log).info(
      `Running development build (${installer.running.version}); update not applicable.`,
    );
    return;
  }

  const output = yield* Output;
  yield* output.withGutter("Checking for updates", checkAndUpdate(options), {
    outro: (message) => message ?? "Done",
    leaveOpen: true,
  });
});

/**
 * Commander action for `clerk update`.
 */
export async function update(options: UpdateOptions): Promise<void> {
  await runCliEffect(updateProgram(options), MainLayer);
}
