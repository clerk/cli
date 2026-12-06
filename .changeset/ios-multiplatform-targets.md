---
"clerk": minor
---

Set up Xcode Multiplatform App targets for iOS and macOS in `clerk init` and `clerk doctor`.
With a Personal Team, iOS keeps passkeys and password AutoFill, and the Mac build signs without Associated Domains: init gives it its own entitlements file when it would otherwise share one with iOS. When it can't, it leaves the shared file unchanged, so iOS doesn't get the domain either, and says to give macOS its own file in Xcode. A Mac file of its own that already has Associated Domains keeps them, and init and doctor report it.
