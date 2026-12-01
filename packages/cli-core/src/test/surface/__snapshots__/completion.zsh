#compdef clerk
###-begin-clerk-completions-###
#
# Static completion script for Zsh
#
# Installation:
#   clerk completion zsh > ~/.zsh/completions/_clerk
#   then add ~/.zsh/completions to your fpath
#

_clerk() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'init:Initialize Clerk in your project'
    'auth:Manage authentication'
    'link:Link this project to a Clerk application'
    'unlink:Unlink this project from its Clerk application'
    'whoami:Show the current logged-in user and linked application'
    'open:Open Clerk resources in your browser'
    'apps:Manage your Clerk applications'
    'users:Manage Clerk users'
    'logs:Read your instance'\''s Application Logs'
    'impersonate:Impersonate a Clerk user'
    'imp:Impersonate a Clerk user'
    'env:Manage environment variables'
    'config:Manage instance configuration'
    'telemetry:Control CLI usage telemetry (status, disable, enable)'
    'feedback:Report a wrong result, a confusing error, a missing capability or a needed improvement to Clerk'
    'enable:Enable Clerk features on the linked instance'
    'disable:Disable Clerk features on the linked instance'
    'api:Call any Clerk API endpoint (200+; `clerk api ls` to browse)'
    'doctor:Check your project'\''s Clerk integration health'
    'security:Audit an instance against Clerk'\''s security recommendations'
    'mcp:Manage the Clerk remote MCP server connection for AI editors and CLIs'
    'agents:Set up Clerk auth for agent tooling you build, such as MCP servers'
    'completion:Generate shell autocompletion script'
    'update:Update the Clerk CLI to the latest version'
    'deploy:Deploy a Clerk application to production'
    'webhooks:Stream webhook events to a local handler and verify their signatures'
    'migrate:Migrate users into Clerk from another auth platform or another Clerk instance'
    'bird:Play Clerk Bird, a Flappy Bird game in your terminal'
  )

  local -a specs
  specs=(
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        init)
          _clerk_init
          ;;
        auth)
          _clerk_auth
          ;;
        link)
          _clerk_link
          ;;
        unlink)
          _clerk_unlink
          ;;
        whoami)
          _clerk_whoami
          ;;
        open)
          _clerk_open
          ;;
        apps)
          _clerk_apps
          ;;
        users)
          _clerk_users
          ;;
        logs)
          _clerk_logs
          ;;
        impersonate)
          _clerk_impersonate
          ;;
        imp)
          _clerk_imp
          ;;
        env)
          _clerk_env
          ;;
        config)
          _clerk_config
          ;;
        telemetry)
          _clerk_telemetry
          ;;
        feedback)
          _clerk_feedback
          ;;
        enable)
          _clerk_enable
          ;;
        disable)
          _clerk_disable
          ;;
        api)
          _clerk_api
          ;;
        doctor)
          _clerk_doctor
          ;;
        security)
          _clerk_security
          ;;
        mcp)
          _clerk_mcp
          ;;
        agents)
          _clerk_agents
          ;;
        completion)
          _clerk_completion
          ;;
        update)
          _clerk_update
          ;;
        deploy)
          _clerk_deploy
          ;;
        webhooks)
          _clerk_webhooks
          ;;
        migrate)
          _clerk_migrate
          ;;
        bird)
          _clerk_bird
          ;;
      esac
      ;;
  esac
}

_clerk_init() {
  local -a specs
  specs=(
    '(--framework)--framework[Framework to set up (skips auto-detection)]:value:(next astro nuxt tanstack-start react-router vue expo react javascript express fastify ios android macos)'
    '(--pm)--pm[Package manager to use (skips prompt/auto-detection)]:value:(bun pnpm yarn npm)'
    '(--name)--name[Project name for --starter (skips prompt)]:value:'
    '(--app)--app[Application ID to link (skips interactive picker)]:value:'
    '(--starter --no-starter)--starter[Create a new project from a starter template]'
    '(--starter --no-starter)--no-starter[Disable starter]'
    '(--accountless --no-accountless)--accountless[Force accountless development keys, even when logged in (only for supported frameworks)]'
    '(--accountless --no-accountless)--no-accountless[Disable accountless]'
    '(--login --no-login)--login[Force the authenticated flow\: log in and link a real application instead of accountless keys]'
    '(--login --no-login)--no-login[Disable login]'
    '(--template)--template[Pre-configure the accountless application from a Clerk application template. Implies --accountless]:value:(b2b-saas b2c-saas native waitlist)'
    '(--fresh --no-fresh)--fresh[Replace an existing unclaimed accountless application with a new one, instead of keeping it. Only applies when the strategy resolves to accountless — errors otherwise]'
    '(--fresh --no-fresh)--no-fresh[Disable fresh]'
    '(--dry-run --no-dry-run)--dry-run[Inspect the project and print the setup plan without changing anything (iOS, macOS, and Android)]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
    '(--json --no-json)--json[Print the setup result as JSON (iOS, macOS, and Android)]'
    '(--json --no-json)--no-json[Disable json]'
    '(--xcode-project)--xcode-project[Xcode project or workspace to set up]:value:'
    '(--xcode-target)--xcode-target[Xcode app target to set up, by name or ID]:value:'
    '(--xcode-configuration)--xcode-configuration[Xcode build configuration to inspect]:value:'
    '(--apple-sdk)--apple-sdk[Clerk SDK products\: core (ClerkKit) or ui (ClerkKit + ClerkKitUI)]:value:(core ui)'
    '(--bundle-id)--bundle-id[Bundle ID for a new iOS or macOS app with --starter, or to register when Xcode'\''s is ambiguous]:value:'
    '(--app-id-prefix)--app-id-prefix[10-character Apple App ID Prefix to register, or to confirm an existing registration'\''s legacy prefix]:value:'
    '(--team-id)--team-id[Apple Developer Team ID for a new iOS or macOS app with --starter (skips the team prompt)]:value:'
    '(--sign-in-with-apple --no-sign-in-with-apple)--sign-in-with-apple[Enable native Sign in with Apple]'
    '(--sign-in-with-apple --no-sign-in-with-apple)--no-sign-in-with-apple[Disable sign-in-with-apple]'
    '(--prebuilt-auth-ui --no-prebuilt-auth-ui)--prebuilt-auth-ui[Add Clerk'\''s prebuilt sign-in screen to an unchanged SwiftUI (ClerkKitUI) or Compose (clerk-android-ui) starter]'
    '(--prebuilt-auth-ui --no-prebuilt-auth-ui)--no-prebuilt-auth-ui[Disable prebuilt-auth-ui]'
    '(--android-module)--android-module[Android application module to set up, relative to the project root]:value:'
    '(--android-package)--android-package[Installed applicationId to register, including any variant suffix]:value:'
    '*--android-fingerprint[SHA-256 signing certificate fingerprints to register, besides the debug keystore'\''s]:value:'
    '(--android-sdk)--android-sdk[Clerk SDK artifact\: core (clerk-android-api) or ui (clerk-android-ui)]:value:(core ui)'
    '(--sign-in-with-google --no-sign-in-with-google)--sign-in-with-google[Enable native Sign in with Google for an Android app (Clerk Google connection with a Web client)]'
    '(--sign-in-with-google --no-sign-in-with-google)--no-sign-in-with-google[Disable sign-in-with-google]'
    '(--google-client-id)--google-client-id[Google Web client ID for --sign-in-with-google]:value:'
    '(--google-client-secret-file)--google-client-secret-file[File holding the Google Web client secret or the Google Cloud OAuth client JSON download; - reads standard input]:value:'
    '(--relink --no-relink)--relink[Let --app replace this folder'\''s link to a different application]'
    '(--relink --no-relink)--no-relink[Disable relink]'
    '(--yes -y --no-yes)--yes[Skip confirmation prompts]'
    '(--yes -y --no-yes)-y[Skip confirmation prompts]'
    '(--yes -y --no-yes)--no-yes[Disable yes]'
    '(--skills --no-skills)--skills[Skip the optional agent skills install prompt (--no-skills)]'
    '(--skills --no-skills)--no-skills[Disable skills]'
  )
  _arguments "${specs[@]}"
}

_clerk_auth() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'login:Log in to your Clerk account'
    'signin:Log in to your Clerk account'
    'logout:Log out of your Clerk account'
    'signout:Log out of your Clerk account'
  )

  local -a specs
  specs=(
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        login)
          _clerk_auth_login
          ;;
        signin)
          _clerk_auth_signin
          ;;
        logout)
          _clerk_auth_logout
          ;;
        signout)
          _clerk_auth_signout
          ;;
      esac
      ;;
  esac
}

_clerk_auth_login() {
  local -a specs
  specs=(
    '(--yes -y --no-yes)--yes[Proceed with OAuth without prompting when already logged in]'
    '(--yes -y --no-yes)-y[Proceed with OAuth without prompting when already logged in]'
    '(--yes -y --no-yes)--no-yes[Disable yes]'
  )
  _arguments "${specs[@]}"
}

_clerk_auth_signin() {
  local -a specs
  specs=(
    '(--yes -y --no-yes)--yes[Proceed with OAuth without prompting when already logged in]'
    '(--yes -y --no-yes)-y[Proceed with OAuth without prompting when already logged in]'
    '(--yes -y --no-yes)--no-yes[Disable yes]'
  )
  _arguments "${specs[@]}"
}

_clerk_auth_logout() {
}

_clerk_auth_signout() {
}

_clerk_link() {
  local -a specs
  specs=(
    '(--app)--app[Application ID to link (skips interactive picker)]:value:'
  )
  _arguments "${specs[@]}"
}

_clerk_unlink() {
  local -a specs
  specs=(
    '(--yes --no-yes)--yes[Skip confirmation prompt]'
    '(--yes --no-yes)--no-yes[Disable yes]'
  )
  _arguments "${specs[@]}"
}

_clerk_whoami() {
  local -a specs
  specs=(
    '(--json --no-json)--json[Output JSON]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_open() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'dashboard:Open the linked app'\''s dashboard in your browser'
  )

  local -a specs
  specs=(
    '(--print --no-print)--print[Print the URL without opening the browser]'
    '(--print --no-print)--no-print[Disable print]'
    -
    parent-arguments
    ':Optional dashboard subpath (e.g. users, api-keys, settings):'
    -
    subcommands
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        dashboard)
          _clerk_open_dashboard
          ;;
      esac
      ;;
  esac
}

_clerk_open_dashboard() {
  local -a specs
  specs=(
    '(--print --no-print)--print[Print the URL without opening the browser]'
    '(--print --no-print)--no-print[Disable print]'
    ':Optional dashboard subpath (e.g. users, api-keys, settings):'
  )
  _arguments "${specs[@]}"
}

_clerk_apps() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'list:List your Clerk applications'
    'create:Create a new Clerk application'
  )

  local -a specs
  specs=(
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        list)
          _clerk_apps_list
          ;;
        create)
          _clerk_apps_create
          ;;
      esac
      ;;
  esac
}

_clerk_apps_list() {
  local -a specs
  specs=(
    '(--json --no-json)--json[Output as JSON]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_apps_create() {
  local -a specs
  specs=(
    '(--json --no-json)--json[Output as JSON]'
    '(--json --no-json)--no-json[Disable json]'
    ':Application name:'
  )
  _arguments "${specs[@]}"
}

_clerk_users() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'list:List users'
    'create:Create a user'
    'open:Open a user'\''s dashboard page in your browser'
  )

  local -a specs
  specs=(
    '(--secret-key)--secret-key[Backend API secret key to use]:value:'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        list)
          _clerk_users_list
          ;;
        create)
          _clerk_users_create
          ;;
        open)
          _clerk_users_open
          ;;
      esac
      ;;
  esac
}

_clerk_users_list() {
  local -a specs
  specs=(
    '(--json --no-json)--json[Output as JSON]'
    '(--json --no-json)--no-json[Disable json]'
    '(--limit)--limit[Maximum users to return (1-250, default 100)]:value:'
    '(--offset)--offset[Users to skip before returning results (0+)]:value:'
    '(--query)--query[Search across common user fields]:value:'
    '*--email-address[Filter by email address (repeat or comma-separate)]:value:'
    '*--phone-number[Filter by phone number (repeat or comma-separate)]:value:'
    '*--username[Filter by username (repeat or comma-separate)]:value:'
    '*--user-id[Filter by user ID (repeat or comma-separate)]:value:'
    '*--external-id[Filter by external ID (repeat or comma-separate)]:value:'
    '(--order-by)--order-by[Order by a supported field, optionally prefixed with + or -]:value:(created_at +created_at -created_at email_address +email_address -email_address first_name +first_name -first_name last_name +last_name -last_name phone_number +phone_number -phone_number username +username -username last_sign_in_at +last_sign_in_at -last_sign_in_at)'
    '(--secret-key)--secret-key[Backend API secret key to use]:value:'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
  )
  _arguments "${specs[@]}"
}

_clerk_users_create() {
  local -a specs
  specs=(
    '(--json --no-json)--json[Output as JSON]'
    '(--json --no-json)--no-json[Disable json]'
    '(--email)--email[Email address]:value:'
    '(--phone)--phone[Phone number]:value:'
    '(--username)--username[Username]:value:'
    '(--password)--password[Password]:value:'
    '(--first-name)--first-name[First name]:value:'
    '(--last-name)--last-name[Last name]:value:'
    '(--external-id)--external-id[External ID]:value:'
    '(--data -d)--data[Inline BAPI request body]:value:'
    '(--data -d)-d[Inline BAPI request body]:value:'
    '(--file)--file[Read BAPI request body from a file]:value:'
    '(--dry-run --no-dry-run)--dry-run[Show the request without executing it]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
    '(--yes --no-yes)--yes[Skip confirmation prompt]'
    '(--yes --no-yes)--no-yes[Disable yes]'
    '(--secret-key)--secret-key[Backend API secret key to use]:value:'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
  )
  _arguments "${specs[@]}"
}

_clerk_users_open() {
  local -a specs
  specs=(
    '(--print --no-print)--print[Print the URL without opening the browser]'
    '(--print --no-print)--no-print[Disable print]'
    '(--secret-key)--secret-key[Backend API secret key to use]:value:'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    ':User ID to open. Omit to pick interactively.:'
  )
  _arguments "${specs[@]}"
}

_clerk_logs() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'list:List logs, newest first, or follow new ones with --follow'
    'get:Show the logs of a log group (a sign-in or sign-up), oldest first'
    'schema:List every log event type, or show the payload fields of one'
  )

  local -a specs
  specs=(
    '(--json --no-json)--json[Output as JSON (one log per line with --follow)]'
    '(--json --no-json)--no-json[Disable json]'
    '(--follow --no-follow)--follow[Keep running and print new logs as they arrive, oldest first, for live debugging (a log more than 10s older than the newest one printed may be missed). To export or sync logs, use log drains\: https\://clerk.com/docs/guides/dashboard/logs/application-logs#export-logs]'
    '(--follow --no-follow)--no-follow[Disable follow]'
    '(--interval)--interval[How often --follow polls for new logs (at least 1s, default 2s)]:value:'
    '(--limit)--limit[Maximum logs to return (1-500, default 50; with --follow, the backfill). With --grouped it counts items, each a flow with its events or a log outside one, up to 100]:value:'
    '(--cursor)--cursor[Continue from the cursor a previous run printed]:value:'
    '(--grouped --no-grouped)--grouped[One row per sign-in or sign-up flow, with its events below. Filters keep flows with a matching event; the time range picks flows by when they started]'
    '(--grouped --no-grouped)--no-grouped[Disable grouped]'
    '*--group-type[With --grouped, only flows of this type; repeatable]:value:(sign_in sign_up)'
    '*--status[With --grouped, only flows that ended this way; repeatable]:value:(completed failed)'
    '(--since)--since[Only logs from the last duration (30m, 2h, 7d, 1h30m)]:value:'
    '(--from)--from[Only logs at or after a time (ISO 8601, YYYY-MM-DD or Unix ms)]:value:'
    '(--to)--to[Only logs at or before a time (ISO 8601, YYYY-MM-DD or Unix ms)]:value:'
    '(--type)--type[Only logs of a type; a trailing * matches a prefix (sign_in.*)]:value:'
    '(--user)--user[Only logs where the user is the actor or subject]:value:'
    '(--identifier)--identifier[Only logs for an email, phone number, username or web3 wallet (exact)]:value:'
    '(--actor)--actor[Only logs with this actor]:value:'
    '(--subject)--subject[Only logs with this subject]:value:'
    '(--session)--session[Only logs from requests made with this session]:value:'
    '(--client)--client[Only logs of a client]:value:'
    '(--ip)--ip[Only logs from an IP address]:value:'
    '(--trace)--trace[Only logs of a trace]:value:'
    '(--impersonator)--impersonator[Only logs made while this user impersonated someone]:value:'
    '*--payload-filter[Only logs whose payload field equals a value (repeatable; needs --type)]:value:'
    '(--fields)--fields[Payload fields to include, comma-separated (needs --type)]:value:'
    '(--match)--match[Match all filters (default) or any of them]:value:(all any)'
    '(--end-user-only --no-end-user-only)--end-user-only[Deprecated\: has no effect]'
    '(--end-user-only --no-end-user-only)--no-end-user-only[Disable end-user-only]'
    '(--secret-key)--secret-key[Backend API secret key to use]:value:'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        list)
          _clerk_logs_list
          ;;
        get)
          _clerk_logs_get
          ;;
        schema)
          _clerk_logs_schema
          ;;
      esac
      ;;
  esac
}

_clerk_logs_list() {
  local -a specs
  specs=(
    '(--json --no-json)--json[Output as JSON (one log per line with --follow)]'
    '(--json --no-json)--no-json[Disable json]'
    '(--follow --no-follow)--follow[Keep running and print new logs as they arrive, oldest first, for live debugging (a log more than 10s older than the newest one printed may be missed). To export or sync logs, use log drains\: https\://clerk.com/docs/guides/dashboard/logs/application-logs#export-logs]'
    '(--follow --no-follow)--no-follow[Disable follow]'
    '(--interval)--interval[How often --follow polls for new logs (at least 1s, default 2s)]:value:'
    '(--limit)--limit[Maximum logs to return (1-500, default 50; with --follow, the backfill). With --grouped it counts items, each a flow with its events or a log outside one, up to 100]:value:'
    '(--cursor)--cursor[Continue from the cursor a previous run printed]:value:'
    '(--grouped --no-grouped)--grouped[One row per sign-in or sign-up flow, with its events below. Filters keep flows with a matching event; the time range picks flows by when they started]'
    '(--grouped --no-grouped)--no-grouped[Disable grouped]'
    '*--group-type[With --grouped, only flows of this type; repeatable]:value:(sign_in sign_up)'
    '*--status[With --grouped, only flows that ended this way; repeatable]:value:(completed failed)'
    '(--since)--since[Only logs from the last duration (30m, 2h, 7d, 1h30m)]:value:'
    '(--from)--from[Only logs at or after a time (ISO 8601, YYYY-MM-DD or Unix ms)]:value:'
    '(--to)--to[Only logs at or before a time (ISO 8601, YYYY-MM-DD or Unix ms)]:value:'
    '(--type)--type[Only logs of a type; a trailing * matches a prefix (sign_in.*)]:value:'
    '(--user)--user[Only logs where the user is the actor or subject]:value:'
    '(--identifier)--identifier[Only logs for an email, phone number, username or web3 wallet (exact)]:value:'
    '(--actor)--actor[Only logs with this actor]:value:'
    '(--subject)--subject[Only logs with this subject]:value:'
    '(--session)--session[Only logs from requests made with this session]:value:'
    '(--client)--client[Only logs of a client]:value:'
    '(--ip)--ip[Only logs from an IP address]:value:'
    '(--trace)--trace[Only logs of a trace]:value:'
    '(--impersonator)--impersonator[Only logs made while this user impersonated someone]:value:'
    '*--payload-filter[Only logs whose payload field equals a value (repeatable; needs --type)]:value:'
    '(--fields)--fields[Payload fields to include, comma-separated (needs --type)]:value:'
    '(--match)--match[Match all filters (default) or any of them]:value:(all any)'
    '(--end-user-only --no-end-user-only)--end-user-only[Deprecated\: has no effect]'
    '(--end-user-only --no-end-user-only)--no-end-user-only[Disable end-user-only]'
    '(--secret-key)--secret-key[Backend API secret key to use]:value:'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
  )
  _arguments "${specs[@]}"
}

_clerk_logs_get() {
  local -a specs
  specs=(
    '(--json --no-json)--json[Output as JSON]'
    '(--json --no-json)--no-json[Disable json]'
    '(--limit)--limit[Maximum logs to return (1-500, default 50)]:value:'
    '(--cursor)--cursor[Continue from a previous run'\''s cursor.next, or a group'\''s events_cursor]:value:'
    '(--type)--type[Only logs of a type; a trailing * matches a prefix (sign_in.*)]:value:'
    '(--user)--user[Only logs where the user is the actor or subject]:value:'
    '(--identifier)--identifier[Only logs for an email, phone number, username or web3 wallet (exact)]:value:'
    '(--actor)--actor[Only logs with this actor]:value:'
    '(--subject)--subject[Only logs with this subject]:value:'
    '(--session)--session[Only logs from requests made with this session]:value:'
    '(--client)--client[Only logs of a client]:value:'
    '(--ip)--ip[Only logs from an IP address]:value:'
    '(--trace)--trace[Only logs of a trace]:value:'
    '(--impersonator)--impersonator[Only logs made while this user impersonated someone]:value:'
    '*--payload-filter[Only logs whose payload field equals a value (repeatable; needs --type)]:value:'
    '(--fields)--fields[Payload fields to include, comma-separated (needs --type)]:value:'
    '(--match)--match[Match all filters (default) or any of them]:value:(all any)'
    '(--end-user-only --no-end-user-only)--end-user-only[Deprecated\: has no effect]'
    '(--end-user-only --no-end-user-only)--no-end-user-only[Disable end-user-only]'
    '(--secret-key)--secret-key[Backend API secret key to use]:value:'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    ':A log group ID\: a sign-in ID (sia_...) or a sign-up ID (sua_...):'
  )
  _arguments "${specs[@]}"
}

_clerk_logs_schema() {
  local -a specs
  specs=(
    '(--json --no-json)--json[Output as JSON]'
    '(--json --no-json)--no-json[Disable json]'
    '(--secret-key)--secret-key[Backend API secret key to use]:value:'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    ':An event type (sign_in.completed), a wildcard (sign_in.*) or a family (sign_in); omit to list every type:'
  )
  _arguments "${specs[@]}"
}

_clerk_impersonate() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'revoke:Revoke an actor token, or its impersonation session if already accepted'
  )

  local -a specs
  specs=(
    '(--actor)--actor[Extra context appended to the actor stamp\: cli\:<email>+<context>]:value:'
    '(--expires-in)--expires-in[Actor token lifetime in seconds (default 3600)]:value:'
    '(--open --no-open)--open[Open the sign-in URL in your browser immediately, skipping the prompt]'
    '(--open --no-open)--no-open[Disable open]'
    '(--print --no-print)--print[Print the sign-in URL only — no prompt, no browser]'
    '(--print --no-print)--no-print[Disable print]'
    '(--yes --no-yes)--yes[Skip the impersonation confirmation prompt]'
    '(--yes --no-yes)--no-yes[Disable yes]'
    '(--secret-key)--secret-key[Backend API secret key to use]:value:'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    -
    parent-arguments
    ':User ID (user_...), exact email, or search term to impersonate. Omit to pick interactively.:'
    -
    subcommands
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        revoke)
          _clerk_impersonate_revoke
          ;;
      esac
      ;;
  esac
}

_clerk_impersonate_revoke() {
  local -a specs
  specs=(
    '(--user)--user[Impersonated user'\''s ID (user_...) — required to end the session once the token was accepted]:value:'
    '(--secret-key)--secret-key[Backend API secret key to use]:value:'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    ':Actor token ID to revoke:'
  )
  _arguments "${specs[@]}"
}

_clerk_imp() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'revoke:Revoke an actor token, or its impersonation session if already accepted'
  )

  local -a specs
  specs=(
    '(--actor)--actor[Extra context appended to the actor stamp\: cli\:<email>+<context>]:value:'
    '(--expires-in)--expires-in[Actor token lifetime in seconds (default 3600)]:value:'
    '(--open --no-open)--open[Open the sign-in URL in your browser immediately, skipping the prompt]'
    '(--open --no-open)--no-open[Disable open]'
    '(--print --no-print)--print[Print the sign-in URL only — no prompt, no browser]'
    '(--print --no-print)--no-print[Disable print]'
    '(--yes --no-yes)--yes[Skip the impersonation confirmation prompt]'
    '(--yes --no-yes)--no-yes[Disable yes]'
    '(--secret-key)--secret-key[Backend API secret key to use]:value:'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    -
    parent-arguments
    ':User ID (user_...), exact email, or search term to impersonate. Omit to pick interactively.:'
    -
    subcommands
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        revoke)
          _clerk_imp_revoke
          ;;
      esac
      ;;
  esac
}

_clerk_imp_revoke() {
  local -a specs
  specs=(
    '(--user)--user[Impersonated user'\''s ID (user_...) — required to end the session once the token was accepted]:value:'
    '(--secret-key)--secret-key[Backend API secret key to use]:value:'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    ':Actor token ID to revoke:'
  )
  _arguments "${specs[@]}"
}

_clerk_env() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'pull:Pull environment variables from Clerk into your local env file'
  )

  local -a specs
  specs=(
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        pull)
          _clerk_env_pull
          ;;
      esac
      ;;
  esac
}

_clerk_env_pull() {
  local -a specs
  specs=(
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    '(--file)--file[Target env file (default\: auto-detect)]:value:'
    '(--print --no-print)--print[Print KEY=value lines to stdout instead of writing an env file]'
    '(--print --no-print)--no-print[Disable print]'
  )
  _arguments "${specs[@]}"
}

_clerk_config() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'pull:Pull instance configuration from Clerk'
    'schema:Pull instance config schema from Clerk'
    'patch:Partially update instance configuration (PATCH)'
    'put:Replace entire instance configuration (PUT)'
  )

  local -a specs
  specs=(
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        pull)
          _clerk_config_pull
          ;;
        schema)
          _clerk_config_schema
          ;;
        patch)
          _clerk_config_patch
          ;;
        put)
          _clerk_config_put
          ;;
      esac
      ;;
  esac
}

_clerk_config_pull() {
  local -a specs
  specs=(
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    '(--output)--output[Write config to a file instead of stdout]:value:'
    '*--keys[Top-level config keys to retrieve, comma-separated or repeated (e.g. auth_email,session)]:value:'
  )
  _arguments "${specs[@]}"
}

_clerk_config_schema() {
  local -a specs
  specs=(
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    '(--output)--output[Write schema to a file instead of stdout]:value:'
    '*--keys[Top-level schema sections to retrieve, comma-separated or repeated (e.g. auth_email,session)]:value:'
  )
  _arguments "${specs[@]}"
}

_clerk_config_patch() {
  local -a specs
  specs=(
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    '(--file)--file[Read config JSON from a file]:value:'
    '(--json)--json[Pass config JSON inline]:value:'
    '(--dry-run --no-dry-run)--dry-run[Show what would be sent without making the API call]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
    '(--yes --no-yes)--yes[Skip confirmation prompts]'
    '(--yes --no-yes)--no-yes[Disable yes]'
    '(--destructive --no-destructive)--destructive[Allow destructive changes that delete resources (e.g. session templates, custom OAuth providers) rather than just resetting config to defaults]'
    '(--destructive --no-destructive)--no-destructive[Disable destructive]'
  )
  _arguments "${specs[@]}"
}

_clerk_config_put() {
  local -a specs
  specs=(
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    '(--file)--file[Read config JSON from a file]:value:'
    '(--json)--json[Pass config JSON inline]:value:'
    '(--dry-run --no-dry-run)--dry-run[Show what would be sent without making the API call]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
    '(--yes --no-yes)--yes[Skip confirmation prompts]'
    '(--yes --no-yes)--no-yes[Disable yes]'
    '(--destructive --no-destructive)--destructive[Allow destructive changes that delete resources (e.g. session templates, custom OAuth providers) rather than just resetting config to defaults]'
    '(--destructive --no-destructive)--no-destructive[Disable destructive]'
  )
  _arguments "${specs[@]}"
}

_clerk_telemetry() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'status:Show whether telemetry is enabled and why'
    'disable:Disable telemetry for this machine (persisted)'
    'enable:Re-enable telemetry for this machine'
  )

  local -a specs
  specs=(
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        status)
          _clerk_telemetry_status
          ;;
        disable)
          _clerk_telemetry_disable
          ;;
        enable)
          _clerk_telemetry_enable
          ;;
      esac
      ;;
  esac
}

_clerk_telemetry_status() {
}

_clerk_telemetry_disable() {
}

_clerk_telemetry_enable() {
}

_clerk_feedback() {
  local -a specs
  specs=(
    '(--goal)--goal[What you were trying to do (required)]:value:'
    '(--attempted)--attempted[What you ran and what you expected (required)]:value:'
    '(--issue)--issue[What went wrong or was confusing (required)]:value:'
    '(--outcome)--outcome[How it ended\: blocked, worked_around, succeeded_with_friction (required)]:value:(blocked worked_around succeeded_with_friction)'
    '(--command)--command[The CLI command involved, as typed after `clerk` (e.g. "users list"); arguments and flags after it are dropped]:value:'
    '(--error-text)--error-text[The exact error you saw]:value:'
    '(--error-code)--error-code[The code from the error output (e.g. not_linked); case does not matter, and it is sent in lowercase]:value:'
    '(--suggestion)--suggestion[What would have helped]:value:'
    '(--dry-run --no-dry-run)--dry-run[Show the report that would be sent and whether a real run would send it now, without sending it]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
    '(--yes --no-yes)--yes[Skip the confirmation prompt]'
    '(--yes --no-yes)--no-yes[Disable yes]'
  )
  _arguments "${specs[@]}"
}

_clerk_enable() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'orgs:Enable organizations on the linked instance'
    'organizations:Enable organizations on the linked instance'
    'billing:Enable billing for organizations and/or users'
  )

  local -a specs
  specs=(
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        orgs)
          _clerk_enable_orgs
          ;;
        organizations)
          _clerk_enable_organizations
          ;;
        billing)
          _clerk_enable_billing
          ;;
      esac
      ;;
  esac
}

_clerk_enable_orgs() {
  local -a specs
  specs=(
    '(--app)--app[Application ID to target]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or instance ID)]:value:'
    '(--force-selection --no-force-selection)--force-selection[Force organization selection on login]'
    '(--force-selection --no-force-selection)--no-force-selection[Disable force-selection]'
    '(--auto-create --no-auto-create)--auto-create[Auto-create an organization for new users]'
    '(--auto-create --no-auto-create)--no-auto-create[Disable auto-create]'
    '(--max-members)--max-members[Maximum members per organization]:value:'
    '(--domains --no-domains)--domains[Enable verified domains]'
    '(--domains --no-domains)--no-domains[Disable domains]'
    '(--yes --no-yes)--yes[Skip confirmation prompts]'
    '(--yes --no-yes)--no-yes[Disable yes]'
    '(--dry-run --no-dry-run)--dry-run[Show the patch that would be sent without applying it]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
  )
  _arguments "${specs[@]}"
}

_clerk_enable_organizations() {
  local -a specs
  specs=(
    '(--app)--app[Application ID to target]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or instance ID)]:value:'
    '(--force-selection --no-force-selection)--force-selection[Force organization selection on login]'
    '(--force-selection --no-force-selection)--no-force-selection[Disable force-selection]'
    '(--auto-create --no-auto-create)--auto-create[Auto-create an organization for new users]'
    '(--auto-create --no-auto-create)--no-auto-create[Disable auto-create]'
    '(--max-members)--max-members[Maximum members per organization]:value:'
    '(--domains --no-domains)--domains[Enable verified domains]'
    '(--domains --no-domains)--no-domains[Disable domains]'
    '(--yes --no-yes)--yes[Skip confirmation prompts]'
    '(--yes --no-yes)--no-yes[Disable yes]'
    '(--dry-run --no-dry-run)--dry-run[Show the patch that would be sent without applying it]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
  )
  _arguments "${specs[@]}"
}

_clerk_enable_billing() {
  local -a specs
  specs=(
    '*--for[Billing targets (orgs and/or users), comma-separated or repeated (e.g. orgs,users). Defaults to both when omitted.]:value:'
    '(--app)--app[Application ID to target]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or instance ID)]:value:'
    '(--yes --no-yes)--yes[Skip confirmation prompts]'
    '(--yes --no-yes)--no-yes[Disable yes]'
    '(--dry-run --no-dry-run)--dry-run[Show the patch that would be sent without applying it]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
    '(--skills --no-skills)--skills[Skip the optional `clerk-billing` agent skill install]'
    '(--skills --no-skills)--no-skills[Disable skills]'
  )
  _arguments "${specs[@]}"
}

_clerk_disable() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'orgs:Disable organizations on the linked instance'
    'organizations:Disable organizations on the linked instance'
    'billing:Disable billing for organizations and/or users (does not disable organizations themselves)'
  )

  local -a specs
  specs=(
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        orgs)
          _clerk_disable_orgs
          ;;
        organizations)
          _clerk_disable_organizations
          ;;
        billing)
          _clerk_disable_billing
          ;;
      esac
      ;;
  esac
}

_clerk_disable_orgs() {
  local -a specs
  specs=(
    '(--app)--app[Application ID to target]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or instance ID)]:value:'
    '(--yes --no-yes)--yes[Skip confirmation prompts]'
    '(--yes --no-yes)--no-yes[Disable yes]'
    '(--dry-run --no-dry-run)--dry-run[Show the patch that would be sent without applying it]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
  )
  _arguments "${specs[@]}"
}

_clerk_disable_organizations() {
  local -a specs
  specs=(
    '(--app)--app[Application ID to target]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or instance ID)]:value:'
    '(--yes --no-yes)--yes[Skip confirmation prompts]'
    '(--yes --no-yes)--no-yes[Disable yes]'
    '(--dry-run --no-dry-run)--dry-run[Show the patch that would be sent without applying it]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
  )
  _arguments "${specs[@]}"
}

_clerk_disable_billing() {
  local -a specs
  specs=(
    '*--for[Billing targets (orgs and/or users), comma-separated or repeated (e.g. orgs,users). Defaults to both when omitted.]:value:'
    '(--app)--app[Application ID to target]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or instance ID)]:value:'
    '(--yes --no-yes)--yes[Skip confirmation prompts]'
    '(--yes --no-yes)--no-yes[Disable yes]'
    '(--dry-run --no-dry-run)--dry-run[Show the patch that would be sent without applying it]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
  )
  _arguments "${specs[@]}"
}

_clerk_api() {
  local -a specs
  specs=(
    '(--method -X)--method[HTTP method (default\: GET, or POST if body provided)]:value:'
    '(--method -X)-X[HTTP method (default\: GET, or POST if body provided)]:value:'
    '(--data -d)--data[JSON request body]:value:'
    '(--data -d)-d[JSON request body]:value:'
    '(--file)--file[Read request body from a file]:value:'
    '(--include --no-include)--include[Show response headers]'
    '(--include --no-include)--no-include[Disable include]'
    '(--app)--app[Application ID to target when resolving keys]:value:'
    '(--secret-key)--secret-key[Override the secret key]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or instance ID)]:value:'
    '(--platform --no-platform)--platform[Use the Platform API (applications and instances) instead of the Backend API; has its own endpoint list]'
    '(--platform --no-platform)--no-platform[Disable platform]'
    '(--fapi --no-fapi)--fapi[Use the instance'\''s public Frontend API (unauthenticated endpoints only; host derived from the publishable key)]'
    '(--fapi --no-fapi)--no-fapi[Disable fapi]'
    '(--dry-run --no-dry-run)--dry-run[Show the request without executing it]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
    '(--yes --no-yes)--yes[Skip confirmation for mutating requests]'
    '(--yes --no-yes)--no-yes[Disable yes]'
    ':API endpoint path, '\''ls'\'' to list endpoints, or omit for interactive mode:'
    ':Filter keyword, or an endpoint path to also show its request body fields (used with '\''ls'\''):'
  )
  _arguments "${specs[@]}"
}

_clerk_doctor() {
  local -a specs
  specs=(
    '(--verbose --no-verbose)--verbose[Show detailed output for each check]'
    '(--verbose --no-verbose)--no-verbose[Disable verbose]'
    '(--json --no-json)--json[Output results as JSON]'
    '(--json --no-json)--no-json[Disable json]'
    '(--spotlight --no-spotlight)--spotlight[Only show warnings and failures]'
    '(--spotlight --no-spotlight)--no-spotlight[Disable spotlight]'
    '(--fix --no-fix)--fix[Attempt to auto-fix issues]'
    '(--fix --no-fix)--no-fix[Disable fix]'
    '(--xcode-project)--xcode-project[Xcode project or workspace to check]:value:'
    '(--xcode-target)--xcode-target[Xcode app target to check, by name or ID]:value:'
    '(--xcode-configuration)--xcode-configuration[Xcode build configuration to check]:value:'
    '(--app-id-prefix)--app-id-prefix[Apple App ID Prefix to check the native registration against, such as a legacy prefix]:value:'
    '(--android-module)--android-module[Android application module to check, relative to the project]:value:'
    '(--android-package)--android-package[Installed applicationId to check, including any variant suffix]:value:'
    '*--android-fingerprint[SHA-256 signing certificate fingerprints to check against the registration]:value:'
  )
  _arguments "${specs[@]}"
}

_clerk_security() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'audit:Evaluate the instance and report unmet recommendations'
    'fix:Apply the config patch for one or more recommendations'
    'checks:List the recommendations the audit checks, without contacting Clerk'
  )

  local -a specs
  specs=(
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    '(--json --no-json)--json[Output the report as JSON]'
    '(--json --no-json)--no-json[Disable json]'
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        audit)
          _clerk_security_audit
          ;;
        fix)
          _clerk_security_fix
          ;;
        checks)
          _clerk_security_checks
          ;;
      esac
      ;;
  esac
}

_clerk_security_audit() {
  local -a specs
  specs=(
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    '(--json --no-json)--json[Output the report as JSON]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_security_fix() {
  local -a specs
  specs=(
    '(--all --no-all)--all[Fix every unmet critical and recommended check that has an inline patch, plus what those fixes unlock]'
    '(--all --no-all)--no-all[Disable all]'
    '(--good-to-have --no-good-to-have)--good-to-have[With --all, also apply the good-to-have tier]'
    '(--good-to-have --no-good-to-have)--no-good-to-have[Disable good-to-have]'
    '*--factors[Second factors for `mfa`\: authenticator, backup-code, sms (comma-separated; asked interactively when omitted)]:value:'
    '(--strategy)--strategy[Sign-in method for `passwordless-auth` (asked interactively when omitted)]:value:(email-code email-link phone-code passkey)'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    '(--dry-run --no-dry-run)--dry-run[Validate server-side and preview the diff without applying it]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
    '(--yes --no-yes)--yes[Skip the confirmation prompt (required in agent mode)]'
    '(--yes --no-yes)--no-yes[Disable yes]'
    '(--json --no-json)--json[Output the result summary as JSON]'
    '(--json --no-json)--no-json[Disable json]'
    '*:Recommendation ids to fix (shown in the audit); omit to pick interactively:'
  )
  _arguments "${specs[@]}"
}

_clerk_security_checks() {
  local -a specs
  specs=(
    '(--json --no-json)--json[Output the catalog as JSON]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_mcp() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'install:Register the Clerk remote MCP server in supported clients'
    'list:List Clerk MCP entries registered across detected clients'
    'uninstall:Remove the Clerk MCP entry from supported clients'
  )

  local -a specs
  specs=(
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        install)
          _clerk_mcp_install
          ;;
        list)
          _clerk_mcp_list
          ;;
        uninstall)
          _clerk_mcp_uninstall
          ;;
      esac
      ;;
  esac
}

_clerk_mcp_install() {
  local -a specs
  specs=(
    '*--client[MCP client to target (repeatable; claude, cursor, vscode, windsurf, gemini, codex, opencode, openclaw, warp, hermes, fx, copilot). Default\: all detected.]:value:'
    '(--name)--name[Entry name in the client config (default\: "clerk")]:value:'
    '(--all --no-all)--all[Install into every detected client without prompting]'
    '(--all --no-all)--no-all[Disable all]'
    '(--json --no-json)--json[Output as JSON]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_mcp_list() {
  local -a specs
  specs=(
    '(--json --no-json)--json[Output as JSON]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_mcp_uninstall() {
  local -a specs
  specs=(
    '*--client[MCP client to target (repeatable; claude, cursor, vscode, windsurf, gemini, codex, opencode, openclaw, warp, hermes, fx, copilot). Default in human mode\: pick from installed; in agent mode\: all clients.]:value:'
    '(--all --no-all)--all[Remove from every client without prompting]'
    '(--all --no-all)--no-all[Disable all]'
    '(--name)--name[Entry name to remove (default\: "clerk")]:value:'
    '(--json --no-json)--json[Output as JSON]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_agents() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'mcp:Use Clerk as the OAuth authorization server of your own MCP server'
  )

  local -a specs
  specs=(
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        mcp)
          _clerk_agents_mcp
          ;;
      esac
      ;;
  esac
}

_clerk_agents_mcp() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'configure:Register an MCP server URL as an OAuth resource so Clerk issues tokens for it; the first server on an instance also turns on the audience claim and client ID metadata documents'
    'check:Check an MCP server'\''s Clerk setup\: the resource is registered, the audience claim and client registration are on, and its protected resource metadata is reachable. Sends no MCP request'
  )

  local -a specs
  specs=(
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        configure)
          _clerk_agents_mcp_configure
          ;;
        check)
          _clerk_agents_mcp_check
          ;;
      esac
      ;;
  esac
}

_clerk_agents_mcp_configure() {
  local -a specs
  specs=(
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    '(--json --no-json)--json[Output the result as JSON]'
    '(--json --no-json)--no-json[Disable json]'
    '(--dry-run --no-dry-run)--dry-run[Show what would change without writing anything]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
    '(--yes --no-yes)--yes[Skip confirmation prompts]'
    '(--yes --no-yes)--no-yes[Disable yes]'
    ':Public https URL of the MCP server, e.g. https\://mcp.example.com/mcp:'
  )
  _arguments "${specs[@]}"
}

_clerk_agents_mcp_check() {
  local -a specs
  specs=(
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    '(--json --no-json)--json[Output the result as JSON]'
    '(--json --no-json)--no-json[Disable json]'
    ':Registered MCP server URL to check; optional when the instance has exactly one:'
  )
  _arguments "${specs[@]}"
}

_clerk_completion() {
  local -a specs
  specs=(
    ':Shell type (bash, zsh, fish, powershell):(bash zsh fish powershell)'
  )
  _arguments "${specs[@]}"
}

_clerk_update() {
  local -a specs
  specs=(
    '(--channel)--channel[Release channel to update to (e.g. latest, canary)]:value:'
    '(--yes -y --no-yes)--yes[Skip confirmation prompt]'
    '(--yes -y --no-yes)-y[Skip confirmation prompt]'
    '(--yes -y --no-yes)--no-yes[Disable yes]'
    '(--all --no-all)--all[Update every clerk install found on PATH, not just the first]'
    '(--all --no-all)--no-all[Disable all]'
  )
  _arguments "${specs[@]}"
}

_clerk_deploy() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'status:Show production deploy status (read-only)'
  )

  local -a specs
  specs=(
    '(--domain)--domain[Production domain you own (skips the prompt; in agent mode, creates the production instance)]:value:'
    '(--yes --no-yes)--yes[Skip the confirmations before the production instance is created]'
    '(--yes --no-yes)--no-yes[Disable yes]'
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        status)
          _clerk_deploy_status
          ;;
      esac
      ;;
  esac
}

_clerk_deploy_status() {
  local -a specs
  specs=(
    '(--wait --no-wait)--wait[Wait for DNS, SSL, and email DNS verification with retries]'
    '(--wait --no-wait)--no-wait[Disable wait]'
  )
  _arguments "${specs[@]}"
}

_clerk_webhooks() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'token:Generate a relay token (c_ + 10 base62 chars) for `listen --token`'
    'listen:Stream webhook events to your terminal and forward them to a local handler'
    'verify:Verify a webhook signature locally (offline, no auth required)'
  )

  local -a specs
  specs=(
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        token)
          _clerk_webhooks_token
          ;;
        listen)
          _clerk_webhooks_listen
          ;;
        verify)
          _clerk_webhooks_verify
          ;;
      esac
      ;;
  esac
}

_clerk_webhooks_token() {
  local -a specs
  specs=(
    '(--json --no-json)--json[Output as JSON ({ "token"\: "c_..." })]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_webhooks_listen() {
  local -a specs
  specs=(
    '(--forward-to)--forward-to[Local URL to POST deliveries to (required)]:value:'
    '(--token)--token[Pin the relay token so the inbox URL stays fixed across machines. Format\: c_ + 10 base62 chars (generate with `clerk webhooks token`)]:value:'
    '*--header[Extra header for the forwarded request (key\:value); repeat for multiple headers (svix-* can'\''t be overridden)]:value:'
    '*-H[Extra header for the forwarded request (key\:value); repeat for multiple headers (svix-* can'\''t be overridden)]:value:'
    '(--json --no-json)--json[Output as NDJSON (agent/pipe mode)]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_webhooks_verify() {
  local -a specs
  specs=(
    '(--secret)--secret[Signing secret (whsec_...), always required]:value:'
    '(--delivery)--delivery[One `listen` event NDJSON line as @file or - for stdin (alternative to the four explicit flags)]:value:'
    '(--payload)--payload[Raw request body as @file or - for stdin]:value:'
    '(--id)--id[The svix-id header value]:value:'
    '(--timestamp)--timestamp[The svix-timestamp header value (Unix epoch seconds)]:value:'
    '(--signature)--signature[The raw svix-signature header value (may hold multiple entries)]:value:'
    '(--json --no-json)--json[Output as JSON]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_migrate() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'import:Import users from an exported JSON or CSV file'
    'export:Export users from an auth platform, ready for `clerk migrate import`'
    'undo:Delete the users an import run created'
    'runs:List migration runs, or show one'
    'sources:List the sources an import can read, or show one in full'
  )

  local -a specs
  specs=(
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        import)
          _clerk_migrate_import
          ;;
        export)
          _clerk_migrate_export
          ;;
        undo)
          _clerk_migrate_undo
          ;;
        runs)
          _clerk_migrate_runs
          ;;
        sources)
          _clerk_migrate_sources
          ;;
      esac
      ;;
  esac
}

_clerk_migrate_import() {
  local -a specs
  specs=(
    '(--source)--source[Where the file came from\: a built-in source, or a source you wrote (https\://clerk.com/docs/guides/development/migrating/custom-source). Not needed for a file from `clerk migrate export`, though a source you wrote replaces its own]:value:'
    '(--dry-run --no-dry-run)--dry-run[Check the file against the instance, report, and write nothing]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
    '(--allow-partial --no-allow-partial)--allow-partial[Import the users that pass the checks, and skip the rest]'
    '(--allow-partial --no-allow-partial)--no-allow-partial[Disable allow-partial]'
    '(--new-run --no-new-run)--new-run[Start a new run instead of continuing an earlier one of this file]'
    '(--new-run --no-new-run)--no-new-run[Disable new-run]'
    '(--require-password --no-require-password)--require-password[Import only users that have a password]'
    '(--require-password --no-require-password)--no-require-password[Disable require-password]'
    '(--skip-legal-checks --no-skip-legal-checks)--skip-legal-checks[Import users with no legal acceptance on record into an instance that requires it]'
    '(--skip-legal-checks --no-skip-legal-checks)--no-skip-legal-checks[Disable skip-legal-checks]'
    '(--reserve-unverified --no-reserve-unverified)--reserve-unverified[Create emails and phones the auth platform never verified as reserved (usable for sign-in, locked to the user) instead of unverified]'
    '(--reserve-unverified --no-reserve-unverified)--no-reserve-unverified[Disable reserve-unverified]'
    '(--firebase-signer-key)--firebase-signer-key[Firebase base64 signer key (overrides the export file), or CLERK_FIREBASE_SIGNER_KEY (does not)]:value:'
    '(--firebase-salt-separator)--firebase-salt-separator[Firebase base64 salt separator, or CLERK_FIREBASE_SALT_SEPARATOR]:value:'
    '(--firebase-rounds)--firebase-rounds[Firebase scrypt rounds, or CLERK_FIREBASE_ROUNDS]:value:'
    '(--firebase-mem-cost)--firebase-mem-cost[Firebase scrypt memory cost, or CLERK_FIREBASE_MEM_COST]:value:'
    '(--yes -y --no-yes)--yes[Import without prompting]'
    '(--yes -y --no-yes)-y[Import without prompting]'
    '(--yes -y --no-yes)--no-yes[Disable yes]'
    '(--json --no-json)--json[Output as JSON; never prompts, so pair it with --yes to import]'
    '(--json --no-json)--no-json[Disable json]'
    '(--secret-key)--secret-key[Backend API secret key to use]:value:'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    '(--runs-dir)--runs-dir[Where migration runs are kept (default\: .clerk/migrate in the project, or CLERK_MIGRATE_DIR)]:value:'
    ':The export file, or the ID of the export run that wrote it:'
  )
  _arguments "${specs[@]}"
}

_clerk_migrate_export() {
  local context state state_descr line
  typeset -A opt_args

  local -a commands
  commands=(
    'clerk:Export users from a Clerk instance'
    'auth0:Export users from an Auth0 tenant'
    'firebase:Export users from a Firebase project'
    'workos:Export users from a WorkOS tenant'
    'supabase:Export users from a Supabase Postgres database'
    'authjs:Export users from an Auth.js database'
    'betterauth:Export users from a Better Auth database'
  )

  local -a specs
  specs=(
    '(--runs-dir)--runs-dir[Where migration runs are kept (default\: .clerk/migrate in the project, or CLERK_MIGRATE_DIR)]:value:'
    '(--json --no-json)--json[Print the result as JSON; never prompts]'
    '(--json --no-json)--no-json[Disable json]'
    '1:command:->command'
    '*::arg:->args'
  )

  _arguments -C "${specs[@]}"

  case "$state" in
    command)
      _describe -t commands 'commands' commands
      ;;
    args)
      case "$words[1]" in
        clerk)
          _clerk_migrate_export_clerk
          ;;
        auth0)
          _clerk_migrate_export_auth0
          ;;
        firebase)
          _clerk_migrate_export_firebase
          ;;
        workos)
          _clerk_migrate_export_workos
          ;;
        supabase)
          _clerk_migrate_export_supabase
          ;;
        authjs)
          _clerk_migrate_export_authjs
          ;;
        betterauth)
          _clerk_migrate_export_betterauth
          ;;
      esac
      ;;
  esac
}

_clerk_migrate_export_clerk() {
  local -a specs
  specs=(
    '(--output -o)--output[Write the export here instead of the run folder]:value:'
    '(--output -o)-o[Write the export here instead of the run folder]:value:'
    '(--yes -y --no-yes)--yes[Do not prompt\: fail on a rejected credential]'
    '(--yes -y --no-yes)-y[Do not prompt\: fail on a rejected credential]'
    '(--yes -y --no-yes)--no-yes[Disable yes]'
    '(--secret-key)--secret-key[Backend API secret key to use]:value:'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    '(--runs-dir)--runs-dir[Where migration runs are kept (default\: .clerk/migrate in the project, or CLERK_MIGRATE_DIR)]:value:'
    '(--json --no-json)--json[Print the result as JSON; never prompts]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_migrate_export_auth0() {
  local -a specs
  specs=(
    '(--domain)--domain[Auth0 tenant domain, e.g. my-tenant.us.auth0.com, not a custom domain]:value:'
    '(--client-id)--client-id[Machine-to-machine application client ID]:value:'
    '(--client-secret)--client-secret[Machine-to-machine application client secret]:value:'
    '(--output -o)--output[Write the export here instead of the run folder]:value:'
    '(--output -o)-o[Write the export here instead of the run folder]:value:'
    '(--yes -y --no-yes)--yes[Do not prompt\: fail on a rejected credential]'
    '(--yes -y --no-yes)-y[Do not prompt\: fail on a rejected credential]'
    '(--yes -y --no-yes)--no-yes[Disable yes]'
    '(--runs-dir)--runs-dir[Where migration runs are kept (default\: .clerk/migrate in the project, or CLERK_MIGRATE_DIR)]:value:'
    '(--json --no-json)--json[Print the result as JSON; never prompts]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_migrate_export_firebase() {
  local -a specs
  specs=(
    '(--service-account)--service-account[Path to the service account key file, not its JSON, which shows in `ps`]:value:'
    '(--output -o)--output[Write the export here instead of the run folder]:value:'
    '(--output -o)-o[Write the export here instead of the run folder]:value:'
    '(--yes -y --no-yes)--yes[Do not prompt\: fail on a rejected credential]'
    '(--yes -y --no-yes)-y[Do not prompt\: fail on a rejected credential]'
    '(--yes -y --no-yes)--no-yes[Disable yes]'
    '(--runs-dir)--runs-dir[Where migration runs are kept (default\: .clerk/migrate in the project, or CLERK_MIGRATE_DIR)]:value:'
    '(--json --no-json)--json[Print the result as JSON; never prompts]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_migrate_export_workos() {
  local -a specs
  specs=(
    '(--api-key)--api-key[WorkOS secret API key, the one starting `sk_`]:value:'
    '(--with-identities --no-with-identities)--with-identities[Also record each user'\''s OAuth providers — one extra request per user (--no-with-identities skips it without being asked)]'
    '(--with-identities --no-with-identities)--no-with-identities[Disable with-identities]'
    '(--output -o)--output[Write the export here instead of the run folder]:value:'
    '(--output -o)-o[Write the export here instead of the run folder]:value:'
    '(--yes -y --no-yes)--yes[Do not prompt\: fail on a rejected credential, and skip the OAuth provider fan-out unless --with-identities]'
    '(--yes -y --no-yes)-y[Do not prompt\: fail on a rejected credential, and skip the OAuth provider fan-out unless --with-identities]'
    '(--yes -y --no-yes)--no-yes[Disable yes]'
    '(--runs-dir)--runs-dir[Where migration runs are kept (default\: .clerk/migrate in the project, or CLERK_MIGRATE_DIR)]:value:'
    '(--json --no-json)--json[Print the result as JSON; never prompts]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_migrate_export_supabase() {
  local -a specs
  specs=(
    '(--db-url)--db-url[Postgres connection string]:value:'
    '(--output -o)--output[Write the export here instead of the run folder]:value:'
    '(--output -o)-o[Write the export here instead of the run folder]:value:'
    '(--yes -y --no-yes)--yes[Do not prompt\: fail on a rejected credential]'
    '(--yes -y --no-yes)-y[Do not prompt\: fail on a rejected credential]'
    '(--yes -y --no-yes)--no-yes[Disable yes]'
    '(--runs-dir)--runs-dir[Where migration runs are kept (default\: .clerk/migrate in the project, or CLERK_MIGRATE_DIR)]:value:'
    '(--json --no-json)--json[Print the result as JSON; never prompts]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_migrate_export_authjs() {
  local -a specs
  specs=(
    '(--db-url)--db-url[Postgres, MySQL, libsql/Turso, or SQLite connection string]:value:'
    '(--output -o)--output[Write the export here instead of the run folder]:value:'
    '(--output -o)-o[Write the export here instead of the run folder]:value:'
    '(--yes -y --no-yes)--yes[Do not prompt\: fail on a rejected credential]'
    '(--yes -y --no-yes)-y[Do not prompt\: fail on a rejected credential]'
    '(--yes -y --no-yes)--no-yes[Disable yes]'
    '(--trust-oauth-emails --no-trust-oauth-emails)--trust-oauth-emails[Mark the email of a user who signs in with OAuth verified; Auth.js leaves it unverified]'
    '(--trust-oauth-emails --no-trust-oauth-emails)--no-trust-oauth-emails[Disable trust-oauth-emails]'
    '(--runs-dir)--runs-dir[Where migration runs are kept (default\: .clerk/migrate in the project, or CLERK_MIGRATE_DIR)]:value:'
    '(--json --no-json)--json[Print the result as JSON; never prompts]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_migrate_export_betterauth() {
  local -a specs
  specs=(
    '(--db-url)--db-url[Postgres, MySQL, libsql/Turso, or SQLite connection string]:value:'
    '(--output -o)--output[Write the export here instead of the run folder]:value:'
    '(--output -o)-o[Write the export here instead of the run folder]:value:'
    '(--yes -y --no-yes)--yes[Do not prompt\: fail on a rejected credential]'
    '(--yes -y --no-yes)-y[Do not prompt\: fail on a rejected credential]'
    '(--yes -y --no-yes)--no-yes[Disable yes]'
    '(--runs-dir)--runs-dir[Where migration runs are kept (default\: .clerk/migrate in the project, or CLERK_MIGRATE_DIR)]:value:'
    '(--json --no-json)--json[Print the result as JSON; never prompts]'
    '(--json --no-json)--no-json[Disable json]'
  )
  _arguments "${specs[@]}"
}

_clerk_migrate_undo() {
  local -a specs
  specs=(
    '(--dry-run --no-dry-run)--dry-run[Show what would be deleted, and delete nothing]'
    '(--dry-run --no-dry-run)--no-dry-run[Disable dry-run]'
    '(--yes -y --no-yes)--yes[Delete without prompting]'
    '(--yes -y --no-yes)-y[Delete without prompting]'
    '(--yes -y --no-yes)--no-yes[Disable yes]'
    '(--include-signed-in --no-include-signed-in)--include-signed-in[With --yes, also delete users who signed in since the import]'
    '(--include-signed-in --no-include-signed-in)--no-include-signed-in[Disable include-signed-in]'
    '(--json --no-json)--json[Output as JSON; never prompts, so pair it with --yes to delete]'
    '(--json --no-json)--no-json[Disable json]'
    '(--secret-key)--secret-key[Backend API secret key to use]:value:'
    '(--app)--app[Application ID to target (works from any directory)]:value:'
    '(--instance)--instance[Instance to target (dev, prod, or a full instance ID)]:value:'
    '(--runs-dir)--runs-dir[Where migration runs are kept (default\: .clerk/migrate in the project, or CLERK_MIGRATE_DIR)]:value:'
    ':The import run to undo (see `clerk migrate runs`):'
  )
  _arguments "${specs[@]}"
}

_clerk_migrate_runs() {
  local -a specs
  specs=(
    '(--json --no-json)--json[Output as JSON]'
    '(--json --no-json)--no-json[Disable json]'
    '(--runs-dir)--runs-dir[Where migration runs are kept (default\: .clerk/migrate in the project, or CLERK_MIGRATE_DIR)]:value:'
    ':A run to show in full:'
  )
  _arguments "${specs[@]}"
}

_clerk_migrate_sources() {
  local -a specs
  specs=(
    '(--json --no-json)--json[Output as JSON]'
    '(--json --no-json)--no-json[Disable json]'
    ':A built-in source, or the path to a source you wrote:'
  )
  _arguments "${specs[@]}"
}

_clerk_bird() {
}

# Handle both direct invocation and autoload
if [[ "${zsh_eval_context[-1]}" == "loadautofunc" ]]; then
  _clerk "$@"
else
  compdef _clerk clerk
fi
###-end-clerk-completions-###
