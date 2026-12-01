/**
 * Records the CLI's surface to `surface.json`.
 *
 *   bun packages/cli-core/src/test/surface/record.ts <out.json>
 *
 * The checked-in `surface.json` is the surface of the Commander
 * implementation, recorded before the move to `effect/cli`; it is the
 * reference the surface tests diff against, so this script never writes it:
 * it records the live surface to the path given, for comparison.
 */
import path from "node:path";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { collectCommands, collectCompletions } from "./collect.ts";
import { exitProbes, type Surface, type SurfaceExit, toSurfaceExit } from "./surface.ts";

const CLI = path.resolve(import.meta.dirname, "../../cli.ts");

/** Runs each probe through the real entry point, as a script (no TTY) would. */
export async function recordExits(probes: readonly string[][]): Promise<SurfaceExit[]> {
  const home = await mkdtemp(path.join(tmpdir(), "clerk-surface-"));
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    CLERK_CONFIG_DIR: path.join(home, ".clerk"),
    CLERK_TELEMETRY_DISABLED: "1",
    CLERK_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
  };
  const results: SurfaceExit[] = [];
  const queue = [...probes];
  const worker = async () => {
    for (let argv = queue.shift(); argv; argv = queue.shift()) {
      const child = Bun.spawn(["bun", CLI, ...argv], {
        env,
        cwd: home,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => child.kill(), 20_000);
      const [stderr, exitCode] = await Promise.all([
        new Response(child.stderr).text(),
        child.exited,
      ]);
      clearTimeout(timer);
      results.push(toSurfaceExit(argv, exitCode, stderr));
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  const order = new Map(probes.map((p, i) => [JSON.stringify(p), i]));
  return results.sort(
    (a, b) => order.get(JSON.stringify(a.argv))! - order.get(JSON.stringify(b.argv))!,
  );
}

if (import.meta.main) {
  const target = Bun.argv[2];
  if (!target) throw new Error("Usage: record.ts <out.json>");
  const out = path.resolve(target);
  if (out === path.join(import.meta.dirname, "surface.json")) {
    throw new Error("surface.json is the Commander reference; record to another path.");
  }
  const commands = collectCommands();
  const surface: Surface = {
    commands,
    completions: collectCompletions(commands),
    exits: await recordExits(exitProbes(commands)),
  };
  await Bun.write(out, JSON.stringify(surface, null, 2) + "\n");
  console.log(
    `Recorded ${commands.length} commands, ${surface.completions.length} completions, ${surface.exits.length} exits to ${out}`,
  );
}
