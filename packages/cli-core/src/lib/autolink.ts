/**
 * Links a project to a Clerk application on the Effect service graph: by the
 * publishable key the project already uses (`clerk link`'s autolink), or to
 * an application the caller chose, saving the profile through `CliConfig`.
 */

import { join } from "node:path";
import { Context, Effect, FileSystem, Layer, Option } from "effect";
import { cyan, dim } from "../startup/color.ts";
import { CliConfig } from "./config.ts";
import type { Profile } from "../startup/config.ts";
import { parseEnvFile } from "./dotenv.ts";
import { optionalEnv } from "./environment.ts";
import { ProjectFileError } from "./errors.ts";
import { Git } from "./git.ts";
import { Log } from "./log.ts";
import { type ClaimedApplication, Plapi } from "./plapi.ts";
import type { Application, ApplicationInstance } from "./plapi.ts";
import { ProjectFiles } from "./project-files.ts";

const ENV_FILES = [".env", ".env.local"];

/**
 * A profile saved for a directory, and the key it was saved under.
 */
export interface LinkedProfile {
  readonly path: string;
  readonly profile: Profile;
}

/**
 * A publishable key found in the project, and where it was found.
 */
export interface DetectedKey {
  readonly key: string;
  readonly source: string;
}

/**
 * An application one of the detected keys belongs to.
 */
export interface KeyMatch {
  readonly app: Application;
  readonly instance: ApplicationInstance;
  readonly source: string;
}

/**
 * The first key/app pair where a detected key matches an app instance's
 * publishable key. Keys are tried in order, so earlier entries in `keys` have
 * higher priority.
 */
export function matchKeyToApp(
  keys: ReadonlyArray<DetectedKey>,
  apps: ReadonlyArray<Application>,
): KeyMatch | undefined {
  const byKey = new Map<string, { app: Application; instance: ApplicationInstance }>();
  for (const app of apps) {
    for (const instance of app.instances) {
      if (instance.publishable_key) byKey.set(instance.publishable_key, { app, instance });
    }
  }

  for (const { key, source } of keys) {
    const match = byKey.get(key);
    if (match) return { ...match, source };
  }
  return undefined;
}

/**
 * Links applications to project directories.
 */
export class AutoLink extends Context.Service<AutoLink>()("clerk-cli/lib/AutoLink", {
  make: Effect.gen(function* () {
    const config = yield* CliConfig;
    const git = yield* Git;
    const fs = yield* FileSystem.FileSystem;
    const projectFiles = yield* ProjectFiles;
    const plapi = yield* Plapi;
    const log = yield* Log;

    const linkApp = Effect.fn("AutoLink.linkApp")(function* (app: ClaimedApplication, cwd: string) {
      const instances = app.instances ?? [];
      const devInstance = instances.find((i) => i.environment_type === "development");
      if (!devInstance) return Option.none<LinkedProfile>();

      const prodInstance = instances.find((i) => i.environment_type === "production");

      const normalizedRemote = yield* git.normalizedRemote(cwd);
      const repoId = yield* git.repoIdentifier(cwd);
      const path = Option.getOrElse(
        Option.orElse(normalizedRemote, () => repoId),
        () => cwd,
      );

      const profile: Profile = {
        workspaceId: "",
        appId: app.application_id,
        appName: app.name,
        instances: {
          development: devInstance.instance_id,
          ...(prodInstance ? { production: prodInstance.instance_id } : {}),
        },
      };

      yield* config.setProfile(path, profile);
      return Option.some<LinkedProfile>({ path, profile });
    });

    const readEnvFile = (path: string) =>
      Effect.gen(function* () {
        if (!(yield* fs.exists(path))) return Option.none<string>();
        return Option.some(yield* fs.readFileString(path));
      }).pipe(Effect.mapError((cause) => new ProjectFileError({ path, cause })));

    const findClerkKeys = Effect.fn("AutoLink.findClerkKeys")(function* (cwd: string) {
      const keys: DetectedKey[] = [];
      const publishableKeyName = yield* projectFiles.publishableKeyName(cwd);

      // A key seen again moves to its later source but keeps its place.
      const add = (key: string, source: string) => {
        if (!key) return;
        const existing = keys.findIndex((k) => k.key === key);
        if (existing === -1) keys.push({ key, source });
        else keys[existing] = { key, source };
      };

      const fromEnv = yield* optionalEnv(publishableKeyName);
      if (Option.isSome(fromEnv)) add(fromEnv.value, `${publishableKeyName} env var`);

      for (const envFile of ENV_FILES) {
        const content = yield* readEnvFile(join(cwd, envFile));
        if (Option.isNone(content)) continue;
        for (const line of parseEnvFile(content.value)) {
          if (line.type === "entry" && line.key === publishableKeyName) add(line.value, envFile);
        }
      }

      return keys;
    });

    const autolink = Effect.fn("AutoLink.autolink")(function* (cwd: string) {
      const detectedKeys = yield* findClerkKeys(cwd);
      if (detectedKeys.length === 0) {
        yield* log.debug("autolink: no clerk publishable keys found in env or .env files");
        return Option.none<LinkedProfile>();
      }
      yield* log.debug(
        `autolink: found ${detectedKeys.length} key(s) (sources: ${detectedKeys.map((k) => k.source).join(", ")})`,
      );

      // Autolink is a best-effort fallback — swallow the failure at debug level
      // so callers can gracefully proceed to the interactive picker.
      const apps = yield* plapi.listApplications.pipe(
        Effect.map(Option.some),
        Effect.catch((error) =>
          Effect.as(
            log.debug(`autolink: listApplications failed — ${error}`),
            Option.none<ReadonlyArray<Application>>(),
          ),
        ),
      );
      if (Option.isNone(apps)) return Option.none<LinkedProfile>();

      const match = matchKeyToApp(detectedKeys, apps.value);
      if (!match) {
        yield* log.debug(
          `autolink: no app matched any detected key (checked ${apps.value.length} app(s))`,
        );
        return Option.none<LinkedProfile>();
      }
      yield* log.debug(
        `autolink: matched key from ${match.source} → app ${match.app.application_id} (${match.app.name ?? "unnamed"})`,
      );

      const linked = yield* linkApp(match.app, cwd);
      if (Option.isSome(linked)) {
        const label = match.app.name || match.app.application_id;
        yield* log.info(
          `Auto-linked to ${cyan(label)} ${dim(`(detected key in ${match.source})`)}`,
        );
      }
      return linked;
    });

    return {
      /**
       * Link `app` to the project in `cwd`, under its normalized git remote,
       * else its repository identifier, else `cwd` itself. `None` when the app
       * has no development instance, so there is nothing to link.
       */
      linkApp,
      /**
       * Clerk publishable keys the project in `cwd` uses: the framework's
       * variable in the environment, then in `.env`, then in `.env.local`. A
       * key found twice keeps its first position but takes the later source.
       */
      findClerkKeys,
      /**
       * Link the project in `cwd` to the application one of its publishable
       * keys belongs to. `None`, without failing, when there is no key, no
       * match, or the applications can't be listed.
       */
      autolink,
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<
    AutoLink,
    never,
    CliConfig | Git | FileSystem.FileSystem | ProjectFiles | Plapi | Log
  > = Layer.effect(this, this.make);
}
