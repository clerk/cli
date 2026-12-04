import { delimiter } from "node:path";

const SYSTEM_PATH = "/usr/bin:/bin";

/**
 * A shell to spawn with a PATH that holds the system's tools and nothing the
 * developer installed, such as `clerk`. Spawn `command`, not the shell's name:
 * Bun looks the name up on the PATH it is given. Most hosts keep their shells
 * and tools in /usr/bin and /bin. NixOS keeps both elsewhere (only /bin/sh and
 * /usr/bin/env are there), and a nix shell gives each package its own folder,
 * so there the PATH is the caller's minus every folder that holds a `clerk`.
 */
export function bareShell(name: string): { command: string; PATH: string } {
  const system = Bun.which(name, { PATH: SYSTEM_PATH });
  if (system) return { command: system, PATH: SYSTEM_PATH };
  const found = Bun.which(name);
  if (!found) return { command: name, PATH: SYSTEM_PATH };
  const PATH = (process.env.PATH ?? "")
    .split(delimiter)
    .filter((dir) => dir !== "" && Bun.which("clerk", { PATH: dir }) === null)
    .join(delimiter);
  return { command: found, PATH };
}
