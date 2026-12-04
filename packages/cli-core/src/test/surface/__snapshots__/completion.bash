###-begin-clerk-completions-###
#
# Static completion script for Bash
#
# Installation:
#   clerk completion bash >> ~/.bashrc
#

if ! type _init_completion &>/dev/null; then
  _init_completion()
  {
    COMPREPLY=()
    local _i _j=0 _piece _line="$COMP_LINE"
    words=("${COMP_WORDS[0]}")
    cword=0
    _line="${_line#*"${COMP_WORDS[0]}"}"
    for ((_i = 1; _i < ${#COMP_WORDS[@]}; _i++)); do
      _piece="${COMP_WORDS[_i]}"
      if [[ "$_line" == [[:blank:]]* ]]; then
        ((_j++))
        words[_j]="$_piece"
      else
        words[_j]="${words[_j]}$_piece"
      fi
      ((_i == COMP_CWORD)) && cword=$_j
      _line="${_line#*"$_piece"}"
    done
    cur="${words[cword]}"
    prev=""
    ((cword > 0)) && prev="${words[cword-1]}"
    return 0
  }
fi

_clerk--choices()
{
  local _cur="$1" _word="$2"; shift 2

  local _head="${_cur%"$_word"}"
  local _open=""
  case "$_head" in
    *\') _open="'" ;;
    *\") _open='"' ;;
  esac

  local _prefix="$_cur" _committed="$_head"
  _prefix=${_prefix//\\/}; _prefix=${_prefix//\"/}; _prefix=${_prefix//\'/}
  _committed=${_committed//\\/}; _committed=${_committed//\"/}; _committed=${_committed//\'/}

  COMPREPLY=()
  local _choice _rest _match
  for _choice in "$@"; do
    [[ "$_choice" == "$_prefix"* ]] || continue
    _rest="${_choice#"$_committed"}"
    case "$_open" in
      "'")
        if [[ "$_head" == "'" ]]; then
          _match=${_rest//\'/\'\\\'\'}
        else
          [[ "$_rest" == *\'* ]] && continue
          _match="$_rest"
        fi
        ;;
      '"')
        _match="${_rest//\\/\\\\}"
        _match="${_match//\$/\\$}"
        _match="${_match//\`/\\\`}"
        _match="${_match//\"/\\\"}"
        ;;
      *)
        printf -v _match '%q' "$_rest"
        [[ -z "$_head" && "$_match" == '~'* ]] && _match="\\$_match"
        ;;
    esac
    [[ -n "$_open" && "$_match" == *"$_open" ]] && _match+="$_open"
    COMPREPLY+=("$_match")
  done
}

_clerk--paths()
{
  local _kind="$1" _cur="$2" _word="$3"

  local _prefix="$_cur" _committed="${_cur%"$_word"}"
  _prefix=${_prefix//\\/}; _prefix=${_prefix//\"/}; _prefix=${_prefix//\'/}
  _committed=${_committed//\\/}; _committed=${_committed//\"/}; _committed=${_committed//\'/}

  local _typed="" _dir="$_committed" _open="" _i
  if [[ "$_word" == */* ]]; then
    _typed="${_word%/*}/"
    _dir="${_prefix%/*}/"
    if [[ "$_cur" == "$_word" ]]; then
      for ((_i = 0; _i < ${#_typed}; _i++)); do
        case "$_open${_typed:_i:1}" in
          \\|\"\\) ((_i += 1)) ;;
          \"|\') _open="${_typed:_i:1}" ;;
          \"\"|\'\') _open="" ;;
        esac
      done
    fi
  fi

  local _path _names=() _rest="${_word#"$_typed"}"
  while IFS= read -r _path; do
    if [[ "$_path" == "$_dir"* ]]; then
      _names+=("$_committed${_path#"$_dir"}")
    elif [[ -z "$_committed" ]]; then
      _names+=("$_path")
      _typed="" _rest="" _open=""
    fi
  done < <(compgen "$_kind" -- "$_prefix")
  if [[ -n "$_open" ]]; then
    _typed+="$_open"
    _rest="${_prefix##*/}"
  fi

  _clerk--choices "${_cur%"$_word"}$_rest" "$_rest" "${_names[@]}"
  for ((_i = 0; _i < ${#COMPREPLY[@]}; _i++)); do
    COMPREPLY[_i]="$_typed${COMPREPLY[_i]}"
  done
}

_clerk()
{
  local cur prev words cword i
  local _command_index=0
  _init_completion -n "$COMP_WORDBREAKS" || return
  local _comp_word="$2"

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      init)
        _clerk_init "$i"
        return
        ;;
      auth)
        _clerk_auth "$i"
        return
        ;;
      link)
        _clerk_link "$i"
        return
        ;;
      unlink)
        _clerk_unlink "$i"
        return
        ;;
      whoami)
        _clerk_whoami "$i"
        return
        ;;
      open)
        _clerk_open "$i"
        return
        ;;
      apps)
        _clerk_apps "$i"
        return
        ;;
      users)
        _clerk_users "$i"
        return
        ;;
      logs)
        _clerk_logs "$i"
        return
        ;;
      impersonate)
        _clerk_impersonate "$i"
        return
        ;;
      imp)
        _clerk_imp "$i"
        return
        ;;
      env)
        _clerk_env "$i"
        return
        ;;
      config)
        _clerk_config "$i"
        return
        ;;
      telemetry)
        _clerk_telemetry "$i"
        return
        ;;
      feedback)
        _clerk_feedback "$i"
        return
        ;;
      enable)
        _clerk_enable "$i"
        return
        ;;
      disable)
        _clerk_disable "$i"
        return
        ;;
      api)
        _clerk_api "$i"
        return
        ;;
      doctor)
        _clerk_doctor "$i"
        return
        ;;
      security)
        _clerk_security "$i"
        return
        ;;
      mcp)
        _clerk_mcp "$i"
        return
        ;;
      agents)
        _clerk_agents "$i"
        return
        ;;
      completion)
        _clerk_completion "$i"
        return
        ;;
      update)
        _clerk_update "$i"
        return
        ;;
      deploy)
        _clerk_deploy "$i"
        return
        ;;
      webhooks)
        _clerk_webhooks "$i"
        return
        ;;
      migrate)
        _clerk_migrate "$i"
        return
        ;;
      bird)
        _clerk_bird "$i"
        return
        ;;
    esac
  done

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'init' 'auth' 'link' 'unlink' 'whoami' 'open' 'apps' 'users' 'logs' 'impersonate' 'imp' 'env' 'config' 'telemetry' 'feedback' 'enable' 'disable' 'api' 'doctor' 'security' 'mcp' 'agents' 'completion' 'update' 'deploy' 'webhooks' 'migrate' 'bird'
}

_clerk_init()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
    --framework)
      _clerk--choices "$cur" "$_comp_word" 'next' 'astro' 'nuxt' 'tanstack-start' 'react-router' 'vue' 'expo' 'react' 'javascript' 'express' 'fastify' 'ios' 'android' 'macos'
      return
      ;;
    --pm)
      _clerk--choices "$cur" "$_comp_word" 'bun' 'pnpm' 'yarn' 'npm'
      return
      ;;
    --template)
      _clerk--choices "$cur" "$_comp_word" 'b2b-saas' 'b2c-saas' 'native' 'waitlist'
      return
      ;;
    --apple-sdk)
      _clerk--choices "$cur" "$_comp_word" 'core' 'ui'
      return
      ;;
    --android-sdk)
      _clerk--choices "$cur" "$_comp_word" 'core' 'ui'
      return
      ;;
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7="" _used_8="" _used_9="" _used_10="" _used_11="" _used_12="" _used_13="" _used_14="" _used_15="" _used_16="" _used_17="" _used_18="" _used_19="" _used_20="" _used_21="" _used_22="" _used_23="" _used_24="" _used_25="" _used_26="" _used_27="" _used_28="" _used_29=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --framework) _used_0=1 ;;
      --pm) _used_1=1 ;;
      --name) _used_2=1 ;;
      --app) _used_3=1 ;;
      --starter|--no-starter) _used_4=1 ;;
      --accountless|--no-accountless) _used_5=1 ;;
      --login|--no-login) _used_6=1 ;;
      --template) _used_7=1 ;;
      --fresh|--no-fresh) _used_8=1 ;;
      --dry-run|--no-dry-run) _used_9=1 ;;
      --json|--no-json) _used_10=1 ;;
      --xcode-project) _used_11=1 ;;
      --xcode-target) _used_12=1 ;;
      --xcode-configuration) _used_13=1 ;;
      --apple-sdk) _used_14=1 ;;
      --bundle-id) _used_15=1 ;;
      --app-id-prefix) _used_16=1 ;;
      --team-id) _used_17=1 ;;
      --sign-in-with-apple|--no-sign-in-with-apple) _used_18=1 ;;
      --prebuilt-auth-ui|--no-prebuilt-auth-ui) _used_19=1 ;;
      --android-module) _used_20=1 ;;
      --android-package) _used_21=1 ;;
      --android-fingerprint) _used_22=1 ;;
      --android-sdk) _used_23=1 ;;
      --sign-in-with-google|--no-sign-in-with-google) _used_24=1 ;;
      --google-client-id) _used_25=1 ;;
      --google-client-secret-file) _used_26=1 ;;
      --relink|--no-relink) _used_27=1 ;;
      --yes|-y|--no-yes) _used_28=1 ;;
      --skills|--no-skills) _used_29=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --framework"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --pm"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --name"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --starter --no-starter"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --accountless --no-accountless"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --login --no-login"
  [[ -n "$_used_7" ]] || _filtered_flags+=" --template"
  [[ -n "$_used_8" ]] || _filtered_flags+=" --fresh --no-fresh"
  [[ -n "$_used_9" ]] || _filtered_flags+=" --dry-run --no-dry-run"
  [[ -n "$_used_10" ]] || _filtered_flags+=" --json --no-json"
  [[ -n "$_used_11" ]] || _filtered_flags+=" --xcode-project"
  [[ -n "$_used_12" ]] || _filtered_flags+=" --xcode-target"
  [[ -n "$_used_13" ]] || _filtered_flags+=" --xcode-configuration"
  [[ -n "$_used_14" ]] || _filtered_flags+=" --apple-sdk"
  [[ -n "$_used_15" ]] || _filtered_flags+=" --bundle-id"
  [[ -n "$_used_16" ]] || _filtered_flags+=" --app-id-prefix"
  [[ -n "$_used_17" ]] || _filtered_flags+=" --team-id"
  [[ -n "$_used_18" ]] || _filtered_flags+=" --sign-in-with-apple --no-sign-in-with-apple"
  [[ -n "$_used_19" ]] || _filtered_flags+=" --prebuilt-auth-ui --no-prebuilt-auth-ui"
  [[ -n "$_used_20" ]] || _filtered_flags+=" --android-module"
  [[ -n "$_used_21" ]] || _filtered_flags+=" --android-package"
  _filtered_flags+=" --android-fingerprint"
  [[ -n "$_used_23" ]] || _filtered_flags+=" --android-sdk"
  [[ -n "$_used_24" ]] || _filtered_flags+=" --sign-in-with-google --no-sign-in-with-google"
  [[ -n "$_used_25" ]] || _filtered_flags+=" --google-client-id"
  [[ -n "$_used_26" ]] || _filtered_flags+=" --google-client-secret-file"
  [[ -n "$_used_27" ]] || _filtered_flags+=" --relink --no-relink"
  [[ -n "$_used_28" ]] || _filtered_flags+=" --yes -y --no-yes"
  [[ -n "$_used_29" ]] || _filtered_flags+=" --skills --no-skills"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_auth()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      login)
        _clerk_auth_login "$i"
        return
        ;;
      signin)
        _clerk_auth_signin "$i"
        return
        ;;
      logout)
        _clerk_auth_logout "$i"
        return
        ;;
      signout)
        _clerk_auth_signout "$i"
        return
        ;;
    esac
  done

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'login' 'signin' 'logout' 'signout'
}

_clerk_auth_login()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  local _used_0=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --yes|-y|--no-yes) _used_0=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --yes -y --no-yes"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_auth_signin()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  local _used_0=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --yes|-y|--no-yes) _used_0=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --yes -y --no-yes"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_auth_logout()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

}

_clerk_auth_signout()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

}

_clerk_link()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --app) _used_0=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --app"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_unlink()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  local _used_0=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --yes|--no-yes) _used_0=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --yes --no-yes"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_whoami()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  local _used_0=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --json|--no-json) _used_0=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_open()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      dashboard)
        _clerk_open_dashboard "$i"
        return
        ;;
    esac
  done

  local _used_0=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --print|--no-print) _used_0=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --print --no-print"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'dashboard'
}

_clerk_open_dashboard()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  local _used_0=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --print|--no-print) _used_0=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --print --no-print"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_apps()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      list)
        _clerk_apps_list "$i"
        return
        ;;
      create)
        _clerk_apps_create "$i"
        return
        ;;
    esac
  done

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'list' 'create'
}

_clerk_apps_list()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  local _used_0=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --json|--no-json) _used_0=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_apps_create()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  local _used_0=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --json|--no-json) _used_0=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_users()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      --secret-key) _skip_next=1 ;;
      --secret-key=*) ;;
      --app) _skip_next=1 ;;
      --app=*) ;;
      --instance) _skip_next=1 ;;
      --instance=*) ;;
      list)
        _clerk_users_list "$i"
        return
        ;;
      create)
        _clerk_users_create "$i"
        return
        ;;
      open)
        _clerk_users_open "$i"
        return
        ;;
    esac
  done

  local _used_0="" _used_1="" _used_2=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --secret-key) _used_0=1 ;;
      --app) _used_1=1 ;;
      --instance) _used_2=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --instance"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'list' 'create' 'open'
}

_clerk_users_list()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
    --order-by)
      _clerk--choices "$cur" "$_comp_word" 'created_at' '+created_at' '-created_at' 'email_address' '+email_address' '-email_address' 'first_name' '+first_name' '-first_name' 'last_name' '+last_name' '-last_name' 'phone_number' '+phone_number' '-phone_number' 'username' '+username' '-username' 'last_sign_in_at' '+last_sign_in_at' '-last_sign_in_at'
      return
      ;;
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7="" _used_8="" _used_9="" _used_10="" _used_11="" _used_12=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --json|--no-json) _used_0=1 ;;
      --limit) _used_1=1 ;;
      --offset) _used_2=1 ;;
      --query) _used_3=1 ;;
      --email-address) _used_4=1 ;;
      --phone-number) _used_5=1 ;;
      --username) _used_6=1 ;;
      --user-id) _used_7=1 ;;
      --external-id) _used_8=1 ;;
      --order-by) _used_9=1 ;;
      --secret-key) _used_10=1 ;;
      --app) _used_11=1 ;;
      --instance) _used_12=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --json --no-json"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --limit"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --offset"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --query"
  _filtered_flags+=" --email-address"
  _filtered_flags+=" --phone-number"
  _filtered_flags+=" --username"
  _filtered_flags+=" --user-id"
  _filtered_flags+=" --external-id"
  [[ -n "$_used_9" ]] || _filtered_flags+=" --order-by"
  [[ -n "$_used_10" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_11" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_12" ]] || _filtered_flags+=" --instance"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_users_create()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7="" _used_8="" _used_9="" _used_10="" _used_11="" _used_12="" _used_13="" _used_14=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --json|--no-json) _used_0=1 ;;
      --email) _used_1=1 ;;
      --phone) _used_2=1 ;;
      --username) _used_3=1 ;;
      --password) _used_4=1 ;;
      --first-name) _used_5=1 ;;
      --last-name) _used_6=1 ;;
      --external-id) _used_7=1 ;;
      --data|-d) _used_8=1 ;;
      --file) _used_9=1 ;;
      --dry-run|--no-dry-run) _used_10=1 ;;
      --yes|--no-yes) _used_11=1 ;;
      --secret-key) _used_12=1 ;;
      --app) _used_13=1 ;;
      --instance) _used_14=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --json --no-json"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --email"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --phone"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --username"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --password"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --first-name"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --last-name"
  [[ -n "$_used_7" ]] || _filtered_flags+=" --external-id"
  [[ -n "$_used_8" ]] || _filtered_flags+=" --data -d"
  [[ -n "$_used_9" ]] || _filtered_flags+=" --file"
  [[ -n "$_used_10" ]] || _filtered_flags+=" --dry-run --no-dry-run"
  [[ -n "$_used_11" ]] || _filtered_flags+=" --yes --no-yes"
  [[ -n "$_used_12" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_13" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_14" ]] || _filtered_flags+=" --instance"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_users_open()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --print|--no-print) _used_0=1 ;;
      --secret-key) _used_1=1 ;;
      --app) _used_2=1 ;;
      --instance) _used_3=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --print --no-print"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --instance"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_logs()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
    --group-type)
      _clerk--choices "$cur" "$_comp_word" 'sign_in' 'sign_up'
      return
      ;;
    --status)
      _clerk--choices "$cur" "$_comp_word" 'completed' 'failed'
      return
      ;;
    --match)
      _clerk--choices "$cur" "$_comp_word" 'all' 'any'
      return
      ;;
  esac

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      --interval) _skip_next=1 ;;
      --interval=*) ;;
      --limit) _skip_next=1 ;;
      --limit=*) ;;
      --cursor) _skip_next=1 ;;
      --cursor=*) ;;
      --group-type) _skip_next=1 ;;
      --group-type=*) ;;
      --status) _skip_next=1 ;;
      --status=*) ;;
      --since) _skip_next=1 ;;
      --since=*) ;;
      --from) _skip_next=1 ;;
      --from=*) ;;
      --to) _skip_next=1 ;;
      --to=*) ;;
      --type) _skip_next=1 ;;
      --type=*) ;;
      --user) _skip_next=1 ;;
      --user=*) ;;
      --identifier) _skip_next=1 ;;
      --identifier=*) ;;
      --actor) _skip_next=1 ;;
      --actor=*) ;;
      --subject) _skip_next=1 ;;
      --subject=*) ;;
      --session) _skip_next=1 ;;
      --session=*) ;;
      --client) _skip_next=1 ;;
      --client=*) ;;
      --ip) _skip_next=1 ;;
      --ip=*) ;;
      --trace) _skip_next=1 ;;
      --trace=*) ;;
      --impersonator) _skip_next=1 ;;
      --impersonator=*) ;;
      --payload-filter) _skip_next=1 ;;
      --payload-filter=*) ;;
      --fields) _skip_next=1 ;;
      --fields=*) ;;
      --match) _skip_next=1 ;;
      --match=*) ;;
      --secret-key) _skip_next=1 ;;
      --secret-key=*) ;;
      --app) _skip_next=1 ;;
      --app=*) ;;
      --instance) _skip_next=1 ;;
      --instance=*) ;;
      list)
        _clerk_logs_list "$i"
        return
        ;;
      get)
        _clerk_logs_get "$i"
        return
        ;;
      schema)
        _clerk_logs_schema "$i"
        return
        ;;
    esac
  done

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7="" _used_8="" _used_9="" _used_10="" _used_11="" _used_12="" _used_13="" _used_14="" _used_15="" _used_16="" _used_17="" _used_18="" _used_19="" _used_20="" _used_21="" _used_22="" _used_23="" _used_24="" _used_25="" _used_26="" _used_27=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --json|--no-json) _used_0=1 ;;
      --follow|--no-follow) _used_1=1 ;;
      --interval) _used_2=1 ;;
      --limit) _used_3=1 ;;
      --cursor) _used_4=1 ;;
      --grouped|--no-grouped) _used_5=1 ;;
      --group-type) _used_6=1 ;;
      --status) _used_7=1 ;;
      --since) _used_8=1 ;;
      --from) _used_9=1 ;;
      --to) _used_10=1 ;;
      --type) _used_11=1 ;;
      --user) _used_12=1 ;;
      --identifier) _used_13=1 ;;
      --actor) _used_14=1 ;;
      --subject) _used_15=1 ;;
      --session) _used_16=1 ;;
      --client) _used_17=1 ;;
      --ip) _used_18=1 ;;
      --trace) _used_19=1 ;;
      --impersonator) _used_20=1 ;;
      --payload-filter) _used_21=1 ;;
      --fields) _used_22=1 ;;
      --match) _used_23=1 ;;
      --end-user-only|--no-end-user-only) _used_24=1 ;;
      --secret-key) _used_25=1 ;;
      --app) _used_26=1 ;;
      --instance) _used_27=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --json --no-json"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --follow --no-follow"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --interval"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --limit"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --cursor"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --grouped --no-grouped"
  _filtered_flags+=" --group-type"
  _filtered_flags+=" --status"
  [[ -n "$_used_8" ]] || _filtered_flags+=" --since"
  [[ -n "$_used_9" ]] || _filtered_flags+=" --from"
  [[ -n "$_used_10" ]] || _filtered_flags+=" --to"
  [[ -n "$_used_11" ]] || _filtered_flags+=" --type"
  [[ -n "$_used_12" ]] || _filtered_flags+=" --user"
  [[ -n "$_used_13" ]] || _filtered_flags+=" --identifier"
  [[ -n "$_used_14" ]] || _filtered_flags+=" --actor"
  [[ -n "$_used_15" ]] || _filtered_flags+=" --subject"
  [[ -n "$_used_16" ]] || _filtered_flags+=" --session"
  [[ -n "$_used_17" ]] || _filtered_flags+=" --client"
  [[ -n "$_used_18" ]] || _filtered_flags+=" --ip"
  [[ -n "$_used_19" ]] || _filtered_flags+=" --trace"
  [[ -n "$_used_20" ]] || _filtered_flags+=" --impersonator"
  _filtered_flags+=" --payload-filter"
  [[ -n "$_used_22" ]] || _filtered_flags+=" --fields"
  [[ -n "$_used_23" ]] || _filtered_flags+=" --match"
  [[ -n "$_used_24" ]] || _filtered_flags+=" --end-user-only --no-end-user-only"
  [[ -n "$_used_25" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_26" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_27" ]] || _filtered_flags+=" --instance"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'list' 'get' 'schema'
}

_clerk_logs_list()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
    --group-type)
      _clerk--choices "$cur" "$_comp_word" 'sign_in' 'sign_up'
      return
      ;;
    --status)
      _clerk--choices "$cur" "$_comp_word" 'completed' 'failed'
      return
      ;;
    --match)
      _clerk--choices "$cur" "$_comp_word" 'all' 'any'
      return
      ;;
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7="" _used_8="" _used_9="" _used_10="" _used_11="" _used_12="" _used_13="" _used_14="" _used_15="" _used_16="" _used_17="" _used_18="" _used_19="" _used_20="" _used_21="" _used_22="" _used_23="" _used_24="" _used_25="" _used_26="" _used_27=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --json|--no-json) _used_0=1 ;;
      --follow|--no-follow) _used_1=1 ;;
      --interval) _used_2=1 ;;
      --limit) _used_3=1 ;;
      --cursor) _used_4=1 ;;
      --grouped|--no-grouped) _used_5=1 ;;
      --group-type) _used_6=1 ;;
      --status) _used_7=1 ;;
      --since) _used_8=1 ;;
      --from) _used_9=1 ;;
      --to) _used_10=1 ;;
      --type) _used_11=1 ;;
      --user) _used_12=1 ;;
      --identifier) _used_13=1 ;;
      --actor) _used_14=1 ;;
      --subject) _used_15=1 ;;
      --session) _used_16=1 ;;
      --client) _used_17=1 ;;
      --ip) _used_18=1 ;;
      --trace) _used_19=1 ;;
      --impersonator) _used_20=1 ;;
      --payload-filter) _used_21=1 ;;
      --fields) _used_22=1 ;;
      --match) _used_23=1 ;;
      --end-user-only|--no-end-user-only) _used_24=1 ;;
      --secret-key) _used_25=1 ;;
      --app) _used_26=1 ;;
      --instance) _used_27=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --json --no-json"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --follow --no-follow"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --interval"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --limit"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --cursor"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --grouped --no-grouped"
  _filtered_flags+=" --group-type"
  _filtered_flags+=" --status"
  [[ -n "$_used_8" ]] || _filtered_flags+=" --since"
  [[ -n "$_used_9" ]] || _filtered_flags+=" --from"
  [[ -n "$_used_10" ]] || _filtered_flags+=" --to"
  [[ -n "$_used_11" ]] || _filtered_flags+=" --type"
  [[ -n "$_used_12" ]] || _filtered_flags+=" --user"
  [[ -n "$_used_13" ]] || _filtered_flags+=" --identifier"
  [[ -n "$_used_14" ]] || _filtered_flags+=" --actor"
  [[ -n "$_used_15" ]] || _filtered_flags+=" --subject"
  [[ -n "$_used_16" ]] || _filtered_flags+=" --session"
  [[ -n "$_used_17" ]] || _filtered_flags+=" --client"
  [[ -n "$_used_18" ]] || _filtered_flags+=" --ip"
  [[ -n "$_used_19" ]] || _filtered_flags+=" --trace"
  [[ -n "$_used_20" ]] || _filtered_flags+=" --impersonator"
  _filtered_flags+=" --payload-filter"
  [[ -n "$_used_22" ]] || _filtered_flags+=" --fields"
  [[ -n "$_used_23" ]] || _filtered_flags+=" --match"
  [[ -n "$_used_24" ]] || _filtered_flags+=" --end-user-only --no-end-user-only"
  [[ -n "$_used_25" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_26" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_27" ]] || _filtered_flags+=" --instance"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_logs_get()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
    --match)
      _clerk--choices "$cur" "$_comp_word" 'all' 'any'
      return
      ;;
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7="" _used_8="" _used_9="" _used_10="" _used_11="" _used_12="" _used_13="" _used_14="" _used_15="" _used_16="" _used_17="" _used_18="" _used_19=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --json|--no-json) _used_0=1 ;;
      --limit) _used_1=1 ;;
      --cursor) _used_2=1 ;;
      --type) _used_3=1 ;;
      --user) _used_4=1 ;;
      --identifier) _used_5=1 ;;
      --actor) _used_6=1 ;;
      --subject) _used_7=1 ;;
      --session) _used_8=1 ;;
      --client) _used_9=1 ;;
      --ip) _used_10=1 ;;
      --trace) _used_11=1 ;;
      --impersonator) _used_12=1 ;;
      --payload-filter) _used_13=1 ;;
      --fields) _used_14=1 ;;
      --match) _used_15=1 ;;
      --end-user-only|--no-end-user-only) _used_16=1 ;;
      --secret-key) _used_17=1 ;;
      --app) _used_18=1 ;;
      --instance) _used_19=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --json --no-json"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --limit"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --cursor"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --type"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --user"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --identifier"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --actor"
  [[ -n "$_used_7" ]] || _filtered_flags+=" --subject"
  [[ -n "$_used_8" ]] || _filtered_flags+=" --session"
  [[ -n "$_used_9" ]] || _filtered_flags+=" --client"
  [[ -n "$_used_10" ]] || _filtered_flags+=" --ip"
  [[ -n "$_used_11" ]] || _filtered_flags+=" --trace"
  [[ -n "$_used_12" ]] || _filtered_flags+=" --impersonator"
  _filtered_flags+=" --payload-filter"
  [[ -n "$_used_14" ]] || _filtered_flags+=" --fields"
  [[ -n "$_used_15" ]] || _filtered_flags+=" --match"
  [[ -n "$_used_16" ]] || _filtered_flags+=" --end-user-only --no-end-user-only"
  [[ -n "$_used_17" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_18" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_19" ]] || _filtered_flags+=" --instance"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_logs_schema()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --json|--no-json) _used_0=1 ;;
      --secret-key) _used_1=1 ;;
      --app) _used_2=1 ;;
      --instance) _used_3=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --json --no-json"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --instance"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_impersonate()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      --actor) _skip_next=1 ;;
      --actor=*) ;;
      --expires-in) _skip_next=1 ;;
      --expires-in=*) ;;
      --secret-key) _skip_next=1 ;;
      --secret-key=*) ;;
      --app) _skip_next=1 ;;
      --app=*) ;;
      --instance) _skip_next=1 ;;
      --instance=*) ;;
      revoke)
        _clerk_impersonate_revoke "$i"
        return
        ;;
    esac
  done

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --actor) _used_0=1 ;;
      --expires-in) _used_1=1 ;;
      --open|--no-open) _used_2=1 ;;
      --print|--no-print) _used_3=1 ;;
      --yes|--no-yes) _used_4=1 ;;
      --secret-key) _used_5=1 ;;
      --app) _used_6=1 ;;
      --instance) _used_7=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --actor"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --expires-in"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --open --no-open"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --print --no-print"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --yes --no-yes"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_7" ]] || _filtered_flags+=" --instance"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'revoke'
}

_clerk_impersonate_revoke()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --user) _used_0=1 ;;
      --secret-key) _used_1=1 ;;
      --app) _used_2=1 ;;
      --instance) _used_3=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --user"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --instance"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_imp()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      --actor) _skip_next=1 ;;
      --actor=*) ;;
      --expires-in) _skip_next=1 ;;
      --expires-in=*) ;;
      --secret-key) _skip_next=1 ;;
      --secret-key=*) ;;
      --app) _skip_next=1 ;;
      --app=*) ;;
      --instance) _skip_next=1 ;;
      --instance=*) ;;
      revoke)
        _clerk_imp_revoke "$i"
        return
        ;;
    esac
  done

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --actor) _used_0=1 ;;
      --expires-in) _used_1=1 ;;
      --open|--no-open) _used_2=1 ;;
      --print|--no-print) _used_3=1 ;;
      --yes|--no-yes) _used_4=1 ;;
      --secret-key) _used_5=1 ;;
      --app) _used_6=1 ;;
      --instance) _used_7=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --actor"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --expires-in"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --open --no-open"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --print --no-print"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --yes --no-yes"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_7" ]] || _filtered_flags+=" --instance"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'revoke'
}

_clerk_imp_revoke()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --user) _used_0=1 ;;
      --secret-key) _used_1=1 ;;
      --app) _used_2=1 ;;
      --instance) _used_3=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --user"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --instance"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_env()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      pull)
        _clerk_env_pull "$i"
        return
        ;;
    esac
  done

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'pull'
}

_clerk_env_pull()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --app) _used_0=1 ;;
      --instance) _used_1=1 ;;
      --file) _used_2=1 ;;
      --print|--no-print) _used_3=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --file"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --print --no-print"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_config()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      pull)
        _clerk_config_pull "$i"
        return
        ;;
      schema)
        _clerk_config_schema "$i"
        return
        ;;
      patch)
        _clerk_config_patch "$i"
        return
        ;;
      put)
        _clerk_config_put "$i"
        return
        ;;
    esac
  done

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'pull' 'schema' 'patch' 'put'
}

_clerk_config_pull()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --app) _used_0=1 ;;
      --instance) _used_1=1 ;;
      --output) _used_2=1 ;;
      --keys) _used_3=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --output"
  _filtered_flags+=" --keys"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_config_schema()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --app) _used_0=1 ;;
      --instance) _used_1=1 ;;
      --output) _used_2=1 ;;
      --keys) _used_3=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --output"
  _filtered_flags+=" --keys"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_config_patch()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --app) _used_0=1 ;;
      --instance) _used_1=1 ;;
      --file) _used_2=1 ;;
      --json) _used_3=1 ;;
      --dry-run|--no-dry-run) _used_4=1 ;;
      --yes|--no-yes) _used_5=1 ;;
      --destructive|--no-destructive) _used_6=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --file"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --json"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --dry-run --no-dry-run"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --yes --no-yes"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --destructive --no-destructive"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_config_put()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --app) _used_0=1 ;;
      --instance) _used_1=1 ;;
      --file) _used_2=1 ;;
      --json) _used_3=1 ;;
      --dry-run|--no-dry-run) _used_4=1 ;;
      --yes|--no-yes) _used_5=1 ;;
      --destructive|--no-destructive) _used_6=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --file"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --json"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --dry-run --no-dry-run"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --yes --no-yes"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --destructive --no-destructive"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_telemetry()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      status)
        _clerk_telemetry_status "$i"
        return
        ;;
      disable)
        _clerk_telemetry_disable "$i"
        return
        ;;
      enable)
        _clerk_telemetry_enable "$i"
        return
        ;;
    esac
  done

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'status' 'disable' 'enable'
}

_clerk_telemetry_status()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

}

_clerk_telemetry_disable()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

}

_clerk_telemetry_enable()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

}

_clerk_feedback()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
    --outcome)
      _clerk--choices "$cur" "$_comp_word" 'blocked' 'worked_around' 'succeeded_with_friction'
      return
      ;;
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7="" _used_8="" _used_9=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --goal) _used_0=1 ;;
      --attempted) _used_1=1 ;;
      --issue) _used_2=1 ;;
      --outcome) _used_3=1 ;;
      --command) _used_4=1 ;;
      --error-text) _used_5=1 ;;
      --error-code) _used_6=1 ;;
      --suggestion) _used_7=1 ;;
      --dry-run|--no-dry-run) _used_8=1 ;;
      --yes|--no-yes) _used_9=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --goal"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --attempted"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --issue"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --outcome"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --command"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --error-text"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --error-code"
  [[ -n "$_used_7" ]] || _filtered_flags+=" --suggestion"
  [[ -n "$_used_8" ]] || _filtered_flags+=" --dry-run --no-dry-run"
  [[ -n "$_used_9" ]] || _filtered_flags+=" --yes --no-yes"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_enable()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      orgs)
        _clerk_enable_orgs "$i"
        return
        ;;
      organizations)
        _clerk_enable_organizations "$i"
        return
        ;;
      billing)
        _clerk_enable_billing "$i"
        return
        ;;
    esac
  done

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'orgs' 'organizations' 'billing'
}

_clerk_enable_orgs()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --app) _used_0=1 ;;
      --instance) _used_1=1 ;;
      --force-selection|--no-force-selection) _used_2=1 ;;
      --auto-create|--no-auto-create) _used_3=1 ;;
      --max-members) _used_4=1 ;;
      --domains|--no-domains) _used_5=1 ;;
      --yes|--no-yes) _used_6=1 ;;
      --dry-run|--no-dry-run) _used_7=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --force-selection --no-force-selection"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --auto-create --no-auto-create"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --max-members"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --domains --no-domains"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --yes --no-yes"
  [[ -n "$_used_7" ]] || _filtered_flags+=" --dry-run --no-dry-run"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_enable_organizations()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --app) _used_0=1 ;;
      --instance) _used_1=1 ;;
      --force-selection|--no-force-selection) _used_2=1 ;;
      --auto-create|--no-auto-create) _used_3=1 ;;
      --max-members) _used_4=1 ;;
      --domains|--no-domains) _used_5=1 ;;
      --yes|--no-yes) _used_6=1 ;;
      --dry-run|--no-dry-run) _used_7=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --force-selection --no-force-selection"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --auto-create --no-auto-create"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --max-members"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --domains --no-domains"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --yes --no-yes"
  [[ -n "$_used_7" ]] || _filtered_flags+=" --dry-run --no-dry-run"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_enable_billing()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --for) _used_0=1 ;;
      --app) _used_1=1 ;;
      --instance) _used_2=1 ;;
      --yes|--no-yes) _used_3=1 ;;
      --dry-run|--no-dry-run) _used_4=1 ;;
      --skills|--no-skills) _used_5=1 ;;
    esac
  done
  local _filtered_flags=""
  _filtered_flags+=" --for"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --yes --no-yes"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --dry-run --no-dry-run"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --skills --no-skills"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_disable()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      orgs)
        _clerk_disable_orgs "$i"
        return
        ;;
      organizations)
        _clerk_disable_organizations "$i"
        return
        ;;
      billing)
        _clerk_disable_billing "$i"
        return
        ;;
    esac
  done

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'orgs' 'organizations' 'billing'
}

_clerk_disable_orgs()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --app) _used_0=1 ;;
      --instance) _used_1=1 ;;
      --yes|--no-yes) _used_2=1 ;;
      --dry-run|--no-dry-run) _used_3=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --yes --no-yes"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --dry-run --no-dry-run"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_disable_organizations()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --app) _used_0=1 ;;
      --instance) _used_1=1 ;;
      --yes|--no-yes) _used_2=1 ;;
      --dry-run|--no-dry-run) _used_3=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --yes --no-yes"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --dry-run --no-dry-run"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_disable_billing()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --for) _used_0=1 ;;
      --app) _used_1=1 ;;
      --instance) _used_2=1 ;;
      --yes|--no-yes) _used_3=1 ;;
      --dry-run|--no-dry-run) _used_4=1 ;;
    esac
  done
  local _filtered_flags=""
  _filtered_flags+=" --for"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --yes --no-yes"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --dry-run --no-dry-run"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_api()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7="" _used_8="" _used_9="" _used_10=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --method|-X) _used_0=1 ;;
      --data|-d) _used_1=1 ;;
      --file) _used_2=1 ;;
      --include|--no-include) _used_3=1 ;;
      --app) _used_4=1 ;;
      --secret-key) _used_5=1 ;;
      --instance) _used_6=1 ;;
      --platform|--no-platform) _used_7=1 ;;
      --fapi|--no-fapi) _used_8=1 ;;
      --dry-run|--no-dry-run) _used_9=1 ;;
      --yes|--no-yes) _used_10=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --method -X"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --data -d"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --file"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --include --no-include"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_7" ]] || _filtered_flags+=" --platform --no-platform"
  [[ -n "$_used_8" ]] || _filtered_flags+=" --fapi --no-fapi"
  [[ -n "$_used_9" ]] || _filtered_flags+=" --dry-run --no-dry-run"
  [[ -n "$_used_10" ]] || _filtered_flags+=" --yes --no-yes"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_doctor()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7="" _used_8="" _used_9="" _used_10=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --verbose|--no-verbose) _used_0=1 ;;
      --json|--no-json) _used_1=1 ;;
      --spotlight|--no-spotlight) _used_2=1 ;;
      --fix|--no-fix) _used_3=1 ;;
      --xcode-project) _used_4=1 ;;
      --xcode-target) _used_5=1 ;;
      --xcode-configuration) _used_6=1 ;;
      --app-id-prefix) _used_7=1 ;;
      --android-module) _used_8=1 ;;
      --android-package) _used_9=1 ;;
      --android-fingerprint) _used_10=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --verbose --no-verbose"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --json --no-json"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --spotlight --no-spotlight"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --fix --no-fix"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --xcode-project"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --xcode-target"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --xcode-configuration"
  [[ -n "$_used_7" ]] || _filtered_flags+=" --app-id-prefix"
  [[ -n "$_used_8" ]] || _filtered_flags+=" --android-module"
  [[ -n "$_used_9" ]] || _filtered_flags+=" --android-package"
  _filtered_flags+=" --android-fingerprint"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_security()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      --app) _skip_next=1 ;;
      --app=*) ;;
      --instance) _skip_next=1 ;;
      --instance=*) ;;
      audit)
        _clerk_security_audit "$i"
        return
        ;;
      fix)
        _clerk_security_fix "$i"
        return
        ;;
      checks)
        _clerk_security_checks "$i"
        return
        ;;
    esac
  done

  local _used_0="" _used_1="" _used_2=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --app) _used_0=1 ;;
      --instance) _used_1=1 ;;
      --json|--no-json) _used_2=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'audit' 'fix' 'checks'
}

_clerk_security_audit()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --app) _used_0=1 ;;
      --instance) _used_1=1 ;;
      --json|--no-json) _used_2=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_security_fix()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
    --strategy)
      _clerk--choices "$cur" "$_comp_word" 'email-code' 'email-link' 'phone-code' 'passkey'
      return
      ;;
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7="" _used_8=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --all|--no-all) _used_0=1 ;;
      --good-to-have|--no-good-to-have) _used_1=1 ;;
      --factors) _used_2=1 ;;
      --strategy) _used_3=1 ;;
      --app) _used_4=1 ;;
      --instance) _used_5=1 ;;
      --dry-run|--no-dry-run) _used_6=1 ;;
      --yes|--no-yes) _used_7=1 ;;
      --json|--no-json) _used_8=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --all --no-all"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --good-to-have --no-good-to-have"
  _filtered_flags+=" --factors"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --strategy"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --dry-run --no-dry-run"
  [[ -n "$_used_7" ]] || _filtered_flags+=" --yes --no-yes"
  [[ -n "$_used_8" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_security_checks()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  local _used_0=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --json|--no-json) _used_0=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_mcp()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      install)
        _clerk_mcp_install "$i"
        return
        ;;
      list)
        _clerk_mcp_list "$i"
        return
        ;;
      uninstall)
        _clerk_mcp_uninstall "$i"
        return
        ;;
    esac
  done

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'install' 'list' 'uninstall'
}

_clerk_mcp_install()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --client) _used_0=1 ;;
      --name) _used_1=1 ;;
      --all|--no-all) _used_2=1 ;;
      --json|--no-json) _used_3=1 ;;
    esac
  done
  local _filtered_flags=""
  _filtered_flags+=" --client"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --name"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --all --no-all"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_mcp_list()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  local _used_0=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --json|--no-json) _used_0=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_mcp_uninstall()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --client) _used_0=1 ;;
      --all|--no-all) _used_1=1 ;;
      --name) _used_2=1 ;;
      --json|--no-json) _used_3=1 ;;
    esac
  done
  local _filtered_flags=""
  _filtered_flags+=" --client"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --all --no-all"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --name"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_agents()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      mcp)
        _clerk_agents_mcp "$i"
        return
        ;;
    esac
  done

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'mcp'
}

_clerk_agents_mcp()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      configure)
        _clerk_agents_mcp_configure "$i"
        return
        ;;
      check)
        _clerk_agents_mcp_check "$i"
        return
        ;;
    esac
  done

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'configure' 'check'
}

_clerk_agents_mcp_configure()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --app) _used_0=1 ;;
      --instance) _used_1=1 ;;
      --json|--no-json) _used_2=1 ;;
      --dry-run|--no-dry-run) _used_3=1 ;;
      --yes|--no-yes) _used_4=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --json --no-json"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --dry-run --no-dry-run"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --yes --no-yes"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_agents_mcp_check()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --app) _used_0=1 ;;
      --instance) _used_1=1 ;;
      --json|--no-json) _used_2=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_completion()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Positional argument completions
  local _position=0 _skip_next=0 _end_of_options=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    if (( _end_of_options )); then
      ((_position += 1))
      continue
    fi
    case "${words[i]}" in
      --) _end_of_options=1 ;;
      -*) ;;
      *) ((_position += 1)) ;;
    esac
  done
  case "$_position" in
    0)
      _clerk--choices "$cur" "$_comp_word" 'bash' 'zsh' 'fish' 'powershell'
      return
      ;;
  esac
}

_clerk_update()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --channel) _used_0=1 ;;
      --yes|-y|--no-yes) _used_1=1 ;;
      --all|--no-all) _used_2=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --channel"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --yes -y --no-yes"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --all --no-all"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_deploy()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      --domain) _skip_next=1 ;;
      --domain=*) ;;
      status)
        _clerk_deploy_status "$i"
        return
        ;;
    esac
  done

  local _used_0="" _used_1=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --domain) _used_0=1 ;;
      --yes|--no-yes) _used_1=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --domain"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --yes --no-yes"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'status'
}

_clerk_deploy_status()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  local _used_0=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --wait|--no-wait) _used_0=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --wait --no-wait"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_webhooks()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      token)
        _clerk_webhooks_token "$i"
        return
        ;;
      listen)
        _clerk_webhooks_listen "$i"
        return
        ;;
      verify)
        _clerk_webhooks_verify "$i"
        return
        ;;
    esac
  done

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'token' 'listen' 'verify'
}

_clerk_webhooks_token()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  local _used_0=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --json|--no-json) _used_0=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_webhooks_listen()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --forward-to) _used_0=1 ;;
      --token) _used_1=1 ;;
      --header|-H) _used_2=1 ;;
      --json|--no-json) _used_3=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --forward-to"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --token"
  _filtered_flags+=" --header -H"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_webhooks_verify()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --secret) _used_0=1 ;;
      --delivery) _used_1=1 ;;
      --payload) _used_2=1 ;;
      --id) _used_3=1 ;;
      --timestamp) _used_4=1 ;;
      --signature) _used_5=1 ;;
      --json|--no-json) _used_6=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --secret"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --delivery"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --payload"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --id"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --timestamp"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --signature"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_migrate()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      import)
        _clerk_migrate_import "$i"
        return
        ;;
      export)
        _clerk_migrate_export "$i"
        return
        ;;
      undo)
        _clerk_migrate_undo "$i"
        return
        ;;
      runs)
        _clerk_migrate_runs "$i"
        return
        ;;
      sources)
        _clerk_migrate_sources "$i"
        return
        ;;
    esac
  done

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'import' 'export' 'undo' 'runs' 'sources'
}

_clerk_migrate_import()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7="" _used_8="" _used_9="" _used_10="" _used_11="" _used_12="" _used_13="" _used_14="" _used_15="" _used_16=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --source) _used_0=1 ;;
      --dry-run|--no-dry-run) _used_1=1 ;;
      --allow-partial|--no-allow-partial) _used_2=1 ;;
      --new-run|--no-new-run) _used_3=1 ;;
      --require-password|--no-require-password) _used_4=1 ;;
      --skip-legal-checks|--no-skip-legal-checks) _used_5=1 ;;
      --reserve-unverified|--no-reserve-unverified) _used_6=1 ;;
      --firebase-signer-key) _used_7=1 ;;
      --firebase-salt-separator) _used_8=1 ;;
      --firebase-rounds) _used_9=1 ;;
      --firebase-mem-cost) _used_10=1 ;;
      --yes|-y|--no-yes) _used_11=1 ;;
      --json|--no-json) _used_12=1 ;;
      --secret-key) _used_13=1 ;;
      --app) _used_14=1 ;;
      --instance) _used_15=1 ;;
      --runs-dir) _used_16=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --source"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --dry-run --no-dry-run"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --allow-partial --no-allow-partial"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --new-run --no-new-run"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --require-password --no-require-password"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --skip-legal-checks --no-skip-legal-checks"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --reserve-unverified --no-reserve-unverified"
  [[ -n "$_used_7" ]] || _filtered_flags+=" --firebase-signer-key"
  [[ -n "$_used_8" ]] || _filtered_flags+=" --firebase-salt-separator"
  [[ -n "$_used_9" ]] || _filtered_flags+=" --firebase-rounds"
  [[ -n "$_used_10" ]] || _filtered_flags+=" --firebase-mem-cost"
  [[ -n "$_used_11" ]] || _filtered_flags+=" --yes -y --no-yes"
  [[ -n "$_used_12" ]] || _filtered_flags+=" --json --no-json"
  [[ -n "$_used_13" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_14" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_15" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_16" ]] || _filtered_flags+=" --runs-dir"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_migrate_export()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  # Subcommand dispatch
  local cmd _skip_next=0
  for ((i = _command_index + 1; i < cword; i++)); do
    if (( _skip_next )); then
      _skip_next=0
      continue
    fi
    case "${words[i]}" in
      --runs-dir) _skip_next=1 ;;
      --runs-dir=*) ;;
      clerk)
        _clerk_migrate_export_clerk "$i"
        return
        ;;
      auth0)
        _clerk_migrate_export_auth0 "$i"
        return
        ;;
      firebase)
        _clerk_migrate_export_firebase "$i"
        return
        ;;
      workos)
        _clerk_migrate_export_workos "$i"
        return
        ;;
      supabase)
        _clerk_migrate_export_supabase "$i"
        return
        ;;
      authjs)
        _clerk_migrate_export_authjs "$i"
        return
        ;;
      betterauth)
        _clerk_migrate_export_betterauth "$i"
        return
        ;;
    esac
  done

  local _used_0="" _used_1=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --runs-dir) _used_0=1 ;;
      --json|--no-json) _used_1=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --runs-dir"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

  _clerk--choices "$cur" "$_comp_word" 'clerk' 'auth0' 'firebase' 'workos' 'supabase' 'authjs' 'betterauth'
}

_clerk_migrate_export_clerk()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --output|-o) _used_0=1 ;;
      --yes|-y|--no-yes) _used_1=1 ;;
      --secret-key) _used_2=1 ;;
      --app) _used_3=1 ;;
      --instance) _used_4=1 ;;
      --runs-dir) _used_5=1 ;;
      --json|--no-json) _used_6=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --output -o"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --yes -y --no-yes"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --runs-dir"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_migrate_export_auth0()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --domain) _used_0=1 ;;
      --client-id) _used_1=1 ;;
      --client-secret) _used_2=1 ;;
      --output|-o) _used_3=1 ;;
      --yes|-y|--no-yes) _used_4=1 ;;
      --runs-dir) _used_5=1 ;;
      --json|--no-json) _used_6=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --domain"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --client-id"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --client-secret"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --output -o"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --yes -y --no-yes"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --runs-dir"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_migrate_export_firebase()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --service-account) _used_0=1 ;;
      --output|-o) _used_1=1 ;;
      --yes|-y|--no-yes) _used_2=1 ;;
      --runs-dir) _used_3=1 ;;
      --json|--no-json) _used_4=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --service-account"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --output -o"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --yes -y --no-yes"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --runs-dir"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_migrate_export_workos()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --api-key) _used_0=1 ;;
      --with-identities|--no-with-identities) _used_1=1 ;;
      --output|-o) _used_2=1 ;;
      --yes|-y|--no-yes) _used_3=1 ;;
      --runs-dir) _used_4=1 ;;
      --json|--no-json) _used_5=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --api-key"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --with-identities --no-with-identities"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --output -o"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --yes -y --no-yes"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --runs-dir"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_migrate_export_supabase()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --db-url) _used_0=1 ;;
      --output|-o) _used_1=1 ;;
      --yes|-y|--no-yes) _used_2=1 ;;
      --runs-dir) _used_3=1 ;;
      --json|--no-json) _used_4=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --db-url"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --output -o"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --yes -y --no-yes"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --runs-dir"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_migrate_export_authjs()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --db-url) _used_0=1 ;;
      --output|-o) _used_1=1 ;;
      --yes|-y|--no-yes) _used_2=1 ;;
      --trust-oauth-emails|--no-trust-oauth-emails) _used_3=1 ;;
      --runs-dir) _used_4=1 ;;
      --json|--no-json) _used_5=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --db-url"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --output -o"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --yes -y --no-yes"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --trust-oauth-emails --no-trust-oauth-emails"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --runs-dir"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_migrate_export_betterauth()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --db-url) _used_0=1 ;;
      --output|-o) _used_1=1 ;;
      --yes|-y|--no-yes) _used_2=1 ;;
      --runs-dir) _used_3=1 ;;
      --json|--no-json) _used_4=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --db-url"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --output -o"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --yes -y --no-yes"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --runs-dir"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_migrate_undo()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1="" _used_2="" _used_3="" _used_4="" _used_5="" _used_6="" _used_7=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --dry-run|--no-dry-run) _used_0=1 ;;
      --yes|-y|--no-yes) _used_1=1 ;;
      --include-signed-in|--no-include-signed-in) _used_2=1 ;;
      --json|--no-json) _used_3=1 ;;
      --secret-key) _used_4=1 ;;
      --app) _used_5=1 ;;
      --instance) _used_6=1 ;;
      --runs-dir) _used_7=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --dry-run --no-dry-run"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --yes -y --no-yes"
  [[ -n "$_used_2" ]] || _filtered_flags+=" --include-signed-in --no-include-signed-in"
  [[ -n "$_used_3" ]] || _filtered_flags+=" --json --no-json"
  [[ -n "$_used_4" ]] || _filtered_flags+=" --secret-key"
  [[ -n "$_used_5" ]] || _filtered_flags+=" --app"
  [[ -n "$_used_6" ]] || _filtered_flags+=" --instance"
  [[ -n "$_used_7" ]] || _filtered_flags+=" --runs-dir"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_migrate_runs()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  # Flag value completions
  case "$prev" in
  esac

  local _used_0="" _used_1=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --json|--no-json) _used_0=1 ;;
      --runs-dir) _used_1=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --json --no-json"
  [[ -n "$_used_1" ]] || _filtered_flags+=" --runs-dir"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_migrate_sources()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

  local _used_0=""
  for ((i = 1; i < cword; i++)); do
    case "${words[i]%%=*}" in
      --json|--no-json) _used_0=1 ;;
    esac
  done
  local _filtered_flags=""
  [[ -n "$_used_0" ]] || _filtered_flags+=" --json --no-json"

  # Complete flags (filtered) and subcommands
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$_filtered_flags" -- "$cur") )
    return
  fi

}

_clerk_bird()
{
  local cur prev words cword i
  local _command_index="$1"
  _init_completion -n "$COMP_WORDBREAKS" || return

}

complete -F _clerk clerk
###-end-clerk-completions-###
