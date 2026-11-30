---
"clerk": patch
---

The setup prompt from `clerk agents mcp configure` now teaches `clerkInstrumentHandler` with `protectedResourceMetadataHandler` from the `@clerk/mcp-tools/express`, `@clerk/mcp-tools/hono` and `@clerk/mcp-tools/next` subpaths, and `clerkInstrumentHandler` from `@clerk/mcp-tools/fetch` for Cloudflare Workers. These need `@clerk/mcp-tools` 1.1.0 or later.
