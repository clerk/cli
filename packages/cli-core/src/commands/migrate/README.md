# `clerk migrate`

Migrate users into a Clerk instance from another auth platform, or from another
Clerk instance.

```
clerk migrate export [platform] [-o <path>] [--json]
clerk migrate import [file|export-run-id] [--source <source>] [--dry-run] [--allow-partial] [--new-run] [--yes] [--json]
clerk migrate runs [run-id] [--json]
clerk migrate undo <run-id> [--dry-run] [--yes] [--include-signed-in] [--json]
clerk migrate sources [source] [--json]
clerk migrate help
```

A migration is usually three steps:

```sh
clerk migrate export supabase                         # 1. a run, holding export.json
clerk migrate import 20260929-141502-a1b2 --dry-run   # 2. check it against the instance
clerk migrate import 20260929-141502-a1b2 --yes       # 3. import it
```

`clerk migrate undo <run-id>` takes an import back out, and `clerk migrate runs`
shows what every run did. Every subcommand but `sources` takes `--runs-dir <path>`
(or `CLERK_MIGRATE_DIR`) to keep its runs somewhere else.
`clerk migrate` on its own is a group name, not a command: it prints its help.

## The rules

Every command follows these:

1. **Nothing writes to Clerk without consent.** Consent is a yes at a terminal
   prompt, or `--yes`. Without either, `import` and `undo` print what they would
   do and exit 2 with the command to run. `--json` means non-interactive: it
   never prompts. A run with nothing left to send is still marked finished, which
   touches only its own record.
2. **`--dry-run` checks against the real instance, and writes nothing.** An
   import's [checks](#checks) run before anything is written. Predicted
   rejects stop the import unless `--allow-partial` is passed; fields that would
   be dropped are warnings.
3. **State lives in one place: the [run store](#the-run-store).** Each run
   records its target, its file, and every source ID → Clerk ID outcome,
   including the error for each user who failed. `runs`, `undo`, re-runs, and
   exports all read or write it.
4. **Every command prints its target first:** the environment, app, and
   instance, and where the key came from.
5. **Every subcommand takes `--json`.** Exit codes: `0` all good, `1` some users
   failed or are not confirmed, `2` a usage error or a refusal, and `130` (death
   by SIGINT) when Ctrl-C stops an import or an undo partway. The UI goes to
   stderr and data to stdout.

   While users are created or deleted, a terminal shows a bar and the counts under it, not
   a spinner:

   ```
   │  ██████████████████████████████████████████████████████░░░░░░░░░░░░░░░░░░  75%
   │  7,500/10,000 users  ·  ✓ 7,425 created  ·  ✗ 75 failed  ·  ~25s left
   ```

   A spinner takes the keyboard and exits 0 on Ctrl-C, so a script that deletes
   the export once the import succeeds would delete it after an interrupted
   one. In human mode with stderr redirected, the counts are printed at each 10%.
   Agent mode, the default when stdout isn't a terminal, prints no progress. A
   continue with identifiers left to attach counts its users as finished rather
   than created.

## Targeting and auth

`clerk migrate import` resolves its Backend API key through the CLI's standard
chain:

| Flag                 | Description                                                   |
| -------------------- | ------------------------------------------------------------- |
| `--secret-key <key>` | Use a specific Backend API secret key directly                |
| `--app <id>`         | Target an application directly, even outside a linked project |
| `--instance <id>`    | Target `dev`, `prod`, or a full instance ID                   |

Resolution order: `--secret-key` → `--app` + Platform API lookup →
`CLERK_SECRET_KEY` → the keyless project's own key → a linked project profile
from `clerk link`.

With a key from `--secret-key` or `CLERK_SECRET_KEY`, the key alone picks the
instance, so `import` and `undo` refuse (exit 2) an `--instance` that names a
different one. `--instance dev` next to an exported `sk_live_…` key would otherwise write
to production.

The **instance type is read from the key**: `sk_live_…` is treated as
production, anything else as development. That choice drives the throughput
defaults and the development-instance user limit below.

**Every command prints its target first.** `import` and `undo` name the
instance — its
environment, its app when the key came from one, and its ID from
`GET /v1/instance` — and where the key came from: `--secret-key`, `--app`, the
`CLERK_SECRET_KEY` env var, an accountless app's `.env.local`, or the linked
profile. An export names its auth platform instead, and `export clerk` the
instance it reads. `runs` names the runs folder. `--json` carries the same
facts as `target`.

```
Target: My App (app_2x9k…), production instance ins_2x9k…
Key from: linked profile
```

The instance ID is what a run records, so `undo` and re-runs can tell whether
the key now in use still addresses the same instance.

## The run store

Every import, export, and undo that gets as far as writing is a **run**, and the
run store is the one place `clerk migrate` keeps state. A dry run, a refusal, a
run that needs consent, and an empty file write none (`run: null`). When the
import continues an earlier run, `run` is that run, and an empty file settles
it. An import that goes ahead writes one even when `--require-password` leaves
out every user, recording them as skipped.

### Where runs are kept

The first of these that is set:

1. `--runs-dir <path>`
2. `CLERK_MIGRATE_DIR`
3. `<project root>/.clerk/migrate/`

The project root is the linked profile's directory, then the git toplevel, then
the current directory. The first run written to the default location adds
`.clerk/` to the project's `.gitignore`, because run files carry user data. That
happens only once there is consent to write: a dry run or a refused import
leaves `.gitignore` alone.

### What a run holds

Each run is a folder named for its ID, `YYYYMMDD-HHmmss-xxxx`:

| File           | Contents                                                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `run.json`     | Kind, status, start and finish times, the target, the source, the file and its sha256, an import's flags, and the counts                                                       |
| `users.ndjson` | One line per user outcome: `sourceId`, `clerkId`, `status`, and `reason`, `error`, `code`, `pending`, `reserved`, `refused`, `phoneRefused`, or `passwordDropped` when present |
| `lock`         | The PID of the process writing the run, while it runs                                                                                                                          |

On a `failed` line, `code` is the HTTP status, such as `422` or `429`, or
`unknown`. On a `skipped` line it gives the reason in machine form:
`no_password` for a user `--require-password` left out, `in_file` for one the
checks skipped for the file's own data (invalid, a duplicate within it, an
email Clerk refuses, a malformed hash), or `source_skip` for one its source
asked to skip.

A user's status is `creating`, `created`, `failed`, `skipped`, `deleted`, or
`exported`. The last line for each `sourceId` wins. A `429` retry, an extra
email or phone Clerk refused, a first phone Clerk refused (which the summary
also counts), and a validation failure all land in the line's `error` field. So
does why an attach was left `pending`, when Clerk said: "Not added yet", which a
continue replaces rather than repeats.

`creating` is written as a user's `POST /v1/users` goes out. It stays the latest
status when no answer says whether the create landed: an abort, a network error,
or a 5xx. The import counts a network error or a 5xx as not confirmed, not
failed ("Not confirmed" in the summary, `result.unconfirmed` in `--json`),
since Clerk may hold the user. A second `creating` line records its `error`,
and a continue looks the user up before creating it again.
A `created` line with `pending` lists the extra emails and phones not yet
attached, and `counts.pending` (`result.pending` in the import's `--json`)
counts those users.

A run is `partial` when any user failed, was skipped, is still `creating`, has
identifiers still `pending`, or was never sent (`counts.notSent`), and
`complete` otherwise. A user its source asked to skip (`code: "source_skip"`)
doesn't count: nobody meant to bring it across. A run whose process died, or that never recorded a finish
time, lists as `interrupted`. A Ctrl-C leaves a run that way. Its run ID and
folder are printed as the run starts, so they are on screen however it ends. A
lock held by another live process refuses a second writer with exit 2, and names
the lock file to delete if that process is not a migrate run. A lock holding
this process's own PID is stale: in a container the CLI often gets the same PID
every run.

Run folders are created owner-only (`0700`), and export files `0600`: they hold
password hashes and user data.

#### The import lock

Every import but a dry run also takes a lock outside the run store, before its
checks and prompts: `clerk-migrate-import-<hash>.lock` in the temp directory
(`os.tmpdir()`, usually `$TMPDIR` or `/tmp`). The hash covers the file's sha256
and the instance, not the source, so a second import of the same file into the
same instance is refused with exit 2 even before either has written a run,
whichever source and `--runs-dir` each uses. It also takes a lock under its
key, for when Clerk can't name the instance. When nothing names it (Clerk,
`--app`, or the linked profile), that's the only lock it holds, so an import
with a second key for that instance doesn't meet it. It lives outside the runs folder because
nothing may be written there before consent. It holds the importing process's
PID and is removed when the import finishes. One left by a Ctrl-C or a process that died is
reclaimed by the next import. Two imports that start together over a stale lock
can both take it; Clerk still refuses the second create of any email, phone, or
username, so the cost is failed lines, not duplicate users. The refusal names the file, which is safe to
delete when no `clerk migrate import` is running.

`users.ndjson` writes are synchronous appends, so a run interrupted with Ctrl-C
still leaves a complete record of everything already processed. A line that
cannot be written stops that user's create from going out. An export's file
lands in its run folder as `export.json` unless `--output` says otherwise.

### Why `users.ndjson` is NDJSON

One JSON object per line, rather than one JSON array per file. A migration is a
long append-only stream, and that format is the one that survives it:

- **Appendable.** Each entry is written as it happens, without rewriting the
  file. A JSON array would have to be re-serialized on every user.
- **Crash-safe.** Kill the process at any point and every line already written
  is still valid. A truncated array is not parseable at all.
- **Streamable.** `tail -f` shows a long import progressing live, and analysis
  reads line by line instead of loading a million-user record into memory.

Which is also why it greps usefully without any tooling:

```sh
grep '"status":"created"' .clerk/migrate/20260929-141502-a1b2/users.ndjson | wc -l
grep '"sourceId":"user_123"' .clerk/migrate/20260929-141502-a1b2/users.ndjson
```

## Commands

The direction is always spelled out — `migrate import` moves users **into**
Clerk, `migrate export` gets them **out** of an auth platform — so neither is
implied by the group.

### `clerk migrate export`

Gets users **out** of an auth platform, so there is something to feed
`clerk migrate import`.

```sh
clerk migrate export                                    # pick a platform
clerk migrate export clerk --output users.json
clerk migrate export auth0 --domain my-tenant.us.auth0.com \
  --client-id …                         # asks for the secret, masked
clerk migrate export supabase --db-url "postgres://postgres:...@db.xxx.supabase.co:5432/postgres"
clerk migrate export authjs --db-url "mysql://user:...@127.0.0.1:3306/authjs"
clerk migrate export betterauth --db-url "./db.sqlite"
clerk migrate export firebase --service-account ./service-account.json
clerk migrate export workos --api-key sk_…
clerk migrate export workos --password-hashes ./workos-password-hashes.csv
```

The platform is an optional positional. Omitted, you get a picker built from
the registry; given, it runs directly. Each platform resolves its own flags —
what Auth0 needs (a tenant domain and M2M credentials) has nothing in common
with what a database export needs.

**A credential the far end rejects is asked for again.** Connection strings,
Firebase service account keys, and Auth0 client secrets are all long, pasted by
hand, masked as they are typed, and wrong in ways nothing local can check: a typo'd host, a revoked key,
an expired token, the right server but the wrong database. Only the connection
or the token exchange can say, and by then the operator has answered every
other question the command asked. So that step — and only that step,
never a fetch already under way or a file already written — runs inside a
retry: the failure is explained, the prompt comes back, and the rest of the
export continues against whichever credential worked. Agent mode and a non-TTY
fail outright instead, having nobody to ask, and `-y` fails too, having been
told not to.

| Platform     | Source                           | Feeds                 |
| ------------ | -------------------------------- | --------------------- |
| `clerk`      | Clerk Backend API                | `--source clerk`      |
| `auth0`      | Auth0 Management API             | `--source auth0`      |
| `supabase`   | Supabase Postgres (`auth.users`) | `--source supabase`   |
| `authjs`     | Auth.js database                 | `--source authjs`     |
| `betterauth` | Better Auth database             | `--source betterauth` |
| `firebase`   | Firebase Identity Toolkit        | `--source firebase`   |
| `workos`     | WorkOS User Management API       | `--source workos`     |

Every export is a [run](#the-run-store), and the file lands in the run
folder as `export.json`. `--output` writes it somewhere else instead,
resolved against the **current directory** like every other path flag here;
the run still records where. It must end in `.json`, since the import reads a
file by its extension. Nothing is asked about where the file goes.

The file is an envelope around the users:

```json
{
  "clerkMigrate": 1,
  "source": "clerk",
  "exportedAt": "2026-09-29T14:15:02.000Z",
  "runId": "20260929-141502-a1b2",
  "users": [ … ]
}
```

`source` is what lets `clerk migrate import <export-run-id>` run with no
`--source`. A Firebase export adds `firebase`, the project's hash
parameters, when it could read them: the import then needs no `--firebase-*`
flags. When it couldn't, pass them to the import, or enter them at its prompt.

`--source` with a different built-in name is refused, since it would map the
users with the wrong fields. `--source` with the path to a
[source you wrote](#custom-sources) replaces the envelope's: it gets the same
users, in the platform's own shape, so it can bring across what the built-in
mapping leaves out, such as a WorkOS `metadata.username`. The import keeps its
link to the export run, and `run.json` records the source the envelope named
as `envelopeSource`. A Firebase export keeps its hash parameters through it:
the envelope's, the `--firebase-*` flags, or the variables reach the source's
`postTransform` as `context.firebaseHashConfig`, as they do the built-in's.
The checks still read a Supabase export's sign-in providers from its raw rows,
and count an Auth0 or Auth.js export's the way the built-in does.

An earlier import of the same export into the same instance, through the
built-in or another source, holds the same users. While it isn't undone, a
re-run through your source refuses with exit 2 and names it, rather than
starting a new run beside it: pass `--new-run`, or undo it first.

`--json` prints the result on stdout instead — `{ target, run, output, users,
skipped, coverage, next }` — and never prompts, so a missing credential exits 2
naming the flag to pass. `next`, and the commands printed after a human run,
keep `--runs-dir`: the import looks the run ID up there.

| Flag                       | Platforms                          | Description                                                       |
| -------------------------- | ---------------------------------- | ----------------------------------------------------------------- |
| `-o, --output <path>`      | all                                | Write the export here instead of the run folder                   |
| `-y, --yes`                | all                                | Do not prompt: fail on a rejected credential                      |
| `--json`                   | all                                | Print the result as JSON; never prompts                           |
| `--runs-dir <path>`        | all                                | Where runs are kept (see [the run store](#the-run-store))         |
| `--db-url <url>`           | `supabase`, `authjs`, `betterauth` | Connection string (Postgres only for `supabase`)                  |
| `--service-account <key>`  | `firebase`                         | Path to the key file, not its JSON, which shows in `ps`           |
| `--domain <domain>`        | `auth0`                            | Tenant domain, e.g. `my-tenant.us.auth0.com`, not a custom domain |
| `--client-id <id>`         | `auth0`                            | Machine-to-machine application client ID                          |
| `--client-secret <secret>` | `auth0`                            | Machine-to-machine application client secret                      |
| `--api-key <key>`          | `workos`                           | WorkOS secret API key, the one starting `sk_`                     |
| `--with-identities`        | `workos`                           | Also record each user's OAuth providers                           |
| `--no-with-identities`     | `workos`                           | Skip the OAuth provider fan-out without being asked               |
| `--password-hashes <path>` | `workos`                           | CSV of password hashes from a WorkOS support request              |
| `--trust-oauth-emails`     | `authjs`                           | Mark the email of a user who signs in with OAuth verified         |

`export clerk` also takes the targeting flags — it reads from a Clerk instance,
so it resolves a key the same way `clerk migrate import` does, with one extra
step. The linked project is usually the migration's _destination_, so taking it
as the source without asking is how a run exports an instance and imports it
back into itself. Instead:

- **Naming the instance runs unquestioned.** `--secret-key <sk_…>`, `--app`,
  `--instance`, or an exported `CLERK_SECRET_KEY` — any of them is a sentence
  you typed for this run, so none of them opens a picker. That is what makes
  the export scriptable outside agent mode, and it keeps an exported key
  outranking the linked profile here the way it does everywhere else in the
  CLI.
- Anything resolved on your behalf — the linked project, a keyless app — is
  never taken silently. A picker of every **instance** on your account opens
  instead — one flat row each, `my-app - Production instance (ins_…)`, not an
  application picker followed by an instance picker. The resolved
  application's instances come **last**, marked `(linked: usually the
destination)`: it is usually where the users are going, and the first row is
  what a reflexive Enter takes. When there are no instances to offer, it exits
  2 naming `--secret-key`, `--app`/`--instance`, and `CLERK_SECRET_KEY`. When
  listing your applications needs a login (an accountless app, or an expired
  session), it asks whether to export the resolved instance instead.
- With nothing to resolve at all (no link, no key, no flags), you get the same
  flat list of instances, rather than an error about an unlinked directory.
  Not logged in, there is nothing to list, so it exits 2 naming the same flags.

The instance picker has no "create a new application" choice: a brand-new
application has no users to export.
Its rows are searchable by what they show, so typing an application name,
`production`, or an instance id all narrow it.

With nobody to ask — agent mode, `--json`, or `-y` — an instance resolved on
your behalf is never taken: the export exits 2 and names the flags, since
exporting the destination and importing it back is the mistake this guards
against. The same goes for nothing to resolve at all. Name the source with
`--secret-key`, `--app`/`--instance`, or `CLERK_SECRET_KEY`. And `clerk migrate
import` refuses an export run of the instance it would import into: every user
is already there.

After each export you get a field-coverage table — which Clerk-relevant fields
were present on how many users — so you know the data is thin _before_ you
import it, not after:

```
Field coverage
  ✓ 3/3 have an email address
  ✗ 0/3 have a phone number
  ! 1/3 have a username
  ! 2/3 have a password (not exportable — see below)
  ! 1/3 have TOTP or backup codes (not exportable — see below)
  ! 0/3 have SMS two-factor (not exportable — see below)

Exported 3 users to /project/.clerk/migrate/20260929-141502-a1b2/export.json
Run 20260929-141502-a1b2. See each user with `clerk migrate runs 20260929-141502-a1b2`.

Import them with:
  clerk migrate import 20260929-141502-a1b2

  Imports into whichever instance the resolved secret key belongs to.
  For production, add `--instance prod` or use a production secret key.
```

The import command prints through the same channel as the coverage table
rather than the gutter's **Next steps** outro, which is human-only — an agent
would otherwise be told what was exported and never how to import it.

There is one command, not a development and a production variant, because no
flag's absence means "development" — the resolved key decides, through
`--secret-key`, `--app`, `CLERK_SECRET_KEY`, the keyless project, and the linked
profile in that order.

The export run has one line per exported user, so `clerk migrate runs` lists it
alongside imports.

#### Platforms that export no passwords

- **Clerk** never returns password digests, TOTP secrets, or backup codes over
  the API — only the `*_enabled` booleans. Migrated users must reset their
  password and set up MFA again in the destination instance. Only a Clerk
  Dashboard CSV export carries them: import it with `--source clerk`. A CSV
  with no `backup_codes` column predates backup codes in the export: export it
  again. The CSV has no metadata, bans, legal acceptance, organization or
  self-delete permissions, or `external_id`. Neither export records which phone
  a user verifies with as a second factor, so users with SMS two-factor add it
  again either way, and the export warns about them separately.
- **Auth0**'s Management API does not return password hashes either; they come
  only from a support request. That file has no `user_id`: a user's ID is
  `auth0|` plus `alt_id`, or `_id` when there's no `alt_id`. Copy each
  `passwordHash` onto the matching user before importing, or migrate without
  passwords.
- **WorkOS** returns neither password hashes nor TOTP secrets over the API,
  and returns `totp.secret` on enroll only. Hashes come only from a support
  request, as a CSV that `--password-hashes` merges in (see
  [WorkOS password hashes](#workos-password-hashes)). Without it, every
  password user loses their WorkOS password.
- **Auth.js** core stores no passwords. An app that also uses the Credentials
  provider stores them wherever it chose to, which the export does not read,
  even a password column on the user table: migrate those separately, or have
  those users reset their password.

Each prints a warning whenever it exports anyone, except `clerk`, which warns
only when some user has a password, TOTP, backup codes, or SMS two-factor.
`clerk`'s and `workos`'s coverage also counts users who _have_ a password, and
`clerk`'s counts users with TOTP or backup codes and users with SMS two-factor,
so the size of the gap is visible up front — without `--password-hashes`, `workos` prints its password row at
zero and names the flag.

#### Database-backed exports (`supabase`, `authjs`, `betterauth`)

These read the database directly, over **`--db-url`**:

```sh
clerk migrate export supabase   --db-url "postgres://postgres:...@db.xxx.supabase.co:5432/postgres"
clerk migrate export authjs     --db-url "mysql://user:...@127.0.0.1:3306/authjs"
clerk migrate export betterauth --db-url "./db.sqlite"
clerk migrate export betterauth --db-url "libsql://app-org.turso.io?authToken=..."   # or set TURSO_AUTH_TOKEN
```

`export supabase` takes Postgres only, and refuses any other URL before
connecting. Postgres and MySQL go through `Bun.sql`; SQLite through `bun:sqlite`;
`libsql://` (Turso) over the server's HTTP pipeline endpoint, since `bun:sqlite`
only opens local files and `@libsql/client` ships native optional dependencies.
Nothing native ships in the binary — that is the whole reason the `engines.bun`
floor exists. Resolution is `--db-url`, then `SUPABASE_DB_URL` / `AUTHJS_DB_URL`
/ `BETTERAUTH_DB_URL`, then a masked prompt, since a connection string carries the password inline. A password
pasted unencoded (`#`, `@`, `/`, and the like) is percent-encoded for you. A libsql
token comes from `?authToken=` on the URL, or from `TURSO_AUTH_TOKEN` /
`LIBSQL_AUTH_TOKEN`, and the CLI redacts it like a password.

**Connection strings are redacted everywhere.** Errors show
`postgres://***@host/db`, including when the password itself contains an
unencoded `@` — the most common mistake, and exactly when the string ends up in
an error message.

Connection failures get a hint rather than a driver error. Bun reports both an
unreachable host and a closed port as "Connection closed", so:

| Situation                | What you are told                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------- |
| Host or port unreachable | Check the host and port. On Supabase: use the pooler connection string, or enable the IPv4 add-on |
| Credentials rejected     | Check the user and password                                                                       |
| Table missing            | Check the database name and SELECT permission. On Supabase: enable Auth, connect as `postgres`    |
| SQLite file missing      | Check the path and that the file is readable                                                      |

**`supabase` reads the database rather than the Admin API** because
`encrypted_password` exists only there. An API-based export would force every
user to reset their password; this one carries the bcrypt digests across. It
also keeps `raw_app_meta_data`, which is what the import's
[checks](#checks) read for each user's providers.

**`authjs` tries `User`, then `user`, then `users`.** Auth.js has no single
schema — Prisma capitalizes the table, Drizzle does not, and Postgres treats
the difference as significant once quoted. On Postgres it tries
`next_auth.users` first: `@auth/supabase-adapter` keeps its tables in the
`next_auth` schema, off the default `search_path`, and an app's own
`public.users` must not answer for it. The run reports which one it found.
The verified column is read as `emailVerified`, or `email_verified` on a legacy
NextAuth table, whose `created_at` is kept too when it has one. Auth.js's own
schemas record no creation time. Auth.js core stores no passwords, so its users
arrive without credentials, as OAuth and email-link users never had one. An app
that also uses the Credentials provider stores passwords wherever it chose to,
which the export does not read, even a password column on the user table:
migrate those separately, or have those users reset their password.

It also reads the account table beside the user table (`Account`, `account`,
`accounts`, or `next_auth.accounts`) for each user's OAuth providers, kept in
the export as `providers` and printed as an **OAuth providers** block. The
import counts them in its checks, which offer to turn on any Clerk has off.

**Auth.js leaves an OAuth user's email unverified** (`emailVerified: null`;
only an email-link sign-up gets a date). Imported as it is, that user is
rejected by an instance that requires an email, and on one that doesn't,
Clerk won't link their social sign-in to the unverified address and creates a
second user. The export counts these users and warns. If every provider the
app uses verifies addresses, `--trust-oauth-emails` marks them verified, with
the export time as the verification date. It is opt-in because Auth.js itself
won't link accounts by email unless the app sets
`allowDangerousEmailAccountLinking`: a provider that never verified an address
lets whoever holds it claim the account. Importing with `--reserve-unverified`
also lets their social sign-in link, as Clerk links a provider-verified
sign-in to a [reserved](#verified-vs-unverified-identifiers) email. That flag
is opt-in because a reserved address works for sign-in though
nobody proved the user owns it. Without an account table, the export
says it could not tell who signs in with OAuth.

**`betterauth` reads its schema before it queries.** It finds the tables
(`user` and `account`, or `users` and `accounts` under `usePlural: true`), how
the columns are spelled (camelCase, or the snake_case Better Auth's Drizzle
generator writes by default), and which plugin columns exist. The username
plugin adds `username`, admin adds `banned` (carried while `banExpires` is
unset, in the future, or can't be read), phone-number adds `phoneNumber`, and so on; selecting a column that is not there fails the whole query, and the
database answers the question better than the user can. Passwords come from a
`LEFT JOIN` onto the credential `account` row — left, not inner, so a user who
only ever signed in with OAuth is still exported. A user with two credential rows
whose hashes differ is exported without a password (`password_dropped: true`,
and a reason on the run line), since neither can be picked: keep one account
each in Better Auth and export again to bring the password across.

#### `firebase`

```sh
clerk migrate export firebase --service-account ./service-account.json
```

Create a key at **Project settings → Service accounts → Generate new private
key**. The account needs to read users and the project's password hash
parameters (`signIn.hashConfig`). Either of these works, both verified live:

- **Firebase Authentication Admin** (`roles/firebaseauth.admin`). The simplest
  option, but it can also modify users and auth settings.
- **Read-only:** Firebase Authentication Viewer (`roles/firebaseauth.viewer`)
  plus a custom role that adds `firebaseauth.configs.getHashConfig`:

  ```sh
  gcloud iam roles create clerkMigrateHashExport --project=PROJECT_ID \
    --title="Clerk migrate hash export" \
    --permissions=firebaseauth.configs.get,firebaseauth.configs.getHashConfig,firebaseauth.users.get
  gcloud projects add-iam-policy-binding PROJECT_ID \
    --member=serviceAccount:SA_EMAIL --role=roles/firebaseauth.viewer
  gcloud projects add-iam-policy-binding PROJECT_ID \
    --member=serviceAccount:SA_EMAIL --role=projects/PROJECT_ID/roles/clerkMigrateHashExport
  ```

Without `firebaseauth.configs.getHashConfig`, users still export, but the
export can't read the hash parameters, and Firebase may redact the password
hashes themselves: the same permission covers both. It says which permission is
missing. A redacted hash can't be brought back by anything the import is given,
so to keep passwords, grant the permission and export again. When the hashes
came through and only the parameters are missing, the import needs
`--firebase-signer-key`, `--firebase-salt-separator`, `--firebase-rounds`, and
`--firebase-mem-cost` (from **Authentication → Users → ⋮ → Password hash
parameters** in the Firebase console). Each flag can come
from its environment variable instead, `CLERK_FIREBASE_SIGNER_KEY`,
`CLERK_FIREBASE_SALT_SEPARATOR`, `CLERK_FIREBASE_ROUNDS`, and
`CLERK_FIREBASE_MEM_COST`, which keeps the signer key out of `ps`. Set it from a
secret manager or a file (`export CLERK_FIREBASE_SIGNER_KEY="$(cat signer.key)"`) rather
than typing the key, or it lands in shell history anyway. A flag wins over the
export file, but a variable only fills in for an export file without the
parameters, so one left set from another project can't replace them, and a
partial flag set is refused rather than completed from them. At a terminal,
without either, the import
asks, masking the signer key. The export file keeps the parameters, signer key
included, owner-only in its run folder.

Without `--service-account` you are prompted for it, the way `export supabase`
prompts for its connection string. The answer can be a path to the downloaded
file _or_ the key's JSON pasted whole, so a key kept in a password manager never
has to be written to disk. The prompt is masked, since the JSON carries a
private key. Agent mode, `--json`, and `-y` cannot prompt, so they name the flag
instead.

> [!WARNING]
> Pass `--service-account` a path to the key file. The flag takes the key's JSON
> too, but then the key shows in `ps`. So does `"$VAR"` or `"$(cat key.json)"`,
> since the shell expands them first. A key typed or pasted on the command line
> also lands in shell history. In CI, where nothing can prompt, write the secret
> to a file only the job can read and pass its path. Most CI systems can mount a
> secret as a file.

Either way the CLI checks the key before anything reaches the network, so the
wrong file fails in a second rather than after an auth round-trip. A key whose
`type` isn't `service_account` fails naming the console page to download one
from (Project settings → Service accounts). A web app config, which has no
`type`, fails with `"project_id" is missing`. Key material never
appears in output.

Firebase's scrypt is a modified variant, so a digest is worthless without the
project's four hash parameters. The export **reads them from the project** and
saves them in the export file's envelope, so the import needs nothing more:

```
Password hash parameters
Read from the project and saved in the export file, so the import needs nothing more.
```

Reading the config needs a broader role than listing users, so if it is denied
the export still succeeds and points at **Authentication → Users → (⋮) →
Password hash parameters** instead. An export with no password hashes says so
and asks for nothing.

A user whose hash is present but whose salt is not (or the reverse) has both
dropped: half a credential produces a user nobody can sign in as.

`FIREBASE_AUTH_EMULATOR_HOST` is honoured, so this works against the local
Firebase emulator as well as production. The target line names the emulator
when it is set.

**No `firebase-admin`.** The spike the plan called for was run and _passed_ — a
compiled binary can import the SDK and complete `listUsers`, so the known
Firestore-under-compile bug does not reach the Auth Admin surface. It was still
not adopted: the SDK is 74 MB across 158 packages, including Firestore and
Cloud Storage, which would roughly double the ~62 MB binary every user
downloads, to serve one subcommand. What it does here is an RS256 JWT traded
for an access token, then two Identity Toolkit endpoints, `accounts:batchGet`
(paged, 1000 users a request) and the project config, and Bun's Web Crypto
signs RS256 with no dependency at all.

#### Auth0 credentials

Needs a machine-to-machine application with the `read:users` scope
(Applications → APIs → Auth0 Management API → Machine to Machine
Applications). Resolved from flags, then `AUTH0_DOMAIN` / `AUTH0_CLIENT_ID` /
`AUTH0_CLIENT_SECRET`, then a prompt. In agent mode a prompt is impossible, so
it exits naming **every** missing credential at once rather than one per run.

Auth0 pages this endpoint only through the first **1000** users. Past that the
export stops and says so, pointing at Auth0's bulk export job — silently
returning the first thousand would read as "that is everyone". A tenant of
exactly 1000 gets the warning too: Auth0 reports a larger tenant's total as
1000, so the two look the same. It also says so when fewer users come back
than Auth0 counted. Either way the file holds what came back, `--json` carries
`truncated: true`, and the export exits 1. The run finishes `partial`, and
importing it by run ID warns that it is not every user, among the checks'
warnings, so `--json` carries it too. The bulk job downloads gzipped
NDJSON: unzip it before importing. Ask the job for `user_metadata`,
`app_metadata`, and `blocked` by name, since a job with no `fields` leaves
them out.

Pages are read in `created_at` order, and a user a shifted page repeats is
exported once. A `429` backs off, honouring `Retry-After`, as the import does;
a free or development tenant allows only a few Management API requests a
second.

A credential the platform rejects (400, 401, or 403) is asked for again at a
terminal, and so is an Auth0 token whose granted scopes leave out `read:users`.
When Auth0's token response lists no scopes, the first users request finds the
missing permission instead, and exits. An outage, a refused connection, or a
`429` that outlasts its retries is not asked for again: another credential would
not fix it, and it exits 1.

#### WorkOS credentials

Needs a secret API key — the one starting `sk_`, from the WorkOS dashboard
under API Keys. Resolved from `--api-key`, then `WORKOS_API_KEY`, then a
prompt at an interactive terminal; `--json`, `-y`, and agent mode exit naming
both instead.

There is no `--db-url` sibling because there is no database to point it at.
WorkOS is API-only: apps commonly mirror users into their own store through
webhooks, but that mirror is a derived copy holding no credentials, so the
User Management API is the only source. Pagination is cursor-based, so unlike
Auth0 there is no record ceiling — `after` runs to the end of the tenant.

**`--with-identities` is off by default, and it is not free.** WorkOS has no
bulk endpoint for OAuth identities, so it is one request per user: ten requests
becomes 1,010 for a thousand users. Nothing it returns can be imported —
`POST /v1/users` has no external-accounts field — so it buys a provider
breakdown in the coverage report, and an `identities` array kept in the export
file for whoever runs the migration. The interactive path asks once, after the
user count is known and only if it isn't zero, defaulting to no; agent mode
takes the flag's answer and asks nothing. So does `-y`, which takes the
prompt's default, no: pass `--with-identities` to fetch them without being
asked.

The breakdown prints as its own **OAuth providers** block under the coverage
table, not as extra coverage rows:

```
Field coverage
  ✓ 6/6 have an email address
  ✗ 0/6 have a password hash (needs --password-hashes)

OAuth providers
  GoogleOAuth        2 users
  MicrosoftOAuth     1 user
  no OAuth provider  2 users
  not readable       1 user
  Those users have no `identities` field in the export, rather than an empty one.
```

Separate because the two kinds of row do not mean the same thing. A coverage
row is "N of the M users have this field"; a provider row has no such
denominator — one user holding two providers is counted under both, so the
counts can sum past the user count, and `not readable` is not a property of the
user at all.

A lookup that fails is counted on its own row rather than folded into
`no OAuth provider`. "Lookup failed" and "has no providers" are different
facts, and flattening the first into the second would understate social
sign-in.
A lookup is retried on a `429`, honouring `Retry-After`, and counted as not
readable only once its retries run out. `--json` carries the block as
`sections: [{ title, items: [{ label, count }], note? }]`.

Non-interactive runs get progress on stderr every 500 users during the fan-out,
and every 10 pages during the user fetch. `withSpinner` hands a no-op to
anything that is not a TTY, so without this an agent exporting a large tenant
would see nothing at all until the run finished.

#### WorkOS password hashes

The API returns no hashes, but WorkOS support sends them on request, as a CSV
of `email,password_hash,first_name,last_name`
([WorkOS's export guide](https://workos.com/docs/migrate/export-from-workos)).
That file can't be imported on its own: it has no WorkOS `id`, which re-runs
match on, and no `email_verified`, metadata, or `created_at`.
`--password-hashes <path>` reads it and copies each `password_hash` onto the
API user with the same email, ignoring case.

```sh
clerk migrate export workos --password-hashes ./workos-password-hashes.csv
```

- Use a fresh CSV from the environment the API key belongs to. It has no user
  ID or environment column, so the email is the only link.
- The CLI reads the file before any request, so a bad file fails without
  calling WorkOS: a wrong path, one with no `email` or `password_hash` column,
  or one that gives an email two different hashes. Identical repeated rows count once.
- The CLI parses it as CSV rather than splitting on commas: WorkOS warns that
  some hashes contain them. It strips a leading BOM, as Excel writes, first.
- A warning counts emails that match no WorkOS user, and the export leaves
  those hashes out. That usually means the CSV is from another WorkOS
  environment. Two WorkOS users sharing an email the CSV has a hash for stop
  the export.
- The coverage row becomes `have a password hash`, counting only the matched
  users whose hash the import keeps. A warning counts the matched users whose
  format Clerk can't verify yet.

The flag is on the export, not the import, because an import run matches
on the export file's sha256 (see [Re-running](#re-running)). A CSV passed at
import time would leave that match unchanged, and a re-run would say
"Already imported". By default the hashes land in `export.json` inside the
gitignored run folder, as Better Auth's do; `--output` writes them wherever it
points. Keep the CSV and the export out of source control: both hold
credentials, and the export keeps every hash, including formats the import
later drops, such as a `$firebase-scrypt$` hash that carries its signer key.

The `workos` source then names the hasher per user from the hash prefix:

| WorkOS prefix                                                        | `passwordHasher`                                 |
| -------------------------------------------------------------------- | ------------------------------------------------ |
| `$2a$`, `$2b$`, `$2y$` (cost 4 to 15)                                | `bcrypt`                                         |
| `$argon2id$`, `$argon2i$` (`v=19`, up to 1 GiB, 20 passes, 16 lanes) | `argon2id`, `argon2i`                            |
| `$pbkdf2$` (`d=sha256`, `sha512`)                                    | `pbkdf2_sha256`, `pbkdf2_sha512_hex`, re-encoded |

Passwords set in WorkOS, at signup or reset, are bcrypt at cost 10, so the
first row covers most users. bcrypt and argon2 go to Clerk unchanged.
The source rewrites `$pbkdf2$` into the matching Clerk layout: padded base64
for `pbkdf2_sha256`, hex for `pbkdf2_sha512_hex`. WorkOS re-hashes sha1 pbkdf2
into `$bcrypt-pbkdf2-sha1$` at import, so a plain sha1 `$pbkdf2$` never shows
up in the CSV.

The source drops anything else. The [checks](#checks) treat that user like any
other without a password, the same as Better Auth's: they import without one
and reset it, unless password is the instance's only sign-in method, which
rejects them, or `--require-password` skips them.

- `$bcrypt-pbkdf2-sha1$`, `$bcrypt-pbkdf2-sha256$`, `$bcrypt-ssha$`,
  `$bcrypt-ssha256$`, and `$scrypt$`: WorkOS's own layouts, which no Clerk
  hasher reads yet.
- `$argon2d$`: Go's argon2 package has no argon2d.
- `$firebase-scrypt$`: not converted yet.
- `$pbkdf2$` sha256 over 2,000,000 iterations, or whose key isn't 32 bytes,
  the only length `pbkdf2_sha256` derives.
- `$pbkdf2$` sha512 over 420,000 iterations, with a salt outside 1 to 1,024
  bytes, or with a key outside 16 to 1,024 bytes: `pbkdf2_sha512_hex`'s limits.
- `$pbkdf2$` whose salt or key isn't clean unpadded base64.
- bcrypt outside cost 4 to 15, argon2 past those limits, and any other prefix.

### `clerk migrate import`

Reads an exported user file, maps it onto Clerk's user schema, checks every
user against the destination instance, and creates them through the Backend
API.

```sh
clerk migrate import 20260929-141502-a1b2 --dry-run           # check, write nothing
clerk migrate import 20260929-141502-a1b2 --yes               # an export run
clerk migrate import users.json --source supabase --yes       # any other file
clerk migrate import users.json --source clerk --allow-partial --yes
clerk migrate import users.json --source clerk --new-run --yes
clerk migrate import users.json --source clerk --json --yes
clerk migrate import users.json --source clerk --require-password --yes
clerk migrate import users.json --source clerk --skip-legal-checks --yes
clerk migrate import users.json --source workos --reserve-unverified --yes
clerk migrate import users.json --source firebase --firebase-signer-key SIGNER_KEY \
  --firebase-salt-separator SALT_SEPARATOR --firebase-rounds 8 --firebase-mem-cost 14 --yes
clerk migrate import users.json --source clerk --runs-dir ./runs --yes
clerk migrate import users.json --source clerk --app app_123 --instance prod --yes
clerk migrate import users.json --source clerk --secret-key sk_test_... -y
clerk migrate import                                          # a human is asked
```

| Flag                                    | Description                                                                                       |
| --------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `[file\|export-run-id]`                 | The export file, or the ID of the export run that wrote it                                        |
| `--source <key\|path>`                  | Where the file came from: a [source](#sources), or one you wrote                                  |
| `--dry-run`                             | Run the [checks](#checks) against the instance, and write nothing                                 |
| `--allow-partial`                       | Import the users that pass, and record the rest as skipped                                        |
| `--new-run`                             | Start a new run instead of [continuing](#re-running) an earlier one                               |
| `--require-password`                    | Import only users that carry a password digest                                                    |
| `--skip-legal-checks`                   | Import users with no legal acceptance into an instance requiring it                               |
| `--reserve-unverified`                  | Create [unverified identifiers](#verified-vs-unverified-identifiers) reserved, not unverified     |
| `--firebase-signer-key <key>`           | Firebase base64 signer key (overrides the export file), or `CLERK_FIREBASE_SIGNER_KEY` (does not) |
| `--firebase-salt-separator <separator>` | Firebase base64 salt separator, or `CLERK_FIREBASE_SALT_SEPARATOR`                                |
| `--firebase-rounds <n>`                 | Firebase scrypt rounds, or `CLERK_FIREBASE_ROUNDS`                                                |
| `--firebase-mem-cost <n>`               | Firebase scrypt memory cost, or `CLERK_FIREBASE_MEM_COST`                                         |
| `-y, --yes`                             | Import without prompting                                                                          |
| `--json`                                | Output as JSON. Never prompts, so importing needs `--yes`                                         |
| `--runs-dir <path>`                     | Where runs are kept (see [the run store](#the-run-store))                                         |

Plus the targeting flags from the table above: `--secret-key`, `--app`, and
`--instance`.

An export run ID stands for the file that run wrote: if that file is gone, or
has changed since (an `--output` path another export or an edit overwrote), the
import exits 2 and imports nothing. The import records it
as `fromExport`. A file `clerk migrate export` wrote carries its source, so it
needs no `--source`, and a `--source` that contradicts it exits 2. Any other
file needs `--source`: a JSON array, Firebase's own `{ "users": [...] }`, a CSV, or NDJSON, one user per line (what
Auth0's bulk export job writes). NDJSON is read always for `.ndjson` and
`.jsonl`, and for a `.json` file that doesn't parse whole. A leading BOM is
ignored in JSON and CSV. A file that isn't valid JSON is named in the error.

**What a human is asked, and what an agent is told.** A human at a terminal who
leaves out the file is asked for its path, and is asked for a source only when
the file does not name one. An agent, a non-TTY run, or `--json` without the
file, or without `--source` for a file that does not name one, exits 2 naming
what to pass.

**Nothing is written to Clerk without consent.** After the checks, a human is asked
`Import N users?`, and declining writes nothing. `--yes` skips the question.
Without either — an agent, a non-TTY run, `--json` — the run prints the checks
and exits 2 with the exact command to run. Printed commands shell-quote their
paths, keep `--json`, and put `<key>` in place of a secret key and
`SIGNER_KEY`, `SALT_SEPARATOR`, `ROUNDS`, and `MEM_COST` in place of the
Firebase parameters.

**Every run prints its target first**, then which [case](#re-running) applies,
then the checks.

Failures do not stop the run: each user's outcome is written to the
[run](#the-run-store) and the import continues. A `429` backs off —
honouring `Retry-After` when the response carries it — and retries up to 5
times before the user is recorded as failed. The command exits 1 if any user
failed or is not confirmed.

`--require-password` records each user it leaves out as `skipped`, with
`code: "no_password"`, so the run ends `partial`. A continue carries the flag
and leaves them out again, so when they are all that's left, neither the import
nor `runs <id>` suggests one. To import them, run the same import again without
the flag: it continues this run and creates them. A skip for the file's own data
(`code: "in_file"`) comes back on every continue too, so it isn't counted as
something to retry: fix the file, which makes a new run.

`--json` returns `{ target, run, resume, checks, result }`. When a run stops
before importing, it carries `dryRun: true`, `refused: true`,
`consent: "required"`, or `nothingToImport: true` in place of `result` (a
refused dry run carries both `dryRun` and `refused`, and a refusal carries
`advice` and `steps`), and a
file already imported in full returns `alreadyImported: true`. With
`--require-password`, `withoutPassword` counts the users it left out before the
checks, so on a first import `checks.total` plus it is the file's size. A
continue leaves out the users the run already created. A continue with
identifiers left to attach carries `attachOnly`: the users it attaches them to,
which skip the checks too.

#### Re-running

Running the same import again continues where it left off. The match is the
file's sha256, the source (and a custom source's content hash), and the
instance ID; the latest matching import run decides what happens:

| Latest match                              | Re-running does                                                        |
| ----------------------------------------- | ---------------------------------------------------------------------- |
| none                                      | a new run                                                              |
| interrupted (dead lock or no finish time) | continues the same run, skipping the users it created                  |
| `partial`                                 | continues the same run, retrying the users that did not finish earlier |
| `complete`                                | nothing: prints "Already imported in run …" and exits 0                |
| `undone`                                  | a new run                                                              |
| has an undo that did not finish           | exits 2, naming the `clerk migrate undo` that finishes it              |

`--new-run` skips the lookup. A run another live process holds exits 2. When
Clerk cannot name the instance (`GET /v1/instance` failed, often from rate
limiting right after a large import) and a run of this file exists under a real
instance ID, it exits 2 rather than starting over: try again, or pass
`--new-run`. A run undone in full holds no users, so it doesn't count. A key
Clerk refuses (`401`) is not a failed lookup: the import stops, naming where the
key came from and Clerk's error, and so do `migrate undo` and
`migrate export clerk`. A continue whose run changed while it waited at the
prompt, from an undo or another continue, exits 2 too, with nothing written.

A continued run also finishes what the last one left open:

- A user still `creating` is looked up by `external_id`. A match that
  carries this run's marker is adopted as `created`, and not created again.
  A match without the marker is someone else's user: the checks reject that
  record as already in the instance. Only when the lookup finds no user at
  all is it created.

- A user whose `created` line has `pending` identifiers gets just those
  attaches. The run imported it before, so once every identifier left to
  attach has attached, the summary counts it under "Finished attaching"
  (`result.attached` in `--json`), not "Imported" (`result.created`).

Every create sends the run's ID in the user's private metadata, as
`clerkMigrateRun`, merged with any private metadata the source carries. It
replaces a `clerkMigrateRun` the source already has, from a run that imported
the user into the source instance. It is how a cut-off create is told apart
from a user an app or another tool made with the same `external_id`, and it
stays on the user. A run recorded before the marker existed adopts nothing.

When an import completes, it names the folders it no longer needs: the export it
read, which holds your users' data, and its own run, which only `undo` needs.
Each comes with the command to remove it: `rm -rf` for a run folder, and a
plain `rm` for an export written with `--output` outside one.

#### Checks

Every import runs the checks before writing anything, and `--dry-run` stops
after them. They sort the users four ways:

- **Skipped** — users their source asked to leave out: Better Auth's anonymous
  guests, Firebase users with no email or phone (such as anonymous ones), and
  Supabase's soft-deleted and anonymous users. Nobody means to bring these
  across, so they never stop the import: each is recorded as `skipped` with its
  source's reason (`code: "source_skip"`), and `--json` lists them as
  `checks.skipped`. On their own, they leave the run `complete`.
- **Rejected** — users Clerk would refuse. Each gets the first reason that
  applies:
  - it failed schema validation
  - its only emails are ones Clerk refuses: malformed, or a domain that can't
    receive mail (`.local`, `.invalid`, `.test`, `.example`, `.arpa`,
    `.internal`, `.lan`, `.corp`, and the like). Such an email is dropped from
    any other user, with a warning
  - its only phones are not in E.164 form, and the instance has numeric
    usernames on, which makes Clerk require E.164. Such a phone is dropped from
    any other user, with a warning. Spaces around a phone don't count, as Clerk
    trims them. Phones the instance has off are stripped anyway, so they are
    not checked
  - it lacks an identifier the instance requires. An email or phone counts when
    it is verified, or when it is created reserved (`--reserve-unverified`, or
    an adopted user's recorded mode). An unverified one attached after the user
    exists does not. A required phone dropped for not being in E.164 form is
    named as such
  - it has no identifier left once the emails and phones Clerk would refuse
    are stripped: those of an instance that neither has them on nor signs in
    or does MFA with them. A username is kept, as Clerk stores it with
    usernames off, unless it is one Clerk refuses
  - it lacks a first or last name the instance requires
  - it has an authenticator app secret or backup codes, and the instance has
    that turned off. Importing it without them would take away its second
    factor, so the checks offer to turn the setting on instead. Clerk refuses
    backup codes as the only second factor, so when the instance has no other
    one on, that fix turns authenticator apps on in the same patch
  - it has no password, and password is the instance's only way to sign in
    (no code, link, social, or SSO sign-in; a passkey or a password reset does
    not count, as in Clerk)
  - it has no legal acceptance on record, and the instance requires legal
    consent. `--skip-legal-checks`, or a yes at the prompt, imports these users
    without it (`skip_legal_checks`), with a warning
  - its username breaks the instance's username rules (length, letters,
    the allowed special characters). The checks offer the setting that allows
    it. With usernames off, such a username is dropped instead, with a warning.
    Numeric usernames are not offered when the file has phones not in E.164
    form and the instance has phones on, since the setting would make Clerk
    refuse them; the reject counts them
  - its password is not the shape its hasher says (`bcrypt`, with a cost of 4
    to 15, `scrypt_firebase`, `argon2i`/`argon2id`, and `scrypt_werkzeug` are
    checked; other hashers are not, and Clerk refuses a bad one at create)
  - Supabase: its only providers are ones Clerk has off, or doesn't offer at all
    (Figma, Kakao, Keycloak, WorkOS, Zoom, Fly), and it has no verified or
    reserved email or phone the instance signs in with by code or link. The
    checks offer to turn on the first kind; nothing can turn on the second
  - its source ID, primary email, primary phone, or username repeats an
    earlier user in the file that passes the checks above. Only what the
    create sends counts: an extra email is attached after it, and a stripped
    one never goes out. Usernames compare case-insensitively and
    phones ignore punctuation. The first record in the file is kept, whatever
    either holds, and the reject names it (`kept: …`)
  - the instance already has a user with its source ID, email, phone, or
    username (a batched `GET /v1/users` lookup, 100 values a request, through
    the scheduler). A user a continued run found behind its own interrupted
    create does not count
  - it is past the instance's user limit, counted in file order: the limit
    Clerk reports, or for a development instance it doesn't report,
    `CLERK_MIGRATE_DEV_USER_LIMIT` or 100
- **Imported, but not everything comes across** — emails or phones the
  instance is not set up to store, fields Clerk has no place for (`Clerk won't
store: …`), passwords a source had to drop, emails Clerk refuses (malformed,
  or a domain that can't receive mail), and names Clerk refuses (a phone
  number, a URL, HTML, blank, or over 256 bytes: Better Auth's phone sign-up
  stores the number as the name). A password, username, or name whose setting
  is off is stored, and works or shows once it is turned on.
- **Imported** — everyone else.

Any reject stops the import, and it exits 2 with the command that adds
`--allow-partial`. With `--allow-partial`, the rest import and each reject is
recorded as `skipped` with its reason. `--dry-run` exits 2 when the real run
would be refused, 1 on an API, auth, or runtime error, and 0 otherwise. A
refused dry run says so after the checks, with the advice and commands the real
run would give: the `--allow-partial` command when any user passes, and the
earlier run's undo (or continue) when it created some of the rejected users. In
`--json` the preview carries `refused: true`, with `advice` (the real refusal's
sentence) and `steps` (its commands, each a `command` and `description`).

```
Checks
  120 users checked
  ✗ 12 users rejected
      12: only has an unverified email, and this instance requires an email (--reserve-unverified imports it reserved: usable for sign-in, though the auth platform never verified it)
         u_17, u_22, u_40, u_51, u_88, and 7 more
  ⚠ Imported, but not everything comes across
      6 users have a username, which this instance does not use: it is stored, and works only once usernames are turned on
      Clerk won't store: department (120 users)
  ✓ 108 users to import

Or change the instance instead
  Make Email optional at sign-up
    clerk config patch --app app_… --instance ins_… --json '{"auth_email":{"required_for_sign_up":false}}'
  Enable Username
    clerk config patch --app app_… --instance ins_… --json '{"auth_username":{"used_for_sign_up":true}}'
```

Each fix names its instance with `--instance`, so it changes the instance the
import targets, whatever the key's source. A key from `--secret-key` or
`CLERK_SECRET_KEY` names no app, so its fix reads `--app APP_ID`: fill in the
app that owns the instance. The checks say so beneath the fixes, and `--json`
adds `checks.placeholders` (`{ "APP_ID": … }`). When Clerk could not name the
instance (a `key_…` fallback ID), the fix points at the Dashboard instead: in
`--json` it carries `url` in place of `command`.

The fixes are offers, not corrections: an instance that requires an email is
configured as its owner intended, and fixing the export may be the answer. A
fix that only keeps a name, username, or password counts the users that pass
the checks: a rejected user brings none of them across, so the checks don't
offer it for them. A fix that clears a reject, such as making a required name
optional, counts the rejected users too. No fix counts a user that no setting
would let in, such as a duplicate, a skipped user, one with a bad password
hash, or one the user limit leaves out. A rejected user whose only username is
numeric gets no offer to turn usernames on, though doing that and then allowing
numeric usernames can import them. When the instance settings
cannot be read (BAPI `/v1/domains` → the instance's
Frontend API `/v1/environment`), required fields are not checked and the run
says so. When a development instance's user count cannot be read, the run says
so too, rather than checking the headroom against zero.

#### Sign-up restrictions

Every create sends `skip_restriction_checks: true`. The instance's allowlist,
blocklist, disposable-email, and subaddress rules police new sign-ups, and these
users already signed up on the auth platform.

#### Additional identifiers

Only the first verified email and phone go on `POST /v1/users`. Every
additional verified identifier, and every unverified one, is attached
afterwards with its own request, ahead of any create still queued, and backs
off on a `429` like the create. A refusal there does not fail the user — a
duplicate secondary email should not undo an otherwise successful user — but
it is a warning: the summary lists the user under "Imported without an email or
phone Clerk refused", by kind and Clerk's reason (`result.warnings` in
`--json`), and the user's line records it under `refused`, which `runs <id>`
reports too. An attach with no answer stays `pending` for a re-run, and so
does one whose error says nothing about the identifier: a `401`, a `403` other
than `unsupported_country_code` or `not_allowed_access` (the instance's
allowlist or blocklist), or a `429` that outlasts the retries. Those note why
on the line, and `runs <id>` lists them. An attach Clerk refuses as taken
(`form_identifier_exists`) looks the user up with `GET /v1/users/{user_id}`
first: when the user already holds it, an earlier attach with no answer landed,
and it counts as attached. When the lookup gets no answer, the attach stays
`pending`.

The first phone gets the same treatment when Clerk refuses it — a country the
instance does not support, or a number that is not E.164 — and the user has an
email: the create is retried without the phone. The user counts as imported,
and the summary lists them under "Imported without their phone", by Clerk's
reason (`result.warnings` in `--json`). The user's line records the reason
under `phoneRefused`, which `runs <id>` reports too. The retry's `creating`
line carries it as well, so a continue that adopts the user keeps it.

With [reserved](#verified-vs-unverified-identifiers) phones on the create, the
refused one may be any of them, so the verified phone is retried alone first.
Reserved phones the refusal kept off, when Clerk's answer can't say which was
refused, are attached one by one once the user exists, unverified: only the
refused one is lost.

#### Throughput

The import defaults to 100 req/s on production instances and 10 req/s on
development. The production default is half of Clerk's Backend API limit (2000
requests per 10s), which leaves room for the app's other requests. Concurrency
defaults to ~95% of the rate, assuming ~100ms of API latency. Both are
overridable:

| Variable                          | Effect                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------ |
| `CLERK_MIGRATE_RATE_LIMIT`        | Requests per second                                                                        |
| `CLERK_MIGRATE_CONCURRENCY_LIMIT` | Concurrent in-flight requests                                                              |
| `CLERK_MIGRATE_DEV_USER_LIMIT`    | Development-instance user limit the checks use when Clerk doesn't report one (default 100) |

A non-numeric or non-positive value is ignored in favour of the default.

An instance's user limit is checked with the other [checks](#checks), against
the live count (`GET /v1/users/count`). The limit is the one Clerk reports as
`max_allowed_users` on `GET /v1/instance`, on any instance; `null` there means
no limit. Development instances are created with a 100-user limit. Production
instances have none: Clerk reports `null` for them and won't set one. An API
that predates the field leaves a development instance at
`CLERK_MIGRATE_DEV_USER_LIMIT`, or 100.
`--allow-partial` imports up to the headroom. When a limit applies, `--json`'s
`checks.quota` says where it came from (`limitSource`: `instance`, `env`, or
`default`). When no limit applies, `checks.quota` is omitted.

Users that do exceed the limit come back in the error breakdown as
`You have reached your limit of N users`, annotated with what a development
instance can do about it (`result.notes` in `--json`, which carries every such
note the summary prints). The first refusal stops the import: the users it
never sent are counted under "Not sent" (`result.notSent` in `--json`, and
`counts.notSent` in `run.json`), written when the run finishes. A run stopped
with Ctrl-C never finishes, so it can't count them, and `runs <id>` offers its
continue instead. Once the limit is raised, [run the import again](#re-running)
to send them.

### `clerk migrate runs`

`runs` reads the [run store](#the-run-store).

```sh
clerk migrate runs                           # every run, newest first
clerk migrate runs 20260929-141502-a1b2      # one run in full
clerk migrate runs --json
```

| Flag                | Description                   |
| ------------------- | ----------------------------- |
| `[run-id]`          | Show one run instead of all   |
| `--json`            | The same data, on stdout      |
| `--runs-dir <path>` | Read runs from somewhere else |

It prints the runs folder first. The listing shows each run's ID, date, kind,
status, target, file, and counts. `runs <id>` adds the error breakdown and the
users that failed, were skipped, or are `creating` with no answer to confirm the
create (`unconfirmed` in `--json`). It also warns about users imported without
their phone, or an email or phone Clerk refused (`warnings` and
`importedWithout` in `--json`), and lists users with identifiers left to attach
and why (`leftToAttach`). The unconfirmed users, the warnings, and the users
left to attach leave out anyone an undo of the run deleted, and are empty once
the run is undone in full. The not-confirmed and left-to-attach counts in
`runs <id>` and the listing follow them. There, an unconfirmed user an undo
deleted counts as created rather than not confirmed. The error breakdown leaves
out the unconfirmed users that aren't listed.
Then it prints the path to the full record, and what
to run next: for an interrupted or partial import, the import that continues it,
with the flags it ran with, then the undo. The continue is left out when
importing the file again might not reach this run: a newer run of the same file
and source that may be for the same instance (a run under a key's stand-in ID
could be for any instance), a file changed since, or any undo of it. It is also
left out when only `--require-password` skips, or skips for the file's own
data, are left, or for a run from an earlier build, whose flags can't be read.
Both carry what reaches
the run's instance again, from the key its latest attempt used: `--secret-key
<key>` for a key passed with `--secret-key` or exported (as `CLERK_SECRET_KEY`,
or a framework's own variable such as `NUXT_CLERK_SECRET_KEY`), and `--app` and
`--instance` for `--app` or a linked profile (`--secret-key <key>` when the run
is under a stand-in ID: no `--instance` resolves one, and a bare `--app`
resolves development). A key file (`.env`, or a keyless app's) gets no target
flags: it refuses `--instance`, and run from the same project it names the key
itself. The import's own next steps, and a partial undo's, carry the same. An
unknown ID exits 2.

### `clerk migrate undo`

Deletes the users an import run created. The import run is the whole record of
what to delete: every source ID whose latest line is `created`, by the Clerk ID
recorded beside it.

The one search is for a source ID whose latest line is `creating`: the run
stopped with that user's `POST /v1/users` sent and unanswered, so Clerk may
hold the user without its ID on record. Those are looked up by `external_id`,
and only a user carrying the import run's `clerkMigrateRun` marker is deleted:
an app or another tool can make a user with the same source ID, and one
without the marker is left alone.

```sh
clerk migrate undo 20260929-141502-a1b2 --dry-run   # preview, delete nothing
clerk migrate undo 20260929-141502-a1b2             # confirms first
clerk migrate undo 20260929-141502-a1b2 --yes       # no prompt
clerk migrate undo 20260929-141502-a1b2 --json --yes
```

| Flag                  | Description                                                    |
| --------------------- | -------------------------------------------------------------- |
| `<run-id>`            | The import run to undo                                         |
| `--dry-run`           | Show the preview and delete nothing                            |
| `-y, --yes`           | Delete without prompting                                       |
| `--include-signed-in` | With `--yes`, also delete users who signed in since the import |
| `--json`              | Output as JSON. Never prompts, so deleting needs `--yes`       |
| `--runs-dir <path>`   | Read runs from somewhere else                                  |

Plus the targeting flags: `--secret-key`, `--app`, and `--instance`.

It prints the target first, then a preview: how many users will be deleted, and
how many of them have signed in since the import (from each user's
`last_sign_in_at`). When users remain to delete or record as gone, nothing is
deleted without consent: a yes at the prompt, or `--yes`. Without either — an
agent, a non-TTY run, or `--json` — it prints the preview and exits 2 with the
command to run. That command keeps `--runs-dir`, `--app`, `--instance`, and
`--secret-key` (as `<key>`) when they were passed, or it would look in another
runs folder or reach another instance. When none remain, undo completes
without prompting.

`--yes` is consent to undo the import, not to delete accounts people have used
since: when any user has signed in after the import, `--yes` alone exits 2 and
deletes nothing, naming the command with `--include-signed-in` that deletes them
too. A yes at the prompt follows the preview's warning, so it needs no flag.
Right before the deletes, undo looks again, by user rather than by count: a user
who signed in after the preview was in no one's consent, so without
`--include-signed-in` it exits 2 and deletes nothing.

It refuses with exit 2, and deletes nothing, when:

- the resolved key addresses a different instance than the run imported into
  (the error names both)
- the run is not an import run
- the run has already been undone
- the run, or an undo of it, changed while the preview waited for consent (a
  re-import, or another undo): the preview is out of date, so run it again

Deletes go through the same scheduler and `429` backoff as the import. A user
already gone from the instance counts as deleted. The undo is a run of its own,
`kind: "undo"` with `undoes: <id>`. The import is marked `undone` only when
every user is deleted. A partial undo exits 1, and running `undo` again retries
the users that failed, in the same undo run. A Ctrl-C leaves the undo run
`interrupted`, as it does an import, and running `undo` again carries on.

Once undo reaches its preview, `--json` prints one object on stdout, whatever
happens next, unless a Ctrl-C exits first (see `stopped` below). A refusal
before that — no such run, a run that isn't an import,
or a key for another instance — is an error, as it is for every command. The
object:

```json
{
  "target": { "instanceId": "ins_…", "env": "development", "keySource": "--secret-key" },
  "import": { "id": "20260929-141502-a1b2", "kind": "import", … },
  "run": null,
  "preview": { "toDelete": 2, "signedInSince": 1, "alreadyGone": 0, "alreadyDeleted": 0 }
}
```

`import` is the run being undone. `run` is the undo's own run, `null` until one
is written, as an import's is. Once the deletes run, `run` is the undo run, and
`result` holds `deleted`, `failed`, and an `errors` breakdown. When undo stops
before that, the object says why:

- `"dryRun": true`: a dry run.
- `"consent": "required"`: refused for consent. When
  `"includeSignedIn": "required"` is beside it, `--yes` was given, but users
  who signed in since the import also need `--include-signed-in`.
- `"changed": true`: refused because the run changed while the preview waited,
  or another process holds it.
- `"recheckFailed": true`: the second look at sign-ins, right before the
  deletes, failed.
- `"writeFailed": true`: the file system refused a write to the runs folder.
- `"stopped": true`: anything else stopped it. A Ctrl-C may exit before the
  object is printed: `clerk migrate runs` then lists the undo run, if one was
  written, and `runs <id>` shows how far it got.

With `writeFailed` or `stopped`, `run` is the undo run as it stands on disk,
once one was written: its counts come from its lines, and `state` says how it
stopped, as in `clerk migrate runs`.

### `clerk migrate sources`

```sh
clerk migrate sources                 # every source, with what it carries
clerk migrate sources betterauth      # one source in full
clerk migrate sources ./my-source.ts  # a source you wrote
clerk migrate sources --json
```

| Flag       | Description                                                      |
| ---------- | ---------------------------------------------------------------- |
| `[source]` | A built-in key, or the path to a source you wrote, to show fully |
| `--json`   | The same data, on stdout                                         |

`sources` alone prints the table under [Sources](#sources). `sources <source>`
shows one source in full: its export command (when `clerk migrate export` has
one for it), what it carries with a note for each, where each field lands
(`encrypted_password → password`), its fixed defaults, and any caveats. An
unknown key exits 2 and lists the valid ones. There is no intro/outro gutter.
`sources` alone, or with a built-in key, reads a static registry and runs
nothing. With a path, it loads and runs that file, as `--source` does, to check
it and show what it maps.

### `clerk migrate help`

`clerk migrate help` and `clerk migrate <command> --help` print the help for the
group or one command, with examples. `clerk migrate help <command>` does the
same.

## Sources

A source maps one platform's export onto Clerk's user schema, and says what it
brings across. Adding a platform is one file in `sources/` plus one line in
`sources/registry.ts`; `--source`'s tab-completion reads from that array.

| Key          | Reads                         | Passwords | MFA     | Metadata |
| ------------ | ----------------------------- | --------- | ------- | -------- |
| `clerk`      | Clerk Dashboard export        | partial   | partial | partial  |
| `auth0`      | Auth0 Management API          | partial   | no      | yes      |
| `authjs`     | Auth.js / NextAuth user table | no        | no      | no       |
| `betterauth` | Better Auth export            | yes       | no      | no       |
| `firebase`   | `firebase auth:export`        | yes       | no      | no       |
| `supabase`   | Supabase `auth.users` export  | yes       | no      | partial  |
| `workos`     | WorkOS User Management API    | partial   | no      | yes      |

There is no column for social sign-ins, because no source copies them and none
needs to. Every source shows the same note instead: enable the same providers in
Clerk, and a user who signs in with one is linked to their imported account by
verified email. See
[account linking](https://clerk.com/docs/guides/configure/auth-strategies/social-connections/account-linking).
The import's checks count the providers in a Supabase, Auth0, or Auth.js file and offer
to enable any that are off. Auth0's come from each `user_id`'s prefix
(`github|…`), so a user who linked a second provider counts under the first.

### `--source`

`clerk migrate import` takes `--source <key|path>`:

- A value starting with `./`, `../`, or `/`, or ending in `.ts`, `.js`, or
  `.mjs`, is loaded as a [custom source](#custom-sources).
- Anything else must be a built-in key. An unknown key exits 2 with the list of
  valid keys.

A file `clerk migrate export` wrote names its own source, so it needs none.

### Custom sources

Migrating from a platform with no built-in, without recompiling the CLI:

```sh
clerk migrate import users.json --source ./my-platform.ts
```

The file lives in **your** project, not in the CLI, and is imported at runtime.
It exports the same shape the built-ins use, as plain data. It can't import
from the CLI, since there is nothing in a compiled binary to import from, but
it can import your project's own files:

```ts
export default {
  key: "myplatform",
  label: "My Platform",
  description: "Exports from My Platform's admin console.",
  transformer: {
    account_ref: "userId", // required: becomes the Clerk user's external_id
    // Created verified: map an address the auth platform never confirmed to "unverifiedEmailAddresses".
    contact_email: "email",
    pw_bcrypt: "password",
    // full_name is left unmapped: postTransform splits it below.
  },
  carries: {
    passwords: {
      level: "yes",
      note: "bcrypt hashes from the pw_bcrypt column.",
    },
    mfa: { level: "no", note: "Not exported." },
    metadata: { level: "no", note: "Not exported." },
  },
  defaults: { passwordHasher: "bcrypt" },
  postTransform: (user) => {
    // Unmapped columns arrive under their own names.
    const [first, ...rest] = String(user.full_name ?? "")
      .trim()
      .split(/\s+/);
    if (first) user.firstName = first;
    if (rest.length) user.lastName = rest.join(" ");
    delete user.full_name;
  },
};
```

Two optional hooks run around the `transformer` mapping:

- `postTransform(user, context)` runs once per user, after the mapping. `user`
  holds the mapped fields, plus every column the `transformer` doesn't name,
  still under its own name. Change `user` in place; the return value is
  ignored. It must be synchronous: an `async` hook, or one that returns a
  promise, stops the import, since its changes would arrive after the user
  was checked. One that throws stops the import with the source's key, the
  row number, and the error. `context` holds per-run values a built-in needs,
  such as Firebase's hash parameters; a custom source can ignore it.
- `preTransform(filePath, fileType)` runs once, before the file is read, and
  may be `async`. `fileType` is `"application/json"`, `"text/csv"`, or `""`.
  Return `{ filePath, data?, csvHeaders? }`: `filePath` is the file to read
  (the same one, or one you wrote in the same format as `fileType`), `data` is the users when you parsed them
  yourself and skips reading the file, and `csvHeaders` names the columns of
  a CSV with no header row. It isn't called for a file from
  `clerk migrate export`, which holds its users already.

A `transformer` target that isn't a Clerk field, like `full_name: "name"`, is
only a rename: Clerk won't store it unless `postTransform` moves it.

TypeScript is fine — Bun's transpiler is part of the runtime, so `interface`,
`satisfies`, and `as const` all work in a file the compiled binary imports.
Plain `.js` works too.

An import run records a custom source's key and a hash of the file, so an
edited source counts as a different source. A re-run with an edited source,
or with another source altogether, won't continue the earlier run of the file,
and won't start a new one beside it unasked either: while that run isn't
undone, it refuses with exit 2 and names it, since the users it created would
come back as conflicts. Pass `--new-run` to start
a new run anyway, or undo the earlier one first. The hash covers that file
only: a local helper it imports is not part of it, so after editing one, or
when running a copy of the file beside different helpers, pass `--new-run`
rather than continue a run made with the old ones.

#### Validation

The file is code the CLI executes, so its shape is checked before use and
rejected with the specific problem rather than crashing mid-pipeline:

| Problem                                             | Message                                                                                                    |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Path does not exist                                 | `No source file at /abs/path.ts.`                                                                          |
| No default export, but a named one                  | ``has no default export. Found named export `myPlatform` — did you mean `export default`?``                |
| Does not parse                                      | `Could not load ./f.ts: Expected identifier but found ","`                                                 |
| Nothing maps to `userId`                            | ``no source field maps to `userId`. Every user needs one — it becomes the Clerk user's external_id``       |
| No `carries`                                        | `` `carries` must say what the source brings across: { passwords, mfa, metadata }, each { level, note } `` |
| `key` clashes with a built-in                       | `key is "clerk", which is already a built-in source`                                                       |
| `preTransform` or `postTransform` is not a function | `` `preTransform` must be a function when present `` (likewise `postTransform`)                            |
| `caveats` is not a list of strings                  | `` `caveats` must be an array of strings when present ``                                                   |

The `userId` check is the load-bearing one: without it the import would run to
completion and create every user with no `external_id`, which is what makes a
migration re-runnable.

### Metadata

Metadata a user can edit on the auth platform — Auth0's `user_metadata`,
Supabase's `raw_user_meta_data` — goes to Clerk's `unsafe_metadata`, which is
the user-editable one. Public metadata is read-only to the user, so putting it
there would take away an edit the user had. Metadata only the source's backend
can set — Auth0's `app_metadata`, WorkOS's `metadata` — goes to
`private_metadata`, which the client cannot read either. Apps often trust these
for a plan or a role, and `unsafe_metadata` would let the user change them. A
WorkOS user's `id` becomes Clerk's `external_id`, and its own `external_id`, if
it has one, is kept as `private_metadata.workosExternalId`. A
key an app put in its tokens (an Auth0 Action claim, a WorkOS JWT template)
belongs in `public_metadata`, and in the Clerk session token: move it after the
import. A Clerk Dashboard CSV carries no metadata.

### Better Auth passwords

Better Auth hashes with its own scrypt by default and lets an app swap in bcrypt
or argon2, so one database can hold more than one kind. The hasher is detected
per user:

| Stored value                | Sent as                                                    |
| --------------------------- | ---------------------------------------------------------- |
| `<32 hex>:<128 hex>`        | `scrypt:16384:16:1$<salt>$<key>`, hasher `scrypt_werkzeug` |
| `$2a$`, `$2b$`, or `$2y$`   | `bcrypt`                                                   |
| `$argon2id$` or `$argon2i$` | `argon2id` or `argon2i`                                    |
| anything else               | dropped                                                    |

Better Auth's scrypt uses the hex salt string as the salt and a 64-byte key,
which is what `scrypt_werkzeug` verifies once N, r, and p are written inline. It
also normalizes a password to NFKC before hashing, and Clerk does not, so a
password whose NFKC form differs will not verify and that user resets it.
`clerk migrate sources betterauth` lists that caveat.

A password Clerk cannot verify is **dropped, not rejected**: dropping it doesn't
reject the user, who imports without it and can sign in another way or reset
it. Their run line carries `passwordDropped: true`. The usual [checks](#checks)
still apply to what is left, so where a password is the instance's only way to
sign in, a user left without one is rejected there.

**Unverified emails are common.** Better Auth doesn't require email
verification unless the app turned on `requireEmailVerification`, so many users
have `emailVerified` false, and their emails come across as unverified. On an
instance that requires an email at sign-up, the checks reject those users, and
the fix they print is to make email optional at sign-up. Imported that way, the
address stays on the user, unverified.

### Verified vs unverified identifiers

Every platform records verification differently, and each source declares
which style it uses. An identifier the auth platform never confirmed is routed to
`unverifiedEmailAddresses` / `unverifiedPhoneNumbers` rather than the primary
field, because Clerk creates primary identifiers **verified** — sending an
unconfirmed address there would silently promote it.

- **Boolean** (`auth0`, `betterauth`, `firebase`, `workos`): `true`/`false`. A CSV export stringifies these, so `"false"` is
  read as false, not as a non-empty string. `TRUE`, `FALSE`, `t`, and `f` read
  too, as a spreadsheet or psql writes them. `firebase`'s flag is `emailVerified`,
  which covers email only.
- **Timestamp** (`authjs`, `supabase`): a nullable confirmation time. `""`,
  `null`, `nil`, `undefined`, and `\N`, in any case, mean not verified; any other
  value means verified, even a string that isn't a date. For `authjs`, `0` (the
  epoch) and a value that isn't a date mean not verified too.

A Clerk export keeps an unverified primary email or phone unverified.

Firebase phones import verified, so `--reserve-unverified` doesn't apply to them.
Firebase has no phone-verified field: a user confirms a number by SMS, and an
admin vouches for one set through the Admin SDK, as with a phone an admin adds in
Clerk. A number on the record signs in by SMS when the Firebase project has the
Phone provider on.

**Unverified or reserved.** By default an unverified identifier is attached
after the user exists (`POST /v1/email_addresses` or `POST /v1/phone_numbers`,
`verified: false`). The user
cannot sign in with it, and another user can claim it by verifying it first.
`--reserve-unverified`, or a yes at the prompt a human gets when the file has
any, creates them **reserved** instead, on `POST /v1/users` through
`email_address_identification_status` / `phone_number_identification_status`.
A reserved identifier is unverified, but usable for sign-in and locked to the
user, and becomes verified the first time the user signs in with a code or
link sent to it. That is how most auth platforms treat an unconfirmed address, but it lets the user
sign in with one nobody proved they own, so it is opt-in. `-y`, `--json`, and
agent mode never ask, and keep them unverified without the flag.

Clerk links a social sign-in to a reserved email. When the provider returns it
as verified, Clerk also signs the user out of their existing sessions, and a
user imported with a password must reset it before signing in with it again.
When the provider doesn't verify the address, Clerk asks the user to verify it
before linking. See
[account linking](https://clerk.com/docs/guides/configure/auth-strategies/social-connections/account-linking#reserved-email-address).

A run records its choice (`reserveUnverified` in `run.json`), and a continued
run reuses it without asking, so every user of one run is created the same way.
A run recorded before the choice existed asks once, and records the answer.
`--reserve-unverified` on a continue of a run that kept them unverified is
refused; pass `--new-run` to change modes. A user a run adopts keeps the mode
its first create recorded (`reserved` on its `creating` line). When Clerk
refused a phone and the retry went out without the reserved phones, that line
lists them as `pending`, and a continue that adopts the user attaches them,
unverified. One Clerk refuses again is a warning, recorded under `refused`. A
lone reserved phone the retry already counts as refused is under `phoneRefused`
instead, and isn't sent again.

A reserved identifier is checked for duplicates like a verified one, since it
goes on the user's create. If an instance user, or an earlier record in the
file that passes the checks, already holds it, the whole user is rejected.
Without reserving, only that address fails to attach: the user is imported
with a warning, and the address is recorded under `refused`. If that
rejects users you want, import without reserving.

### Firebase hash parameters

Firebase uses a modified scrypt, so Clerk needs the project's four parameters
alongside each digest. Find them in the Firebase console under
**Authentication → Users → (⋮) → Password hash parameters**, and put them in
place of `SIGNER_KEY`, `SALT_SEPARATOR`, and the two numbers:

```sh
clerk migrate import users.json --source firebase -y \
  --firebase-signer-key SIGNER_KEY --firebase-salt-separator SALT_SEPARATOR \
  --firebase-rounds 8 --firebase-mem-cost 14
```

A project with no salt separator passes `--firebase-salt-separator ""` (or
`CLERK_FIREBASE_SALT_SEPARATOR=""`).

All four are **required as a set** — supplying some but not all is a usage error
naming what is missing. Rejecting a partial set prevents importing a digest that
cannot verify: users would import successfully and then be unable to sign in.

The flags are read first, then the export file's envelope, which carries the
parameters when `clerk migrate export firebase` could read them from the
project, then the `CLERK_FIREBASE_*` variables, and last a prompt at a terminal.
The flags win, for an export file with no parameters or the wrong ones. They
must be the parameters that produced the exported hashes.
The envelope sits in the gitignored run folder, since the signer key is a
Firebase secret.

An export with no password hashes needs no parameters at all.

## Schema fields

What a source maps _onto_. Every user is validated against this schema
before any request is made, so a field a source produces that is not listed
here is dropped — Zod strips unknown keys — and never reaches Clerk. The checks
warn about each one (`Clerk won't store: …`). Writing a custom source means
targeting these names exactly.

The schema lives in `validator.ts`; adding a platform means adding a source,
not editing it.

**Required:** `userId` (`string`). It becomes the Clerk user's `external_id`,
which is what makes a migration re-runnable.

**Identifiers.** At least one of these must be present, or the import's checks
reject the user as invalid. Each accepts a single value or an array.

| Field                      | Type                 | Description                        |
| -------------------------- | -------------------- | ---------------------------------- |
| `email`                    | `string \| string[]` | Primary verified email address(es) |
| `emailAddresses`           | `string \| string[]` | Additional verified emails         |
| `unverifiedEmailAddresses` | `string \| string[]` | Unverified emails                  |
| `phone`                    | `string \| string[]` | Primary verified phone number(s)   |
| `phoneNumbers`             | `string \| string[]` | Additional verified phones         |
| `unverifiedPhoneNumbers`   | `string \| string[]` | Unverified phones                  |
| `username`                 | `string`             | Username                           |

**Profile, password, and 2FA.**

| Field                | Type                 | Description                                         |
| -------------------- | -------------------- | --------------------------------------------------- |
| `firstName`          | `string`             | First name                                          |
| `lastName`           | `string`             | Last name                                           |
| `password`           | `string`             | The hashed password from the auth platform          |
| `passwordHasher`     | `enum`               | **Required whenever `password` is set** (see below) |
| `totpSecret`         | `string`             | TOTP secret                                         |
| `backupCodesEnabled` | `boolean`            | Whether backup codes are enabled                    |
| `backupCodes`        | `string \| string[]` | Backup codes                                        |

Clerk verifies the digest as-is, so `passwordHasher` must name the algorithm the
source actually used:

`argon2i`, `argon2id`, `awscognito`, `bcrypt`, `bcrypt_peppered`,
`bcrypt_sha256_django`, `hmac_sha256_utf16_b64`, `ldap_ssha`, `md5`,
`md5_phpass`, `md5_salted`, `phpass`, `pbkdf2_sha1`, `pbkdf2_sha256`,
`pbkdf2_sha256_django`, `pbkdf2_sha512`, `pbkdf2_sha512_hex`, `scrypt_firebase`,
`scrypt_werkzeug`, `sha256`, `sha256_salted`, `sha512_symfony`

A user with an unrecognized hasher is rejected by the checks, naming the
hasher, like any other invalid user.

**Metadata.**

| Field             | Type     | Description                                              |
| ----------------- | -------- | -------------------------------------------------------- |
| `unsafeMetadata`  | `object` | Readable **and writable** by the client — never trust it |
| `publicMetadata`  | `object` | Readable by the client, writable only server-side        |
| `privateMetadata` | `object` | Server-side only                                         |

**Account state.** These are passed straight through to `POST /v1/users`, and
are how a Clerk-to-Clerk migration keeps original signup dates instead of
stamping every user with today's.

| Field                       | Type      | Description                                                                          |
| --------------------------- | --------- | ------------------------------------------------------------------------------------ |
| `createdAt`                 | `string`  | Original creation timestamp. A number is epoch milliseconds, or seconds below `1e11` |
| `legalAcceptedAt`           | `string`  | When legal terms were accepted                                                       |
| `banned`                    | `boolean` | Whether the user is banned                                                           |
| `bypassClientTrust`         | `boolean` | Skip client trust verification                                                       |
| `createOrganizationEnabled` | `boolean` | Whether the user can create orgs                                                     |
| `createOrganizationsLimit`  | `number`  | Maximum orgs the user can create                                                     |
| `deleteSelfEnabled`         | `boolean` | Whether the user can delete their account                                            |
| `skipLegalChecks`           | `boolean` | Skip legal acceptance checks                                                         |
| `skipPasswordChecks`        | `boolean` | Skip password requirements on import                                                 |

## What telemetry records

`clerk migrate` adds two fields to the ones every command sends, `migrate_source` and `instance_id`, and gives `app_id` and `stage` values of its own:

| Field            | What it holds                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `migrate_source` | Where the users come from: a built-in source or export platform (`auth0`, `clerk`, …), or `custom` for a source you wrote. Never its path or its key. Null when the run stopped before it knew the source.                                                                                                                                                                             |
| `instance_id`    | The Clerk instance the command acted on (`ins_…`). For `export clerk`, the instance it read. Before the run resolves its instance, the `--instance` you passed, unchecked, when it's an `ins_…` ID. Null when there's neither, or when Clerk didn't confirm the instance.                                                                                                              |
| `app_id`         | Its app (`app_…`): from `--app`, or from the linked profile when that profile owns the instance. Before the run resolves its target, the `--app` you passed, unchecked, when it's an `app_…` ID. When the run learned nothing about its target, the linked project's app, as for every command. Null for a key for another app's instance, or one whose instance Clerk didn't confirm. |
| `stage`          | How far the run got: one funnel per subcommand, below. Null for `runs` and `sources`, which are one step each.                                                                                                                                                                                                                                                                         |

`workspace_id` is the linked profile's only when `app_id` is that profile's app. Telemetry never sends a `key_…` stand-in (the hash a run records when `GET /v1/instance` fails), an `--instance` alias, or an app label.

Stages, in the order each subcommand runs them. Telemetry sends the last stage set, so a failure or a Ctrl-C reports where the run stopped:

- `import`: `migrate_source`, `migrate_target_setup` (sign-in, link), `migrate_input`, `migrate_target`, `migrate_resume`, `migrate_load`, `migrate_checks`, `migrate_confirm`, `migrate_import`, `done`. Terminal branches: `migrate_already_imported`, `migrate_dry_run`, `migrate_nothing_to_import`.
- `export`: `migrate_pick_platform` (bare `clerk migrate export` only), `migrate_export_read` (credentials and reading users), `migrate_export_write`, `done`.
- `undo`: `migrate_run_lookup`, `migrate_target`, `migrate_inspect`, `migrate_confirm`, `migrate_delete`, `done`. Terminal branch: `migrate_dry_run`.

A run that finishes part-way exits nonzero without throwing, and carries a code so it is not an uncoded error:

| Ending                                                | `error_code`               | Exit |
| ----------------------------------------------------- | -------------------------- | ---- |
| `import --dry-run` the checks would refuse            | `migrate_checks_rejected`  | 2    |
| `import` where some users failed or are not confirmed | `migrate_import_partial`   | 1    |
| `undo` with deletes left                              | `migrate_undo_incomplete`  | 1    |
| `export` the platform cut short                       | `migrate_export_truncated` | 1    |

`clerk migrate` also adds a `migrate` segment to the `User-Agent` of its Backend API requests (`Clerk-CLI/<version> (…; migrate)`), so Clerk's logs can count the users each migration creates. The CLI follows the same rules as for telemetry: it leaves the segment out when telemetry is off and, outside CI, until the telemetry notice has shown.

## API endpoints

| Method   | Path                                                    | Used by                                                                                                                        |
| -------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `POST`   | `/v1/users`                                             | `migrate import` — creates each user                                                                                           |
| `POST`   | `/v1/email_addresses`                                   | `migrate import` — attaches additional emails                                                                                  |
| `POST`   | `/v1/phone_numbers`                                     | `migrate import` — attaches additional phones                                                                                  |
| `GET`    | `/v1/users/{user_id}`                                   | `migrate import` — an attach refused as taken checks whether the user already holds it                                         |
| `GET`    | `/v1/users?limit=&offset=&order_by=+created_at`         | `migrate export clerk` — pages the whole instance, oldest first, 500 at a time                                                 |
| `GET`    | `/v1/users?limit=&starting_after=&order_by=+created_at` | `migrate export clerk` — pages the whole instance, oldest first, 500 at a time, each page from the last user of the one before |
| `GET`    | `/v1/users/count`                                       | `migrate import` — headroom against the instance's user limit                                                                  |
| `GET`    | `/v1/users?external_id=…`                               | `migrate import` — checks for users already in the instance, 100 values a call                                                 |
| `GET`    | `/v1/users?external_id=…`                               | `migrate import` — a continue looks up users whose create was in flight                                                        |
| `GET`    | `/v1/users?external_id=…`                               | `migrate undo` — finds users whose create was in flight when the import stopped                                                |
| `GET`    | `/v1/users?user_id=…`                                   | `migrate undo` — reads the imported users back, 100 a call                                                                     |
| `DELETE` | `/v1/users/{user_id}`                                   | `migrate undo` — deletes one user                                                                                              |
| `GET`    | `/v1/instance`                                          | `migrate import`, `undo`, `export clerk` — names the instance behind the key; `migrate import` also reads its user limit       |
| `GET`    | `/v1/domains`                                           | `migrate import` checks — resolves the Frontend API host                                                                       |

The checks also read the instance's Frontend API `GET /v1/environment`
(bootstrapping a dev browser first on development instances) for its
attributes and enabled social providers. Nothing in `clerk migrate` writes
instance settings: the checks print the `clerk config patch` to run instead.

Three exports talk to their own platform rather than to Clerk:

| Method | Path                                           | Used by                                                           |
| ------ | ---------------------------------------------- | ----------------------------------------------------------------- |
| `POST` | `https://<tenant>/oauth/token`                 | `export auth0` — Management API access token                      |
| `GET`  | `https://<tenant>/api/v2/users`                | `export auth0` — 100 per page, 1000 users maximum                 |
| `POST` | `https://oauth2.googleapis.com/token`          | `export firebase` — RS256 assertion → access token                |
| `GET`  | `…/v1/projects/{project_id}/accounts:batchGet` | `export firebase` — pages users, 1000 at a time                   |
| `GET`  | `…/admin/v2/projects/{project_id}/config`      | `export firebase` — reads the scrypt hash parameters              |
| `GET`  | `…/user_management/users`                      | `export workos` — 100 per page, cursor-paginated                  |
| `GET`  | `…/user_management/users/{id}/identities`      | `export workos` — when identity lookups are enabled, one per user |

The two Identity Toolkit paths are on `identitytoolkit.googleapis.com`, or on
`FIREBASE_AUTH_EMULATOR_HOST` when that is set. The emulator needs no token, so
the export skips that request, and it may not carry the hash parameters: pass
them to the import. The two WorkOS paths are on `api.workos.com`.

The database exports (`supabase`, `authjs`, `betterauth`) connect over
`--db-url`. Auth.js and Better Auth also accept a `libsql://` URL, which goes
over HTTP: it posts to the server's pipeline endpoint. Supabase takes Postgres
only.

## Notes

- `userId` in the source file becomes the Clerk user's `external_id`. That is
  what makes a migration re-runnable and reversible.
- CSV input is coerced before validation: `a@x.dev,b@x.dev` and `["a@x.dev"]`
  both become arrays, `"true"`/`1` become booleans, and JSON metadata columns
  are parsed. An empty column is dropped rather than sent as null.
- A user must end up with at least one identifier (email, phone, or username).
  Users that do not are rejected by the checks as invalid.
