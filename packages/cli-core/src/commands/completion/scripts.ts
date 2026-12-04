export const SUPPORTED_SHELLS = ["bash", "zsh", "fish", "powershell"] as const;

export type SupportedShell = (typeof SUPPORTED_SHELLS)[number];

export const INSTALL_HINTS: Record<SupportedShell, readonly string[]> = {
  bash: [
    'Run `eval "$(clerk completion bash)"` to enable completions in this session',
    "Append the same line to ~/.bashrc to make it permanent",
  ],
  zsh: [
    'Run `eval "$(clerk completion zsh)"` to enable completions in this session',
    "Append the same line to ~/.zshrc to make it permanent",
  ],
  fish: [
    "Run `clerk completion fish | source` to enable completions in this session",
    "Run `clerk completion fish > $__fish_config_dir/completions/clerk.fish` to install permanently",
  ],
  powershell: [
    "Run `clerk completion powershell | Out-String | Invoke-Expression` to enable completions in this session",
    "Append the same line to your PowerShell profile to make it permanent",
  ],
};
