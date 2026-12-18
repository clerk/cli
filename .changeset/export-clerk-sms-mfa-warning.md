---
"clerk": patch
---

`clerk migrate export clerk` now warns when users use SMS codes as a second factor, and its coverage report counts them. Neither its export nor a Clerk Dashboard CSV records which phone a user verifies with, so those users must add it again. Until they do, those with no authenticator app have no second factor, and Clerk won't ask them for the backup codes a Dashboard CSV carries.
