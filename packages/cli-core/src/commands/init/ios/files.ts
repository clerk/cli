import type { Effect } from "effect";
import type { IOSSetupError } from "../../../lib/errors.ts";
import type { SafeFiles, SafeFilesError } from "../../../lib/safe-files.ts";
import { fileOperations, type FileStepError } from "../native/files.ts";
import { setupError } from "./types.ts";

export {
  safeFilesAsInitStepError,
  type AppliedFile,
  type FileSnapshot,
  type FileStepError,
} from "../native/files.ts";

/**
 * A file step run on SafeFiles, before {@link safeFilesAsInitStepError} maps
 * its SafeFiles failures.
 */
export type SafeFileStep<A> = Effect.fn.Return<
  A,
  FileStepError<IOSSetupError> | SafeFilesError,
  SafeFiles
>;

/** The shared native file operations, raising iOS setup errors. */
export const {
  containedPath,
  assertAbsent,
  createFile,
  snapshotFile,
  assertUnchanged,
  removeEmptyBackupFolders,
  removeBackup,
  replaceProject,
  rollbackFiles,
} = fileOperations(setupError);
