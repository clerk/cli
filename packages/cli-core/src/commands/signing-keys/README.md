# Signing keys

Use `clerk signing-keys` to move an instance from RSA-2048 to its existing RSA-3072 key.
See the [signing keys guide](https://clerk.com/docs/guides/sessions/signing-keys) before switching.

## Check the instance

```sh
clerk signing-keys list --app app_example --instance prod
clerk signing-keys list --app app_example --instance prod --json
```

Use the same target for every command. With a linked project, you can omit `--app`.
Choose `--instance dev`, `--instance prod`, or a full instance ID.
Alternatively, set `CLERK_SECRET_KEY` or pass `--secret-key` for one instance.
An explicit secret key cannot be combined with app or instance flags.
If you export a secret key, specify both `--app` and `--instance` to target a different instance.

JSON output includes the public PEMs, algorithm, size in bits, signing timestamps in milliseconds,
upgrade availability, SDK minimums, and the actions available for each target key.
Use the `id` of the target key, not the JWT header's `kid`.
The API returns only active and verification keys. If the set is ambiguous, no actions are available.

## Switch or roll back

```sh
clerk signing-keys promote <id> --dry-run
clerk signing-keys promote <id>
```

1. Check that the RSA-3072 key appears as `verify_only`.
2. For pinned keys, use `@clerk/backend` 3.38.0+ on Core 3 or 2.36.0+ on Core 2. Set both public keys and redeploy. `clerk doctor` checks local SDK compatibility only. Confirm separately that every deployed verifier accepts both keys before switching.
3. Promote the RSA-3072 key. Test sign-in and token verification. Check the cookie size if you use custom claims.

To restore RSA-2048, first restore both pinned keys and redeploy. Run `clerk signing-keys rollback <id>` with the retired RSA-2048 key ID.
To permanently revoke that key instead, replace long-lived M2M and JWT template tokens, remove the retired key from pinned configuration, and run `clerk signing-keys revoke <id>`. Revocation prevents rollback.

The Backend API does not expose a scheduled revocation date. During rotation, `revocation_schedule` is `"unknown"`. Outside rotation it is `null`.
Do not infer a deadline from the time the key stopped signing.

## Automation

Agent mode prints JSON automatically. Use `--json` to request it in human mode.
All changes read the current keys first. Use `--dry-run` to preview a change without sending a POST.
Review the warning and get approval for the specific instance and key before passing `--yes`.
Agent mode requires `--yes` for writes. In human mode it skips the confirmation prompt.
After a change, run `list` again to see the current keys.

## API requests

| Method | Path                                                          | Purpose                                                          |
| ------ | ------------------------------------------------------------- | ---------------------------------------------------------------- |
| GET    | `/v1/platform/applications/{app_id}?include_secret_keys=true` | Resolve the instance secret for a linked project or explicit app |
| GET    | `/v1/signing_keys`                                            | Read current keys before each operation                          |
| POST   | `/v1/signing_keys/{id}/promote`                               | Start signing with RSA-3072                                      |
| POST   | `/v1/signing_keys/{id}/rollback`                              | Restore RSA-2048                                                 |
| POST   | `/v1/signing_keys/{id}/revoke`                                | Permanently revoke the retired key                               |
