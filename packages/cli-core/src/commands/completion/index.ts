import { createArgument } from "@commander-js/extra-typings";
import type { Program } from "../../cli-program.ts";
import { argument, command } from "../../startup/command-spec.ts";
import { SUPPORTED_SHELLS } from "./scripts.ts";

const COMPLETION_HELP_TEXT = `
Tutorial — enable completions for your shell:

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

export const completionCommand = command("completion", {
  description: "Generate shell autocompletion script",
  arguments: {
    shell: argument("[shell]", `Shell type (${SUPPORTED_SHELLS.join(", ")})`, {
      choices: SUPPORTED_SHELLS,
    }),
  },
  examples: [
    { command: "clerk completion bash", description: "Output bash completion script" },
    { command: "clerk completion zsh", description: "Output zsh completion script" },
    { command: "clerk completion fish", description: "Output fish completion script" },
    {
      command: "clerk completion powershell",
      description: "Output PowerShell completion script",
    },
  ],
  helpText: COMPLETION_HELP_TEXT,
  action: async ({ shell }) => {
    // Loaded on demand so other commands don't pay Effect's startup cost.
    const { completion } = await import("./completion.ts");
    await completion(shell);
  },
});

export function registerCompletion(program: Program): void {
  program
    .command("completion")
    .description("Generate shell autocompletion script")
    .addArgument(
      createArgument("[shell]", `Shell type (${SUPPORTED_SHELLS.join(", ")})`).choices(
        SUPPORTED_SHELLS,
      ),
    )
    .setExamples([
      { command: "clerk completion bash", description: "Output bash completion script" },
      { command: "clerk completion zsh", description: "Output zsh completion script" },
      { command: "clerk completion fish", description: "Output fish completion script" },
      {
        command: "clerk completion powershell",
        description: "Output PowerShell completion script",
      },
    ])
    .addHelpText("after", COMPLETION_HELP_TEXT)
    .action(async (shell?: string) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { completion } = await import("./completion.ts");
      await completion(shell);
    });
}
