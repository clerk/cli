import { dirname, join } from "node:path";
import { Effect, FileSystem, Option } from "effect";
import { bold, cyan, dim, green, yellow } from "../../startup/color.ts";
import { Credentials } from "../../lib/credentials.ts";
import { ProjectFileError } from "../../lib/errors.ts";
import { Git } from "../../lib/git.ts";
import { Log } from "../../lib/log.ts";
import { PackageManagers, spawnFailureMessage } from "../../lib/package-manager.ts";
import { pmInstallCommand } from "../../startup/package-manager.ts";
import { TokenExchange } from "../../lib/token-exchange.ts";
import { Output } from "../../lib/ui.ts";
import { printFindings } from "./scan.ts";
import type { FileAction, ProjectContext, ScaffoldPlan } from "./frameworks/types.ts";
import type { ScanFinding } from "./scan.ts";

const runPmInstall = Effect.fn("init.runPmInstall")(function* (
  cwd: string,
  addCmd: string,
  packages: string[],
  label: string,
  { fromLockfile = false }: { fromLockfile?: boolean } = {},
) {
  const pms = yield* PackageManagers;
  const log = yield* Log;
  const pmBinary = addCmd.split(" ")[0]!;
  const manualCmd = `${addCmd} ${packages.join(" ")}`;

  if (!(yield* pms.onPath(pmBinary))) {
    const hint = fromLockfile
      ? ` (detected from lockfile — install ${pmBinary} or switch package managers)`
      : "";
    yield* log.warn(`${pmBinary} is not installed${hint}. Install manually: ${manualCmd}`);
    return;
  }

  yield* log.info(`Installing ${label}...`);

  const exitCode = yield* pms
    .run(addCmd.split(" ").concat(packages), { cwd, stdin: "ignore" })
    .pipe(Effect.result);
  if (exitCode._tag === "Failure") {
    yield* log.warn(
      `Failed to spawn ${addCmd}: ${spawnFailureMessage(pmBinary, exitCode.failure)}. Install manually: ${manualCmd}`,
    );
    return;
  }

  if (exitCode.success !== 0) {
    yield* log.warn(`Failed to install ${packages.join(", ")}. Install manually: ${manualCmd}`);
  }
});

export const installDeps = (ctx: ProjectContext, packages: string[]) =>
  runPmInstall(
    ctx.cwd,
    pmInstallCommand(ctx.packageManager),
    packages,
    packages.map(cyan).join(", "),
  );

export const installSdk = (ctx: ProjectContext) =>
  runPmInstall(
    ctx.cwd,
    pmInstallCommand(ctx.packageManager),
    [ctx.framework.sdkInstall ?? ctx.framework.sdk],
    `${cyan(ctx.framework.sdk)} for ${ctx.framework.name}`,
    { fromLockfile: true },
  );

/**
 * Write the plan's file changes under `cwd`, succeeding with the paths
 * written.
 */
export const writePlan = Effect.fn("init.writePlan")(function* (cwd: string, plan: ScaffoldPlan) {
  const fs = yield* FileSystem.FileSystem;
  const write = Effect.gen(function* () {
    const written: string[] = [];

    for (const action of plan.actions) {
      if (action.type === "skip") continue;

      const fullPath = join(cwd, action.path);
      yield* Effect.gen(function* () {
        if (action.type === "create") {
          yield* fs.makeDirectory(dirname(fullPath), { recursive: true });
        }
        yield* fs.writeFileString(fullPath, action.content);
      }).pipe(Effect.mapError((cause) => new ProjectFileError({ path: fullPath, cause })));
      written.push(action.path);
    }

    return written;
  });
  return yield* (yield* Output).withSpinner("Writing files...", write);
});

/**
 * Whether the project has changes `git` hasn't committed.
 */
export const checkGitDirty = (cwd: string) =>
  Effect.flatMap(Git, (git) => git.hasUncommittedChanges(cwd));

function formatAction(action: FileAction): string {
  if (action.type === "create") return `  ${green("+")} ${action.path}`;
  if (action.type === "modify") return `  ${yellow("~")} ${action.path}`;
  return `  ${dim("-")} ${dim(action.path)} ${dim(`(${action.skipReason})`)}`;
}

export const printOutro = Effect.fn("init.printOutro")(function* (
  plan: ScaffoldPlan,
  findings: ScanFinding[],
) {
  const log = yield* Log;
  yield* log.info(bold(green("\n✓ Clerk has been set up in your project\n")));

  for (const action of plan.actions) {
    yield* log.info(formatAction(action));
  }

  yield* (yield* Output).nextSteps(plan.postInstructions);
  yield* printFindings(findings);
  yield* log.blank;
});

/**
 * The signed-in user's email without triggering a login. `None` when not
 * signed in, or when the token can't be refreshed or resolved to a user.
 * `Some(undefined)` when signed in but the userinfo response had no email.
 */
export const getAuthenticatedEmail = Effect.gen(function* () {
  const credentials = yield* Credentials;
  const exchange = yield* TokenExchange;
  const token = yield* credentials.validToken;
  if (Option.isNone(token)) return Option.none<string | undefined>();
  return Option.some((yield* exchange.userInfo(token.value)).email);
}).pipe(
  Effect.orElseSucceed(() => Option.none<string | undefined>()),
  Effect.catchDefect(() => Effect.succeedNone),
);

/**
 * True if the user has any form of credentials configured locally — either a
 * stored OAuth token or a `CLERK_PLATFORM_API_KEY` env var. Used to pick
 * between the authenticated and keyless flows in `clerk init`.
 *
 * This is a pure credential-presence check: it does not hit the network, so
 * an expired token or a Clerk API outage won't silently demote the user into
 * keyless. Token validity is resolved later by the actual auth/link/pull
 * calls, which surface real errors instead of swallowing them.
 */
export const isAuthenticated = Effect.flatMap(
  Credentials,
  (credentials) => credentials.hasAccountCredentials,
);

export const printKeylessInfo = (envFile: string) =>
  Effect.flatMap(Log, (log) =>
    log.info(
      [
        `\n  Your app is ready with development keys in ${envFile}.`,
        `  When you're ready, run ${bold("clerk auth login")} and your app will be claimed automatically.\n`,
      ]
        .map(dim)
        .join("\n"),
    ),
  );

/**
 * Printed instead of `printKeylessInfo` when init keeps an existing unclaimed
 * accountless app rather than minting a replacement (see `shouldKeepExistingKeyless`).
 */
export const printExistingKeylessInfo = (envFile: string) =>
  Effect.flatMap(Log, (log) =>
    log.info(
      [
        `\n  This project already has an unclaimed accountless application (keys in ${envFile}).`,
        `  Run ${bold("clerk auth login")} to claim it, or ${bold("clerk init --accountless --fresh")} to replace it with a new one.\n`,
      ]
        .map(dim)
        .join("\n"),
    ),
  );
