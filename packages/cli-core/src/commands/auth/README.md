# Auth Commands

Manage authentication with Clerk.

## Commands

### `clerk auth login` (aliases: `signup`, `signin`, `sign-in`)

Authenticates the user via an OAuth 2.0 PKCE flow. After a successful login (or when an existing session is detected in agent mode), the command attempts to automatically claim any accountless application previously created by `clerk init`.

Before signing in, the command prints a banner: the Clerk logo beside a link to the Clerk docs and the CLI version, plus the active environment (e.g. `staging`) when it isn't production. It's drawn by `startup/banner.ts`, and only from this command's action, so `init`, `link`, and `doctor`, which call `login()` mid-flow, don't print it. The banner is skipped in agent mode, when stderr isn't a terminal, in CI, and when `CLERK_NO_BANNER` is set. `NO_COLOR` prints it without color.

1. Checks for an existing valid token — if found, prompts to re-authenticate (in agent mode, skips and runs autoclaim immediately)
2. Generates PKCE parameters (code verifier, challenge, state)
3. Starts a local HTTP callback server on `127.0.0.1`
4. Prints the Clerk OAuth authorization URL and opens the browser to it. The URL is always printed as a manual fallback for environments where browser launch is unreliable (WSL2, SSH, headless shells). In WSL, the Windows host browser is reached via `wslview` or, when that is not installed, the always-present `powershell.exe` interop binary (`Start-Process`).
5. Waits for the authorization code. In an interactive terminal (human mode with a TTY stdin), it also shows a paste prompt alongside the loopback wait, and whichever delivers a code first wins. The prompt is for machines without a browser: sign in on another device, where the redirect to `127.0.0.1` fails to load, then paste that URL from the address bar. Only the full redirect URL is accepted. It passes the same checks as the loopback redirect, including `state`, so a code from someone else's sign-in is refused. The code is useless without the PKCE verifier, which never leaves the process. Agents, pipes, and CI wait on the loopback only
6. Exchanges the code for an access token
7. Stores the token and user info in local config
8. If this was a re-authentication over an existing session, revokes the previous grant. The outgoing session is read once the authorization code arrives and just before the token exchange replaces it, and revoked only after the replacement is stored — so an abandoned browser flow leaves the original session intact, and a concurrent refresh has the smallest possible window to rotate the token out from under the revocation. A failure here warns rather than failing the login
9. **Autoclaim**: if `.clerk/keyless.json` exists in the current directory, claims the temporary application, links it to the project, and pulls environment variables. `clerk link`'s claim step signs in through the same `login()` with claiming turned off (`claim: false`) and then claims the application itself, so it can act on the result. A signed-out `clerk link --app` or relink signs in with claiming on, so its sign-in claims here

Pressing Ctrl-C while waiting for the browser leaves the stored session untouched; the callback server stops and frees its port. Declining the re-authentication prompt keeps the session too, closing the output with "Done".

#### Accountless autoclaim breadcrumb lifecycle

When `clerk init` runs in accountless mode it writes `.clerk/keyless.json` containing a claim token. On the next `clerk auth login` (or `clerk link`, which runs the same claim):

- **404**: claim token expired or application already deleted; breadcrumb is cleared and a warning is shown.
- **403**: authenticated account has no active organization; breadcrumb is cleared and a warning is shown.
- **Any other error** (a Platform API error or a network failure): breadcrumb is preserved, so the next `clerk link` or `clerk auth login` claims again. A 5xx, a 429 or a network failure may pass on that retry, so the warning says to rerun `clerk link`. A 401, or a saved session that can no longer be refreshed, means Clerk rejected the saved sign-in, so the warning says to run `clerk auth login` to sign in again and then rerun `clerk link`. With `CLERK_PLATFORM_API_KEY` set, the CLI uses that key before any saved sign-in, so a 401 means the key was rejected and the warning says to fix or unset it. Any other 4xx will fail the same way on every retry, so the warning says Clerk rejected the claim, with the status and reason, and to run `clerk link --app <app_id>` with the application the folder should use. `clerk auth login` prints that advice as a warning and exits 0; `clerk link` stops with the original error and the same advice, and also stops for a managed workspace, because its app list can't show the application the token would claim.
- **Publishable key for another application**: the claim succeeds, but a publishable key for a different application is in the framework's publishable key variable (for example `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`), either exported or in a development env file (`.env.development.local`, `.env.local`, `.env.development`, `.env`). `clerk env pull` writes `.env.development.local`, `.env.local` or `.env`; `.env.development` is checked because it outranks `.env` in development, so a different key there would override the pulled one. Each file is read on its own, and values are compared as a framework reads them: trimmed, unquoted, and without an inline comment. The folder is not linked and its env files are not changed, because pulling would pair that key with the claimed app's secret key. Only the `clerk auth login` command (and its `clerk login` alias) and `clerk link`'s claim step check keys; `clerk init`, `clerk migrate`, the `clerk doctor` fix, and signed-out `clerk link --app` and relink flows call `login()` without the check and link whatever they claim. The breadcrumb is deleted, since the token is spent. `clerk auth login` prints a warning naming the claimed app and the file, and exits 0; its next step is `clerk link --app <app_id>`, with no `clerk env pull`. `clerk link` prints the same text as a `key_pair_mismatch` error and exits 1. To finish, run `clerk link --app <app_id>` with the application the folder should use.
- **Unreadable env file**: the claim succeeds. A different application's key in the exported variable or any readable file still stops it as above. Otherwise the folder is linked, but no keys are written, because the unread file could hold another application's key. A warning names the file and the reason and says to run `clerk env pull` once the file is fixed.
- **Claimed but not linked**: saving the link failed, or the application has no development instance. The command prints "Claimed application: ..." and a warning with the reason, and says to run `clerk link` to finish setup.
- **Success**: application is claimed and linked, `.env` is updated via `clerk env pull`, breadcrumb is deleted. The command prints the Dashboard URL of the claimed app's development instance, since this is the first time the app has a home in an account.

#### API Endpoints

OAuth requests are made against the Clerk OAuth system instance (default `https://clerk.clerk.com`, overridable via `CLERK_OAUTH_BASE_URL`). Autoclaim requests are made against the Platform API (default `https://api.clerk.com`, overridable via `CLERK_PLATFORM_API_URL`).

| Step           | Method | Endpoint                                      | Description                                                                       |
| -------------- | ------ | --------------------------------------------- | --------------------------------------------------------------------------------- |
| Authorize      | `GET`  | `/oauth/authorize`                            | Browser redirect with PKCE `code_challenge`, `state`, `client_id`, `redirect_uri` |
| Token exchange | `POST` | `/oauth/token`                                | Exchanges authorization code + `code_verifier` for an access token                |
| User info      | `GET`  | `/oauth/userinfo`                             | Fetches `sub` (user ID) and `email` using the access token                        |
| Revoke         | `POST` | `/oauth/token/revoke`                         | Revokes the superseded refresh token on re-authentication (RFC 7009)              |
| Autoclaim      | `POST` | `/v1/platform/accountless_applications/claim` | Claims an accountless application by token; returns the full `Application` object |

### `clerk auth logout` (aliases: `signout`, `sign-out`)

Revokes the **current environment's** OAuth grant server-side, removes the stored authentication token, and clears auth info from local config.

#### What revocation does and does not cover

- **Does**: invalidates the refresh token for the active environment's session, so it can no longer be redeemed.
- **Does not**: invalidate an outstanding JWT access token. The server refuses to revoke those (`JWT access tokens cannot be revoked`) because a JWT is verified by signature, not by a lookup — it stays usable until it expires.
- **Does not**: touch sessions stored for other environments, the user's dashboard/browser session, or `CLERK_PLATFORM_API_KEY`. Logout warns when that variable is set, since it continues to authenticate requests.

Revocation never blocks logout: the local credentials are deleted whether or not the server was reached. When revocation fails, the command says so and points at the dashboard rather than reporting a clean sign-out. Details are logged under `--verbose`.

Two cases report success without anything actually being revoked server-side, both inherent to RFC 7009 §2.2, which specifies `200` for an unrecognised token: an already-expired session, and a token another process rotated away while the flow was in progress.

#### API Endpoints

| Step   | Method | Endpoint              | Description                                                  |
| ------ | ------ | --------------------- | ------------------------------------------------------------ |
| Revoke | `POST` | `/oauth/token/revoke` | Revokes the stored refresh token for the current environment |
