/**
 * Environment signals for CLI telemetry: which AI agent, terminal, and
 * install method a run came from. The returned strings are analytics keys —
 * renaming one breaks downstream queries.
 *
 * All functions take an injected env so tests never depend on the ambient
 * environment (the dev machine may itself run inside an AI agent or tmux).
 *
 * One exception to "telemetry only": `CODEX_ENV_VARS` also switches the CLI
 * into agent mode (via `isCodexEnv` in `startup/mode.ts`), so that list carries a
 * stricter rule than the other detectors. See the comment on the constant.
 */

export type EnvLike = Record<string, string | undefined>;

/**
 * The slice of the env a detector may read: only the variables in `names`.
 * A detector typed with it fails to compile if it reads a variable missing
 * from its list, so {@link ENVELOPE_ENV_VARS} cannot drift from what the
 * detectors read.
 */
export type SignalEnv<Names extends ReadonlyArray<string>> = {
  readonly [Name in Names[number]]?: string | undefined;
};

// A privacy control must fail toward "off": any non-empty value counts as an
// opt-out unless it is explicitly "0" or "false" (case-insensitive).
const isOptOutEnv = (value?: string): boolean => {
  if (!value) return false;
  const normalized = value.toLowerCase();
  return normalized !== "0" && normalized !== "false";
};

const OPT_OUT_ENV_VARS = ["CLERK_TELEMETRY_DISABLED", "DO_NOT_TRACK"] as const;

export type OptOutEnvVar = (typeof OPT_OUT_ENV_VARS)[number];

export function optOutEnvVar(env: EnvLike): OptOutEnvVar | null {
  for (const envVar of OPT_OUT_ENV_VARS) {
    if (isOptOutEnv(env[envVar])) {
      return envVar;
    }
  }

  return null;
}

// Only variables Codex sets on commands it runs. Never add one users export
// in their own shell (e.g. CODEX_HOME, which relocates Codex's config folder):
// this list also switches the CLI to agent mode, which skips confirmation
// prompts, so a shell-wide variable would drop "Proceed?" for a person.
export const CODEX_ENV_VARS = [
  "CODEX_SANDBOX",
  "CODEX_THREAD_ID",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "CODEX_CI",
] as const;

/**
 * Whether Codex is running this command. Unlike the other agents below, this
 * also feeds the interaction mode (see `startup/mode.ts`): Codex attaches a
 * pseudo-terminal to every command, so the TTY check alone reads it as a
 * human and `clerk init` waits on a browser login nobody can complete.
 * Checked on its own rather than via `detectAiAgent` because that returns
 * only the first match, which hides Codex when it runs inside Claude Code.
 */
export function isCodexEnv(env: EnvLike): boolean {
  return CODEX_ENV_VARS.some((envVar) => Boolean(env[envVar]));
}

export const AI_AGENT_ENV_VARS = [
  "ANTIGRAVITY_CLI_ALIAS",
  "CLAUDECODE",
  "CLINE_ACTIVE",
  ...CODEX_ENV_VARS,
  "CURSOR_AGENT",
  "GEMINI_CLI",
  "OPENCODE",
  "OPENCLAW_SHELL",
] as const;

// Truthiness (not equality) is deliberate: harnesses use different marker
// values — gemini/opencode set "1", cline sets "true", openclaw sets a mode
// string like "tui-local".
export function detectAiAgent(env: SignalEnv<typeof AI_AGENT_ENV_VARS>): string {
  if (env.ANTIGRAVITY_CLI_ALIAS) return "antigravity";
  if (env.CLAUDECODE) return "claude_code";
  if (env.CLINE_ACTIVE) return "cline";
  if (isCodexEnv(env)) return "codex_cli";
  if (env.CURSOR_AGENT) return "cursor";
  if (env.GEMINI_CLI) return "gemini_cli";
  if (env.OPENCODE) return "open_code";
  if (env.OPENCLAW_SHELL) return "openclaw";
  return "";
}

// LC_TERMINAL / TERM_PROGRAM carry arbitrary text; every other signal here is
// a closed enum. Slug + cap them so no unbounded string reaches the payload.
const TERMINAL_SLUG_MAX = 32;
function slugTerminal(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "")
    .slice(0, TERMINAL_SLUG_MAX);
}

const TERMINAL_ENV_VARS = [
  "LC_TERMINAL",
  "WARP_CLIENT_VERSION",
  "WT_SESSION",
  "KITTY_WINDOW_ID",
  "ALACRITTY_WINDOW_ID",
  "ALACRITTY_LOG",
  "WEZTERM_EXECUTABLE",
  "WEZTERM_PANE",
  "GHOSTTY_RESOURCES_DIR",
  "TERM_PROGRAM",
] as const;

export function detectTerminalProgram(env: SignalEnv<typeof TERMINAL_ENV_VARS>): string {
  if (env.LC_TERMINAL) return slugTerminal(env.LC_TERMINAL);
  if (env.WARP_CLIENT_VERSION) return "warp";
  if (env.WT_SESSION) return "windows_terminal";
  if (env.KITTY_WINDOW_ID) return "kitty";
  if (env.ALACRITTY_WINDOW_ID || env.ALACRITTY_LOG) return "alacritty";
  if (env.WEZTERM_EXECUTABLE || env.WEZTERM_PANE) return "wezterm";
  if (env.GHOSTTY_RESOURCES_DIR) return "ghostty";
  return env.TERM_PROGRAM ? slugTerminal(env.TERM_PROGRAM) : "";
}

/**
 * How the CLI binary was installed/invoked. The npm wrapper and package
 * runners leave `npm_*` vars in the child env; direct binary installs are
 * classified by executable path.
 */
const INSTALL_METHODS = new Set(["npm_global", "npm_run", "npx", "bunx", "homebrew"]);

const INSTALL_METHOD_ENV_VARS = [
  "CLERK_INSTALL_METHOD",
  "npm_lifecycle_event",
  "npm_command",
  "npm_config_user_agent",
] as const;

export function detectInstallMethod(
  env: SignalEnv<typeof INSTALL_METHOD_ENV_VARS>,
  execPath: string,
): string {
  // The override is only honored for known values — it must not become an
  // arbitrary-string channel into the payload.
  if (env.CLERK_INSTALL_METHOD && INSTALL_METHODS.has(env.CLERK_INSTALL_METHOD)) {
    return env.CLERK_INSTALL_METHOD;
  }

  const path = execPath.toLowerCase().replaceAll("\\", "/");
  if (path.includes("/cellar/") || path.includes("/homebrew/") || path.includes("/linuxbrew/")) {
    return "homebrew";
  }
  if (path.includes("/_npx/")) return "npx";
  if (path.includes("bunx-")) return "bunx";

  if (env.npm_lifecycle_event) return "npm_run";
  if (env.npm_command === "exec") return "npx";
  if (env.npm_config_user_agent?.startsWith("bun")) return "bunx";
  if (path.includes("/node_modules/")) return "npm_global";
  return "unknown";
}

const TMUX_ENV_VARS = ["TMUX"] as const;

export function detectInTmux(env: SignalEnv<typeof TMUX_ENV_VARS>): boolean {
  return Boolean(env.TMUX);
}

const SCREEN_ENV_VARS = ["STY"] as const;

export function detectInScreen(env: SignalEnv<typeof SCREEN_ENV_VARS>): boolean {
  return Boolean(env.STY);
}

const CI_ENV_VARS = ["CI"] as const;

export function detectCi(env: SignalEnv<typeof CI_ENV_VARS>): boolean {
  return Boolean(env.CI);
}

/**
 * Every variable the telemetry envelope's detectors read, from their own
 * lists: a run's env narrowed to these describes the machine exactly as the
 * whole env does.
 */
export const ENVELOPE_ENV_VARS = [
  ...AI_AGENT_ENV_VARS,
  ...TERMINAL_ENV_VARS,
  ...INSTALL_METHOD_ENV_VARS,
  ...TMUX_ENV_VARS,
  ...SCREEN_ENV_VARS,
  ...CI_ENV_VARS,
] as const;

export type EnvelopeEnv = SignalEnv<typeof ENVELOPE_ENV_VARS>;
