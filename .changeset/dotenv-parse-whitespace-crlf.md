---
"clerk": patch
---

Parse indented, spaced, CRLF, and inline-commented `.env` lines in `parseEnvFile` and reuse it in `hasClerkKeys` so `clerk env pull`, `clerk init`, `clerk link`, and `clerk doctor` recognize and update existing Clerk keys in place instead of appending duplicates.
