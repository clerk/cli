---
"clerk": patch
---

`clerk migrate export clerk` now warns when users have TOTP or backup codes, not only passwords, and its coverage report counts them. The warning says those users must set up MFA again and points to a Clerk Dashboard CSV export, which keeps passwords, TOTP secrets, and backup codes but has no metadata, bans, legal acceptance, organization or self-delete permissions, or `external_id`.
