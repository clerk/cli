import { Effect } from "effect";
import { cyan, dim, green, yellow } from "../../startup/color.ts";
import { Log } from "../../lib/log.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import type { FileAction, ScaffoldPlan } from "./frameworks/types.ts";

function formatAction(action: FileAction): string {
  switch (action.type) {
    case "skip":
      return `  ${dim("SKIP")}    ${dim(action.path)} — ${dim(action.skipReason)}`;
    case "create":
      return `  ${green("CREATE")}  ${cyan(action.path)}`;
    case "modify":
      return `  ${yellow("MODIFY")}  ${cyan(action.path)} — ${action.description}`;
  }
}

export const previewPlan = Effect.fn("init.previewPlan")(function* (plan: ScaffoldPlan) {
  const log = yield* Log;
  yield* log.info("\nclerk init will make the following changes:\n");

  for (const action of plan.actions) {
    yield* log.info(formatAction(action));
  }

  if (plan.postInstructions.length > 0) {
    yield* log.info(dim("\n  After scaffolding, you'll need to:"));
    for (const instr of plan.postInstructions) {
      yield* log.info(dim(`  • ${instr}`));
    }
  }

  yield* log.blank;
});

/**
 * Preview `plan`, then confirm it; `skipConfirm` (`-y` or agent mode) answers yes.
 */
export const previewAndConfirm = Effect.fn("init.previewAndConfirm")(function* (
  plan: ScaffoldPlan,
  skipConfirm: boolean,
) {
  yield* previewPlan(plan);
  return yield* (yield* Prompts).confirm({
    message: "Proceed?",
    answeredBy: answeredByYes(skipConfirm),
  });
});
