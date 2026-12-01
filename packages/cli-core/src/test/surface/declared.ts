import declared from "./breaking-changes.json" with { type: "json" };
import { changeKey, type SurfaceChange } from "./surface.ts";

/** A difference from the recorded surface, and why it was made. */
export interface DeclaredChange {
  readonly change: SurfaceChange;
  readonly why: string;
}

/** The changes `breaking-changes.json` declares, of the given kinds. */
export function declaredKeys(kinds: readonly SurfaceChange["kind"][]): string[] {
  return (declared as DeclaredChange[])
    .filter((entry) => kinds.includes(entry.change.kind))
    .map((entry) => changeKey(entry.change))
    .sort();
}

/** Keys of `changes`, sorted, for comparison against {@link declaredKeys}. */
export function keysOf(changes: readonly SurfaceChange[]): string[] {
  return changes.map(changeKey).sort();
}
