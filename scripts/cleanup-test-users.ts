/**
 * Purge stale test users from the Clerk test application.
 *
 * E2E tests create disposable users with the `+clerk_test@clerkcookie.com`
 * email suffix. When CI runs are cancelled or crash, cleanup doesn't run and
 * users accumulate until the dev instance hits its 100-user quota. This script
 * fetches the dev instance secret key via the Platform API, then lists and
 * deletes any users matching the test email pattern.
 *
 * CI runs share one instance, so only users older than an hour are deleted (a
 * younger one may belong to a run in progress), and rate-limited requests back
 * off for as long as `Retry-After` asks.
 *
 * Required env vars: CLERK_PLATFORM_API_KEY, CLERK_CLI_TEST_APP_ID.
 */

const PLAPI_BASE = process.env.CLERK_PLATFORM_API_URL ?? "https://api.clerk.com";
const BAPI_BASE = process.env.CLERK_BACKEND_API_URL ?? "https://api.clerk.com";
const TEST_EMAIL_SUFFIX = "+clerk_test@clerkcookie.com";
// Longer than the E2E job's 30-minute timeout, so a live run's users survive.
const MIN_USER_AGE_MS = 60 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 60_000;
const DEFAULT_RETRY_OPTIONS = {
  attempts: 5,
  delayMs: 500,
};

type RetryOptions = {
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

type User = {
  id: string;
  created_at: number;
  email_addresses: { email_address: string }[];
};

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetriableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/** `Retry-After` is either a number of seconds or an HTTP date (RFC 9110, section 10.2.3). */
function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  const ms = Number.isNaN(seconds) ? Date.parse(header) - Date.now() : seconds * 1000;
  return Number.isNaN(ms) ? undefined : Math.max(ms, 0);
}

/**
 * Waits as long as the server asks, or exponentially longer per attempt when it
 * doesn't say. The jitter keeps parallel runs from retrying in lockstep.
 */
function retryDelayMs(attempt: number, baseMs: number, retryAfterMs?: number): number {
  const waitMs = retryAfterMs ?? baseMs * 2 ** (attempt - 1);
  return Math.min(waitMs + Math.random() * baseMs, MAX_RETRY_DELAY_MS);
}

async function fetchWithRetry(
  input: string,
  init: RequestInit,
  options: RetryOptions = {},
): Promise<Response> {
  const attempts = options.attempts ?? DEFAULT_RETRY_OPTIONS.attempts;
  const delayMs = options.delayMs ?? DEFAULT_RETRY_OPTIONS.delayMs;
  const wait = options.sleep ?? sleep;
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    let retryAfterMs: number | undefined;
    try {
      const res = await fetch(input, init);
      if (!isRetriableStatus(res.status) || attempt === attempts) {
        return res;
      }
      retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
    } catch (err) {
      lastError = err;
      if (attempt === attempts) throw err;
    }

    await wait(retryDelayMs(attempt, delayMs, retryAfterMs));
  }

  throw lastError instanceof Error ? lastError : new Error("Request failed");
}

export async function plapiGet(
  path: string,
  apiKey: string,
  options?: RetryOptions,
): Promise<unknown> {
  const res = await fetchWithRetry(
    `${PLAPI_BASE}${path}`,
    {
      headers: { Authorization: `Bearer ${apiKey}` },
    },
    options,
  );
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Platform API ${path} failed (${res.status}): ${body}`);
  }
  return res.json();
}

async function bapiGet(path: string, secretKey: string): Promise<unknown> {
  const res = await fetchWithRetry(`${BAPI_BASE}${path}`, {
    headers: { Authorization: `Bearer ${secretKey}` },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Backend API GET ${path} failed (${res.status}): ${body}`);
  }
  return res.json();
}

async function bapiDelete(path: string, secretKey: string): Promise<boolean> {
  const res = await fetchWithRetry(`${BAPI_BASE}${path}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${secretKey}` },
  });
  return res.ok;
}

export function findStaleTestUsers(users: User[], now: number): { id: string; email: string }[] {
  return users.flatMap((user) => {
    const testEmail = user.email_addresses.find((e) => e.email_address.endsWith(TEST_EMAIL_SUFFIX));
    if (!testEmail || !(now - user.created_at > MIN_USER_AGE_MS)) return [];
    return [{ id: user.id, email: testEmail.email_address }];
  });
}

async function main() {
  const platformKey = process.env.CLERK_PLATFORM_API_KEY;
  const appId = process.env.CLERK_CLI_TEST_APP_ID;
  if (!platformKey || !appId) {
    throw new Error("CLERK_PLATFORM_API_KEY and CLERK_CLI_TEST_APP_ID are required");
  }

  // 1. Fetch the app to get the dev instance secret key
  const app = (await plapiGet(
    `/v1/platform/applications/${appId}?include_secret_keys=true`,
    platformKey,
  )) as {
    instances: { environment_type: string; secret_key?: string }[];
  };
  const devInstance = app.instances?.find((i) => i.environment_type === "development");
  if (!devInstance?.secret_key) {
    throw new Error("No development instance secret key found");
  }

  const secretKey = devInstance.secret_key;

  // 2. List users and find test users
  let offset = 0;
  const limit = 100;
  const testUsers: { id: string; email: string }[] = [];

  while (true) {
    const users = (await bapiGet(`/v1/users?limit=${limit}&offset=${offset}`, secretKey)) as User[];

    if (users.length === 0) break;

    testUsers.push(...findStaleTestUsers(users, Date.now()));

    if (users.length < limit) break;
    offset += limit;
  }

  if (testUsers.length === 0) {
    console.log("No stale test users found.");
    return;
  }

  console.log(`Found ${testUsers.length} stale test user(s). Deleting...`);

  let deleted = 0;
  for (const user of testUsers) {
    if (await bapiDelete(`/v1/users/${user.id}`, secretKey)) {
      deleted++;
    } else {
      console.error(`Failed to delete ${user.id} (${user.email})`);
    }
  }

  console.log(`Deleted ${deleted}/${testUsers.length} test users.`);
}

if (import.meta.main) {
  await main();
}
