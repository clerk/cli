/**
 * Bare `clerk migrate export` — pick a platform, then run its export.
 *
 * The picker is built from the registry, so a new platform appears without a
 * second place to update. Whatever the chosen platform needs beyond the
 * platform name, it prompts for itself.
 */

import { Effect } from "effect";
import { UsageError } from "../../../lib/errors.ts";
import { Mode } from "../../../lib/mode.ts";
import { Prompts } from "../../../lib/prompts.ts";
import { Telemetry } from "../../../lib/telemetry.ts";
import { recordMigrateSource } from "../telemetry.ts";
import { exportAuth0Program } from "./auth0.ts";
import { exportAuthJsProgram } from "./authjs.ts";
import { exportBetterAuthProgram } from "./betterauth.ts";
import { exportClerkProgram } from "./clerk.ts";
import { exportFirebaseProgram } from "./firebase.ts";
import { exportPlatformKeys, exportPlatforms, getExportPlatform } from "./registry.ts";
import { runExport } from "./shared.ts";
import { exportSupabaseProgram } from "./supabase.ts";
import { exportWorkOsProgram } from "./workos.ts";

/**
 * Each platform's export program, by registry key. Each resolves its own
 * flags, environment variables, and prompts, because what Auth0 needs (a
 * tenant domain and M2M credentials) has nothing in common with what a
 * database export needs.
 */
export const programs = {
  clerk: exportClerkProgram,
  auth0: exportAuth0Program,
  supabase: exportSupabaseProgram,
  authjs: exportAuthJsProgram,
  firebase: exportFirebaseProgram,
  betterauth: exportBetterAuthProgram,
  workos: exportWorkOsProgram,
} as const;

/** `clerk migrate export` with no platform, as an Effect program. */
export const exportPickerProgram = Effect.fn("migrate.export.picker")(function* (
  options: Record<string, unknown> = {},
) {
  if (options.json || !(yield* Mode).isHuman) {
    return yield* new UsageError({
      message: `\`clerk migrate export\` needs a platform and cannot prompt here. Name one: ${exportPlatformKeys().join(", ")}.`,
      examples: exportPlatforms.map((entry) => ({
        command: `clerk migrate export ${entry.key}`,
        description: entry.description,
      })),
    });
  }

  const telemetry = yield* Telemetry;
  yield* telemetry.setStage("migrate_pick_platform");
  const platform = yield* (yield* Prompts).select<string>({
    message: "Which platform are you exporting from?",
    choices: exportPlatforms.map((entry) => ({
      name: entry.label,
      value: entry.key,
      description: entry.description,
    })),
  });

  // Unreachable via the picker; a guard so a registry edit cannot silently
  // produce a choice with nothing behind it.
  const entry = getExportPlatform(platform);
  if (!entry || !(entry.key in programs)) {
    return yield* new UsageError({ message: `Unknown export platform "${platform}".` });
  }
  yield* recordMigrateSource(platform);
  yield* telemetry.setStage("migrate_export_read");

  return yield* programs[entry.key as keyof typeof programs](options);
});

/**
 * Commander action for bare `clerk migrate export`.
 */
export async function exportPicker(options: Record<string, unknown> = {}): Promise<void> {
  await runExport(exportPickerProgram(options));
}
