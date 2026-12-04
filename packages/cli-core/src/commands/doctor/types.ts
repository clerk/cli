/**
 * The doctor module's shared contract: the result type every check returns,
 * the command's options, and — the one runtime export — the display name of
 * each check, which both the checks and the registry in `doctor.ts` read.
 */
import type { Effect } from "effect";
import type { CliFailure } from "../../lib/errors.ts";
import type { MainServices } from "../../lib/runtime.ts";

/**
 * The display name of every check, in one place.
 *
 * A check that crashes never returns a result, so `runChecks` has to name it
 * from outside — and a second list of names would drift from these the first
 * time one was reworded. This is that one list, read by the checks and by the
 * registry in `doctor.ts`. Declaration order here is not read; the registry
 * lists the checks in the order they run.
 */
export const CHECK_NAME = {
  cliVersion: "CLI version",
  hostExecution: "Host execution",
  loggedIn: "Logged in",
  tokenValid: "Authentication valid",
  projectLinked: "Project linked",
  linkedAppExists: "Application reachable",
  instances: "Instance IDs",
  envVars: "Environment variables",
  jwtKey: "Pinned JWT key",
  configFile: "CLI configuration",
  shellCompletion: "Shell completion",
  mcp: "MCP server",
} as const;

export type CheckKey = keyof typeof CHECK_NAME;

export type CheckStatus = "pass" | "warn" | "fail";

export interface FixAction {
  label: string;
  /** The command that fixes the finding, run inside doctor's frame. */
  run: Effect.Effect<unknown, CliFailure, MainServices>;
}

export interface CheckResult {
  name: string;
  status: CheckStatus;
  message: string;
  detail?: string;
  remedy?: string;
  fix?: FixAction;
  /**
   * The check crashed, so it learned nothing about what it verifies. Set
   * explicitly by the only place that catches — never inferred later from the
   * message text, which would make a sentence nobody knew was load-bearing
   * into the contract.
   */
  crashed?: true;
}

export interface DoctorOptions {
  verbose?: boolean;
  json?: boolean;
  spotlight?: boolean;
  fix?: boolean;
  xcodeProject?: string;
  xcodeTarget?: string;
  xcodeConfiguration?: string;
  appIdPrefix?: string;
  androidModule?: string;
  androidPackage?: string;
  androidFingerprint?: string[];
  /** The project directory to diagnose; the working directory when unset. */
  cwd?: string;
}
