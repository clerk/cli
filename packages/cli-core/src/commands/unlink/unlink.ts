import { Effect, Option } from "effect";
import { Mode } from "../../lib/mode.ts";
import { cyan, dim } from "../../startup/color.ts";
import { plain } from "../../startup/log.ts";
import { CliConfig } from "../../lib/config.ts";
import { NotLinkedError, UsageError, UserAbortError } from "../../lib/errors.ts";
import { Git } from "../../lib/git.ts";
import { Log } from "../../lib/log.ts";
import { NEXT_STEPS } from "../../lib/next-steps.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";

interface UnlinkOptions {
  yes?: boolean;
  /** The directory to unlink; defaults to the process directory. */
  cwd?: string;
}

/**
 * `clerk unlink` as an Effect program: removes the profile linked to the
 * directory, confirming first unless `--yes` is passed.
 */
export const unlinkProgram = Effect.fn("unlink")(function* (options: UnlinkOptions = {}) {
  const mode = yield* Mode;
  const config = yield* CliConfig;

  if (mode.isAgent && !options.yes) {
    return yield* new UsageError({ message: "Pass --yes to unlink in agent mode." });
  }

  const cwd = options.cwd ?? process.cwd();
  const existing = yield* config.resolveProfile(cwd);
  if (Option.isNone(existing)) {
    return yield* new NotLinkedError({
      message: "This directory is not linked to a Clerk application",
    });
  }

  const label = existing.value.profile.appId;
  const repoRoot = yield* (yield* Git).repoRoot(cwd);
  const displayPath = Option.getOrElse(repoRoot, () => existing.value.path);

  // The frame opens only once the directory is known to be linked, and a
  // declined prompt or failure leaves it open.
  yield* (yield* Output).withGutter(
    "Unlinking project",
    Effect.gen(function* () {
      // Agent mode without `--yes` was refused above.
      const ok = yield* (yield* Prompts).confirm({
        message: `Unlink ${label} from ${displayPath}?`,
        default: false,
        answeredBy: answeredByYes(options.yes),
      });
      if (!ok) return yield* new UserAbortError();

      yield* config.removeProfile(existing.value.path);
      yield* (yield* Log).data(plain(`\nUnlinked ${cyan(label)} from ${dim(displayPath)}`));
    }),
    { nextSteps: () => NEXT_STEPS.UNLINK, leaveOpen: true },
  );
});

/**
 * Commander action for `clerk unlink`.
 */
export async function unlink(options: UnlinkOptions = {}): Promise<void> {
  return runCliEffect(unlinkProgram(options), MainLayer);
}
