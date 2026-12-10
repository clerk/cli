import { test, expect, describe } from "bun:test";
import { type McpInstance, setupPrompt } from "./shared.ts";

const target = {
  applicationId: "app_1",
  instanceId: "ins_1",
  issuer: "https://example.clerk.accounts.dev",
  label: "My App (development)",
} as McpInstance;
const resource = "https://mcp.example.com/mcp";

describe("setupPrompt", () => {
  const prompt = setupPrompt(target, resource);

  test("teaches clerkInstrumentHandler, not the deprecated mcpAuth or withClerkMcpAuth", () => {
    expect(prompt).toContain("clerkInstrumentHandler");
    expect(prompt).not.toContain("mcpAuth");
    expect(prompt).not.toContain("withClerkMcpAuth");
  });

  test("pairs clerkInstrumentHandler with protectedResourceMetadataHandler in Express, Hono and Next.js", () => {
    expect(prompt).toContain("protectedResourceMetadataHandler");
    expect(prompt).toContain(`options = { resourceUrl: ${JSON.stringify(resource)} }`);
    expect(prompt).toContain(
      "clerkInstrumentHandler(handler, { ...options, discoverable: false })",
    );
    expect(prompt).toContain("export const GET = protectedResourceMetadataHandler(options)");
    expect(prompt).toContain("export const OPTIONS = metadataCorsHandler()");
  });

  test.each(["express", "hono", "next"])(
    "names the @clerk/mcp-tools/%s subpath to import from",
    (framework) => {
      expect(prompt).toContain(`@clerk/mcp-tools/${framework}`);
    },
  );

  test("routes the metadata URL to the fetch entry's clerkInstrumentHandler", () => {
    expect(prompt).toContain("@clerk/mcp-tools/fetch");
    expect(prompt).toContain(
      `wrapped = clerkInstrumentHandler(handler, { resourceUrl: ${JSON.stringify(resource)}, discoverable: false })`,
    );
    expect(prompt).toContain(
      `Route both ${resource} and https://mcp.example.com/.well-known/oauth-protected-resource/mcp to wrapped(request, env, ctx)`,
    );
    expect(prompt).toContain("env.CLERK_PUBLISHABLE_KEY");
    expect(prompt).toContain("env.CLERK_SECRET_KEY");
  });

  test("leaves activity reporting out", () => {
    expect(prompt).not.toContain("clerkInstrumentServer");
    expect(prompt).not.toContain("reporting");
  });
});
