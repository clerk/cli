/**
 * A fake platform for the `clerk mcp` programs: client configs live in the
 * in-memory filesystem under the real home directory (nothing touches disk),
 * and client CLIs are scripted binaries on a fake PATH.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { type FakePlatformOptions, fakePlatform } from "./platform.ts";

/** The fake PATH every client binary resolves under. */
export const BIN_DIR = "/fake/bin";

/** The Clerk-hosted MCP URL the default env profile resolves to. */
export const DEFAULT_MCP_URL = "https://mcp.clerk.com/mcp";

/** A path under the home directory the MCP clients resolve their configs from. */
export const homePath = (...segments: string[]): string => join(homedir(), ...segments);

/** The resolved path of a client binary on the fake PATH. */
export const binPath = (binary: string): string => join(BIN_DIR, binary);

export interface McpPlatformOptions extends FakePlatformOptions {
  /** Client CLIs installed on the fake PATH. */
  readonly binaries?: ReadonlyArray<string>;
}

/**
 * {@link fakePlatform} with `binaries` on PATH. Env vars that relocate client
 * configs are never inherited: only `env` is visible to the program.
 */
export function mcpPlatform({ binaries = [], env, files, ...options }: McpPlatformOptions = {}) {
  const executables = binaries.map(binPath);
  return fakePlatform({
    ...options,
    env: { PATH: BIN_DIR, ...env },
    files: {
      ...Object.fromEntries(executables.map((path) => [path, ""])),
      ...files,
    },
    executables,
  });
}

/** A config file's JSON contents in the fake filesystem. */
export function readJson(files: Record<string, string>, path: string): Record<string, unknown> {
  const text = files[path];
  if (text === undefined) throw new Error(`no file at ${path}`);
  return JSON.parse(text) as Record<string, unknown>;
}
