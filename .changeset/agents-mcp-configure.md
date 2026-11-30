---
"clerk": minor
---

Add `clerk agents mcp configure <url>`, which registers your own MCP server with Clerk: it adds the URL as an OAuth resource on the instance and, for the instance's first MCP server (legacy Dashboard registrations count as existing servers), turns on the audience claim and client ID metadata documents. Its setup prompt tells coding agents to protect the server with `mcpAuth` (Express, Hono and Cloudflare Workers) or `withClerkMcpAuth` (Next.js) from `@clerk/mcp-tools`. URLs with dot segments or characters the URL parser would rewrite are refused. It takes `--app`, `--instance`, `--json`, `--dry-run` and `--yes`, warns and asks before turning on those instance-wide settings (agent mode and `--yes` skip the prompt), prints JSON in agent mode, and never changes dynamic client registration, PKCE or consent. `clerk mcp` is unchanged.
