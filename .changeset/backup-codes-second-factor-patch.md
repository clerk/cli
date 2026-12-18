---
"clerk": patch
---

Make `clerk migrate import` offer one patch that turns on authenticator apps and backup codes together when a file has backup codes and the destination has no other second factor on.

- Clerk refuses backup codes as the only second factor, so the lone backup codes patch it offered before failed.
