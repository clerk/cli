---
"clerk": patch
---

Fix `clerk update` output: the spinner no longer prints a new line on every frame in terminals 80 columns or wider, installs show their `PATH` entry (for example `/opt/homebrew/bin/clerk`) instead of the Homebrew Cellar folder the upgrade removes, and when an updated install's path no longer exists, `clerk update` says so on every shell and tells you how to fix the `PATH` entry.
