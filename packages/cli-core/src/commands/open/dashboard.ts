import * as Clerk from "@distilled.cloud/clerk";
import { Effect, Option } from "effect";
import { Bapi } from "../../lib/bapi.ts";
import { Browser } from "../../lib/browser.ts";
import { bold, cyan, dim } from "../../startup/color.ts";
import { errorMessage } from "../../startup/errors.ts";
import { CliConfig } from "../../lib/config.ts";
import { Environment } from "../../lib/environment.ts";
import { InstanceNotFoundError, NotLinkedError, failureMessage } from "../../lib/errors.ts";
import { Keyless, type KeylessClaimDestination } from "../../lib/keyless.ts";
import { resolveKeylessTarget } from "../../lib/keyless-target.ts";
import { Log } from "../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { Mode } from "../../lib/mode.ts";
import { isKnownDashboardPath } from "./dashboard-paths.ts";

export interface OpenOptions {
  print?: boolean;
  /** The directory to open the dashboard for; defaults to the process's. */
  cwd?: string;
}

/** Best-effort instance metadata for display only — never blocks the claim link. */
interface KeylessInstanceInfo {
  instanceId: string | null;
  environmentType: string | null;
}

const NO_INSTANCE_INFO: KeylessInstanceInfo = { instanceId: null, environmentType: null };

const noInstanceInfo = (message: string) =>
  Effect.as(
    Log.use((log) =>
      log.debug(`open: could not fetch instance info for accountless app (${message})`),
    ),
    NO_INSTANCE_INFO,
  );

const warnUnknownPath = (subpath: string) =>
  Log.use((log) =>
    log.warn(`"${subpath}" is not a known dashboard path. Opening anyway — verify the URL.`),
  );

/**
 * Open `url` in the browser, showing it to open by hand when that fails.
 */
export const launch = Effect.fn("open.launch")(function* (url: string) {
  const result = yield* (yield* Browser).open(url);
  if (result.ok) return;
  yield* (yield* Log).warn(
    `Could not open your browser automatically. Open this URL to continue:\n  ${cyan(url)}\n${dim(`(Reason: ${result.reason})`)}`,
  );
});

/**
 * Enriches the claim link with the instance's own id/environment, purely for
 * display. BAPI has no route that returns claim info for an existing
 * instance (only the one-time creation response does), so this can only ever
 * decorate a destination already found on disk — never produce one itself.
 * A bad or missing secret key just means the output has no instance details.
 */
const describeKeylessInstance = Effect.fn("open.describeKeylessInstance")(
  function* (cwd: string) {
    const keyless = yield* resolveKeylessTarget({ cwd });
    if (Option.isNone(keyless)) return NO_INSTANCE_INFO;
    const body = yield* (yield* Bapi).run(Clerk.getInstance({}), keyless.value.secretKey);
    // Read unchecked: a null body throws here, and reads as no details.
    const instance = body as { id?: string; environment_type?: string };
    return { instanceId: instance.id ?? null, environmentType: instance.environment_type ?? null };
  },
  Effect.catch((error) => noInstanceInfo(failureMessage(error))),
  Effect.catchDefect((defect) => noInstanceInfo(errorMessage(defect))),
);

/**
 * Why there is no claim link to open. A secret key on disk with no claim link
 * is ambiguous: it may be a perfectly claimed app's key set by hand (in which
 * case `clerk link` really is the fix), or a keyless app whose breadcrumb got
 * lost. Name both possibilities rather than guessing.
 */
const noClaimLink = Effect.fn("open.noClaimLink")(function* (cwd: string) {
  const keyless = yield* resolveKeylessTarget({ cwd });
  if (Option.isSome(keyless)) {
    return yield* new NotLinkedError({
      message:
        `Found a secret key (from ${keyless.value.source}) but no claim link on disk, so there's no dashboard page to open yet. ` +
        "If this key belongs to an application you've already claimed, run `clerk link` (or pass `--app <app_id>`) to target it directly. " +
        "Otherwise, run `clerk init --accountless` to regenerate a claim link.",
    });
  }

  return yield* new NotLinkedError({
    message:
      "No Clerk project linked to this directory, and no accountless application was found either. " +
      "Run `clerk link` if you already have an application, or `clerk init` to create one.",
  });
});

/**
 * The accountless counterpart to the linked flow. An unclaimed accountless
 * application belongs to no account, so `/apps/{appId}/instances/{instanceId}`
 * doesn't exist for it yet — the one page that does is the one-time claim
 * link. `clerk link` cannot help here (there is nothing in any account to
 * link to), so this path exists precisely so the CLI has *some* answer
 * instead of dead-ending on that advice.
 */
const openKeylessDashboard = Effect.fn("open.keylessDashboard")(function* (
  cwd: string,
  subpath: string | undefined,
  options: OpenOptions,
) {
  const destination = yield* (yield* Keyless).claimDestination(cwd);
  if (Option.isNone(destination)) return yield* noClaimLink(cwd);

  if (subpath) {
    return yield* new NotLinkedError({
      message:
        `"${subpath}" isn't reachable yet — this application hasn't been claimed, so it has no dashboard pages beyond the claim link. ` +
        "Run `clerk open` (no subpath) to claim it, then retry the subpath once it's linked.",
    });
  }

  const { url, source }: KeylessClaimDestination = destination.value;
  const instance = yield* describeKeylessInstance(cwd);
  const log = yield* Log;

  // Output strategy mirrors the linked-app flow:
  //   --print → plain URL on stdout (scriptable)
  //   agent mode → JSON object with full context (parseable)
  //   human mode → intro/outro logging flow with browser open
  if (options.print) return yield* log.data(url);

  if ((yield* Mode).isAgent) {
    return yield* log.data(
      JSON.stringify({
        url,
        accountless: true,
        // Deprecated alias of `accountless`, kept for agents that still parse
        // the legacy key.
        keyless: true,
        claimSource: source,
        instanceId: instance.instanceId,
        environmentType: instance.environmentType,
        subpath: null,
        opened: false,
      }),
    );
  }

  yield* (yield* Output).withGutter(
    "Opening dashboard",
    Effect.gen(function* () {
      const suffix = instance.instanceId ? ` (${instance.instanceId})` : "";
      yield* log.info(
        `↗ This application hasn't been claimed yet — opening its claim link${suffix}`,
      );
      yield* log.info(`  ${dim(url)}`);
      yield* launch(url);
    }),
    // As main's hand-opened frame: left open on Ctrl-C.
    { leaveOpen: true },
  );
});

/**
 * `clerk open [subpath]` as an Effect program: the linked app's development
 * instance in the dashboard, or an unclaimed keyless application's claim link.
 */
export const openDashboardProgram = Effect.fn("open.dashboard")(function* (
  subpath: string | undefined,
  options: OpenOptions = {},
) {
  const cwd = options.cwd ?? process.cwd();
  const resolved = yield* (yield* CliConfig).resolveProfile(cwd);
  if (Option.isNone(resolved)) return yield* openKeylessDashboard(cwd, subpath, options);

  const { appId, appName } = resolved.value.profile;
  const instanceId = resolved.value.profile.instances.development;
  const instanceLabel = "development";
  const appLabel = appName || appId;

  if (!instanceId) {
    return yield* new InstanceNotFoundError({
      message:
        "No development instance configured for this project. Run `clerk link` to set one up.",
    });
  }

  const url = (yield* Environment).dashboardInstanceUrl(appId, instanceId, subpath);
  const unknownPath = subpath && !isKnownDashboardPath(subpath) ? subpath : undefined;
  const log = yield* Log;

  // Output strategy:
  //   --print → plain URL on stdout (scriptable)
  //   agent mode → JSON object with full context (parseable)
  //   human mode → intro/outro logging flow with browser open
  if (options.print || (yield* Mode).isAgent) {
    if (unknownPath) yield* warnUnknownPath(unknownPath);
    if (options.print) return yield* log.data(url);
    return yield* log.data(
      JSON.stringify({
        url,
        appId,
        appName: appName ?? null,
        instanceId,
        instanceLabel,
        subpath: subpath ?? null,
        opened: false,
      }),
    );
  }

  yield* (yield* Output).withGutter(
    "Opening dashboard",
    Effect.gen(function* () {
      if (unknownPath) yield* warnUnknownPath(unknownPath);
      const target = subpath ? ` → ${cyan(subpath)}` : "";
      yield* log.info(`↗ Opening ${bold(appLabel)} (${instanceLabel})${target}`);
      yield* log.info(`  ${dim(url)}`);
      yield* launch(url);
    }),
    // As main's hand-opened frame: left open on Ctrl-C.
    { leaveOpen: true },
  );
});

/**
 * The action for `clerk open [subpath]`.
 */
export async function openDashboard(
  subpath: string | undefined,
  options: OpenOptions = {},
): Promise<void> {
  await runCliEffect(openDashboardProgram(subpath, options), MainLayer);
}
