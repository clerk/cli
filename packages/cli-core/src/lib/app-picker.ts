/**
 * Choosing or creating the Clerk application to link, over `Plapi` and
 * `Prompts`. Used by `clerk link` and by the `clerk users` flows when no
 * project is linked and no --app was provided.
 */

import { Context, Effect, Layer, Option } from "effect";
import { cyan } from "../startup/color.ts";
import { CliError, ERROR_CODE } from "../startup/errors.ts";
import { PlapiRequestError, withApiContext } from "./errors.ts";
import { Log } from "./log.ts";
import { Plapi } from "./plapi.ts";
import type { Application } from "./plapi.ts";
import { Prompts } from "./prompts.ts";
import { Output } from "./ui.ts";

/**
 * How an application is shown when picking or confirming one.
 */
export function appLabel(app: Application): string {
  return app.name ? `${app.name} (${app.application_id})` : app.application_id;
}

/**
 * The picker value of the "Create a new application" choice.
 */
export const CREATE_NEW_APP = "__create_new__";

/**
 * Options for {@link AppPicker} `pickOrCreate`.
 */
export interface PickOrCreateOptions {
  readonly apps: ReadonlyArray<Application>;
  readonly message: string;
}

/**
 * Choosing the application to work with, or creating a new one.
 */
export class AppPicker extends Context.Service<AppPicker>()("clerk-cli/lib/AppPicker", {
  make: Effect.gen(function* () {
    const plapi = yield* Plapi;
    const prompts = yield* Prompts;
    const output = yield* Output;
    const log = yield* Log;

    const apps = output
      .withSpinner(
        "Fetching applications...",
        plapi.listApplications.pipe(withApiContext("Failed to fetch applications")),
      )
      .pipe(
        Effect.catchIf(
          (error) => error instanceof PlapiRequestError && error.status >= 500,
          () =>
            Effect.as(
              log.info("Could not fetch your applications, you can still create a new one"),
              [] as ReadonlyArray<Application>,
            ),
        ),
      );

    const createApp = Effect.gen(function* () {
      const name = yield* prompts.text({
        message: "Application name:",
        validate: (value) => (value?.trim() ? undefined : "Application name cannot be empty"),
      });
      const created = yield* plapi
        .createApplication(name.trim())
        .pipe(withApiContext("Failed to create application"));
      return yield* plapi
        .fetchApplication(created.application_id)
        .pipe(withApiContext("Failed to fetch application"));
    });

    const pickOrCreate = Effect.fn("AppPicker.pickOrCreate")(function* ({
      apps,
      message,
    }: PickOrCreateOptions) {
      const appChoices = apps.map((app) => ({ name: appLabel(app), value: app.application_id }));
      const createChoice = { name: cyan("+ Create a new application"), value: CREATE_NEW_APP };

      const selectedId = yield* prompts.search({
        message,
        source: (term) => {
          const filtered = term
            ? appChoices.filter((c) => c.name.toLowerCase().includes(term.toLowerCase()))
            : appChoices;
          return [createChoice, ...filtered];
        },
        // Callers pick only when `--app` named no application.
        answeredBy: { flag: "--app", value: Option.none() },
      });

      if (selectedId === CREATE_NEW_APP) return yield* createApp;

      const found = apps.find((app) => app.application_id === selectedId);
      // The picker only offers `apps`, so this can't happen; if it does, it
      // surfaces as an `app_not_found` failure.
      if (!found) {
        return yield* Effect.die(
          new CliError("Selected application not found", { code: ERROR_CODE.APP_NOT_FOUND }),
        );
      }
      return found;
    });

    return {
      /**
       * The account's applications, under a spinner. A degraded API (5xx)
       * reads as none, so the caller can still offer to create one.
       */
      apps,
      /**
       * Pick one of `apps`, or create a new application and fetch it with
       * its secret keys. The picker filters by what the user types.
       */
      pickOrCreate,
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<AppPicker, never, Plapi | Prompts | Output | Log> =
    Layer.effect(this, this.make);
}
