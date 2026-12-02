import { join } from "node:path";
import { mkdir, unlink } from "node:fs/promises";
import { getBapiBaseUrl } from "./environment.ts";
import { detectPublishableKeyName, detectSecretKeyName, detectEnvFile } from "./framework.ts";
import { parseEnvFile, mergeEnvVars, serializeEnvFile } from "./dotenv.ts";
import { BapiError } from "./errors.ts";
import { loggedFetch } from "./fetch.ts";
import { ensureGitignoreEntry } from "./git.ts";
import { log } from "./log.ts";

const BREADCRUMB_DIR = ".clerk";
const BREADCRUMB_FILE = "keyless.json";
const CREATE_TIMEOUT_MS = 15_000;

/**
 * Attribution written to `applications.from_source` for apps `clerk init`
 * creates. Data reads it as `from_source` to count CLI onboarding. Automated
 * runs (agent evals, CI) should set `CLERK_ACCOUNTLESS_SOURCE` (e.g. `clerk-eval`)
 * to keep their apps out of those metrics. It is an env var rather than a flag so
 * an agent following the public setup prompt never sees it. The backend accepts
 * any value matching `^[a-z0-9._-]{1,36}$` and rejects anything else with a 422.
 */
const DEFAULT_ACCOUNTLESS_SOURCE = "cli";

function accountlessSource(): string {
  const override = process.env.CLERK_ACCOUNTLESS_SOURCE?.trim();
  if (!override) return DEFAULT_ACCOUNTLESS_SOURCE;
  log.debug(`bapi: accountless source=${override} (from CLERK_ACCOUNTLESS_SOURCE)`);
  return override;
}

/**
 * Where a Clerk SDK in keyless mode writes the app it created:
 * `{ publishableKey, secretKey, claimUrl, apiKeysUrl }`.
 */
export const SDK_KEYLESS_FILE = [".clerk", ".tmp", "keyless.json"];

interface AccountlessAppResponse {
  publishable_key: string;
  secret_key: string;
  claim_url: string;
}

interface KeylessBreadcrumb {
  claimToken: string;
  createdAt: string;
}

function isKeylessBreadcrumb(value: unknown): value is KeylessBreadcrumb {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as KeylessBreadcrumb).claimToken === "string" &&
    typeof (value as KeylessBreadcrumb).createdAt === "string"
  );
}

/**
 * Application shapes the accountless endpoint can pre-configure at creation
 * time — auth strategies, organizations, and billing are set server-side before
 * the first key is ever used.
 */
export const KEYLESS_TEMPLATES = ["b2b-saas", "b2c-saas", "native", "waitlist"] as const;

export type KeylessTemplate = (typeof KEYLESS_TEMPLATES)[number];

/** Creates an accountless Clerk application via the public BAPI endpoint. */
export async function createAccountlessApp(
  framework?: string,
  template?: KeylessTemplate,
): Promise<AccountlessAppResponse> {
  const url = new URL("/v1/accountless_applications", getBapiBaseUrl());

  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
    ...(framework && { "Clerk-Framework": framework }),
  };

  const body = new URLSearchParams({ source: accountlessSource(), ...(template && { template }) });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CREATE_TIMEOUT_MS);

  let response: Response;
  try {
    response = await loggedFetch(url, {
      tag: "bapi",
      method: "POST",
      headers,
      body: body.toString(),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw await BapiError.fromResponse(response);
  }

  return response.json() as Promise<AccountlessAppResponse>;
}

export async function writeKeysToEnvFile(
  cwd: string,
  keys: { publishableKey: string; secretKey: string },
): Promise<void> {
  const [publishableKeyName, secretKeyName, envFile] = await Promise.all([
    detectPublishableKeyName(cwd),
    detectSecretKeyName(cwd),
    detectEnvFile(cwd),
  ]);

  const targetFile = join(cwd, envFile);
  const existingContent = await Bun.file(targetFile)
    .text()
    .catch(() => "");

  const merged = mergeEnvVars(parseEnvFile(existingContent), {
    [publishableKeyName]: keys.publishableKey,
    [secretKeyName]: keys.secretKey,
  });

  await Bun.write(targetFile, serializeEnvFile(merged));
  log.info(`Environment variables written to ${envFile}`);
}

export function parseClaimToken(claimUrl: string): string {
  // WHATWG URL rejects bare relative paths without a base; use example.invalid (RFC 6761)
  const base = claimUrl.startsWith("http") ? undefined : "https://example.invalid";
  const token = new URL(claimUrl, base).searchParams.get("token");
  if (!token) throw new Error(`No token parameter in claim URL: ${claimUrl}`);
  return token;
}

/**
 * The claim URL a Clerk SDK in keyless mode wrote to `.clerk/.tmp/keyless.json`, already
 * pointed at the right dashboard host, when it is well-formed https. `clerk open` opens it,
 * and the `not_linked` advice recommends `clerk open` only when it exists.
 * `lib/keyless-target.ts` reads the same file, but only for its key pair.
 */
export async function readSdkClaimUrl(cwd: string): Promise<string | undefined> {
  const file = Bun.file(join(cwd, ...SDK_KEYLESS_FILE));
  if (!(await file.exists())) return undefined;

  try {
    const parsed = (await file.json()) as { claimUrl?: unknown };
    const claimUrl = typeof parsed.claimUrl === "string" ? parsed.claimUrl : undefined;
    if (!claimUrl) return undefined;

    // Written by another process, so untrusted input. The browser launcher on Windows runs
    // `cmd /c start "" "<url>"`, so only https goes through, and only as the parsed URL's
    // `href`, which percent-encodes quotes and spaces: no raw `"` can end the argument.
    let url: URL | undefined;
    try {
      url = new URL(claimUrl);
    } catch {
      // fall through: not a URL at all
    }
    if (url?.protocol !== "https:") {
      log.debug(`keyless: ignoring non-https claimUrl in ${SDK_KEYLESS_FILE.join("/")}`);
      return undefined;
    }
    return url.href;
  } catch {
    // A half-written file during an SDK refresh isn't worth failing over.
    return undefined;
  }
}

function breadcrumbPath(cwd: string): string {
  return join(cwd, BREADCRUMB_DIR, BREADCRUMB_FILE);
}

export async function writeKeylessBreadcrumb(cwd: string, claimToken: string): Promise<void> {
  await ensureGitignoreEntry(cwd, BREADCRUMB_DIR + "/");
  await mkdir(join(cwd, BREADCRUMB_DIR), { recursive: true });

  const breadcrumb: KeylessBreadcrumb = {
    claimToken,
    createdAt: new Date().toISOString(),
  };

  await Bun.write(breadcrumbPath(cwd), JSON.stringify(breadcrumb, null, 2) + "\n");
  log.debug(`Wrote accountless breadcrumb to ${BREADCRUMB_DIR}/${BREADCRUMB_FILE}`);
}

export async function readKeylessBreadcrumb(cwd: string): Promise<KeylessBreadcrumb | undefined> {
  try {
    const data: unknown = await Bun.file(breadcrumbPath(cwd)).json();
    if (isKeylessBreadcrumb(data)) return data;
    log.warn("Keyless breadcrumb file has wrong shape; clearing it to allow fresh setup.");
    await clearKeylessBreadcrumb(cwd);
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the breadcrumb with no side effects: no warning, and a malformed file
 * is left in place rather than cleared. For paths that only report state
 * (`doctor`) — repairing on read is `readKeylessBreadcrumb`'s job, and a
 * diagnostic command has no business changing the project it's diagnosing.
 */
export async function peekKeylessBreadcrumb(cwd: string): Promise<KeylessBreadcrumb | undefined> {
  try {
    const data: unknown = await Bun.file(breadcrumbPath(cwd)).json();
    return isKeylessBreadcrumb(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

export async function clearKeylessBreadcrumb(cwd: string): Promise<void> {
  try {
    await unlink(breadcrumbPath(cwd));
    log.debug("Cleared accountless breadcrumb");
  } catch {
    // idempotent
  }
}
