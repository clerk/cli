import { createPublicKey } from "node:crypto";
import { z } from "zod";
import { resolveBapiSecretKey } from "../../lib/bapi-command.ts";
import { bapiRequest } from "../../lib/bapi.ts";
import { shellQuote } from "../../lib/cli-invocation.ts";
import {
  CliError,
  ERROR_CODE,
  throwUsageError,
  throwUserAbort,
  withApiContext,
} from "../../lib/errors.ts";
import { log } from "../../lib/log.ts";
import { MULTIPLE_KEY_MINIMUMS as minimums } from "../../lib/pinned-keys.ts";
import { confirm } from "../../lib/prompts.ts";
import { isAgent } from "../../mode.ts";

export type Options = {
  app?: string;
  instance?: string;
  secretKey?: string;
  json?: boolean;
  dryRun?: boolean;
  yes?: boolean;
};

type Action = "promote" | "rollback" | "revoke";

const guide = "https://clerk.com/docs/guides/sessions/signing-keys";
const warnings = {
  promote:
    "Before switching, deploy both keys to every pinned or external verifier. Check cookie size and replace long-lived tokens before revocation.",
  rollback:
    "Before rolling back, restore the RSA-2048 public key in every pinned verifier and redeploy. Keep both keys while existing tokens expire.",
  revoke:
    "Revocation is permanent. You cannot roll back. Replace old M2M and JWT template tokens and remove the retired key from pinned verifiers.",
};

const keyId = z.string().regex(/^jwk_[a-zA-Z0-9]+$/);
const signingKey = z.object({
  id: keyId,
  kid: z.string(),
  algorithm: z.string(),
  public_key: z.string(),
  status: z.string(),
  signing_started_at: z.number().nullish(),
  signing_stopped_at: z.number().nullish(),
  created_at: z.number().optional(),
});
const keyList = z.object({ data: z.array(signingKey), total_count: z.number() });

function keySize(key: z.infer<typeof signingKey>) {
  if (key.algorithm !== "RS256") return null;
  try {
    const publicKey = createPublicKey(key.public_key);
    return publicKey.asymmetricKeyType === "rsa"
      ? (publicKey.asymmetricKeyDetails?.modulusLength ?? null)
      : null;
  } catch {
    return null;
  }
}

async function readKeys(options: Options) {
  if (options.secretKey && (options.app || options.instance)) {
    throwUsageError("Use --secret-key alone or select an application and instance.");
  }
  if (options.instance && !options.app && process.env.CLERK_SECRET_KEY) {
    throwUsageError(
      "Pass --app with --instance or unset CLERK_SECRET_KEY to target a linked instance.",
    );
  }
  const secretKey = await resolveBapiSecretKey(options);
  const response = await withApiContext(
    bapiRequest({ method: "GET", path: "/signing_keys", secretKey }),
    "Failed to list signing keys",
  );
  const result = keyList.safeParse(response.body);
  if (!result.success || result.data.total_count !== result.data.data.length) {
    throw new CliError("Expected a complete list of signing keys from the Backend API.", {
      code: ERROR_CODE.BAPI_UNEXPECTED_RESPONSE,
    });
  }
  const keys = result.data.data.map((key) => ({ ...key, size_bits: keySize(key) }));
  const active = keys.find((key) => key.status === "signing");
  const other = keys.find((key) => key.status === "verify_only");
  const actions: Action[] = [];
  if (keys.length === 2 && active && other) {
    if (active.size_bits === 2048 && other.size_bits === 3072) actions.push("promote");
    if (active.size_bits === 3072 && other.size_bits === 2048 && other.signing_stopped_at != null) {
      actions.push("rollback", "revoke");
    }
  }
  return { secretKey, keys, other, actions };
}

export async function list(options: Options): Promise<void> {
  const { keys, other, actions } = await readKeys(options);
  if (options.json || isAgent()) {
    log.data(
      JSON.stringify(
        {
          data: keys,
          upgrade_available: actions.includes("promote"),
          revocation_schedule: actions.includes("revoke") ? "unknown" : null,
          actions: actions.map((action) => ({
            action,
            key_id: other?.id,
            warning: warnings[action],
          })),
          minimum_backend_for_multiple_pinned_keys: minimums,
          guide,
        },
        null,
        2,
      ),
    );
    return;
  }
  if (!keys.length) {
    log.data("No signing keys found.");
    return;
  }
  log.data("ID  Algorithm (size)  Status  JWT kid");
  for (const key of keys) {
    const size = key.size_bits ? ` (${key.size_bits}-bit)` : "";
    log.data(`${key.id}  ${key.algorithm}${size}  ${key.status}  ${key.kid}`);
  }
  log.info(
    `Multiple pinned keys require @clerk/backend ${minimums.core_3}+ (Core 3) or ${minimums.core_2}+ (Core 2).`,
  );
  if (actions.includes("revoke"))
    log.info("The Backend API does not report a scheduled revocation date.");
  if (!actions.length) log.info("No signing key changes available.");
  const target = [
    options.app && `--app ${shellQuote(options.app)}`,
    options.instance && `--instance ${shellQuote(options.instance)}`,
    options.secretKey && "--secret-key <key>",
  ]
    .filter(Boolean)
    .join(" ");
  for (const action of actions)
    log.info(`clerk signing-keys ${action} ${other?.id} --dry-run ${target}`.trim());
  log.info(`Use --json for public keys. ${guide}`);
}

export async function move(action: Action, id: string, options: Options): Promise<void> {
  if (!keyId.safeParse(id).success)
    throwUsageError("Use the jwk_ ID from clerk signing-keys list, not the token kid.");
  if (isAgent() && !options.dryRun && !options.yes) {
    throwUsageError(`${warnings[action]} Preview with --dry-run and pass --yes to confirm.`, guide);
  }
  const { secretKey, other, actions } = await readKeys(options);
  if (!other || other.id !== id || !actions.includes(action)) {
    throw new CliError(
      `Cannot ${action} ${id}. Run clerk signing-keys list to check available actions.`,
      { code: ERROR_CODE.SIGNING_KEY_ACTION_UNAVAILABLE, docsUrl: guide },
    );
  }
  const json = options.json || isAgent();
  const path = `/signing_keys/${id}/${action}`;
  const instanceId = other.kid.split(":")[0];
  if (options.dryRun) {
    if (json) {
      log.data(
        JSON.stringify(
          {
            dry_run: true,
            action,
            key_id: id,
            instance_id: instanceId,
            kid: other.kid,
            warning: warnings[action],
            guide,
          },
          null,
          2,
        ),
      );
      return;
    }
    log.info(`[dry-run] POST /v1${path} on instance ${instanceId}`);
    log.warn(warnings[action]);
    return;
  }
  if (!options.yes) {
    log.warn(warnings[action]);
    if (
      !(await confirm({
        message: `Proceed with ${action} for ${id} on instance ${instanceId}?`,
        default: false,
      }))
    ) {
      throwUserAbort();
    }
  }
  const response = await withApiContext(
    bapiRequest({ method: "POST", path, secretKey }),
    `Failed to ${action} signing key ${id}`,
  );
  const result = signingKey.safeParse(response.body);
  if (
    !result.success ||
    result.data.id !== id ||
    result.data.status !== (action === "revoke" ? "revoked" : "signing")
  ) {
    throw new CliError(
      "Could not confirm the change. Check clerk signing-keys list before retrying.",
      { code: ERROR_CODE.BAPI_UNEXPECTED_RESPONSE },
    );
  }
  if (json) {
    log.data(JSON.stringify(result.data, null, 2));
    return;
  }
  log.success(`${id} is now ${result.data.status}.`);
}
