import { Argument, Command } from "effect/cli";
import { action, HelpText } from "../../lib/command.ts";
import { SUPPORTED_SHELLS } from "./scripts.ts";

const COMPLETION_HELP_TEXT = `Tutorial — enable completions for your shell:

  Bash:
    $ eval "$(clerk completion bash)"                          # Current session only
    $ clerk completion bash > /etc/bash_completion.d/clerk     # Permanent (Linux)
    $ echo 'eval "$(clerk completion bash)"' >> ~/.bashrc      # Permanent (append)

  Zsh:
    $ eval "$(clerk completion zsh)"                           # Current session only
    $ mkdir -p ~/.zfunc && clerk completion zsh > ~/.zfunc/_clerk  # Permanent
    # Then add to ~/.zshrc: fpath=(~/.zfunc $fpath); autoload -Uz compinit && compinit

  Fish:
    $ mkdir -p ~/.config/fish/completions
    $ clerk completion fish > ~/.config/fish/completions/clerk.fish  # Auto-discovered

  PowerShell:
    $ clerk completion powershell | Out-String | Invoke-Expression  # Current session
    $ clerk completion powershell >> $PROFILE                       # Permanent`;

export const completionCommand = Command.make(
  "completion",
  {
    shell: Argument.Literals("shell", SUPPORTED_SHELLS).pipe(
      Argument.withDescription(`Shell type (${SUPPORTED_SHELLS.join(", ")})`),
    ),
  },
  action("completion", async ({ shell }) => (await import("./completion.ts")).completion(shell)),
).pipe(
  Command.withDescription("Generate shell autocompletion script"),
  Command.withExamples([
    { command: "clerk completion bash", description: "Output bash completion script" },
    { command: "clerk completion zsh", description: "Output zsh completion script" },
    { command: "clerk completion fish", description: "Output fish completion script" },
    { command: "clerk completion powershell", description: "Output PowerShell completion script" },
  ]),
  Command.annotate(HelpText, COMPLETION_HELP_TEXT),
);
