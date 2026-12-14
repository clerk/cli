---
"clerk": patch
---

Stop `clerk security` from flagging bot protection as a critical gap when the legacy CAPTCHA is off, since Clerk Protect's sign-up challenge replaces it, and stop `clerk security fix` from turning the legacy CAPTCHA back on.

- The audit now reports bot protection as unverified in that case, leaves it out of the grade, and points to the Protections page in the Clerk Dashboard.
