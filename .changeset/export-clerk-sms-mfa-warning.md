---
"clerk": patch
---

Warn in `clerk migrate export clerk` when users use SMS codes as a second factor, and count them in its coverage report.

- Neither its export nor a Clerk Dashboard CSV records which phone a user verifies with, so those users must add it again.
- Until they do, those with no authenticator app have no second factor, and Clerk won't ask them for the backup codes a Dashboard CSV carries.
