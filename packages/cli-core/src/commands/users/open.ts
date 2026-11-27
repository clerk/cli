import { Effect, Option } from "effect";
import { resolveAppContext, resolveInstanceId } from "../../lib/app-context.ts";
import { bold, cyan, dim } from "../../startup/color.ts";
import { CliConfig } from "../../lib/config.ts";
import { keylessCopy } from "../../lib/copy.ts";
import { Environment } from "../../lib/environment.ts";
import { InstanceNotFoundError, NotLinkedError, UsageError } from "../../lib/errors.ts";
import { keyAccess, resolveKeylessTarget } from "../../lib/keyless-target.ts";
import { Log } from "../../lib/log.ts";
import { validateKeyPrefix } from "../../lib/plapi.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { Mode } from "../../lib/mode.ts";
import { launch } from "../open/dashboard.ts";
import {
  resolveUsersInstanceContext,
  type UsersInstanceContext,
} from "./interactive/instance-context.ts";
import { pickUser } from "./interactive/pick-user.ts";

export type UsersOpenOptions = {
  userId?: string;
  print?: boolean;
  secretKey?: string;
  app?: string;
  instance?: string;
  /** The directory to resolve the target from; defaults to the process's. */
  cwd?: string;
};

type DashboardTarget = {
  appId: string;
  appLabel: string;
  instanceId: string;
  instanceLabel: string;
};

const SECRET_KEY_ONLY_MESSAGE =
  "Cannot build a dashboard URL from --secret-key alone when no app target can be resolved. Use --app <app-id> instead, or run `clerk link` to link this directory.";

const missingTarget = () =>
  new InstanceNotFoundError({
    message: "Internal: dashboard target missing appId/instanceId after resolution.",
  });

/**
 * `ctx` as a dashboard target, or `None` when it names no app or instance.
 */
const toTarget = (ctx: UsersInstanceContext): Option.Option<DashboardTarget> =>
  ctx.appId && ctx.instanceId
    ? Option.some({
        appId: ctx.appId,
        appLabel: ctx.appLabel ?? ctx.appId,
        instanceId: ctx.instanceId,
        instanceLabel: ctx.instanceLabel ?? ctx.instanceId,
      })
    : Option.none();

/**
 * The dashboard target for a known user: the linked profile when it covers
 * the request, else the interactive resolver.
 */
const resolveKnownUserDashboardTarget = Effect.fn("users.open.resolveKnownTarget")(function* (
  options: UsersOpenOptions,
  cwd: string,
) {
  if (options.app) {
    const resolved = yield* (yield* CliConfig).resolveProfile(cwd);
    if (Option.isSome(resolved) && resolved.value.profile.appId === options.app) {
      const { profile } = resolved.value;
      const instance = yield* resolveInstanceId(profile, options.instance);
      return {
        appId: options.app,
        appLabel: profile.appName || options.app,
        instanceId: instance.id,
        instanceLabel: instance.label,
      } satisfies DashboardTarget;
    }
  } else {
    const linked = yield* resolveAppContext({ instance: options.instance, cwd }).pipe(
      Effect.map(Option.some),
      Effect.catchTag("NotLinkedError", () => Effect.succeedNone),
    );
    if (Option.isSome(linked)) return linked.value satisfies DashboardTarget;
  }

  const ctx = yield* resolveUsersInstanceContext({
    app: options.app,
    instance: options.instance,
    cwd,
  });
  return yield* Option.match(toTarget(ctx), {
    onNone: () => Effect.fail(missingTarget()),
    onSome: Effect.succeed,
  });
});

/**
 * Fails with the real reason when the only target is a secret key, rather
 * than letting the caller land on `not_linked`. That key is `--secret-key`
 * when given, or else the one this directory holds.
 *
 * A dashboard link needs an application ID, and the key doesn't carry one.
 * For an unclaimed application there is nothing to link to yet: `clerk link`
 * and `--app` both expect an ID it does not have, so the advice is to claim
 * it. Any `sk_` key lands here, claimed or not, so this asks Clerk which
 * before saying so.
 */
const assertNotKeyless = Effect.fn("users.open.assertNotKeyless")(function* (
  options: UsersOpenOptions,
  userId: string,
  cwd: string,
) {
  // An explicit destination means the user is not asking about keyless at all,
  // and the original error is the accurate one.
  if (options.app || options.instance) return;

  if (options.secretKey) yield* validateKeyPrefix(options.secretKey, "sk_");
  const keyless = options.secretKey
    ? Option.some({ secretKey: options.secretKey, source: "the `--secret-key` flag" })
    : yield* resolveKeylessTarget({ cwd });
  if (Option.isNone(keyless)) return;

  const access = yield* keyAccess(keyless.value);
  const message = keylessCopy.userDashboardNeedsClaim(userId, access);
  return yield* access.claimed
    ? new NotLinkedError({ message })
    : new InstanceNotFoundError({ message });
});

/**
 * The dashboard target for `userId`, falling back to `--secret-key` when
 * nothing else resolves one.
 */
const resolveTargetForUser = Effect.fn("users.open.resolveTargetForUser")(function* (
  options: UsersOpenOptions,
  userId: string,
  cwd: string,
) {
  return yield* resolveKnownUserDashboardTarget(options, cwd).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        // A secret key alone can't build the deep-link — it is `/apps/{appId}/…`,
        // and an unclaimed application has no appId until somebody claims it.
        // Checked before the `--secret-key` branch below, and against that key
        // when given, because the advice that branch would give ("use --app",
        // "run `clerk link`") is unreachable for an unclaimed one.
        yield* assertNotKeyless(options, userId, cwd);
        if (!options.secretKey) return yield* Effect.fail(error);
        const ctx = yield* resolveUsersInstanceContext({
          secretKey: options.secretKey,
          app: options.app,
          instance: options.instance,
          cwd,
        });
        return yield* Option.match(toTarget(ctx), {
          onNone: () => Effect.fail(new UsageError({ message: SECRET_KEY_ONLY_MESSAGE })),
          onSome: Effect.succeed,
        });
      }),
    ),
  );
});

/**
 * Open `userId`'s dashboard page in `target`: print the URL with `--print`,
 * describe it as JSON in agent mode, else open the browser inside a frame.
 */
const openUserPage = Effect.fn("users.open.page")(function* (
  target: DashboardTarget,
  userId: string,
  options: UsersOpenOptions,
) {
  const log = yield* Log;
  const subpath = `users/${userId}`;
  const url = (yield* Environment).dashboardInstanceUrl(target.appId, target.instanceId, subpath);
  if (options.print) return yield* log.data(url);

  if ((yield* Mode).isAgent) {
    return yield* log.data(
      JSON.stringify({
        url,
        appId: target.appId,
        appName: target.appLabel,
        instanceId: target.instanceId,
        instanceLabel: target.instanceLabel,
        userId,
      }),
    );
  }

  yield* (yield* Output).withGutter(
    "Opening user",
    Effect.gen(function* () {
      yield* log.info(
        `↗ Opening ${bold(target.appLabel)} (${target.instanceLabel}) → ${cyan(subpath)}`,
      );
      yield* log.info(`  ${dim(url)}`);
      yield* launch(url);
    }),
    // As main's hand-opened frame: nested inside the users menu's, and left
    // open on Ctrl-C.
    { nested: true, leaveOpen: true },
  );
});

/**
 * `clerk users open [user-id]` as an Effect program.
 */
export const usersOpenProgram = Effect.fn("users.open")(function* (options: UsersOpenOptions = {}) {
  const cwd = options.cwd ?? process.cwd();
  const userId = options.userId;
  if (userId !== undefined && !/^user_[A-Za-z0-9]+$/.test(userId)) {
    return yield* new UsageError({
      message: `Invalid user ID '${userId}'. Expected format: user_<id>.`,
    });
  }

  if (userId) {
    const target = yield* resolveTargetForUser(options, userId, cwd);
    return yield* openUserPage(target, userId, options);
  }

  if ((yield* Mode).isAgent) {
    return yield* new UsageError({
      message: "User ID is required in agent mode. Pass it as a positional argument.",
    });
  }

  const ctx = yield* resolveUsersInstanceContext({
    secretKey: options.secretKey,
    app: options.app,
    instance: options.instance,
    cwd,
  });
  // Refuse before the picker, not after a user is chosen: with no app target
  // there is no dashboard link to build, whichever user is picked.
  const target = toTarget(ctx);
  if (Option.isNone(target)) {
    if (!ctx.appId) yield* assertNotKeyless(options, "<user-id>", cwd);
    return yield* options.secretKey
      ? Effect.fail(new UsageError({ message: SECRET_KEY_ONLY_MESSAGE }))
      : Effect.fail(missingTarget());
  }
  const picked = yield* pickUser({
    secretKey: ctx.secretKey,
    message: "Pick a user to open in the dashboard:",
  });
  return yield* openUserPage(target.value, picked, options);
});

/**
 * Commander action for `clerk users open`.
 */
export async function open(options: UsersOpenOptions = {}): Promise<void> {
  await runCliEffect(usersOpenProgram(options), MainLayer);
}
