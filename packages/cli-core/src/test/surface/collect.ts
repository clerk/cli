/**
 * Builds the live {@link Surface} from the program `createProgram()` returns.
 */
import { createProgram } from "../../cli-program.ts";
import { generateCompletions } from "../../commands/completion/__complete.ts";
import { specSurface } from "./spec-surface.ts";
import { completionRequests, type SurfaceCommand, type SurfaceCompletion } from "./surface.ts";

/** Every command in the live tree, root first, in registration order. */
export function collectCommands(): SurfaceCommand[] {
  return specSurface(createProgram());
}

/** What `__complete` answers for each request that covers the tree. */
export function collectCompletions(commands: readonly SurfaceCommand[]): SurfaceCompletion[] {
  const program = createProgram();
  return completionRequests(commands).map((words) => {
    const result = generateCompletions(program, words);
    return {
      words,
      output: [
        ...result.completions.map((c) => `${c.name}\t${c.description}`),
        `:${result.directive}`,
      ],
    };
  });
}
