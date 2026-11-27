/**
 * Export registry.
 *
 * The picker behind a bare `clerk migrate export` is built from this array, so
 * adding a platform is one file plus one entry — the same shape the source
 * registry uses.
 *
 * Metadata only, and free of Effect: the `migrate` registrant and telemetry
 * read it at startup. Each platform's export program is looked up by key in
 * `picker.ts`, behind the dynamic import an action makes.
 */

export type ExportRegistryEntry = {
  key: string;
  label: string;
  description: string;
  /** Which source reads the file this export writes. */
  sourceKey: string;
};

export const exportPlatforms: ExportRegistryEntry[] = [
  {
    key: "clerk",
    label: "Clerk",
    description: "Another Clerk instance, e.g. development → production",
    sourceKey: "clerk",
  },
  {
    key: "auth0",
    label: "Auth0",
    description: "An Auth0 tenant, via the Management API",
    sourceKey: "auth0",
  },
  {
    key: "supabase",
    label: "Supabase",
    description: "A Supabase Postgres database — includes password hashes",
    sourceKey: "supabase",
  },
  {
    key: "authjs",
    label: "Auth.js (NextAuth)",
    description: "An Auth.js database — Postgres, MySQL, or SQLite",
    sourceKey: "authjs",
  },
  {
    key: "firebase",
    label: "Firebase",
    description: "A Firebase project, via Identity Toolkit",
    sourceKey: "firebase",
  },
  {
    key: "betterauth",
    label: "Better Auth",
    description: "A Better Auth database — plugin columns detected automatically",
    sourceKey: "betterauth",
  },
  {
    key: "workos",
    label: "WorkOS",
    description: "A WorkOS tenant, via the User Management API — no password hashes",
    sourceKey: "workos",
  },
];

export function exportPlatformKeys(): string[] {
  return exportPlatforms.map((entry) => entry.key);
}

export function getExportPlatform(key: string): ExportRegistryEntry | undefined {
  return exportPlatforms.find((entry) => entry.key === key);
}
