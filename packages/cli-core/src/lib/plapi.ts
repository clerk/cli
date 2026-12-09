/**
 * Platform API (PLAPI) client.
 * Thin HTTP wrapper for Clerk's Platform API endpoints.
 */

import { getPlapiBaseUrl, getCurrentEnvName } from "./environment.ts";
import { getValidToken } from "./credential-store.ts";
import { AuthError, CliError, ERROR_CODE, PlapiError } from "./errors.ts";
import { loggedFetch } from "./fetch.ts";
import { log } from "./log.ts";

/**
 * Canonical attribution marker written to `applications.from_source` when the
 * CLI creates an application through PLAPI. Surfaces in BigQuery via
 * `dim_applications.from_source` for growth analytics. Do not change without
 * coordinating with the growth-data team - the value is consumed by dbt
 * models and dashboards downstream.
 */
const CLI_FROM_SOURCE = "cli";

/**
 * Validate that a key has the expected prefix and suggest the correct key type
 * if the user mixed them up.
 */
export function validateKeyPrefix(key: string, expected: "ak_" | "sk_"): void {
  if (key.startsWith(expected)) return;

  const wrongPrefix = expected === "ak_" ? "sk_" : "ak_";
  const expectedLabel = expected === "ak_" ? "Platform API key (ak_...)" : "Secret key (sk_...)";
  const wrongLabel = expected === "ak_" ? "secret key (sk_...)" : "Platform API key (ak_...)";

  if (key.startsWith(wrongPrefix)) {
    throw new CliError(
      `Expected a ${expectedLabel}, but received a ${wrongLabel}.\n` +
        "Get the correct key from: https://dashboard.clerk.com/last-active?path=api-keys",
      { code: ERROR_CODE.INVALID_KEY_FORMAT },
    );
  }
}

export async function getAuthToken(): Promise<string> {
  const key = process.env.CLERK_PLATFORM_API_KEY;
  if (key) {
    validateKeyPrefix(key, "ak_");
    log.debug(
      `plapi: using CLERK_PLATFORM_API_KEY for auth (env=${getCurrentEnvName()}, target=${getPlapiBaseUrl()})`,
    );
    return key;
  }

  // Fall back to OAuth access token from `clerk auth login`
  const oauthToken = await getValidToken();
  if (oauthToken) {
    log.debug(
      `plapi: using OAuth token from credential store for auth (env=${getCurrentEnvName()}, target=${getPlapiBaseUrl()})`,
    );
    return oauthToken;
  }

  throw new AuthError({
    reason: "not_logged_in",
    message: "Not authenticated. Run `clerk auth login` or set CLERK_PLATFORM_API_KEY",
    docsUrl: "https://clerk.com/docs/guides/development/clerk-environment-variables",
  });
}

/**
 * Local wrapper that adds the standard Bearer auth + Accept headers and
 * throws PlapiError on non-ok responses. Debug logging is centralized in
 * `loggedFetch`; don't add inline `log.debug` calls here or in callers.
 */
async function plapiFetch(
  method: string,
  url: URL,
  init?: { body?: string; idempotencyKey?: string; ifMatch?: string },
): Promise<Response> {
  const token = await getAuthToken();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  if (init?.body) headers["Content-Type"] = "application/json";
  if (init?.idempotencyKey) headers["Idempotency-Key"] = init.idempotencyKey;
  if (init?.ifMatch) headers["If-Match"] = init.ifMatch;
  const response = await loggedFetch(url, {
    tag: "plapi",
    method,
    headers,
    body: init?.body,
  });
  if (!response.ok) {
    throw await PlapiError.fromResponse(response);
  }
  return response;
}

/** Normalize and append `keys` query params, splitting comma-separated values. */
function appendKeys(url: URL, keys?: string[]): void {
  if (!keys?.length) return;
  for (const key of keys) {
    for (const k of key.split(",")) {
      const trimmed = k.trim();
      if (trimmed) url.searchParams.append("keys", trimmed);
    }
  }
}

export type ConfigSchemaProperty = {
  type?: string;
  description?: string;
  default?: unknown;
  enum?: string[];
  readOnly?: boolean;
  properties?: Record<string, ConfigSchemaProperty>;
  required?: string[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  "x-clerk-sensitive"?: boolean;
};

export type InstanceConfigSchema = {
  $schema?: string;
  $id?: string;
  type?: string;
  properties?: Record<string, ConfigSchemaProperty>;
};

export async function fetchInstanceConfigSchema(
  applicationId: string,
  instanceId: string,
  keys?: string[],
): Promise<InstanceConfigSchema> {
  const url = new URL(
    `/v1/platform/applications/${applicationId}/instances/${instanceId}/config/schema`,
    getPlapiBaseUrl(),
  );
  appendKeys(url, keys);
  const response = await plapiFetch("GET", url);
  return response.json() as Promise<InstanceConfigSchema>;
}

export async function fetchInstanceConfig(
  applicationId: string,
  instanceId: string,
  keys?: string[],
): Promise<Record<string, unknown>> {
  const url = new URL(
    `/v1/platform/applications/${applicationId}/instances/${instanceId}/config`,
    getPlapiBaseUrl(),
  );
  appendKeys(url, keys);
  const response = await plapiFetch("GET", url);
  return response.json() as Promise<Record<string, unknown>>;
}

export interface ApplicationInstance {
  instance_id: string;
  environment_type: string;
  secret_key?: string;
  publishable_key: string;
}

export interface Application {
  application_id: string;
  name?: string;
  instances: ApplicationInstance[];
}

export type DomainSummary = {
  id: string;
  name: string;
};

export type DnsRecordType = "CNAME" | "TXT";

export type CnameTarget = {
  host: string;
  value: string;
  required: boolean;
  /**
   * Set on `dns_targets` entries. `cname_targets` entries are always CNAMEs,
   * so a missing value means CNAME.
   */
  record_type?: DnsRecordType;
  /**
   * Only on the DMARC TXT, and only from endpoints that inspect live DNS:
   * whether adding Clerk's suggested policy is safe.
   */
  automation_disposition?: "already_satisfied" | "safe_to_create" | "manual_resolution_required";
};

export type ApplicationDomain = {
  object: "domain";
  id: string;
  name: string;
  is_satellite: boolean;
  is_provider_domain: boolean;
  frontend_api_url: string;
  accounts_portal_url?: string;
  proxy_url?: string;
  development_origin: string;
  cname_targets?: CnameTarget[];
  /**
   * Every DNS record the domain needs. Unlike `cname_targets`, this includes
   * the DMARC TXT record new production domains require.
   */
  dns_targets?: CnameTarget[];
  created_at: string;
  updated_at: string;
};

export type ListApplicationDomainsResponse = {
  data: ApplicationDomain[];
  total_count: number;
};

export type ProductionInstanceResponse = {
  id: string;
  object: "instance";
  environment_type: "production";
  active_domain: ApplicationDomain | null;
  secret_key?: string;
  publishable_key: string;
  created_at: number;
  updated_at: number;
};

export type CreateProductionInstanceParams = {
  domain: string;
  environment_type: "production";
  clone_instance_id?: string;
};

export type DeployStatus = "complete" | "incomplete";

type DomainCheckStatus = {
  status: string;
  required?: boolean;
};

export type DomainStatusResponse = {
  status: DeployStatus;
  dns?: DomainCheckStatus;
  ssl?: DomainCheckStatus;
  mail?: DomainCheckStatus;
  proxy?: DomainCheckStatus;
};

export type TriggerDNSCheckResponse = DomainStatusResponse & {
  domain_id: string;
  last_run_at: number | null;
};

export async function fetchApplication(
  applicationId: string,
  options?: { includeSecretKeys?: boolean },
): Promise<Application> {
  const url = new URL(`/v1/platform/applications/${applicationId}`, getPlapiBaseUrl());
  url.searchParams.set("include_secret_keys", String(options?.includeSecretKeys ?? true));
  const response = await plapiFetch("GET", url);
  return response.json() as Promise<Application>;
}

export async function listApplicationDomains(
  applicationId: string,
): Promise<ListApplicationDomainsResponse> {
  const url = new URL(`/v1/platform/applications/${applicationId}/domains`, getPlapiBaseUrl());
  const response = await plapiFetch("GET", url);
  return response.json() as Promise<ListApplicationDomainsResponse>;
}

export async function createProductionInstance(
  applicationId: string,
  params: CreateProductionInstanceParams,
): Promise<ProductionInstanceResponse> {
  const url = new URL(`/v1/platform/applications/${applicationId}/instances`, getPlapiBaseUrl());
  const response = await plapiFetch("POST", url, { body: JSON.stringify(params) });
  return response.json() as Promise<ProductionInstanceResponse>;
}

export async function getApplicationDomainStatus(
  applicationId: string,
  domainIdOrName: string,
): Promise<DomainStatusResponse> {
  const url = new URL(
    `/v1/platform/applications/${applicationId}/domains/${domainIdOrName}/status`,
    getPlapiBaseUrl(),
  );
  const response = await plapiFetch("GET", url);
  return response.json() as Promise<DomainStatusResponse>;
}

export async function triggerApplicationDomainDNSCheck(
  applicationId: string,
  domainIdOrName: string,
): Promise<TriggerDNSCheckResponse> {
  const url = new URL(
    `/v1/platform/applications/${applicationId}/domains/${domainIdOrName}/dns_check`,
    getPlapiBaseUrl(),
  );
  const response = await plapiFetch("POST", url);
  return response.json() as Promise<TriggerDNSCheckResponse>;
}

async function sendInstanceConfig(
  method: "PUT" | "PATCH",
  applicationId: string,
  instanceId: string,
  config: Record<string, unknown>,
  options?: { destructive?: boolean; dryRun?: boolean; ifMatch?: string },
): Promise<Record<string, unknown>> {
  const url = new URL(
    `/v1/platform/applications/${applicationId}/instances/${instanceId}/config`,
    getPlapiBaseUrl(),
  );
  if (options?.destructive) {
    url.searchParams.set("destructive", "true");
  }
  if (options?.dryRun) {
    url.searchParams.set("dry_run", "true");
  }
  const response = await plapiFetch(method, url, {
    body: JSON.stringify(config),
    ifMatch: options?.ifMatch,
  });
  return response.json() as Promise<Record<string, unknown>>;
}

export const putInstanceConfig = async (
  applicationId: string,
  instanceId: string,
  config: Record<string, unknown>,
  options?: { destructive?: boolean; dryRun?: boolean; ifMatch?: string },
) => sendInstanceConfig("PUT", applicationId, instanceId, config, options);

export const patchInstanceConfig = async (
  applicationId: string,
  instanceId: string,
  config: Record<string, unknown>,
  options?: { destructive?: boolean; dryRun?: boolean; ifMatch?: string },
) => sendInstanceConfig("PATCH", applicationId, instanceId, config, options);

/**
 * An instance's OAuth application settings. Only the switches MCP server setup
 * reads are typed; PLAPI returns more, all kept as they arrive.
 */
export type OAuthApplicationSettings = Record<string, unknown> & {
  aud_claim_enabled?: boolean;
  client_id_metadata_documents_advertised?: boolean;
  dynamic_oauth_client_registration?: boolean;
};

/**
 * A URL registered on an instance as an OAuth resource, the audience Clerk
 * puts in the access tokens it issues for it.
 */
export interface OAuthResource {
  id: string;
  uri: string;
  name: string;
  mcp_server: boolean;
  scopes: string[];
  oauth_application_id: string | null;
  reserved_oauth_application_id: string | null;
}

function oauthInstanceUrl(applicationId: string, instanceId: string, path: string): URL {
  return new URL(
    `/v1/platform/applications/${applicationId}/instances/${instanceId}/${path}`,
    getPlapiBaseUrl(),
  );
}

export async function fetchOAuthApplicationSettings(
  applicationId: string,
  instanceId: string,
): Promise<OAuthApplicationSettings> {
  const url = oauthInstanceUrl(applicationId, instanceId, "oauth_application_settings");
  const response = await plapiFetch("GET", url);
  return response.json() as Promise<OAuthApplicationSettings>;
}

export async function patchOAuthApplicationSettings(
  applicationId: string,
  instanceId: string,
  patch: Partial<OAuthApplicationSettings>,
): Promise<OAuthApplicationSettings> {
  const url = oauthInstanceUrl(applicationId, instanceId, "oauth_application_settings");
  const response = await plapiFetch("PATCH", url, { body: JSON.stringify(patch) });
  return response.json() as Promise<OAuthApplicationSettings>;
}

const OAUTH_RESOURCES_PAGE_SIZE = 100;

/**
 * Every OAuth resource on an instance, read a page at a time until
 * `total_count` resources have arrived or a page comes back empty.
 */
export async function listOAuthResources(
  applicationId: string,
  instanceId: string,
): Promise<OAuthResource[]> {
  const resources: OAuthResource[] = [];
  for (;;) {
    const url = oauthInstanceUrl(applicationId, instanceId, "oauth_resources");
    url.searchParams.set("limit", String(OAUTH_RESOURCES_PAGE_SIZE));
    url.searchParams.set("offset", String(resources.length));
    const response = await plapiFetch("GET", url);
    const page = (await response.json()) as { data: OAuthResource[]; total_count: number };
    resources.push(...page.data);
    if (!page.data.length || resources.length >= page.total_count) return resources;
  }
}

export async function createOAuthResource(
  applicationId: string,
  instanceId: string,
  params: { uri: string; name: string; mcp_server: boolean },
): Promise<OAuthResource> {
  const url = oauthInstanceUrl(applicationId, instanceId, "oauth_resources");
  const response = await plapiFetch("POST", url, { body: JSON.stringify(params) });
  return response.json() as Promise<OAuthResource>;
}

export async function updateOAuthResource(
  applicationId: string,
  instanceId: string,
  resourceId: string,
  params: { mcp_server: boolean },
): Promise<OAuthResource> {
  const url = oauthInstanceUrl(applicationId, instanceId, `oauth_resources/${resourceId}`);
  const response = await plapiFetch("PATCH", url, { body: JSON.stringify(params) });
  return response.json() as Promise<OAuthResource>;
}

export async function createApplication(name: string): Promise<Application> {
  const url = new URL("/v1/platform/applications", getPlapiBaseUrl());
  const response = await plapiFetch("POST", url, {
    body: JSON.stringify({ name, from_source: CLI_FROM_SOURCE }),
  });
  return response.json() as Promise<Application>;
}

export async function claimApplication(token: string, name: string): Promise<Application> {
  const url = new URL("/v1/platform/accountless_applications/claim", getPlapiBaseUrl());
  const response = await plapiFetch("POST", url, { body: JSON.stringify({ token, name }) });
  return response.json() as Promise<Application>;
}

export async function listApplications(): Promise<Application[]> {
  const url = new URL("/v1/platform/applications", getPlapiBaseUrl());
  const response = await plapiFetch("GET", url);
  return response.json() as Promise<Application[]>;
}

export type NativeSettings = { object: "native_settings"; api_enabled: boolean };
export type IOSApplication = {
  object: "ios_application";
  id: string;
  app_id_prefix: string;
  bundle_id: string;
};
export type AndroidApplication = {
  object: "android_application";
  id: string;
  /** The Digital Asset Links namespace; `android_app` for an installed app. */
  namespace: string;
  package_name: string;
  /** SHA-256 signing certificate fingerprints, colon-separated. */
  fingerprints: string[];
};

function nativeUrl(appId: string, instanceId: string, path: string): URL {
  return new URL(
    `/v1/platform/applications/${encodeURIComponent(appId)}/instances/${encodeURIComponent(instanceId)}/${path}`,
    getPlapiBaseUrl(),
  );
}

function unexpectedResponse(resource: string): CliError {
  return new CliError(`Clerk returned an unexpected ${resource} response.`, {
    code: ERROR_CODE.PLAPI_UNEXPECTED_RESPONSE,
  });
}

async function readNativeSettings(response: Response): Promise<NativeSettings> {
  const value = (await response.json()) as Partial<NativeSettings> | null;
  if (value?.object !== "native_settings" || typeof value.api_enabled !== "boolean") {
    throw unexpectedResponse("Native API settings");
  }
  return { object: "native_settings", api_enabled: value.api_enabled };
}

function readIOSApplication(value: unknown): IOSApplication {
  const app = value as Partial<IOSApplication> | null;
  if (
    app?.object !== "ios_application" ||
    typeof app.id !== "string" ||
    typeof app.app_id_prefix !== "string" ||
    typeof app.bundle_id !== "string"
  ) {
    throw unexpectedResponse("iOS registration");
  }
  return {
    object: "ios_application",
    id: app.id,
    app_id_prefix: app.app_id_prefix,
    bundle_id: app.bundle_id,
  };
}

function readAndroidApplication(value: unknown): AndroidApplication {
  const app = value as Partial<AndroidApplication> | null;
  if (
    app?.object !== "android_application" ||
    typeof app.id !== "string" ||
    typeof app.namespace !== "string" ||
    typeof app.package_name !== "string" ||
    !Array.isArray(app.fingerprints) ||
    !app.fingerprints.every((item) => typeof item === "string")
  ) {
    throw unexpectedResponse("Android registration");
  }
  return {
    object: "android_application",
    id: app.id,
    namespace: app.namespace,
    package_name: app.package_name,
    fingerprints: app.fingerprints,
  };
}

export async function getNativeSettings(
  appId: string,
  instanceId: string,
): Promise<NativeSettings> {
  return readNativeSettings(
    await plapiFetch("GET", nativeUrl(appId, instanceId, "native_settings")),
  );
}

export async function enableNativeApi(appId: string, instanceId: string): Promise<NativeSettings> {
  return readNativeSettings(
    await plapiFetch("PATCH", nativeUrl(appId, instanceId, "native_settings"), {
      body: JSON.stringify({ api_enabled: true }),
    }),
  );
}

export async function listIOSApplications(
  appId: string,
  instanceId: string,
): Promise<IOSApplication[]> {
  const response = await plapiFetch("GET", nativeUrl(appId, instanceId, "native_applications/ios"));
  const apps: unknown = await response.json();
  if (!Array.isArray(apps)) throw unexpectedResponse("iOS registrations");
  return apps.map(readIOSApplication);
}

export async function createIOSApplication(
  appId: string,
  instanceId: string,
  params: { app_id_prefix: string; bundle_id: string },
  idempotencyKey: string,
): Promise<IOSApplication> {
  const response = await plapiFetch(
    "POST",
    nativeUrl(appId, instanceId, "native_applications/ios"),
    {
      body: JSON.stringify(params),
      idempotencyKey,
    },
  );
  return readIOSApplication(await response.json());
}

export async function listAndroidApplications(
  appId: string,
  instanceId: string,
): Promise<AndroidApplication[]> {
  const response = await plapiFetch(
    "GET",
    nativeUrl(appId, instanceId, "native_applications/android"),
  );
  const apps: unknown = await response.json();
  if (!Array.isArray(apps)) throw unexpectedResponse("Android registrations");
  return apps.map(readAndroidApplication);
}

export async function createAndroidApplication(
  appId: string,
  instanceId: string,
  params: { namespace: "android_app"; package_name: string; fingerprints: string[] },
  idempotencyKey: string,
): Promise<AndroidApplication> {
  const response = await plapiFetch(
    "POST",
    nativeUrl(appId, instanceId, "native_applications/android"),
    { body: JSON.stringify(params), idempotencyKey },
  );
  return readAndroidApplication(await response.json());
}
