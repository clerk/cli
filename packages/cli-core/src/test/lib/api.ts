/**
 * A fake Clerk backend for the `clerk api` command tests: PLAPI applications,
 * whatever BAPI, PLAPI, or FAPI route a test scripts, and the endpoint
 * catalogs already cached, over {@link fakePlatform}.
 */

import { join } from "node:path";
import { parseSpec } from "../../commands/api/catalog.ts";
import type { Profile } from "../../startup/config.ts";
import { CLERK_CACHE_DIR } from "../../startup/constants.ts";
import {
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "./platform.ts";

/** The config directory {@link apiPlatform} sets as `CLERK_CONFIG_DIR`. */
export const API_CONFIG_DIR = "/fake-clerk";

/** The directory the commands run in. */
export const API_CWD = "/projects/my-app";

export const BAPI_URL = "https://test-bapi.clerk.com";
export const PLAPI_URL = "https://test-plapi.clerk.com";

/** A publishable key for `clerk.example.com`. */
export const PK_TEST = `pk_test_${btoa("clerk.example.com$")}`;
export const FAPI_HOST = "clerk.example.com";

export const DEV_INSTANCE = {
  instance_id: "ins_dev",
  environment_type: "development",
  publishable_key: PK_TEST,
  secret_key: "sk_test_derived",
};

/** A profile linking {@link API_CWD} to `app_1`'s development instance. */
export const LINKED_PROFILE: Profile = {
  workspaceId: "org_1",
  appId: "app_1",
  appName: "App One",
  instances: { development: "ins_dev" },
};

export const MINIMAL_SPEC = `
openapi: "3.0.0"
info:
  title: Test API
  version: "1.0"
paths:
  /users:
    get:
      tags: [Users]
      summary: List all users
      operationId: GetUserList
    post:
      tags: [Users]
      summary: Create a new user
      operationId: CreateUser
      requestBody:
        content:
          application/json:
            schema:
              type: object
  /users/{user_id}:
    get:
      tags: [Users]
      summary: Retrieve a user
      operationId: GetUser
      parameters:
        - name: user_id
          in: path
          description: The ID of the user
  /organizations:
    get:
      tags: [Organizations]
      summary: List all organizations
      operationId: ListOrganizations
`;

/** Where the catalog cache for the Backend API, or `platform`'s, lives. */
export const catalogCachePath = (platform = false) =>
  join(CLERK_CACHE_DIR, platform ? "plapi-catalog.json" : "bapi-catalog.json");

/**
 * The cache file for `spec`, fetched at `fetchedAt` (the test clock starts
 * at 0, so the default is fresh).
 */
export const cachedCatalog = (spec = MINIMAL_SPEC, { platform = false, fetchedAt = 0 } = {}) => ({
  [catalogCachePath(platform)]: JSON.stringify(parseSpec(spec, fetchedAt)),
});

export interface ApiPlatformOptions extends Omit<FakePlatformOptions, "files"> {
  readonly profiles?: Record<string, Profile>;
  /** Applications by ID, each with its instances. */
  readonly apps?: Record<string, ReadonlyArray<unknown>>;
  readonly files?: Record<string, string>;
}

/**
 * A fake platform serving PLAPI `GET /v1/platform/applications/:id` for
 * `apps`, and `respond` for everything else.
 */
export function apiPlatform(options: ApiPlatformOptions = {}) {
  const { profiles = {}, apps = {}, files, env, respond } = options;
  return fakePlatform({
    spawn: notARepo,
    ...options,
    env: {
      CLERK_BACKEND_API_URL: BAPI_URL,
      CLERK_PLATFORM_API_URL: PLAPI_URL,
      CLERK_CONFIG_DIR: API_CONFIG_DIR,
      ...env,
    },
    files: { [`${API_CONFIG_DIR}/config.json`]: JSON.stringify({ profiles }), ...files },
    respond: (request) => {
      const url = new URL(request.url);
      const appId = url.pathname.match(/^\/v1\/platform\/applications\/([^/]+)$/)?.[1];
      if (url.origin === PLAPI_URL && appId && apps[appId]) {
        return jsonResponse({ application_id: appId, name: appId, instances: apps[appId] });
      }
      return respond?.(request);
    },
  });
}

/**
 * The requests that did not go to PLAPI's application lookup.
 */
export const apiRequests = (requests: ReadonlyArray<RecordedRequest>) =>
  requests.filter((request) => !request.url.startsWith(`${PLAPI_URL}/v1/platform/applications/`));
