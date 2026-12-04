---
"clerk": minor
---

Add a `clerk doctor` check that warns when a pinned JWT key (`CLERK_JWT_KEY`) is configured and the installed `@clerk/backend` is older than 3.36.0 (Core 3) or 2.35.0 (Core 2), which can't verify tokens from instances that use 3072-bit signing keys.
