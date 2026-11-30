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

  test("teaches mcpAuth for Express and Hono and withClerkMcpAuth for Next.js", () => {
    expect(prompt).toContain("mcpAuth(options)");
    expect(prompt).toContain("withClerkMcpAuth(handler, options)");
  });

  test("pairs the auth wrappers with protectedResourceMetadataHandler and the same resourceUrl", () => {
    expect(prompt).toContain("protectedResourceMetadataHandler(options)");
    expect(prompt).toContain("metadataCorsHandler()");
    expect(prompt).toContain(`resourceUrl ${JSON.stringify(resource)}`);
  });

  test.each(["express", "hono", "next"])(
    "names the @clerk/mcp-tools/%s subpath to import from",
    (framework) => {
      expect(prompt).toContain(`@clerk/mcp-tools/${framework}`);
    },
  );

  test("serves Cloudflare Workers through the Hono adapter", () => {
    expect(prompt).toContain("On Cloudflare Workers, use the Hono adapter");
  });

  test("points the challenge at the metadata URL", () => {
    expect(prompt).toContain("https://mcp.example.com/.well-known/oauth-protected-resource/mcp");
  });

  test.each(["clerkInstrumentHandler", "@clerk/mcp-tools/fetch"])(
    "names no @clerk/mcp-tools 1.1.0 API: %s",
    (name) => {
      expect(prompt).not.toContain(name);
    },
  );

  test("leaves activity reporting out", () => {
    expect(prompt).not.toContain("clerkInstrumentServer");
    expect(prompt).not.toContain("reporting");
  });
});
