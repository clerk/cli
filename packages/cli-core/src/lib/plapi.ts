/**
 * Platform API (PLAPI) client, and the PLAPI response types the CLI reads.
 */

import { platformFromApiKey } from "@distilled.cloud/clerk/Credentials";
import * as Platform from "@distilled.cloud/clerk/unstable/platform";
import {
  Context,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
  SchemaIssue,
  SchemaParser,
  type Types,
} from "effect";
import { HttpClientError, HttpClientRequest, type HttpMethod } from "effect/http";
import {
  AuthRequiredError,
  CredentialStoreError,
  InvalidKeyFormatError,
  PlapiRequestError,
  PlapiResponseError,
  PlapiUnexpectedResponseError,
  TokenExchangeError,
} from "./errors.ts";
import {
  ClerkHttpClient,
  isOkStatus,
  normalizeApiPath,
  parseJsonOrText,
  type PassthroughResponse,
} from "./fetch.ts";
import { Credentials } from "./credentials.ts";
import { runOperation } from "./distilled.ts";
import { Environment } from "./environment.ts";
import { Log } from "./log.ts";

/**
 * Canonical attribution marker written to `applications.from_source` when the
 * CLI creates an application through PLAPI. Surfaces in BigQuery via
 * `dim_applications.from_source` for growth analytics. Do not change without
 * coordinating with the growth-data team - the value is consumed by dbt
 * models and dashboards downstream.
 */
export const CLI_FROM_SOURCE = "cli";

/**
 * Check that a key has the expected prefix, failing with a hint at the
 * correct key type when the user mixed them up.
 */
export const validateKeyPrefix = (
  key: string,
  expected: "ak_" | "sk_",
): Effect.Effect<void, InvalidKeyFormatError> => {
  const wrongPrefix = expected === "ak_" ? "sk_" : "ak_";
  if (key.startsWith(expected) || !key.startsWith(wrongPrefix)) return Effect.void;

  const expectedLabel = expected === "ak_" ? "Platform API key (ak_...)" : "Secret key (sk_...)";
  const wrongLabel = expected === "ak_" ? "secret key (sk_...)" : "Platform API key (ak_...)";
  return Effect.fail(
    new InvalidKeyFormatError({
      message:
        `Expected a ${expectedLabel}, but received a ${wrongLabel}.\n` +
        "Get the correct key from: https://dashboard.clerk.com/last-active?path=api-keys",
    }),
  );
};

/** Normalize `--keys` values into one entry per key, splitting comma-separated values. */
export function splitConfigKeys(keys?: ReadonlyArray<string>): string[] {
  return (keys ?? []).flatMap((key) =>
    key
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean),
  );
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

export interface ApplicationInstance {
  instance_id: string;
  environment_type: string;
  secret_key?: string;
  publishable_key?: string;
}

export interface Application {
  application_id: string;
  name?: string;
  instances: ApplicationInstance[];
}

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
  is_satellite?: boolean;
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

type DomainCheckStatus = {
  status: string;
  required?: boolean;
};

export type DomainStatusResponse = {
  status: "complete" | "incomplete";
  dns?: DomainCheckStatus;
  ssl?: DomainCheckStatus;
  mail?: DomainCheckStatus;
  proxy?: DomainCheckStatus;
};

export type TriggerDNSCheckResponse = DomainStatusResponse & {
  domain_id: string;
  last_run_at: number | null;
};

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

const ApplicationShape = Schema.Struct({
  application_id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  instances: Schema.Array(
    Schema.Struct({
      instance_id: Schema.String,
      environment_type: Schema.String,
      publishable_key: Schema.optionalKey(Schema.String),
      secret_key: Schema.optionalKey(Schema.String),
    }),
  ),
});

// Fails to compile when the schema and the `Application` type drift apart,
// since `ApplicationValue` below asserts one from the other.
type ApplicationShapeMatches = Types.Equals<
  Types.DeepMutable<typeof ApplicationShape.Type>,
  Application
>;
true satisfies ApplicationShapeMatches;

/**
 * Validates with `shape` but hands back the parsed object itself rather than
 * a rebuilt one, so fields the CLI doesn't model survive in their original
 * order and `--json` output stays byte-identical. A failure keeps `shape`'s
 * own issue, so the error names the field that didn't match.
 */
function keptAsParsed<A>(shape: Schema.ConstraintDecoder<unknown>, expected: string) {
  const decode = SchemaParser.decodeUnknownEffect(shape);
  return Schema.declareConstructor<A>()(
    [],
    () => (u, _ast, options) => Effect.as(decode(u, options), u as A),
    { expected },
  );
}

const ApplicationValue = keptAsParsed<Application>(ApplicationShape, "Application");

const ApplicationList = Schema.Array(ApplicationValue);

/**
 * A keyless application claimed into the account. `instances` may be missing:
 * a sparse response must not turn a claim that succeeded server-side into a
 * failure.
 */
export type ClaimedApplication = Omit<Application, "instances"> & {
  readonly instances?: Application["instances"];
};

const SparseApplicationShape = Schema.Struct({
  application_id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  instances: Schema.optionalKey(ApplicationShape.fields.instances),
});

const ClaimedApplicationValue = keptAsParsed<ClaimedApplication>(
  SparseApplicationShape,
  "ClaimedApplication",
);

/**
 * A create response. Only the ID is required; `clerk link` links the
 * instances it carries.
 */
export type CreatedApplication = ClaimedApplication;

const CreatedApplicationValue = keptAsParsed<CreatedApplication>(
  SparseApplicationShape,
  "CreatedApplication",
);

const JsonObject = Schema.Record(Schema.String, Schema.Unknown);

/**
 * An instance's config document. Any object is accepted and kept as parsed,
 * so `config pull` prints the fields in the order the API sent them.
 */
const InstanceConfigValue = keptAsParsed<Record<string, unknown>>(JsonObject, "InstanceConfig");

/**
 * An instance's config schema, checked only for being an object.
 */
const InstanceConfigSchemaValue = keptAsParsed<InstanceConfigSchema>(
  JsonObject,
  "InstanceConfigSchema",
);

/**
 * An application's domains. Only the fields `clerk deploy status` branches on
 * are checked; the rest is kept as parsed.
 */
const ApplicationDomainList = keptAsParsed<ListApplicationDomainsResponse>(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        is_satellite: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  }),
  "ListApplicationDomainsResponse",
);

/**
 * A created production instance. Only the fields `clerk deploy` branches on
 * are checked: the ID, and whether Clerk returned a domain yet.
 */
const ProductionInstanceValue = keptAsParsed<ProductionInstanceResponse>(
  Schema.Struct({
    id: Schema.String,
    active_domain: Schema.NullOr(
      Schema.Struct({ id: Schema.String, name: Schema.String, frontend_api_url: Schema.String }),
    ),
  }),
  "ProductionInstanceResponse",
);

const DomainStatusValue = keptAsParsed<DomainStatusResponse>(
  Schema.Struct({ status: Schema.String }),
  "DomainStatusResponse",
);

// The trigger's response is not read, only checked for being an object.
const TriggerDNSCheckValue = keptAsParsed<TriggerDNSCheckResponse>(
  JsonObject,
  "TriggerDNSCheckResponse",
);

/**
 * An instance's OAuth application settings, checked only for being an object
 * and kept as parsed, so every switch PLAPI sends is reported.
 */
const OAuthApplicationSettingsValue = keptAsParsed<OAuthApplicationSettings>(
  JsonObject,
  "OAuthApplicationSettings",
);

// Only the fields `clerk agents mcp` reads unconditionally are checked; the
// owner IDs are read for being set, and the rest is kept as parsed.
const OAuthResourceShape = Schema.Struct({
  id: Schema.String,
  uri: Schema.String,
  name: Schema.String,
  mcp_server: Schema.Boolean,
  scopes: Schema.Array(Schema.String),
});

const OAuthResourceValue = keptAsParsed<OAuthResource>(OAuthResourceShape, "OAuthResource");

const OAuthResourcePage = keptAsParsed<{ data: OAuthResource[]; total_count: number }>(
  Schema.Struct({ data: Schema.Array(OAuthResourceShape), total_count: Schema.Number }),
  "OAuthResourceList",
);

const OAUTH_RESOURCES_PAGE_SIZE = 100;

const NativeSettingsValue = Schema.Struct({
  object: Schema.Literal("native_settings"),
  api_enabled: Schema.Boolean,
});

const IOSApplicationValue = Schema.Struct({
  object: Schema.Literal("ios_application"),
  id: Schema.String,
  app_id_prefix: Schema.String,
  bundle_id: Schema.String,
});

const AndroidApplicationValue = Schema.Struct({
  object: Schema.Literal("android_application"),
  id: Schema.String,
  namespace: Schema.String,
  package_name: Schema.String,
  fingerprints: Schema.Array(Schema.String),
});

// Fail to compile when the native schemas and the types above drift apart.
true satisfies Types.Equals<Types.DeepMutable<typeof NativeSettingsValue.Type>, NativeSettings>;
true satisfies Types.Equals<Types.DeepMutable<typeof IOSApplicationValue.Type>, IOSApplication>;
true satisfies Types.Equals<
  Types.DeepMutable<typeof AndroidApplicationValue.Type>,
  AndroidApplication
>;

/**
 * Decode `value` with `schema`, rebuilding it from the checked fields only,
 * or fail naming `resource`.
 */
const decodeResource = <A>(schema: Schema.Decoder<A>, resource: string, value: unknown) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(() => new PlapiUnexpectedResponseError({ resource })),
  );

/**
 * Options for writing an instance's config document.
 */
export interface InstanceConfigWriteOptions {
  /** Allow changes that delete resources rather than reset them to defaults. */
  readonly destructive?: boolean;
  /** Validate the write server-side without applying it. */
  readonly dryRun?: boolean;
  /** Only apply the write if the document is still at this version. */
  readonly ifMatch?: string;
}

/**
 * Failures from obtaining the bearer token for a PLAPI request.
 */
type PlapiAuthError =
  | AuthRequiredError
  | InvalidKeyFormatError
  | CredentialStoreError
  | TokenExchangeError;

/**
 * Every failure a PLAPI call on this client can produce.
 */
export type PlapiFailure =
  | PlapiAuthError
  | PlapiRequestError
  | PlapiResponseError
  | PlapiUnexpectedResponseError
  | HttpClientError.HttpClientError;

/**
 * Authenticated access to the Platform API.
 */
export class Plapi extends Context.Service<Plapi>()("clerk-cli/lib/Plapi", {
  make: Effect.gen(function* () {
    const environment = yield* Environment;
    const credentials = yield* Credentials;
    const log = yield* Log;
    const client = (yield* ClerkHttpClient).client("plapi");
    const target = `env=${environment.envName}, target=${environment.plapiBaseUrl}`;

    // `CLERK_PLATFORM_API_KEY` if set, else the stored OAuth token.
    const authToken = Effect.gen(function* () {
      if (Option.isSome(environment.platformApiKey)) {
        const key = environment.platformApiKey.value;
        yield* validateKeyPrefix(key, "ak_");
        yield* log.debug(`plapi: using CLERK_PLATFORM_API_KEY for auth (${target})`);
        return key;
      }

      const oauthToken = yield* credentials.validToken;
      if (Option.isSome(oauthToken)) {
        yield* log.debug(`plapi: using OAuth token from credential store for auth (${target})`);
        return oauthToken.value;
      }

      return yield* new AuthRequiredError({
        reason: "not_logged_in",
        message: "Not authenticated. Run `clerk auth login` or set CLERK_PLATFORM_API_KEY",
        docsUrl: "https://clerk.com/docs/guides/development/clerk-environment-variables",
      });
    });

    // Debug logging lives in ClerkHttpClient; don't add it here.
    const request = Effect.fn("Plapi.request")(function* <A>(
      method: "GET" | "POST" | "PATCH" | "PUT",
      path: string,
      schema: Schema.Decoder<A>,
      options: {
        readonly query?: Record<string, string | ReadonlyArray<string>>;
        readonly body?: unknown;
        readonly headers?: Record<string, string>;
      } = {},
    ) {
      const target = new URL(path, environment.plapiBaseUrl);
      for (const [key, value] of Object.entries(options.query ?? {})) {
        // An array repeats the parameter once per value.
        for (const item of typeof value === "string" ? [value] : value) {
          target.searchParams.append(key, item);
        }
      }
      // A string URL keeps the query on `request.url`, so the debug line
      // shows it.
      const url = target.toString();
      const token = yield* authToken;
      const base = HttpClientRequest.make(method)(url).pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.acceptJson,
        HttpClientRequest.setHeaders(options.headers ?? {}),
      );
      const response = yield* client.execute(
        options.body === undefined ? base : HttpClientRequest.bodyJsonUnsafe(base, options.body),
      );
      if (!isOkStatus(response)) {
        return yield* new PlapiRequestError({
          status: response.status,
          body: yield* response.text,
          url,
        });
      }
      return yield* Schema.decodeUnknownEffect(schema)(yield* response.json).pipe(
        Effect.mapError(
          (error) =>
            new PlapiResponseError({
              url,
              detail: SchemaIssue.makeFormatterDefault()(error.issue),
            }),
        ),
      );
    });

    // An empty list sends no `keys` parameter.
    const configKeys = (keys?: ReadonlyArray<string>) => {
      const split = splitConfigKeys(keys);
      return split.length ? split : undefined;
    };

    // Typed calls run the SDK's Platform operations (see lib/distilled.ts) and
    // decode the response with the CLI's own schema.
    const call = Effect.fn("Plapi.call")(function* <A>(
      operation: Effect.Effect<unknown, unknown, Platform.ClerkPlatformOpContext>,
      schema: Schema.Decoder<A>,
    ) {
      const token = yield* authToken;
      const { body, url } = yield* runOperation(operation, {
        client,
        credentials: platformFromApiKey({
          apiKey: Redacted.make(token),
          apiBaseUrl: environment.plapiBaseUrl,
        }),
        onFailure: ({ status, body, url }) => new PlapiRequestError({ status, body, url }),
        onUnexpected: (url) =>
          new PlapiResponseError({ url, detail: "The response body could not be read" }),
      });
      const value = yield* Effect.try({
        try: () => JSON.parse(body) as unknown,
        catch: () => new PlapiResponseError({ url, detail: "The response body is not JSON" }),
      });
      return yield* Schema.decodeUnknownEffect(schema)(value).pipe(
        Effect.mapError(
          (error) =>
            new PlapiResponseError({
              url,
              detail: SchemaIssue.makeFormatterDefault()(error.issue),
            }),
        ),
      );
    });

    const passthrough = Effect.fn("Plapi.passthrough")(function* (
      method: HttpMethod.HttpMethod,
      path: string,
      body?: string,
    ) {
      const url = `${environment.plapiBaseUrl}${normalizeApiPath(path)}`;
      const token = yield* authToken;
      const base = HttpClientRequest.make(method)(url).pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.acceptJson,
      );
      const response = yield* client.execute(
        body ? HttpClientRequest.bodyText(base, body, "application/json") : base,
      );
      const text = yield* response.text;
      const headers = { ...response.headers };
      if (!isOkStatus(response)) {
        return yield* new PlapiRequestError({ status: response.status, body: text, url, headers });
      }
      return {
        status: response.status,
        headers,
        body: parseJsonOrText(text),
        rawBody: text,
      } satisfies PassthroughResponse;
    });

    const listApplications = call(Platform.listApplications({}), ApplicationList).pipe(
      Effect.withSpan("Plapi.listApplications"),
    );

    const createApplication = Effect.fn("Plapi.createApplication")(function* (name: string) {
      return yield* request("POST", "/v1/platform/applications", CreatedApplicationValue, {
        body: { name, from_source: CLI_FROM_SOURCE },
      });
    });

    const fetchApplication = Effect.fn("Plapi.fetchApplication")(function* (
      applicationId: string,
      options?: { readonly includeSecretKeys?: boolean },
    ) {
      return yield* call(
        Platform.getApplication({
          applicationID: applicationId,
          include_secret_keys: options?.includeSecretKeys ?? true,
        }),
        ApplicationValue,
      );
    });

    const claimApplication = Effect.fn("Plapi.claimApplication")(function* (
      token: string,
      name: string,
    ) {
      return yield* call(
        Platform.claimAccountlessApplication({ token, name }),
        ClaimedApplicationValue,
      );
    });

    const instanceConfigPath = (applicationId: string, instanceId: string) =>
      `/v1/platform/applications/${applicationId}/instances/${instanceId}/config`;

    const fetchInstanceConfig = Effect.fn("Plapi.fetchInstanceConfig")(function* (
      applicationId: string,
      instanceId: string,
      keys?: ReadonlyArray<string>,
    ) {
      return yield* call(
        Platform.getConfig({
          applicationID: applicationId,
          envOrInsID: instanceId,
          keys: configKeys(keys),
        }),
        InstanceConfigValue,
      );
    });

    const fetchInstanceConfigSchema = Effect.fn("Plapi.fetchInstanceConfigSchema")(function* (
      applicationId: string,
      instanceId: string,
      keys?: ReadonlyArray<string>,
    ) {
      return yield* call(
        Platform.getConfigSchema({
          applicationID: applicationId,
          envOrInsID: instanceId,
          keys: configKeys(keys),
        }),
        InstanceConfigSchemaValue,
      );
    });

    const createProductionInstance = Effect.fn("Plapi.createProductionInstance")(function* (
      applicationId: string,
      params: CreateProductionInstanceParams,
    ) {
      return yield* call(
        Platform.createInstance({ applicationID: applicationId, ...params }),
        ProductionInstanceValue,
      );
    });

    const listApplicationDomains = Effect.fn("Plapi.listApplicationDomains")(function* (
      applicationId: string,
    ) {
      return yield* call(
        Platform.listApplicationDomains({ applicationID: applicationId }),
        ApplicationDomainList,
      );
    });

    const getApplicationDomainStatus = Effect.fn("Plapi.getApplicationDomainStatus")(function* (
      applicationId: string,
      domainIdOrName: string,
    ) {
      return yield* call(
        Platform.getApplicationDomainStatus({
          applicationID: applicationId,
          domainIDOrName: domainIdOrName,
        }),
        DomainStatusValue,
      );
    });

    const triggerApplicationDomainDNSCheck = Effect.fn("Plapi.triggerApplicationDomainDNSCheck")(
      function* (applicationId: string, domainIdOrName: string) {
        return yield* call(
          Platform.triggerDNSCheck({
            applicationID: applicationId,
            domainIDOrName: domainIdOrName,
          }),
          TriggerDNSCheckValue,
        );
      },
    );

    const getNativeSettings = Effect.fn("Plapi.getNativeSettings")(function* (
      applicationId: string,
      instanceId: string,
    ) {
      const value = yield* call(
        Platform.getNativeSettings({ applicationID: applicationId, envOrInsID: instanceId }),
        Schema.Unknown,
      );
      return yield* decodeResource(NativeSettingsValue, "Native API settings", value);
    });

    const listIOSApplications = Effect.fn("Plapi.listIOSApplications")(function* (
      applicationId: string,
      instanceId: string,
    ) {
      const value = yield* call(
        Platform.listIOSApplications({ applicationID: applicationId, envOrInsID: instanceId }),
        Schema.Unknown,
      );
      const apps = yield* decodeResource(Schema.Array(Schema.Unknown), "iOS registrations", value);
      return yield* Effect.forEach(apps, (app) =>
        decodeResource(IOSApplicationValue, "iOS registration", app),
      );
    });

    const enableNativeApi = Effect.fn("Plapi.enableNativeApi")(function* (
      applicationId: string,
      instanceId: string,
    ) {
      const value = yield* call(
        Platform.updateNativeSettings({
          applicationID: applicationId,
          envOrInsID: instanceId,
          api_enabled: true,
        }),
        Schema.Unknown,
      );
      return yield* decodeResource(NativeSettingsValue, "Native API settings", value);
    });

    const createIOSApplication = Effect.fn("Plapi.createIOSApplication")(function* (
      applicationId: string,
      instanceId: string,
      params: { readonly app_id_prefix: string; readonly bundle_id: string },
      idempotencyKey: string,
    ) {
      const value = yield* call(
        Platform.createIOSApplication({
          applicationID: applicationId,
          envOrInsID: instanceId,
          ...params,
          idempotencyKey,
        }),
        Schema.Unknown,
      );
      return yield* decodeResource(IOSApplicationValue, "iOS registration", value);
    });

    const listAndroidApplications = Effect.fn("Plapi.listAndroidApplications")(function* (
      applicationId: string,
      instanceId: string,
    ) {
      const value = yield* call(
        Platform.listAndroidApplications({ applicationID: applicationId, envOrInsID: instanceId }),
        Schema.Unknown,
      );
      const apps = yield* decodeResource(
        Schema.Array(Schema.Unknown),
        "Android registrations",
        value,
      );
      return yield* Effect.forEach(apps, (app) =>
        decodeResource(AndroidApplicationValue, "Android registration", app),
      );
    });

    const createAndroidApplication = Effect.fn("Plapi.createAndroidApplication")(function* (
      applicationId: string,
      instanceId: string,
      params: {
        readonly namespace: "android_app";
        readonly package_name: string;
        readonly fingerprints: ReadonlyArray<string>;
      },
      idempotencyKey: string,
    ) {
      const value = yield* call(
        Platform.createAndroidApplication({
          applicationID: applicationId,
          envOrInsID: instanceId,
          ...params,
          fingerprints: [...params.fingerprints],
          idempotencyKey,
        }),
        Schema.Unknown,
      );
      return yield* decodeResource(AndroidApplicationValue, "Android registration", value);
    });

    const fetchOAuthApplicationSettings = Effect.fn("Plapi.fetchOAuthApplicationSettings")(
      function* (applicationId: string, instanceId: string) {
        return yield* call(
          Platform.getOAuthApplicationSettings({
            applicationID: applicationId,
            envOrInsID: instanceId,
          }),
          OAuthApplicationSettingsValue,
        );
      },
    );

    const patchOAuthApplicationSettings = Effect.fn("Plapi.patchOAuthApplicationSettings")(
      function* (
        applicationId: string,
        instanceId: string,
        patch: Partial<OAuthApplicationSettings>,
      ) {
        return yield* call(
          Platform.updateOAuthApplicationSettings({
            applicationID: applicationId,
            envOrInsID: instanceId,
            ...patch,
          }),
          OAuthApplicationSettingsValue,
        );
      },
    );

    const listOAuthResources = Effect.fn("Plapi.listOAuthResources")(function* (
      applicationId: string,
      instanceId: string,
    ) {
      const resources: OAuthResource[] = [];
      for (;;) {
        const page = yield* call(
          Platform.listOAuthResources({
            applicationID: applicationId,
            envOrInsID: instanceId,
            limit: OAUTH_RESOURCES_PAGE_SIZE,
            offset: resources.length,
          }),
          OAuthResourcePage,
        );
        resources.push(...page.data);
        if (!page.data.length || resources.length >= page.total_count) return resources;
      }
    });

    const createOAuthResource = Effect.fn("Plapi.createOAuthResource")(function* (
      applicationId: string,
      instanceId: string,
      params: { readonly uri: string; readonly name: string; readonly mcp_server: boolean },
    ) {
      return yield* call(
        Platform.createOAuthResource({
          applicationID: applicationId,
          envOrInsID: instanceId,
          ...params,
        }),
        OAuthResourceValue,
      );
    });

    const updateOAuthResource = Effect.fn("Plapi.updateOAuthResource")(function* (
      applicationId: string,
      instanceId: string,
      resourceId: string,
      params: { readonly mcp_server: boolean },
    ) {
      return yield* call(
        Platform.updateOAuthResource({
          applicationID: applicationId,
          envOrInsID: instanceId,
          oauthResourceID: resourceId,
          ...params,
        }),
        OAuthResourceValue,
      );
    });

    const sendInstanceConfig = (
      method: "PATCH" | "PUT",
      applicationId: string,
      instanceId: string,
      config: Record<string, unknown>,
      options: InstanceConfigWriteOptions = {},
    ) =>
      request(method, instanceConfigPath(applicationId, instanceId), InstanceConfigValue, {
        query: {
          ...(options.destructive ? { destructive: "true" } : {}),
          ...(options.dryRun ? { dry_run: "true" } : {}),
        },
        body: config,
        headers: options.ifMatch ? { "If-Match": options.ifMatch } : {},
      });

    const patchInstanceConfig = Effect.fn("Plapi.patchInstanceConfig")(function* (
      applicationId: string,
      instanceId: string,
      config: Record<string, unknown>,
      options?: InstanceConfigWriteOptions,
    ) {
      return yield* sendInstanceConfig("PATCH", applicationId, instanceId, config, options);
    });

    const putInstanceConfig = Effect.fn("Plapi.putInstanceConfig")(function* (
      applicationId: string,
      instanceId: string,
      config: Record<string, unknown>,
      options?: InstanceConfigWriteOptions,
    ) {
      return yield* sendInstanceConfig("PUT", applicationId, instanceId, config, options);
    });

    return {
      /**
       * `method` on `path` (normalized under `/v1`) with `body`, a JSON
       * string, sent as is, answering the whole response, as
       * `clerk api --platform` prints it. A non-ok response fails with its
       * headers kept.
       */
      passthrough,
      listApplications,
      createApplication,
      /**
       * Fetch one application, including its instances' secret keys unless
       * `includeSecretKeys` is `false`.
       */
      fetchApplication,
      /**
       * Claim the keyless application behind `token` into the account.
       */
      claimApplication,
      /**
       * Fetch an instance's config document, limited to the top-level `keys`
       * when given (comma-separated values are split).
       */
      fetchInstanceConfig,
      /**
       * Fetch the JSON schema of an instance's config document, limited to
       * the top-level `keys` when given.
       */
      fetchInstanceConfigSchema,
      /**
       * Create an application's production instance on `params.domain`,
       * cloned from `params.clone_instance_id`. One that already exists
       * answers 409 `production_instance_exists`.
       */
      createProductionInstance,
      /**
       * List an application's domains.
       */
      listApplicationDomains,
      /**
       * Read a domain's aggregate and per-component (DNS, SSL, email DNS,
       * proxy) verification status.
       */
      getApplicationDomainStatus,
      /**
       * Start a server-side DNS check for a domain. A check already running
       * answers 409 `conflict`.
       */
      triggerApplicationDomainDNSCheck,
      /**
       * Read an instance's Native API settings.
       */
      getNativeSettings,
      /**
       * List the iOS applications registered on an instance.
       */
      listIOSApplications,
      /**
       * Turn on an instance's Native API, returning the resulting settings.
       */
      enableNativeApi,
      /**
       * Register an iOS application (App ID Prefix and Bundle ID) on an
       * instance. A retry with the same `idempotencyKey` within the server's
       * window replays the original response instead of registering twice.
       */
      createIOSApplication,
      /**
       * List the Android applications registered on an instance.
       */
      listAndroidApplications,
      /**
       * Register an Android application (package name and signing
       * certificate fingerprints) on an instance. A retry with the same
       * `idempotencyKey` within the server's window replays the original
       * response instead of registering twice.
       */
      createAndroidApplication,
      /**
       * Read an instance's OAuth application settings.
       */
      fetchOAuthApplicationSettings,
      /**
       * Merge `patch` into an instance's OAuth application settings,
       * returning the resulting settings.
       */
      patchOAuthApplicationSettings,
      /**
       * Every OAuth resource on an instance, read a page at a time until
       * `total_count` resources have arrived or a page comes back empty.
       */
      listOAuthResources,
      /**
       * Register a URL as an OAuth resource on an instance.
       */
      createOAuthResource,
      /**
       * Update an instance's OAuth resource, such as marking it as an MCP
       * server.
       */
      updateOAuthResource,
      /**
       * Merge `config` into an instance's config document, returning the
       * resulting document.
       */
      patchInstanceConfig,
      /**
       * Replace an instance's config document with `config`, returning the
       * resulting document.
       */
      putInstanceConfig,
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<
    Plapi,
    never,
    ClerkHttpClient | Credentials | Environment | Log
  > = Layer.effect(this, this.make);
}
