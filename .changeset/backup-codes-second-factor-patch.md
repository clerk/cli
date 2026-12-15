---
"clerk": patch
---

`clerk migrate import` no longer offers a `clerk config patch` that Clerk refuses. When a file has backup codes and the destination has no other second factor on, the fix turns on authenticator apps and backup codes together, since Clerk doesn't allow backup codes as the only second factor.
