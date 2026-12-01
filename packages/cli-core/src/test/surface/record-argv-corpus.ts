/**
 * Records what the Commander build does with each corpus line to
 * `argv-corpus.json`. Run after adding a line to `argv-corpus.ts`:
 *
 *   bun packages/cli-core/src/test/surface/record-argv-corpus.ts <commander-binary>
 *
 * The recording is only a reference if it comes from the Commander
 * implementation, so the binary must be built from commit `d22a4ce0`: check
 * that commit out in a separate worktree, then `bun install` and
 * `bun run build:compile` in `packages/cli-core`. Format the file afterwards
 * with `bun run format`.
 */
import path from "node:path";
import { answer, CORPUS } from "./argv-corpus.ts";

const COMMANDER_COMMIT = "d22a4ce0";

const binary = Bun.argv[2];
if (!binary) throw new Error("Usage: record-argv-corpus.ts <commander-binary>");
const command = [path.resolve(binary)];

const version = Bun.spawnSync([...command, "--version"], { env: process.env }).stdout.toString();
if (!version.includes(COMMANDER_COMMIT)) {
  throw new Error(
    `Expected a build of commit ${COMMANDER_COMMIT}, but --version says ${version.trim()}.`,
  );
}

const rows = [];
for (const argv of CORPUS) rows.push({ argv, ...(await answer(command, argv)) });
await Bun.write(
  path.join(import.meta.dirname, "argv-corpus.json"),
  JSON.stringify(rows, null, 2) + "\n",
);
console.log(`Recorded ${rows.length} command lines.`);
