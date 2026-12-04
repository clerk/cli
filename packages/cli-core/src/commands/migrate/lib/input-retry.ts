/**
 * Retrying the *answer*, not the request.
 *
 * Distinct from `retry.ts`, which re-sends an identical request after a 429:
 * there the request was right and the server was busy. Here the request was
 * fine and the input was wrong, so nothing changes until the operator supplies
 * something better.
 *
 * Every credential a migration takes — a connection string, a Firebase service
 * account key, an Auth0 client secret — is long, pasted by hand, masked as it
 * is typed, and wrong in ways nothing local can check: a typo'd host, an
 * expired token, a key that was revoked, the right server but the wrong
 * database. Only the remote end can say, and by then the operator has already
 * answered every other question the command asked. Ending there charges them a
 * full re-run for one line they could not see.
 */

import { Effect } from "effect";
import { MigrateError, toFailure, UsageError } from "../../../lib/errors.ts";
import { Log } from "../../../lib/log.ts";
import { Mode } from "../../../lib/mode.ts";
import { Prompts } from "../../../lib/prompts.ts";
import { EXIT_CODE } from "../../../startup/errors.ts";
import { isAssumeYes } from "./assume-yes.ts";
import { terminal } from "./terminal.ts";

/**
 * Runs `work`, and on failure asks for the input again and runs it once more.
 *
 * Keep `work` to the step that *proves* the input — the connection, the token
 * exchange. Everything inside runs again on each attempt, so work that has
 * already written a file, or a long fetch the credential has already been
 * accepted for, does not belong in here.
 *
 * `-y`, `--json`, agent mode, and a non-TTY get the failure unchanged: there is
 * nobody to ask, and a loop that cannot prompt is a loop that cannot end. A
 * cancelled prompt fails with `UserAbortError`, which is not bad input and so
 * leaves the loop — declining the question is an answer.
 *
 * @param input - What to try first: a flag, an environment value, or the
 *   answer to the prompt the caller has already put up.
 * @param reprompt - Asks for a replacement. Run once per failure.
 * @param work - The step the input has to survive.
 * @param options - The command's options; `--json` never prompts.
 * @returns The result, and the input that produced it — which is not `input`
 *   when it took a retry, and later steps need the one that worked.
 */
export const withInputRetry = <I, A, E, R, E2, R2>(
  input: I,
  reprompt: Effect.Effect<I, E2, R2>,
  work: (input: I) => Effect.Effect<A, E, R>,
  options: { json?: boolean } = {},
): Effect.Effect<{ value: A; input: I }, E | E2, R | R2 | Log | Mode | Prompts> =>
  Effect.gen(function* () {
    const mode = yield* Mode;
    const log = yield* Log;
    let candidate = input;

    for (;;) {
      const attempt = yield* Effect.result(work(candidate));
      if (attempt._tag === "Success") return { value: attempt.success, input: candidate };
      const error = attempt.failure;
      // Everything these steps fail with for a bad credential is a usage error
      // carrying its own explanation. An outage or a 429 is not fixed by
      // another credential, and anything else (an interrupt, a bug) is not ours
      // to retry. A database that cannot be reached is the exception: Bun
      // reports a mistyped host or port exactly as it does a server that is
      // down ("Connection closed"), and the string is the likelier culprit, so
      // it is asked for again and, unanswered, exits 2.
      const failure = toFailure(error);
      const badInput = failure.kind === "cli" && failure.exitCode === EXIT_CODE.USAGE;
      const cannotAsk =
        !badInput ||
        options.json ||
        !mode.isHuman ||
        isAssumeYes() ||
        !terminal.available((yield* Prompts).stdinIsTerminal);
      if (cannotAsk) return yield* Effect.fail(error);

      yield* log.error(failure.message);
      candidate = yield* reprompt;
    }
  });

/** Statuses that mean the credential is wrong, rather than the service being down. */
const CREDENTIAL_STATUSES = new Set([400, 401, 403]);

/** True when an API's status says the credential, not the service, is the problem. */
export function isCredentialStatus(status: number): boolean {
  return CREDENTIAL_STATUSES.has(status);
}

/**
 * An API failure: a usage error (exit 2, and a fresh prompt under
 * {@link withInputRetry}) when the status blames the credential; a plain
 * error (exit 1) for a 429, a 5xx, or anything else another credential would
 * not fix.
 */
export function apiFailure(
  status: number,
  message: string,
  docsUrl?: string,
): UsageError | MigrateError {
  const fields = { message, ...(docsUrl ? { docsUrl } : {}) };
  return isCredentialStatus(status) ? new UsageError(fields) : new MigrateError(fields);
}
