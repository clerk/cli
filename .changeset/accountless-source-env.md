---
"clerk": minor
---

Add `CLERK_ACCOUNTLESS_SOURCE` to set the source `clerk init` records on the accountless applications it creates, so automated runs such as agent evals can tag their applications (for example `clerk-eval`). Unset, init records `cli` as before.
