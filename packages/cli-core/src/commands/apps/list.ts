import { Effect } from "effect";
import { dim, cyan } from "../../startup/color.ts";
import { withApiContext } from "../../lib/errors.ts";
import { Plapi } from "../../lib/plapi.ts";
import type { Application } from "../../lib/plapi.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { stripSecrets, displayName, type AppsOptions } from "./shared.ts";

const COLUMN_PADDING = 2;

function formatAppsTable(apps: ReadonlyArray<Application>): string[] {
  const nameWidth =
    Math.max("NAME".length, ...apps.map((a) => displayName(a).length)) + COLUMN_PADDING;
  const idWidth =
    Math.max("APP ID".length, ...apps.map((a) => a.application_id.length)) + COLUMN_PADDING;

  const header = `${"NAME".padEnd(nameWidth)}${"APP ID".padEnd(idWidth)}ENVIRONMENTS`;
  const rows = apps.map((app) => {
    const name = displayName(app).padEnd(nameWidth);
    const id = dim(app.application_id.padEnd(idWidth));
    const envs = app.instances.map((i) => i.environment_type).join(", ");
    return `${cyan(name)}${id}${envs}`;
  });

  return [dim(header), ...rows];
}

/**
 * `clerk apps list` as an Effect program.
 */
export const appsListProgram = Effect.fn("apps.list")(
  function* (options: AppsOptions) {
    const output = yield* Output;
    const plapi = yield* Plapi;

    const fetchApps = plapi.listApplications.pipe(withApiContext("Failed to list applications"));
    // `--json` lists without the spinner, as it opens no frame either.
    const apps = yield* options.json
      ? fetchApps
      : output.withSpinner("Fetching applications...", fetchApps);

    if (yield* output.printJson(apps.map(stripSecrets), options)) return;

    if (apps.length === 0) {
      yield* output.warn("No applications found. Create one at https://dashboard.clerk.com");
      return;
    }

    yield* output.message(formatAppsTable(apps));
    yield* output.message(`${apps.length} application${apps.length === 1 ? "" : "s"}`);
  },
  (program, options) =>
    Output.use((output) => output.withGutter("Listing applications", program, options)),
);

/**
 * Commander action for `clerk apps list`.
 */
export async function list(options: AppsOptions = {}): Promise<void> {
  await runCliEffect(appsListProgram(options), MainLayer);
}
