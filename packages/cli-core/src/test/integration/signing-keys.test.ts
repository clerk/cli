import { expect, test } from "bun:test";
import { createPublicKey } from "node:crypto";
import { clerk, http, MOCK_APP, mockPrompts, useIntegrationTestHarness } from "./lib/harness.ts";

useIntegrationTestHarness();

function publicKey(bits: number) {
  return createPublicKey({
    format: "jwk",
    key: { kty: "RSA", n: Buffer.alloc(bits / 8, 255).toString("base64url"), e: "AQAB" },
  }).export({ format: "pem", type: "spki" });
}

const oldKey = {
  object: "signing_key",
  id: "jwk_old",
  kid: "ins_1",
  algorithm: "RS256",
  public_key: publicKey(2048),
  status: "signing",
  signing_started_at: 1000,
  signing_stopped_at: null,
  created_at: 1000,
};
const newKey = {
  ...oldKey,
  id: "jwk_new",
  kid: "ins_1:jwk_new",
  public_key: publicKey(3072),
  status: "verify_only",
  signing_started_at: null,
};
const active = { ...newKey, status: "signing", signing_started_at: 2000 };
const retired = { ...oldKey, status: "verify_only", signing_stopped_at: 2000 };
const before = { data: [newKey, oldKey], total_count: 2 };
const after = { data: [active, retired], total_count: 2 };
const path = "/v1/signing_keys";
const base = "https://test-bapi.clerk.dev";
const args = ["signing-keys", "--secret-key", "sk_test_dummy"];

test("list resolves the application key through PLAPI and reports rotation readiness", async () => {
  http.mock({
    "/v1/platform/applications/app_1?include_secret_keys=true": MOCK_APP,
    [path]: before,
  });
  const result = await clerk(
    "--mode",
    "agent",
    "signing-keys",
    "list",
    "--app",
    "app_1",
    "--instance",
    "prod",
  );
  expect(http.requests.at(-1)).toMatchObject({ method: "GET", url: base + path });
  expect(JSON.parse(result.stdout)).toMatchObject({
    upgrade_available: true,
    data: [
      { id: "jwk_new", size_bits: 3072, public_key: newKey.public_key },
      { id: "jwk_old", size_bits: 2048 },
    ],
    actions: [{ action: "promote", key_id: "jwk_new" }],
    minimum_backend_for_multiple_pinned_keys: { core_2: "2.36.0", core_3: "3.38.0" },
  });
  expect(result.stdout).not.toContain("sk_live");
});

test("human output shows available actions and never guesses a revocation date", async () => {
  http.mock({ [path]: after });
  const result = await clerk("--mode", "human", ...args, "list");
  expect(result.stdout).toContain("3072-bit");
  expect(result.stderr).toContain("rollback jwk_old");
  expect(result.stderr).toContain("revoke jwk_old");
  expect(result.stderr).toContain("does not report");
  expect(result.stderr).not.toContain("sk_test_dummy");
  expect(result.stdout).not.toContain("BEGIN PUBLIC KEY");
});

test("the next command keeps the explicit application and instance", async () => {
  http.mock({
    "/v1/platform/applications/app_1?include_secret_keys=true": MOCK_APP,
    [path]: before,
  });
  const result = await clerk(
    "--mode",
    "human",
    "signing-keys",
    "list",
    "--app",
    "app_1",
    "--instance",
    "prod",
  );
  expect(result.stderr).toContain("promote jwk_new --dry-run --app 'app_1' --instance 'prod'");
  expect(result.stdout).not.toContain("--dry-run");
});

test("an unknown status can be inspected but offers no actions", async () => {
  http.mock({ [path]: { data: [oldKey, { ...newKey, status: "pending" }], total_count: 2 } });
  const result = await clerk(...args, "list", "--json");
  expect(JSON.parse(result.stdout)).toMatchObject({ upgrade_available: false, actions: [] });
});

test.each([
  { action: "promote", list: before, key: active },
  { action: "rollback", list: after, key: oldKey },
  { action: "revoke", list: after, key: { ...retired, status: "revoked" } },
])("$action uses the key ID, not the public kid", async ({ action, list, key }) => {
  const post = `${path}/${key.id}/${action}`;
  http.mock({ [path]: list, [post]: key });
  const result = await clerk("--mode", "agent", ...args, action, key.id, "--yes");
  expect(http.requests).toEqual([
    { method: "GET", url: base + path, body: null },
    { method: "POST", url: base + post, body: null },
  ]);
  expect(JSON.parse(result.stdout)).toMatchObject({ id: key.id, status: key.status });
});

test("dry run checks the current state without sending a mutation", async () => {
  http.mock({ [path]: after });
  const result = await clerk("--mode", "agent", ...args, "revoke", retired.id, "--dry-run");
  expect(JSON.parse(result.stdout)).toMatchObject({
    dry_run: true,
    warning: expect.stringContaining("permanent"),
  });
  expect(http.requests).toHaveLength(1);
});

test("an agent needs explicit confirmation before writing", async () => {
  const result = await clerk.raw("--mode", "agent", ...args, "promote", newKey.id);
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain("--yes");
  expect(http.requests).toHaveLength(0);
});

test("declining a human confirmation leaves the key alone", async () => {
  mockPrompts.confirm(false);
  http.mock({ [path]: after });
  await clerk("--mode", "human", ...args, "revoke", retired.id);
  expect(http.requests).toHaveLength(1);
});

test("a human can confirm a promotion with JSON output", async () => {
  mockPrompts.confirm(true);
  http.mock({ [path]: before, [`${path}/jwk_new/promote`]: active });
  const result = await clerk("--mode", "human", ...args, "promote", newKey.id, "--json");
  expect(result.stderr).toContain("both keys");
  expect(JSON.parse(result.stdout)).toMatchObject({ id: newKey.id, status: "signing" });
});

test("an incomplete key list blocks changes", async () => {
  http.mock({ [path]: { ...before, total_count: 3 } });
  const result = await clerk.raw("--mode", "agent", ...args, "promote", newKey.id, "--yes");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("bapi_unexpected_response");
  expect(http.requests).toHaveLength(1);
});

test("an unexpected response never reports a successful promotion", async () => {
  http.mock({ [path]: before, [`${path}/jwk_new/promote`]: oldKey });
  const result = await clerk.raw("--mode", "agent", ...args, "promote", newKey.id, "--yes");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("before retrying");
  expect(result.stdout).toBe("");
  expect(http.requests).toHaveLength(2);
});

test.each([
  { action: "promote", id: newKey.id, list: after },
  { action: "rollback", id: newKey.id, list: before },
  { action: "revoke", id: active.id, list: after },
  { action: "revoke", id: newKey.id, list: before },
  { action: "revoke", id: oldKey.id, list: { data: [active], total_count: 1 } },
  { action: "promote", id: newKey.id, list: { data: [oldKey, newKey, retired], total_count: 3 } },
  {
    action: "promote",
    id: newKey.id,
    list: { data: [oldKey, { ...newKey, public_key: "invalid" }], total_count: 2 },
  },
])("rejects unavailable $action for $id", async ({ action, id, list }) => {
  http.mock({ [path]: list });
  const result = await clerk.raw(...args, action, id, "--yes");
  expect(result.exitCode).toBe(1);
  expect(http.requests).toHaveLength(1);
});

test.each(["../users", "ins_1:jwk_new", "jwk_new?x", "jwk_new/revoke"])(
  "rejects invalid key ID %s before sending requests",
  async (id) => {
    const result = await clerk.raw(...args, "promote", id, "--yes");
    expect(result.exitCode).toBe(2);
    expect(http.requests).toHaveLength(0);
  },
);

test("reports a conflicting target instead of ignoring the instance", async () => {
  const result = await clerk.raw(...args, "list", "--instance", "prod");
  expect(result.exitCode).toBe(2);
  expect(http.requests).toHaveLength(0);
});

test("a failed mutation is never retried", async () => {
  http.stub(async (_url, init) =>
    init?.method === "POST"
      ? Response.json(
          { errors: [{ code: "signing_key_already_signing", message: "Key already signing" }] },
          { status: 409 },
        )
      : Response.json(before),
  );
  const result = await clerk.raw(...args, "promote", newKey.id, "--yes");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("Key already signing");
  expect(http.requests).toHaveLength(2);
});
