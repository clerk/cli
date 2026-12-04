import type { Application } from "../../lib/plapi.ts";

export type AppsOptions = {
  json?: boolean;
};

/**
 * The application without its instances' secret keys, for `--json` output.
 */
export function stripSecrets(app: Application) {
  return {
    ...app,
    instances: app.instances.map(({ secret_key: _secretKey, ...rest }) => rest),
  };
}

/**
 * The application's name, or its ID when it has none.
 */
export function displayName(app: Application): string {
  return app.name ?? app.application_id;
}
