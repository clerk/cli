import { describe, expect, test, vi } from "vitest";
import { clerk, useIntegrationTestHarness } from "../../../test/integration/lib/harness.ts";

const run = vi.hoisted(() => vi.fn(async (_options: unknown) => {}));

vi.mock("./clerk.ts", () => ({ exportClerk: run }));
vi.mock("./auth0.ts", () => ({ exportAuth0: run }));
vi.mock("./firebase.ts", () => ({ exportFirebase: run }));
vi.mock("./workos.ts", () => ({ exportWorkOs: run }));
vi.mock("./supabase.ts", () => ({ exportSupabase: run }));
vi.mock("./authjs.ts", () => ({ exportAuthJs: run }));
vi.mock("./betterauth.ts", () => ({ exportBetterAuth: run }));

useIntegrationTestHarness();

const PLATFORMS = ["clerk", "auth0", "firebase", "workos", "supabase", "authjs", "betterauth"];

/** The group's flags, on either side of the platform. */
const CASES = PLATFORMS.flatMap((platform) => [
  { line: `--json --runs-dir runs ${platform}` },
  { line: `${platform} --json --runs-dir runs` },
]);

describe("migrate export group flags", () => {
  test.each(CASES)("migrate export $line", async ({ line }) => {
    run.mockClear();
    const result = await clerk.raw("migrate", "export", ...line.split(" "));
    expect(result.stderr).not.toContain("usage_error");
    expect(result.exitCode).toBe(0);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ json: true, runsDir: "runs" }));
  });
});
