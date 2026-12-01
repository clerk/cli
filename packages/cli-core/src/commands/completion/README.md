# Completion Command

Generate shell autocompletion scripts for the Clerk CLI. Supports bash, zsh, fish, and PowerShell.

## Usage

```sh
clerk completion bash         # Output bash completion script
clerk completion zsh          # Output zsh completion script
clerk completion fish         # Output fish completion script
clerk completion powershell   # Output PowerShell completion script
```

## Installation per Shell

### Bash

```sh
# Enable in current session
eval "$(clerk completion bash)"

# Or install permanently
clerk completion bash > /etc/bash_completion.d/clerk
# Or append to ~/.bashrc:
echo 'eval "$(clerk completion bash)"' >> ~/.bashrc
```

### Zsh

```sh
# Enable in current session
eval "$(clerk completion zsh)"

# Or install permanently
mkdir -p ~/.zfunc
clerk completion zsh > ~/.zfunc/_clerk
# Ensure ~/.zshrc contains:
#   fpath=(~/.zfunc $fpath)
#   autoload -Uz compinit && compinit
```

### Fish

```sh
# Fish auto-discovers completion files — just save it
mkdir -p ~/.config/fish/completions
clerk completion fish > ~/.config/fish/completions/clerk.fish
```

### PowerShell

```powershell
# Enable in current session
clerk completion powershell | Out-String | Invoke-Expression

# Or install permanently
clerk completion powershell >> $PROFILE
```

## How It Works

The `completion` command prints a static script that `effect/cli` generates from the CLI's command tree (`Completions.generate`). The script holds every command, alias, flag and fixed value itself, so Tab never runs the CLI.

### What gets completed

- Command and subcommand names (e.g., `clerk au<TAB>` → `auth`)
- Command aliases (e.g., `clerk auth sign<TAB>` → `signin`)
- Flags (e.g., `clerk link --<TAB>` → `--app`, `--yes`, etc.)
- Fixed values of a flag or argument (e.g., `clerk --mode <TAB>` → `human`, `agent`)

Values that depend on your account or project (app IDs, instance IDs) are not completed. Re-run `clerk completion <shell>` after upgrading the CLI so the script matches its commands.
