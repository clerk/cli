---
"clerk": minor
---

Skip installing agent skills in `clerk init` when the agent running it already has them, from the Clerk plugin or an earlier install, and install only the ones it's missing. `--no-skills` still skips the step entirely.
