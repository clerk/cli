/**
 * The boundary between Commander actions and Effect programs.
 *
 * Layers read the CLI's global state (forced mode, active environment) when
 * they are built, which happens inside {@link runCliEffect}, after the
 * pre-action hooks ran.
 */

import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import * as BunStdio from "@effect/platform-bun/BunStdio";
import { Effect, type FileSystem, Layer, type Stdio } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import { Mode } from "./mode.ts";
import { AppPicker } from "./app-picker.ts";
import { AuthCallbackServer } from "./auth-callback-server.ts";
import { AutoLink } from "./autolink.ts";
import { Bapi } from "./bapi.ts";
import { Browser } from "./browser.ts";
import { CliConfig } from "./config.ts";
import { CredentialStore } from "./credential-store.ts";
import { Credentials, Session } from "./credentials.ts";
import { Environment, envConfigProvider } from "./environment.ts";
import { type CliFailure, toFailure } from "./errors.ts";
import { CommandFailure } from "../startup/failure.ts";
import { Fapi } from "./fapi.ts";
import { ClerkHttpClient } from "./fetch.ts";
import { Git } from "./git.ts";
import { HostCapability } from "./host-execution.ts";
import { HttpServerFactory } from "./http-server.ts";
import { Installer } from "./installer.ts";
import { Keychain } from "./keychain.ts";
import { Keyless } from "./keyless.ts";
import { Log } from "./log.ts";
import { PackageManagers } from "./package-manager.ts";
import { Plapi } from "./plapi.ts";
import { ProjectFiles } from "./project-files.ts";
import { Prompts } from "./prompts.ts";
import { SafeFiles } from "./safe-files.ts";
import { holdExitUntilSettled, interruptSignal } from "../startup/signals.ts";
import { Skills } from "./skills.ts";
import { Telemetry } from "./telemetry.ts";
import { TokenExchange } from "./token-exchange.ts";
import { Output } from "./ui.ts";
import { UserAgent } from "./user-agent.ts";
import { WebSocketClient } from "./websocket.ts";

/**
 * The low-level I/O primitives every service is built on. The clock and the
 * environment variables read through Effect `Config` are platform slots too,
 * but as Effect references they have defaults and don't appear here.
 */
export type PlatformServices =
  | Log
  | HostCapability
  | FileSystem.FileSystem
  | SafeFiles
  | HttpClient.HttpClient
  | Keychain
  | ChildProcessSpawner.ChildProcessSpawner
  | HttpServerFactory
  | Prompts
  | Stdio.Stdio
  | WebSocketClient;

const BasePlatform = Layer.mergeAll(Log.layer, HostCapability.layer);

const LiveSpawner = BunChildProcessSpawner.layer.pipe(
  Layer.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer)),
);

/**
 * The real platform that production runs on.
 */
const LivePlatform: Layer.Layer<PlatformServices> = Layer.mergeAll(
  BasePlatform,
  Keychain.layer.pipe(Layer.provide(BasePlatform)),
  BunFileSystem.layer,
  SafeFiles.layer,
  FetchHttpClient.layer,
  LiveSpawner,
  HttpServerFactory.layer,
  Prompts.layer.pipe(Layer.provide(Layer.mergeAll(BasePlatform, BunFileSystem.layer, LiveSpawner))),
  BunStdio.layer,
  WebSocketClient.layer,
  envConfigProvider(),
);

const CredentialsLayer = Layer.mergeAll(Credentials.layer, Session.layer).pipe(
  Layer.provideMerge(TokenExchange.layer),
  Layer.provide(CredentialStore.layer),
);

/**
 * Every service a command program can depend on, built over `platform`.
 */
export const makeMainLayer = (platform: Layer.Layer<PlatformServices>) => {
  const InfraLayer = Layer.mergeAll(Mode.layer, CredentialsLayer).pipe(
    Layer.provideMerge(ClerkHttpClient.layer),
    Layer.provideMerge(UserAgent.layer),
    Layer.provideMerge(Layer.mergeAll(CliConfig.layer, ProjectFiles.layer)),
    Layer.provideMerge(Layer.mergeAll(Environment.layer, Git.layer)),
    Layer.provideMerge(platform),
  );

  const ServiceLayer = Layer.mergeAll(
    Plapi.layer,
    Bapi.layer,
    Fapi.layer,
    Output.layer,
    Browser.layer,
    AuthCallbackServer.layer,
    Telemetry.layer,
    Keyless.layer,
    Installer.layer,
    PackageManagers.layer,
  ).pipe(Layer.provideMerge(InfraLayer));

  return Layer.mergeAll(AutoLink.layer, AppPicker.layer, Skills.layer).pipe(
    Layer.provideMerge(ServiceLayer),
  );
};

const LiveMainLayer = makeMainLayer(LivePlatform);

let platformOverride: Layer.Layer<PlatformServices> | undefined;

/**
 * Test-only: build {@link MainLayer} over `platform` instead of
 * {@link LivePlatform}, for tests that drive commands through their promise
 * adapters (the integration harness). Pass undefined to reset.
 */
export function _setPlatformOverride(platform: Layer.Layer<PlatformServices> | undefined): void {
  platformOverride = platform;
}

/**
 * Every service a command program can depend on, over the live platform (or
 * the test override, resolved each time the layer is built).
 */
export const MainLayer = Layer.suspend(() =>
  platformOverride === undefined ? LiveMainLayer : makeMainLayer(platformOverride),
);

/**
 * Services provided by {@link MainLayer}.
 */
export type MainServices = Layer.Success<typeof MainLayer>;

/**
 * Run a command program from a Commander action. A failure rejects as a
 * `CommandFailure` carrying what `toFailure` makes of it, which the global
 * handler renders, so `E` is limited to {@link CliFailure}.
 *
 * Ctrl-C aborts the CLI's interrupt signal, which interrupts the running
 * effect; the rejection that follows is ignored by `runProgram`, which hands
 * an interrupted run to the SIGINT handler. That handler waits for the
 * program's finalizers to finish before it reports the run and exits, for at
 * most `options.holdMs` (the shared default when omitted).
 */
export async function runCliEffect<A, E extends CliFailure, R>(
  program: Effect.Effect<A, E, R>,
  layer: Layer.Layer<R>,
  options: { readonly holdMs?: number } = {},
): Promise<A> {
  return holdExitUntilSettled(
    Effect.runPromise(
      program.pipe(
        Effect.provide(layer),
        Effect.mapError((error) => new CommandFailure(toFailure(error))),
      ),
      {
        signal: interruptSignal(),
      },
    ),
    options.holdMs,
  );
}
