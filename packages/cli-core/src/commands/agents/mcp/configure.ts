import { log } from "../../../lib/log.ts";
import {
  ApiError,
  CliError,
  ERROR_CODE,
  errorMessage,
  throwUserAbort,
} from "../../../lib/errors.ts";
import { confirm } from "../../../lib/prompts.ts";
import { withSpinner } from "../../../lib/spinner.ts";
import { isHuman } from "../../../mode.ts";
import {
  createOAuthResource,
  patchOAuthApplicationSettings,
  updateOAuthResource,
  type OAuthApplicationSettings,
} from "../../../lib/plapi.ts";
import { mcpResourceName, sameResource } from "./resource-url.ts";
import {
  authorizationServer,
  isLegacyMcpServer,
  mcpBlockers,
  oauthFlags,
  runMcpCommand,
  serverSummary,
  setupPrompt,
  withProviderGuard,
  type AuthorizationServer,
  type McpBlocker,
  type McpInstance,
  type McpOAuthState,
  type McpServerSummary,
  type McpTargetOptions,
} from "./shared.ts";

/**
 * `clerk agents mcp configure`'s options: the target, plus the dry run and
 * confirmation flags `clerk config patch` and the toggles take.
 */
export interface ConfigureOptions extends McpTargetOptions {
  dryRun?: boolean;
  yes?: boolean;
}

type FirstServerSettings = Pick<
  OAuthApplicationSettings,
  "aud_claim_enabled" | "client_id_metadata_documents_advertised"
>;

/**
 * What `clerk agents mcp configure` did, as it reports it.
 */
export interface ConfigureResult {
  application_id: string;
  instance_id: string;
  /**
   * Whether this was a dry run: nothing was written, and the result is what
   * the command would do.
   */
  dry_run: boolean;
  resource_url: string;
  authorization_server: AuthorizationServer;
  /**
   * The registration; `null` on a dry run that would create one.
   */
  mcp_server: McpServerSummary | null;
  configuration: {
    status: "unchanged" | "created" | "marked";
    enabled_settings: string[];
    oauth_settings: Record<string, boolean>;
    blockers: McpBlocker[];
  };
  setup_prompt: string;
  next_steps: string[];
}

// The first MCP server on an instance turns on the two settings MCP clients need, as the
// Dashboard does. PKCE and dynamic client registration are left alone: PKCE is instance-wide
// and may break existing clients, and CIMD is the registration the MCP spec prefers.
function firstServerPatch(settings: OAuthApplicationSettings): FirstServerSettings {
  const patch: FirstServerSettings = {};
  if (!settings.client_id_metadata_documents_advertised) {
    patch.client_id_metadata_documents_advertised = true;
  }
  if (!settings.aud_claim_enabled) patch.aud_claim_enabled = true;
  return patch;
}

/**
 * What turning on each first-server setting changes beyond MCP clients.
 */
const INSTANCE_WIDE_EFFECTS: Record<keyof FirstServerSettings, string> = {
  aud_claim_enabled: "every access token it issues carries an audience claim",
  client_id_metadata_documents_advertised:
    "its authorization server metadata advertises client ID metadata documents, so any client can register with one",
};

function instanceWideWarning(enabled: (keyof FirstServerSettings)[], target: McpInstance): string {
  const effects = enabled.map((setting) => INSTANCE_WIDE_EFFECTS[setting]).join(", and ");
  return `This turns on ${enabled.join(", ")} for every OAuth client on ${target.label}, not only MCP clients: ${effects}.`;
}

const DRY_RUN_STEP = "Run the command again without --dry-run to apply it.";

const SETUP_STEP =
  "Implement the setup_prompt in your MCP server and deploy it at the resource URL.";

function blockerSteps(blockers: McpBlocker[]): string[] {
  if (!blockers.length) return [];
  return [
    `Existing OAuth settings block MCP clients: ${blockers.map(({ setting }) => setting).join(", ")}. \`clerk agents mcp configure\` only turns settings on for the first MCP server; change these on the OAuth applications settings page of the Clerk Dashboard.`,
  ];
}

/**
 * Registers `url` as an MCP server on the instance.
 *
 * This sequence mirrors `configure_mcp_server` in clerk/cloudflare-workers
 * (workers/remote-mcp-server/src/tools/mcp-server.ts), duplicated on purpose so
 * the CLI needs no composite endpoint. A change to either must be made to both.
 * Its `replace_resource_url` and `dry_run` inputs and the hosted discovery
 * check have no counterpart here.
 */
async function configureMcpServer(
  target: McpInstance,
  requested: string,
  { settings, resources }: McpOAuthState,
  { dryRun = false, yes = false }: ConfigureOptions,
): Promise<ConfigureResult> {
  const report = (
    resource: McpServerSummary | null,
    status: ConfigureResult["configuration"]["status"],
    enabled: string[],
    saved: OAuthApplicationSettings,
  ): ConfigureResult => {
    const blockers = mcpBlockers(saved);
    // Report the URL as PLAPI canonicalized it, since that is the audience tokens will carry.
    // A dry run that would create the registration has only the URL as given.
    const uri = resource?.uri ?? requested;
    const writes = status !== "unchanged";
    return {
      application_id: target.applicationId,
      instance_id: target.instanceId,
      dry_run: dryRun,
      resource_url: uri,
      authorization_server: authorizationServer(target, uri),
      mcp_server: resource,
      configuration: {
        status,
        enabled_settings: enabled,
        oauth_settings: oauthFlags(saved),
        blockers,
      },
      setup_prompt: setupPrompt(target, uri),
      next_steps: [
        ...(dryRun && writes ? [DRY_RUN_STEP] : []),
        SETUP_STEP,
        ...blockerSteps(blockers),
      ],
    };
  };

  const existing = resources.find((r) => r.mcp_server && sameResource(r.uri, requested));
  if (existing) return report(serverSummary(existing), "unchanged", [], settings);

  // Refuse unrelated resources before changing first-server settings.
  const conflicting = resources.find((r) => sameResource(r.uri, requested));
  if (conflicting && !isLegacyMcpServer(conflicting)) {
    throw new CliError(
      `${requested} is already registered on this instance as an OAuth resource (${conflicting.id}) that is not marked as an MCP server.`,
      { code: ERROR_CODE.OAUTH_RESOURCE_CONFLICT },
    );
  }

  const legacy = conflicting;

  // The connector counts only marked servers here. This counts legacy Dashboard registrations
  // too, so a second server leaves instance settings alone, except the registration this call
  // marks: marking the instance's only server still makes it the first.
  const others = resources.filter((r) => r !== legacy && (r.mcp_server || isLegacyMcpServer(r)));
  const patch = others.length === 0 ? firstServerPatch(settings) : {};
  const enabled = Object.keys(patch) as (keyof FirstServerSettings)[];
  const { applicationId, instanceId } = target;
  const status = legacy ? "marked" : "created";

  // For a person the warning prints whenever settings would change, even when --yes skips the
  // prompt. Agent mode keeps stderr for its JSON errors; enabled_settings says the same.
  if (enabled.length && isHuman()) log.warn(instanceWideWarning(enabled, target));

  if (dryRun) {
    return report(legacy ? serverSummary(legacy) : null, status, enabled, {
      ...settings,
      ...patch,
    });
  }

  if (enabled.length && isHuman() && !yes) {
    const ok = await confirm({ message: "Proceed?" });
    if (!ok) throwUserAbort();
  }

  return withSpinner(`Configuring ${requested} on ${target.label}...`, async () => {
    // Settings first: both switches are idempotent and wanted for the first server, so a
    // failed create or marker update is safe to retry. Otherwise a server could be left
    // without discovery or audience settings and no retry path.
    const saved = enabled.length
      ? await withProviderGuard(
          patchOAuthApplicationSettings(applicationId, instanceId, patch),
          "Failed to update OAuth settings",
        )
      : settings;
    // A failure past this point leaves the settings changed, so the error says so.
    const failure = `Failed to ${legacy ? "mark the OAuth resource as an MCP server" : "register the OAuth resource"}${
      enabled.length
        ? ` after turning on ${enabled.join(", ")} for the whole instance, which stay on; run the command again to finish`
        : ""
    }`;
    const resource = await withProviderGuard(
      legacy
        ? updateOAuthResource(applicationId, instanceId, legacy.id, { mcp_server: true })
        : createOAuthResource(applicationId, instanceId, {
            uri: requested,
            name: mcpResourceName(requested),
            mcp_server: true,
          }),
      failure,
    ).catch((error: unknown) => {
      // An API error carries the failure as its context; anything else is wrapped to carry it.
      if (!enabled.length || error instanceof ApiError) throw error;
      throw new CliError(`${failure}: ${errorMessage(error)}`, {
        code: error instanceof CliError ? error.code : undefined,
      });
    });

    return report(serverSummary(resource), status, enabled, saved);
  });
}

function headline(result: ConfigureResult, target: McpInstance): string {
  const url = result.resource_url;
  if (result.dry_run) {
    switch (result.configuration.status) {
      case "created":
        return `[dry-run] Would register ${url} as an MCP server on ${target.label}`;
      case "marked":
        return `[dry-run] Would mark the existing registration of ${url} as an MCP server on ${target.label}`;
      case "unchanged":
        return `[dry-run] ${url} is already registered as an MCP server on ${target.label}; nothing would change`;
    }
  }
  switch (result.configuration.status) {
    case "created":
      return `Registered ${url} as an MCP server on ${target.label}`;
    case "marked":
      return `Marked the existing registration of ${url} as an MCP server on ${target.label}`;
    case "unchanged":
      return `${url} is already registered as an MCP server on ${target.label}; nothing changed`;
  }
}

function printHuman(result: ConfigureResult, target: McpInstance): void {
  const { configuration, authorization_server: server } = result;
  log.success(headline(result, target));
  if (configuration.enabled_settings.length) {
    log.info(
      `${result.dry_run ? "Would enable" : "Enabled"} OAuth settings: ${configuration.enabled_settings.join(", ")}`,
    );
  }
  for (const blocker of configuration.blockers) log.warn(`${blocker.setting}: ${blocker.reason}`);
  log.blank();
  log.info(`Issuer: ${server.issuer ?? "unknown"}`);
  log.info(`Audience: ${server.audience}`);
  log.info(`Protected resource metadata: ${server.protected_resource_metadata_url}`);
  log.blank();
  log.info("Setup prompt for your MCP server:");
  log.info(result.setup_prompt);
  // The setup step is the prompt printed above; only the blocker steps follow it.
  for (const step of blockerSteps(configuration.blockers)) {
    log.blank();
    log.warn(step);
  }
  if (result.dry_run && configuration.status !== "unchanged") {
    log.blank();
    log.info(DRY_RUN_STEP);
  }
}

/**
 * `clerk agents mcp configure <url>`: registers a user's MCP server with Clerk.
 */
export async function configure(url: string, options: ConfigureOptions = {}): Promise<void> {
  await runMcpCommand(url, options, {
    run: async (target, state) => configureMcpServer(target, url, state, options),
    printHuman,
  });
}
