/**
 * Source registry.
 *
 * `migrate import` resolves `--source` here, and `migrate sources` lists what
 * each one brings across.
 *
 * To add a platform: create `sources/<platform>.ts` exporting a `SourceEntry`,
 * then add it to the array below.
 *
 * Kept free of Effect: shell completion and the `migrate` registrant read this
 * registry at startup. Resolving a `--source` path, which loads the user's
 * file, is `resolveSource` in `resolve.ts`.
 */

import type { SourceEntry } from "../types.ts";
import auth0Source from "./auth0.ts";
import authjsSource from "./authjs.ts";
import betterAuthSource from "./betterauth.ts";
import clerkSource from "./clerk.ts";
import firebaseSource from "./firebase.ts";
import supabaseSource from "./supabase.ts";
import workosSource from "./workos.ts";

export const sources: SourceEntry[] = [
  clerkSource,
  auth0Source,
  authjsSource,
  betterAuthSource,
  firebaseSource,
  supabaseSource,
  workosSource,
];

/** How to write a source: the custom-source migration guide. */
export const CUSTOM_SOURCES_URL =
  "https://clerk.com/docs/guides/development/migrating/custom-source";

export const ACCOUNT_LINKING_URL =
  "https://clerk.com/docs/guides/configure/auth-strategies/social-connections/account-linking";

/**
 * What happens to social sign-ins, the same for every source.
 *
 * No export carries a user's OAuth connections, and none needs to: once the
 * provider is enabled in Clerk, the user signs in with it and Clerk links the
 * account to the imported user by verified email.
 */
export const ACCOUNT_LINKING_NOTE =
  "Social sign-ins are not copied. Enable the same providers in Clerk, and a user who signs in " +
  `with one is linked to their imported account by verified email. See ${ACCOUNT_LINKING_URL}`;

/**
 * A source loaded from a user's `--source <path>` for this invocation.
 *
 * Kept beside the built-ins rather than pushed into them, so the shipped list
 * is never mutated. One invocation loads at most one, so this holding a
 * single entry is the normal case; the array shape just avoids a special case
 * in the lookups.
 */
const customSources: SourceEntry[] = [];

export function registerCustomSource(entry: SourceEntry): void {
  // The latest load of a key wins: an edited source replaces its old self.
  const earlier = customSources.findIndex((source) => source.key === entry.key);
  if (earlier >= 0) customSources.splice(earlier, 1);
  customSources.push(entry);
}

/** Test-only: drops anything a previous test registered. */
export function __resetCustomSourcesForTesting(): void {
  customSources.length = 0;
}

/** Built-ins plus whatever `--source <path>` loaded. */
export function allSources(): SourceEntry[] {
  return [...sources, ...customSources];
}

/** The built-in keys, for tab-completion and error messages. */
export function sourceKeys(): string[] {
  return sources.map((entry) => entry.key);
}

/**
 * Looks up a source by key, custom ones included.
 *
 * @throws Error when no source is registered under that key.
 */
export function getSource(key: string): SourceEntry {
  const source = allSources().find((entry) => entry.key === key);
  if (!source) {
    throw new Error(`Source not found for key: ${key}`);
  }
  return source;
}

/** The built-in source `--source` names, or `undefined` for an unknown key. */
export function findSource(value: string): SourceEntry | undefined {
  return sources.find((candidate) => candidate.key === value);
}

/** A `--source` value that names a file rather than a built-in key. */
export function isSourcePath(value: string): boolean {
  return /^(\.\.?\/|\/)/.test(value) || /\.(ts|js|mjs)$/.test(value);
}
