import { Effect } from "effect";
import { dim, cyan } from "../../startup/color.ts";
import { withApiContext } from "../../lib/errors.ts";
import { Plapi } from "../../lib/plapi.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { stripSecrets, displayName, type AppsOptions } from "./shared.ts";

/**
 * Create the application, then fetch it back, since only the fetch returns
 * its instances' secret keys.
 */
const createWithSecretKeys = Effect.fn("apps.createWithSecretKeys")(function* (name: string) {
  const plapi = yield* Plapi;
  const created = yield* plapi
    .createApplication(name)
    .pipe(withApiContext("Failed to create application"));
  return yield* plapi
    .fetchApplication(created.application_id)
    .pipe(withApiContext("Failed to fetch application"));
});

/**
 * `clerk apps create` as an Effect program.
 */
export const appsCreateProgram = Effect.fn("apps.create")(
  function* (name: string, options: AppsOptions) {
    const output = yield* Output;

    // Unlike `apps list`, the spinner isn't gated on `--json`: a human run
    // shows it either way.
    const app = yield* output.withSpinner("Creating application...", createWithSecretKeys(name));

    if (yield* output.printJson(stripSecrets(app), options)) return app;

    yield* output.blank;
    yield* output.info(`Created ${cyan(displayName(app))} ${dim(app.application_id)}`);
    return app;
  },
  (program, _name, options) =>
    Output.use((output) =>
      output.withGutter("Creating application", program, {
        json: options.json,
        nextSteps: (app) => [
          `Run \`clerk link --app ${app.application_id}\` to connect this directory`,
          "Run `clerk env pull` to fetch your environment variables",
        ],
      }),
    ),
);

/**
 * Commander action for `clerk apps create`.
 */
export async function create(name: string, options: AppsOptions = {}): Promise<void> {
  await runCliEffect(appsCreateProgram(name, options), MainLayer);
}
