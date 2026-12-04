/**
 * Which Clerk instance `migrate export clerk` reads *from*.
 *
 * Every other resolver in the CLI answers "where do I operate?" with the linked
 * project, silently. For an export that default is actively dangerous: the
 * linked instance is normally the migration's *destination*, so taking it
 * without asking is how a run ends up exporting an instance and importing it
 * straight back into itself.
 *
 * So the source is resolved in three tiers:
 *
 * 1. The user named the instance — `--secret-key`, `--app`, `--instance`, or
 *    an exported `CLERK_SECRET_KEY` — and it runs unquestioned. An exported
 *    key outranks the linked profile everywhere else in this CLI
 *    (`resolveBapiSecretKey`), and this command is not the one place that
 *    should differ.
 * 2. Anything the CLI resolved on the user's behalf (the linked project, a
 *    keyless app) is not taken silently: every instance on the account is
 *    offered, with the resolved application's instances first so "yes, that
 *    one" is still a single Enter.
 * 3. Nothing to resolve at all — no link, no key, no flags — falls back to the
 *    application picker `users list` uses, rather than failing on an unlinked
 *    directory. That one is `clerk link`'s, so it also offers "create a new
 *    application"; an empty application is never the right source, but the
 *    alternative here is an error, not a better list.
 */

import { Effect, Option } from "effect";
import { resolveAppContext } from "../../../lib/app-context.ts";
import { AppPicker } from "../../../lib/app-picker.ts";
import { resolveBapiSecretKey } from "../../../lib/bapi-command.ts";
import { CliConfig } from "../../../lib/config.ts";
import { optionalEnv } from "../../../lib/environment.ts";
import {
  isAuthFailure,
  NoSecretKeyError,
  NotLinkedError,
  UsageError,
  UserAbortError,
} from "../../../lib/errors.ts";
import { resolveKeylessTarget } from "../../../lib/keyless-target.ts";
import { Mode } from "../../../lib/mode.ts";
import type { Application, ApplicationInstance } from "../../../lib/plapi.ts";
import { Prompts } from "../../../lib/prompts.ts";
import { isAssumeYes } from "../lib/assume-yes.ts";
import { resolveUsersInstanceContext } from "../../users/interactive/instance-context.ts";

/** e.g. `Development instance`. Unknown environment types print as-is. */
function instanceLabel(instance: ApplicationInstance): string {
  const type = instance.environment_type;
  if (!type) return "instance";
  return `${type.charAt(0).toUpperCase()}${type.slice(1)} instance`;
}

export type ResolveClerkSourceOptions = {
  secretKey?: string;
  app?: string;
  instance?: string;
  cwd?: string;
  /** `--json` never prompts. */
  json?: boolean;
};

export type ClerkExportSource = {
  secretKey: string;
  /**
   * Human-readable target, e.g. `my-app (production)`. Absent when
   * `--secret-key` (or `CLERK_SECRET_KEY`) named the instance directly, since
   * a bare key carries no application context to describe.
   */
  target?: string;
};

/** The flags that name a source instance, for a refusal that can't ask. */
const NAME_A_SOURCE =
  "Name the source instance with one of:\n" +
  "  `--secret-key <sk_...>` — the source instance's secret key\n" +
  "  `--app <app_id> --instance <development|production>` — an application on your account\n" +
  "  `CLERK_SECRET_KEY` — the source instance's secret key, exported";

/** Where the linked profile and a keyless project's key are looked up. */
const sourceCwd = (options: ResolveClerkSourceOptions): string => options.cwd ?? process.cwd();

/** Whether `CLERK_SECRET_KEY` is exported with a value. */
const hasEnvSecretKey = optionalEnv("CLERK_SECRET_KEY").pipe(
  Effect.map((value) => Option.isSome(value) && value.value !== ""),
);

/** Whether anyone is there to answer a picker. `-y` takes no question. */
const canAsk = Effect.fn("migrate.export.clerk.canAsk")(function* (
  options: ResolveClerkSourceOptions,
) {
  return !options.json && !isAssumeYes() && (yield* Mode).isHuman;
});

/**
 * The instance `resolveBapiSecretKey` will take its key from, as prose, e.g.
 * `my-app (production)`. Mirrors that resolver's precedence: undefined for a
 * bare key, which carries no application context to describe.
 */
const describeSourceTarget = Effect.fn("migrate.export.clerk.describeSourceTarget")(function* (
  options: ResolveClerkSourceOptions,
) {
  // An explicit --secret-key wins in resolveBapiSecretKey, so it has no
  // app/instance context to describe.
  if (options.secretKey) return undefined;

  // An unclaimed keyless project has no app/instance to describe, only the
  // key's own source.
  const cwd = sourceCwd(options);
  const keyless = yield* resolveKeylessTarget({
    app: options.app,
    instance: options.instance,
    cwd,
  });
  if (Option.isSome(keyless)) {
    return `this accountless application (secret key from ${keyless.value.source})`;
  }

  const envKey = yield* hasEnvSecretKey;
  const ctx = yield* resolveAppContext({ app: options.app, instance: options.instance, cwd }).pipe(
    Effect.map(Option.some),
    Effect.catchIf(
      (error) => error instanceof NotLinkedError && envKey,
      () => Effect.succeedNone,
    ),
  );
  return Option.isSome(ctx) ? `${ctx.value.appLabel} (${ctx.value.instanceLabel})` : undefined;
});

/** {@link ClerkExportSource} plus whether the user already chose it out loud. */
type ResolvedSource = ClerkExportSource & { chosen: boolean };

const resolveSource = Effect.fn("migrate.export.clerk.resolveSource")(function* (
  options: ResolveClerkSourceOptions,
) {
  // What separates the two tiers is not "did the CLI have to look anything up"
  // but "did the user say which instance". A flag or an exported key is a
  // sentence they typed for this run; the linked project is a choice they made
  // for some other purpose, possibly months ago, and normally names the
  // migration's destination rather than its source. Only the second is worth
  // asking about.
  //
  // `--instance` counts on its own: paired with the linked application it
  // names one instance, and pairing it with `--app` addresses any instance on
  // the account. Without this an export could not be scripted at all outside
  // agent mode — every run would stop at a picker no flag could answer.
  const named =
    Boolean(options.secretKey) ||
    Boolean(options.app) ||
    Boolean(options.instance) ||
    (yield* hasEnvSecretKey);

  return yield* Effect.gen(function* () {
    const target = yield* describeSourceTarget(options);
    const secretKey = yield* resolveBapiSecretKey({ ...options, cwd: sourceCwd(options) });
    return { target, secretKey, chosen: named } satisfies ResolvedSource as
      | ResolvedSource
      | undefined;
  }).pipe(
    // An unlinked directory with no key: the resolver that names the target
    // runs first, and says "not linked" rather than "no key".
    Effect.catchIf(
      (error) => !named && (error instanceof NoSecretKeyError || error instanceof NotLinkedError),
      () =>
        Effect.gen(function* () {
          if (!(yield* canAsk(options))) {
            return yield* new UsageError({
              message: `\`clerk migrate export clerk\` has no source instance, and can't ask here. ${NAME_A_SOURCE}`,
            });
          }
          // Nothing resolved: the caller offers every instance, as it does when
          // something was resolved, rather than `clerk link`'s picker and its
          // "create a new application" row.
          return undefined;
        }),
    ),
  );
});

/** The account's applications, or `undefined` when listing them needs a login. */
const listApps = Effect.gen(function* () {
  const apps: ReadonlyArray<Application> | undefined = yield* (yield* AppPicker).apps;
  return apps;
}).pipe(
  // Only a missing or expired login is "can't list"; anything else is a
  // failure of its own, and goes through as one.
  Effect.catchIf(isAuthFailure, () => Effect.succeed(undefined)),
);

/**
 * Offers every instance on the account, flat — one row per instance rather than
 * an application picker followed by an instance picker.
 *
 * An application is not what an export reads from; an instance is. Picking
 * "Migration Test" and then "development" is two questions with one answer, and
 * it hides the thing that actually matters — dev and prod are different user
 * pools, and exporting the wrong one is silent.
 *
 * Deliberately not `AppPicker.pickOrCreate`: its "+ Create a new application"
 * choice makes sense when you are choosing somewhere to *write*, and no sense at
 * all as an export source — a brand-new application has no users in it.
 *
 * @param linkedAppId the application the CLI resolved on the user's behalf.
 *   Its instances go **last**, marked: it is usually the migration's
 *   destination, and the first row is the one a reflexive Enter takes.
 * @returns undefined when there is nothing to offer. `AppPicker.apps` is
 *   empty on a degraded PLAPI, not just on an account with no applications.
 */
const pickInstance = Effect.fn("migrate.export.clerk.pickInstance")(function* (
  apps: ReadonlyArray<Application>,
  linkedAppId: string | undefined,
  cwd: string,
) {
  const linked = (app: Application) => app.application_id === linkedAppId;
  const ordered = [...apps.filter((app) => !linked(app)), ...apps.filter(linked)];

  const choices = ordered.flatMap((app) =>
    (app.instances ?? []).map((instance) => ({
      name:
        `${app.name || app.application_id} - ${instanceLabel(instance)} (${instance.instance_id})` +
        (linked(app) ? " (linked: usually the destination)" : ""),
      value: { app: app.application_id, instance: instance.instance_id },
    })),
  );
  if (choices.length === 0) return undefined;

  const picked = yield* (yield* Prompts).search<{ app: string; instance: string }>({
    message: "What Clerk instance do you want to export users from?",
    source: (term) =>
      term
        ? choices.filter((choice) => choice.name.toLowerCase().includes(term.toLowerCase()))
        : choices,
  });

  // Both halves are passed on, so the secret-key lookup runs against exactly
  // the instance that was chosen and nothing prompts a second time.
  const ctx = yield* resolveUsersInstanceContext({ ...picked, cwd });
  const source: ClerkExportSource = {
    secretKey: ctx.secretKey,
    target: ctx.appLabel ? `${ctx.appLabel} (${ctx.instanceLabel})` : undefined,
  };
  return source;
});

/** The application the CLI resolved on the user's behalf, if it knows one. */
const currentAppId = Effect.fn("migrate.export.clerk.currentAppId")(function* (
  options: ResolveClerkSourceOptions,
) {
  if (options.app) return options.app;
  const resolved = yield* (yield* CliConfig)
    .resolveProfile(sourceCwd(options))
    .pipe(Effect.catch(() => Effect.succeedNone));
  return Option.isSome(resolved) ? resolved.value.profile.appId : undefined;
});

export const resolveClerkSource = Effect.fn("migrate.export.clerk.resolveSource")(function* (
  options: ResolveClerkSourceOptions,
) {
  const resolved = yield* resolveSource(options);
  if (resolved?.chosen) {
    return { secretKey: resolved.secretKey, target: resolved.target } satisfies ClerkExportSource;
  }
  const source: ClerkExportSource | undefined = resolved && {
    secretKey: resolved.secretKey,
    target: resolved.target,
  };

  // What the CLI resolved on its own (the linked project, a key in `.env`) is
  // normally the migration's destination. With nobody to ask, exporting it
  // and printing `clerk migrate import <id>` points the import straight back
  // at it, so the source has to be named.
  if (!(yield* canAsk(options))) {
    return yield* new UsageError({
      message: `\`clerk migrate export clerk\` won't export ${source?.target ?? "the resolved instance"} without asking: it is usually where the users are going. ${NAME_A_SOURCE}`,
    });
  }

  const apps = yield* listApps;
  if (!apps) {
    // Listing applications needs a login. An accountless app's key is
    // already resolved, so it can still be offered on its own.
    if (!source) {
      return yield* new UsageError({
        message: `Listing your applications needs \`clerk auth login\`, and nothing here names a source instance. ${NAME_A_SOURCE}`,
      });
    }
    const use = yield* (yield* Prompts).confirm({
      message: `Listing your applications needs a login, so they can't be offered. Export from ${source.target ?? "the resolved instance"} instead?`,
      default: false,
    });
    if (use) return source;
    return yield* new UserAbortError();
  }

  const picked = yield* pickInstance(apps, yield* currentAppId(options), sourceCwd(options));
  if (picked) return picked;

  return yield* new UsageError({
    message: `There are no instances to pick from. ${NAME_A_SOURCE}`,
  });
});
