/**
 * The project-file reads (dependencies, framework detection, env files and the
 * project name) over the platform FileSystem.
 *
 * The framework tables and the dotenv parse/merge/serialize stay in their
 * Effect-free modules; this owns the I/O around them. Each detection reads
 * `package.json` again so `--verbose` shows the `framework:` lines every time.
 */

import { join, resolve } from "node:path";
import { Context, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { mergeEnvVars, parseEnvFile, serializeEnvFile } from "./dotenv.ts";
import { asProjectFileError } from "./errors.ts";
import { FRAMEWORK_MAP, type FrameworkInfo, NATIVE_FRAMEWORK_MAP } from "../startup/framework.ts";
import { Log } from "./log.ts";
import { projectNameFrom } from "./project-name.ts";

/**
 * A project's preferred env file when it has none yet.
 */
export type EnvFileName = ".env" | ".env.local";

const DEV_LOCAL_ENV_FILE = ".env.development.local";
const FALLBACK_ENV_FILE: EnvFileName = ".env.local";
const FALLBACK_KEY = "CLERK_PUBLISHABLE_KEY";
const FALLBACK_SECRET_KEY = "CLERK_SECRET_KEY";

// A null section spreads to nothing, so the other one is still read.
const DependencySection = Schema.optional(
  Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
);

const PackageJson = Schema.fromJsonString(
  Schema.Struct({ dependencies: DependencySection, devDependencies: DependencySection }),
);

const PackageName = Schema.fromJsonString(Schema.Struct({ name: Schema.optional(Schema.Unknown) }));

/**
 * Whether `path` is an entry of `type`; a path that can't be checked is not.
 */
export const isPathType = (fs: FileSystem.FileSystem, path: string, type: FileSystem.File.Type) =>
  fs.stat(path).pipe(
    Effect.map((info) => info.type === type),
    Effect.orElseSucceed(() => false),
  );

/**
 * Framework detection and env files in a project directory.
 */
export class ProjectFiles extends Context.Service<ProjectFiles>()("clerk-cli/lib/ProjectFiles", {
  make: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const log = yield* Log;

    // `package.json` dependencies and devDependencies, `None` when the
    // file is missing or unreadable.
    const readDeps = Effect.fn("ProjectFiles.readDeps")(
      function* (cwd: string) {
        const path = join(cwd, "package.json");
        if (!(yield* fs.exists(path))) return Option.none<Record<string, unknown>>();
        const pkg = yield* fs
          .readFileString(path)
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(PackageJson)));
        return Option.some({ ...pkg.dependencies, ...pkg.devDependencies });
      },
      Effect.orElseSucceed(() => Option.none<Record<string, unknown>>()),
    );

    const isType = (path: string, type: FileSystem.File.Type) => isPathType(fs, path, type);

    // Wildcard markers identify bundle directories (*.xcodeproj/*.xcworkspace)
    // — a stray plain file with that suffix is not a real project marker.
    const matchesMarker = (cwd: string, marker: string) => {
      if (!marker.startsWith("*")) return isType(join(cwd, marker), "File");
      const suffix = marker.slice(1);
      return fs.readDirectory(cwd).pipe(
        Effect.flatMap((entries) =>
          Effect.forEach(
            entries.filter((name) => name.endsWith(suffix)),
            (name) => isType(join(cwd, name), "Directory"),
          ),
        ),
        Effect.map((matches) => matches.includes(true)),
        Effect.orElseSucceed(() => false),
      );
    };

    const detectNativeFramework = Effect.fn("ProjectFiles.detectNativeFramework")(function* (
      cwd: string,
    ) {
      for (const fw of NATIVE_FRAMEWORK_MAP) {
        const results = yield* Effect.forEach(fw.markers, (marker) => matchesMarker(cwd, marker), {
          concurrency: "unbounded",
        });
        const matched = fw.markers.find((_, i) => results[i]);
        if (matched !== undefined) {
          yield* log.debug(`framework: detected "${fw.name}" via marker "${matched}"`);
          return Option.some<FrameworkInfo>(fw);
        }
      }
      return Option.none<FrameworkInfo>();
    });

    const detectFramework = Effect.fn("ProjectFiles.detectFramework")(function* (cwd: string) {
      const allDeps = yield* readDeps(cwd);

      if (Option.isSome(allDeps)) {
        const fw = FRAMEWORK_MAP.find((entry) => entry.dep in allDeps.value);
        if (fw) {
          yield* log.debug(`framework: detected "${fw.name}" via dependency "${fw.dep}"`);
          return Option.some(fw);
        }
      } else {
        yield* log.debug(`framework: no package.json at ${cwd} or unable to parse`);
      }

      const native = yield* detectNativeFramework(cwd);
      if (Option.isSome(native)) return native;

      if (Option.isSome(allDeps)) {
        yield* log.debug(`framework: no match in ${cwd}/package.json dependencies`);
      }
      return Option.none<FrameworkInfo>();
    });

    // Only string-valued entries are versions; anything else would mislead
    // callers that parse them.
    const dependencies = (cwd: string) =>
      Effect.map(
        readDeps(cwd),
        Option.map((deps) =>
          Object.fromEntries(
            Object.entries(deps).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          ),
        ),
      );

    const findEnvFile = Effect.fn("ProjectFiles.findEnvFile")(function* (
      cwd: string,
      candidates: ReadonlyArray<string>,
    ) {
      for (const candidate of candidates) {
        if (yield* isType(join(cwd, candidate), "File")) return Option.some(candidate);
      }
      return Option.none<string>();
    });

    const fromFramework = <A>(
      cwd: string,
      pick: (fw: FrameworkInfo) => A | undefined,
      fallback: A,
    ) =>
      Effect.map(detectFramework(cwd), (fw) =>
        Option.getOrElse(Option.flatMapNullishOr(fw, pick), () => fallback),
      );

    /** Whether a file contains Clerk keys (for backwards compat detection). */
    const hasClerkKeys = Effect.fn("ProjectFiles.hasClerkKeys")(
      function* (path: string) {
        if (!(yield* fs.exists(path))) return false;
        const content = yield* fs.readFileString(path);
        return /(?:CLERK_SECRET_KEY|(?:\w+_)?CLERK_PUBLISHABLE_KEY)=/.test(content);
      },
      (effect, path) => asProjectFileError(path)(effect),
    );

    const exists = (path: string) => fs.exists(path).pipe(asProjectFileError(path));

    const targetEnvFile = Effect.fn("ProjectFiles.targetEnvFile")(function* (
      cwd: string,
      file: string | undefined,
      preferred: EnvFileName,
    ) {
      // resolve (not join) so absolute --file paths aren't nested under cwd.
      if (file) return resolve(cwd, file);

      const devLocal = join(cwd, DEV_LOCAL_ENV_FILE);
      if (yield* exists(devLocal)) return devLocal;

      const fallback = join(cwd, preferred);
      if (yield* exists(fallback)) return fallback;

      // Backwards compat: if the non-fallback file already has Clerk keys,
      // keep writing there so we don't leave stale keys behind.
      const other = join(cwd, preferred === ".env" ? ".env.local" : ".env");
      if (yield* hasClerkKeys(other)) return other;

      return fallback;
    });

    const mergeEnvFile = Effect.fn("ProjectFiles.mergeEnvFile")(
      function* (path: string, vars: Record<string, string>) {
        const existing = (yield* fs.exists(path)) ? yield* fs.readFileString(path) : "";
        yield* fs.writeFileString(
          path,
          serializeEnvFile(mergeEnvVars(parseEnvFile(existing), vars)),
        );
      },
      (effect, path) => asProjectFileError(path)(effect),
    );

    const projectName = (cwd: string) =>
      fs.readFileString(join(cwd, "package.json")).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(PackageName)),
        Effect.map((pkg) => projectNameFrom(cwd, pkg.name)),
        Effect.orElseSucceed(() => projectNameFrom(cwd, undefined)),
      );

    return {
      /**
       * The framework, by npm dependency first and then native project markers.
       */
      detectFramework,
      /**
       * `package.json` dependencies and devDependencies, `None` when the file
       * is missing or unreadable.
       */
      dependencies,
      /**
       * The first of `candidates` the project has as a regular file, `None`
       * when it has none of them.
       */
      findEnvFile,
      publishableKeyName: (cwd: string) => fromFramework(cwd, (fw) => fw.envVar, FALLBACK_KEY),
      secretKeyName: (cwd: string) =>
        fromFramework(cwd, (fw) => fw.secretKeyEnvVar, FALLBACK_SECRET_KEY),
      /**
       * The env file the framework prefers for secrets.
       */
      envFile: (cwd: string) => fromFramework(cwd, (fw) => fw.envFile, FALLBACK_ENV_FILE),
      /**
       * The env file to write keys to: `file` when given, else
       * `.env.development.local`, then `preferred`, then the other env file
       * when it already holds Clerk keys, then `preferred` to be created.
       */
      targetEnvFile,
      /**
       * Merge `vars` into the env file at `path`, preserving everything else in it.
       */
      mergeEnvFile,
      /**
       * The application name for the project: `package.json#name`, else the
       * directory name.
       */
      projectName,
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<ProjectFiles, never, FileSystem.FileSystem | Log> =
    Layer.effect(this, this.make);
}
