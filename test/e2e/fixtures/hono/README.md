# Hono e2e fixture

Minimal TypeScript Hono server used to verify that `clerk init` wires
`clerkMiddleware()` into a real project. The fixture refresh script copies
the hand-authored template and pins its dependencies.

Notes:

- `index.ts` parses the `--port` / `--host` flags the e2e dev-server helper
  appends and runs with `node --env-file=.env index.ts`.
- A live HTTP request must return the `x-clerk-auth-status` header, proving
  the middleware runs with the pulled keys.
