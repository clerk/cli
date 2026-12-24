---
"clerk": patch
---

Validate the registered URL in `clerk agents mcp check` the way `clerk agents mcp configure` does before building its setup prompt, so a URL registered in the Dashboard that configure would refuse fails the protected resource metadata check with the reason instead of reaching the prompt. Control characters in stored URLs and the application name are stripped from what the command prints.
