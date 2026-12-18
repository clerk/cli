---
"clerk": patch
---

`clerk migrate import` keeps the password of a WorkOS user whose hash is `$firebase-scrypt$`, a Firebase hash WorkOS imported. The `workos` source rewrites it for Clerk's `scrypt_firebase` hasher. Before, those users had to reset their password.
