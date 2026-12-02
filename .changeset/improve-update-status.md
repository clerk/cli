---
"clerk": patch
---

Fix `clerk update` printing a new spinner line on every frame in terminals wider than 80 columns, and tidy its output.
The spinner now wraps at the real terminal width instead of a fixed 80 columns, and its message no longer includes the install path.
`clerk update` now shows the install path as it appears on `PATH` (for example `/opt/homebrew/bin/clerk`) instead of the version-specific Homebrew Cellar folder that the upgrade removes.
It no longer prints the `hash -r` hint, since every installer it drives upgrades in place behind the same path.
The duplicate "Checking for updates" line and extra blank line before the confirm prompt are gone.
