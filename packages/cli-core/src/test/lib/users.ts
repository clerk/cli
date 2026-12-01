/**
 * A fake Clerk backend for the `clerk users` command tests: PLAPI
 * applications, BAPI `/v1/instance` and `/v1/users`, and FAPI, over
 * {@link fakePlatform}.
 */

import type { Profile } from "../../startup/config.ts";
import {
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "./platform.ts";

/** The config directory {@link usersPlatform} points `CLERK_CONFIG_DIR` at. */
export const USERS_CONFIG_DIR = "/fake-clerk";

/** The directory the commands run in. */
export const USERS_CWD = "/projects/my-app";

export const BAPI_URL = "https://test-bapi.clerk.com";

/** base64 of `ideal-louse-61.clerk.accounts.dev$`. */
export const PK_TEST = "pk_test_aWRlYWwtbG91c2UtNjEuY2xlcmsuYWNjb3VudHMuZGV2JA";
export const PK_LIVE = "pk_live_aWRlYWwtbG91c2UtNjEuY2xlcmsuYWNjb3VudHMuZGV2JA";
export const FAPI_HOST = "ideal-louse-61.clerk.accounts.dev";

export const DEV_INSTANCE = {
  instance_id: "ins_dev",
  environment_type: "development",
  publishable_key: PK_TEST,
  secret_key: "sk_test_dev",
};

export const PROD_INSTANCE = {
  instance_id: "ins_prod",
  environment_type: "production",
  publishable_key: PK_LIVE,
  secret_key: "sk_live_prod",
};

/** A profile linking {@link USERS_CWD} to `app_linked`'s development instance. */
export const LINKED_PROFILE: Profile = {
  workspaceId: "org_1",
  appId: "app_linked",
  appName: "Linked App",
  instances: { development: "ins_dev" },
};

export interface UsersPlatformOptions extends Omit<FakePlatformOptions, "files"> {
  readonly profiles?: Record<string, Profile>;
  /** Applications by ID, each with its instances. */
  readonly apps?: Record<string, ReadonlyArray<unknown>>;
  /** The body of BAPI `GET /v1/instance`. */
  readonly instance?: unknown;
  /** The response to BAPI `GET /v1/users`. */
  readonly users?: () => Response;
  /** The response to BAPI `POST /v1/users`. */
  readonly created?: () => Response;
  /** FAPI `/v1/environment` user settings; unset, FAPI answers 404. */
  readonly userSettings?: unknown;
  readonly files?: Record<string, string>;
  /** Answers any request the users backend above doesn't. */
  readonly respond?: FakePlatformOptions["respond"];
}

const pathOf = (request: RecordedRequest) => new URL(request.url).pathname;

/**
 * The application `appId` with `instances`, as PLAPI returns it.
 */
export const application = (appId: string, instances: ReadonlyArray<unknown>) => ({
  application_id: appId,
  name: appId === "app_linked" ? "Linked App" : "My App",
  instances,
});

/**
 * A fake platform serving the Clerk APIs the users commands call.
 */
export function usersPlatform(options: UsersPlatformOptions = {}) {
  const { profiles = {}, apps = {}, instance, users, created, userSettings, files, env } = options;
  const fallback = options.respond ?? (() => undefined);
  return fakePlatform({
    spawn: notARepo,
    ...options,
    env: {
      CLERK_CONFIG_DIR: USERS_CONFIG_DIR,
      CLERK_PLATFORM_API_KEY: "ak_test_key",
      CLERK_BACKEND_API_URL: BAPI_URL,
      ...env,
    },
    files: { [`${USERS_CONFIG_DIR}/config.json`]: JSON.stringify({ profiles }), ...files },
    respond: (request) => {
      const url = new URL(request.url);
      const path = pathOf(request);
      if (url.host === FAPI_HOST) {
        if (path === "/v1/dev_browser") return jsonResponse({ token: "dev-jwt" });
        if (path === "/v1/environment" && userSettings) {
          return jsonResponse({ user_settings: userSettings });
        }
        return fallback(request);
      }
      if (path === "/v1/instance" && instance) return jsonResponse(instance);
      if (path === "/v1/users" && request.method === "GET" && users) return users();
      if (path === "/v1/users" && request.method === "POST" && created) return created();
      if (path === "/v1/platform/applications") {
        return jsonResponse(Object.entries(apps).map(([id, list]) => application(id, list)));
      }
      const appId = path.match(/^\/v1\/platform\/applications\/([^/]+)$/)?.[1];
      if (appId && apps[appId]) return jsonResponse(application(appId, apps[appId]));
      return fallback(request);
    },
  });
}

/**
 * Whether `request` hit `method` on `pathname`.
 */
export const isRequest = (method: string, pathname: string) => (request: RecordedRequest) =>
  request.method === method && pathOf(request) === pathname;
