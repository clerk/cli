import { Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { failureMessage } from "../../../lib/errors.ts";
import { HostCapability } from "../../../lib/host-execution.ts";
import { Log } from "../../../lib/log.ts";
import { TEAM_ID } from "./starter-project.ts";
import type { Inspection } from "./xcode.ts";

export interface AppleTeam {
  id: string;
  name: string;
  /** A free Personal Team: simulator builds work, but Associated Domains and Sign in with Apple don't. */
  personal: boolean;
}

export interface XcodeDefaults {
  teams: AppleTeam[];
  /** Xcode's Organization Identifier, the prefix it suggests for new Bundle IDs. */
  bundleIdentifierPrefix?: string;
}

/** Runs `command` with `stdin` piped in, answering its stdout, or undefined when it fails. */
const output = (command: string[], stdin?: Uint8Array) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(
        ChildProcess.make(command[0]!, command.slice(1), {
          stdin: stdin ? Stream.make(stdin) : "ignore",
          stderr: "ignore",
        }),
      );
      const [chunks, exitCode] = yield* Effect.all(
        [Stream.runCollect(handle.stdout), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return exitCode === 0 ? Buffer.concat(Array.from(chunks)) : undefined;
    }),
  ).pipe(Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed(undefined) }));

// Extracting one key at a time keeps a value JSON can't express elsewhere in the plist from failing the read.
// plutil's `json` format needs a collection, so strings use `raw`.
const extract = Effect.fnUntraced(function* (
  plist: Uint8Array,
  key: string,
  format: "json" | "raw",
) {
  const extracted = yield* output(["plutil", "-extract", key, format, "-o", "-", "-"], plist);
  if (!extracted) return undefined;
  const text = extracted.toString();
  if (format === "raw") return text.trim();
  return yield* Effect.try({ try: (): unknown => JSON.parse(text), catch: (cause) => cause });
});

/** Parses Xcode's `IDEProvisioningTeamByIdentifier`: teams keyed by signed-in account. */
export function parseTeams(value: unknown, lastSelected?: string): AppleTeam[] {
  if (value == null || typeof value !== "object") return [];
  const teams = new Map<string, AppleTeam>();
  for (const entries of Object.values(value)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const id = typeof entry?.teamID === "string" ? entry.teamID : "";
      if (!TEAM_ID.test(id) || teams.has(id)) continue;
      teams.set(id, {
        id,
        name: typeof entry.teamName === "string" && entry.teamName ? entry.teamName : id,
        personal: entry.isFreeProvisioningTeam === true,
      });
    }
  }
  // Paid teams first, since only they support every capability setup adds; then Xcode's last choice.
  return [...teams.values()].sort(
    (a, b) =>
      Number(a.personal) - Number(b.personal) ||
      Number(b.id === lastSelected) - Number(a.id === lastSelected) ||
      a.name.localeCompare(b.name),
  );
}

/**
 * The teams and Organization Identifier from Xcode's settings, read without
 * changing them. Without Xcode there are none. The `Xcode` service reads them
 * once per command: it starts several processes, and starter, setup, and
 * doctor all need them.
 */
export const loadXcodeDefaults = Effect.fn("ios.loadXcodeDefaults")(function* () {
  if (!(yield* (yield* HostCapability).xcode)) return { teams: [] } satisfies XcodeDefaults;
  return yield* Effect.gen(function* () {
    const plist = yield* output(["defaults", "export", "com.apple.dt.Xcode", "-"]);
    if (!plist) return { teams: [] } satisfies XcodeDefaults;
    const lastSelected = yield* extract(
      plist,
      "IDEProvisioningTeamManagerLastSelectedTeamID",
      "raw",
    );
    const prefix = yield* extract(plist, "IDETemplateOptions.bundleIdentifierPrefix", "raw");
    return {
      teams: parseTeams(
        yield* extract(plist, "IDEProvisioningTeamByIdentifier", "json"),
        typeof lastSelected === "string" ? lastSelected : undefined,
      ),
      bundleIdentifierPrefix:
        typeof prefix === "string" && /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/.test(prefix)
          ? prefix
          : undefined,
    } satisfies XcodeDefaults;
  }).pipe(
    Effect.catch((error) =>
      Effect.as(
        Log.use((log) => log.debug(`Could not read Xcode settings: ${failureMessage(error)}`)),
        { teams: [] } satisfies XcodeDefaults,
      ),
    ),
  );
});

/** Whether a team signing the app is one Xcode's account list marks as a Personal Team. */
export function signedByPersonalTeam(inspection: Inspection, teams: AppleTeam[]): boolean {
  const ids = new Set(inspection.contexts.map((context) => context.settings.DEVELOPMENT_TEAM));
  ids.delete(undefined);
  if (!ids.size) return false;
  return teams.some((team) => team.personal && ids.has(team.id));
}
