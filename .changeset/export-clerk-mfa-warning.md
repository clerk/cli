---
"clerk": patch
---

Warn in `clerk migrate export clerk` when users have TOTP or backup codes, not only passwords, and count them in its coverage report.

- The warning says those users must set up MFA again and points to a Clerk Dashboard CSV export, which keeps passwords, TOTP secrets, and backup codes.
- That CSV has no metadata, bans, legal acceptance, organization or self-delete permissions, or `external_id`.
