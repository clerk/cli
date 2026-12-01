/// <reference types="vite/client" />
/**
 * Each command group's spec declares the surface `surface.json` recorded for
 * it, except for the changes `breaking-changes.json` declares.
 */
import { expect, test } from "vitest";
import recorded from "./surface.json" with { type: "json" };
import breaking from "./breaking-changes.json" with { type: "json" };
import { changeKey, diffCommands, type Surface } from "./surface.ts";
import type { DeclaredChange } from "./declared.ts";
import { specSurface } from "./spec-surface.ts";
import { isCommandSpec } from "../../startup/command-spec.ts";

const reference = recorded as unknown as Surface;

/** Every command group spec a registrant exports. */
const groups = Object.values(
  import.meta.glob<Record<string, unknown>>("../../commands/*/index.ts", { eager: true }),
).flatMap((module) => Object.values(module).filter(isCommandSpec));

const COMMAND_KINDS = new Set([
  "command-added",
  "command-removed",
  "command-changed",
  "option-added",
  "option-removed",
  "option-changed",
  "argument-changed",
]);

test.each(groups.map((g) => [g.name, g] as const))(
  "%s declares the recorded surface",
  (name, group) => {
    const inGroup = (path: string) => path === name || path.startsWith(`${name} `);
    const changes = diffCommands(
      reference.commands.filter((c) => inGroup(c.path)),
      specSurface(group),
    );
    const declared = (breaking as DeclaredChange[])
      .map((d) => d.change)
      .filter((c) => COMMAND_KINDS.has(c.kind) && inGroup(c.at))
      .map(changeKey)
      .sort();
    expect(changes.map(changeKey).sort()).toEqual(declared);
  },
);
