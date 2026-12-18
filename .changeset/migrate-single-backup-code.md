---
"clerk": patch
---

`clerk migrate import` no longer rejects a user with exactly one unused backup code in a Clerk Dashboard export. Backup codes come only from that export: `clerk migrate export clerk` can't include them.
