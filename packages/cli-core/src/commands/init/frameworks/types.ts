import type { Effect, FileSystem } from "effect";
import type { ProjectFileError } from "../../../lib/errors.js";
import type { FrameworkInfo } from "../../../startup/framework.js";
import type { PackageManager } from "../../../startup/package-manager.js";

export interface ProjectContext {
  cwd: string;
  framework: FrameworkInfo;
  typescript: boolean;
  srcDir: boolean;
  packageManager: PackageManager;
  existingClerk: boolean;
  deps: Record<string, string>;
  envFile: string;
  /** Framework-specific variant (e.g., "app-router" | "pages-router"). Populated by enrichContext. */
  variant?: "app-router" | "pages-router" | null;
  /** Path to the layout/entry file. Populated by enrichContext. */
  layoutPath?: string | null;
  /** Next.js middleware basename: "proxy" for Next.js 16+, "middleware" for ≤15. Populated by enrichContext. */
  middlewareBasename?: "proxy" | "middleware";
  /** i18n locale directory segment (e.g., "[locale]"). Set by enrichContext when detected. */
  i18nLocaleDir?: string;
  /** When true, the project was created via bootstrap (empty repo). Scaffolders may add starter UI. */
  isBootstrap?: boolean;
  /** When true, this is an iOS project on a host that can drive Xcode, so init sets it up natively. */
  xcode?: boolean;
  /** The `clerk init` an agent runs after choosing an application, with this run's native setup options. */
  nativeContinuation?: string;
  /** Why native setup refused this project, when init fell back to the manual steps and the env file. */
  nativeFallback?: string;
}

export type FileAction =
  | { type: "create"; path: string; content: string; description: string }
  | { type: "modify"; path: string; content: string; description: string }
  | { type: "skip"; path: string; skipReason: string };

export interface ScaffoldPlan {
  actions: FileAction[];
  postInstructions: string[];
  /** Additional packages to install before writing files (e.g., vue-router for Vue bootstrap). */
  additionalDeps?: string[];
}

/**
 * A framework scaffolder. Context enrichment and planning are Effect programs
 * reading the project through the platform FileSystem; scaffolders only plan,
 * and `clerk init` writes the plan.
 */
export interface FrameworkScaffold {
  name: string;
  /** The npm dependency name this scaffolder targets (e.g., "next", "react", "astro"). */
  dep: string;
  /** Optional variant label (e.g., "app-router", "pages-router"). */
  variant?: string;
  /** Minimum major version of the framework dependency required for scaffolding. */
  minMajorVersion?: number;
  /** Return true if this scaffolder handles the given project context. */
  matches(ctx: ProjectContext): boolean;
  /** Populate framework-specific fields on the context before scaffolding. */
  enrichContext?(ctx: ProjectContext): Effect.Effect<void, ProjectFileError, FileSystem.FileSystem>;
  scaffold(
    ctx: ProjectContext,
  ): Effect.Effect<ScaffoldPlan, ProjectFileError, FileSystem.FileSystem>;
}
