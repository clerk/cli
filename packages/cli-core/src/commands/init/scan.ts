import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { yellow, dim, cyan } from "../../startup/color.ts";
import { asProjectFileError, type ProjectFileError } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { plain } from "../../startup/log.ts";

type AuthLibraryScan = {
  packages: string[];
  name: string;
  docsUrl: string;
};

type CodeScan = {
  pattern: string;
  flags?: string;
  message: string;
  docsUrl?: string;
  frameworks?: string[];
};

export type ScanFinding = {
  file: string;
  line: number;
  message: string;
  docsUrl?: string;
};

const AUTH_LIBRARY_SCANS: AuthLibraryScan[] = [
  {
    packages: ["next-auth"],
    name: "NextAuth / Auth.js",
    docsUrl: "https://clerk.com/docs/guides/development/migrating/authjs",
  },
  {
    packages: ["@auth0/nextjs-auth0", "auth0"],
    name: "Auth0",
    docsUrl: "https://clerk.com/docs/guides/development/migrating/auth0",
  },
  {
    packages: ["@supabase/ssr", "@supabase/auth-helpers-nextjs"],
    name: "Supabase Auth",
    docsUrl: "https://clerk.com/docs/guides/development/migrating/supabase",
  },
  {
    packages: ["firebase"],
    name: "Firebase",
    docsUrl: "https://clerk.com/docs/guides/development/migrating/firebase",
  },
  {
    packages: ["passport"],
    name: "Passport.js",
    docsUrl: "https://clerk.com/docs/guides/development/migrating/custom-source",
  },
  {
    packages: ["better-auth"],
    name: "Better Auth",
    docsUrl: "https://clerk.com/docs/guides/development/migrating/better-auth",
  },
  {
    // AuthKit only: `@workos-inc/node` also serves SSO, Directory Sync and
    // Audit Logs for apps that authenticate with something else.
    packages: [
      "@workos-inc/authkit-nextjs",
      "@workos-inc/authkit-react",
      "@workos-inc/authkit-react-router",
      "@workos-inc/authkit-remix",
      "@workos-inc/authkit-js",
    ],
    name: "WorkOS",
    docsUrl: "https://clerk.com/docs/guides/development/migrating/workos",
  },
  {
    packages: ["@kinde-oss/kinde-auth-nextjs"],
    name: "Kinde",
    docsUrl: "https://clerk.com/docs/guides/development/migrating/custom-source",
  },
];

/**
 * The auth libraries among `deps` that Clerk has a migration guide for.
 */
export function detectAuthLibraries(deps: Record<string, string>): AuthLibraryScan[] {
  return AUTH_LIBRARY_SCANS.filter((scan) => scan.packages.some((pkg) => pkg in deps));
}

/**
 * Point to the migration guide for each auth library among `deps`.
 */
export const reportAuthLibraries = Effect.fn("init.reportAuthLibraries")(function* (
  deps: Record<string, string>,
) {
  const log = yield* Log;
  for (const library of detectAuthLibraries(deps)) {
    yield* log.data(plain(yellow(`\n⚠ Detected ${library.name} in your project.`)));
    yield* log.data(plain(dim(`  Migration guide: ${library.docsUrl}`)));
  }
});

const CODE_SCANS: CodeScan[] = [
  {
    pattern: "(?:NEXT_PUBLIC_)?CLERK_PUBLISHABLE_KEY\\s*=\\s*pk_",
    message: "Hardcoded publishable key",
    docsUrl: "https://clerk.com/docs/deployments/clerk-environment-variables",
  },
  {
    pattern: "CLERK_SECRET_KEY\\s*=\\s*sk_",
    message: "Hardcoded secret key",
    docsUrl: "https://clerk.com/docs/deployments/clerk-environment-variables",
  },
  {
    pattern: "import\\s.*from\\s+['\"]next-auth",
    message: "NextAuth import still in use",
    frameworks: ["next"],
  },
  {
    pattern: "import\\s.*from\\s+['\"]@auth0/",
    message: "Auth0 import still in use",
  },
  {
    pattern: "import\\s.*from\\s+['\"]@supabase/(ssr|auth-helpers)",
    message: "Supabase Auth import still in use",
  },
  {
    pattern: "import\\s.*from\\s+['\"]firebase/auth",
    message: "Firebase Auth import still in use",
  },
  {
    pattern: "import\\s.*from\\s+['\"]better-auth",
    message: "Better Auth import still in use",
  },
  {
    pattern: "import\\s.*from\\s+['\"]@kinde-oss/",
    message: "Kinde import still in use",
  },
  {
    pattern: "import\\s.*from\\s+['\"]passport['\"]",
    message: "Passport import still in use",
  },
  {
    // WorkOS users through the general Node SDK, which the package scan leaves
    // out. The `sso` and `directorySync` modules alone hold no users.
    pattern: "\\bworkos\\.userManagement\\b",
    message: "WorkOS User Management still in use",
    docsUrl: "https://clerk.com/docs/guides/development/migrating/workos",
  },
  {
    pattern: "getServerSession\\s*\\(",
    message: "NextAuth getServerSession() call still in use",
    frameworks: ["next"],
  },
];

const IGNORE_DIRS = new Set(["node_modules", ".next", "dist", ".git", "build", ".output", ".nuxt"]);

const SOURCE_FILE = /\.(?:ts|tsx|js|jsx|mjs|cjs|vue|astro)$/;

// Precompile regexes once instead of per-file
const COMPILED_CODE_SCANS = CODE_SCANS.map((scan) => ({
  ...scan,
  regex: new RegExp(scan.pattern, scan.flags ?? "m"),
}));

function findLineNumber(content: string, matchIndex: number): number {
  return content.slice(0, matchIndex).split("\n").length;
}

function scanFileContent(content: string, relPath: string, frameworkDep: string): ScanFinding[] {
  const results: ScanFinding[] = [];

  for (const scan of COMPILED_CODE_SCANS) {
    if (scan.frameworks && !scan.frameworks.includes(frameworkDep)) continue;

    const match = scan.regex.exec(content);
    if (!match) continue;

    results.push({
      file: relPath,
      line: findLineNumber(content, match.index),
      message: scan.message,
      docsUrl: scan.docsUrl,
    });
  }

  return results;
}

/**
 * The source files under `cwd`, relative to it and in name order. Hidden
 * entries, `IGNORE_DIRS`, and symbolic links are skipped.
 */
const listSourceFiles = Effect.fn("init.listSourceFiles")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;

  // A symbolic link is the entry whose real path isn't the one its parent
  // resolves to; a dangling one has no real path at all.
  const isLink = (path: string, expected: string) =>
    fs.realPath(path).pipe(
      Effect.map((resolved) => resolved !== expected),
      Effect.catchTag("PlatformError", (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(true) : Effect.fail(error),
      ),
      asProjectFileError(path),
    );

  const walk = Effect.fn("init.listSourceFiles.walk")(function* (
    relDir: string,
    realDir: string,
  ): Effect.fn.Return<string[], ProjectFileError> {
    const dir = join(cwd, relDir);
    const files: string[] = [];

    for (const name of (yield* fs.readDirectory(dir).pipe(asProjectFileError(dir))).toSorted()) {
      if (name.startsWith(".") || IGNORE_DIRS.has(name)) continue;

      const relPath = relDir ? `${relDir}/${name}` : name;
      const path = join(cwd, relPath);
      if (yield* isLink(path, join(realDir, name))) continue;

      const info = yield* fs.stat(path).pipe(asProjectFileError(path));
      if (info.type === "Directory") {
        files.push(...(yield* walk(relPath, join(realDir, name))));
      } else if (info.type === "File" && SOURCE_FILE.test(name)) {
        files.push(relPath);
      }
    }

    return files;
  });

  return yield* walk("", yield* fs.realPath(cwd).pipe(asProjectFileError(cwd)));
});

/**
 * What in the project's source still needs attention after setup: hardcoded
 * keys and imports of other auth libraries.
 */
export const scanForIssues = Effect.fn("init.scanForIssues")(function* (
  cwd: string,
  frameworkDep: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const findings: ScanFinding[] = [];

  for (const relPath of yield* listSourceFiles(cwd)) {
    const path = join(cwd, relPath);
    const content = yield* fs.readFileString(path).pipe(asProjectFileError(path));
    findings.push(...scanFileContent(content, relPath, frameworkDep));
  }

  return findings;
});

export const printFindings = Effect.fn("init.printFindings")(function* (findings: ScanFinding[]) {
  if (findings.length === 0) return;

  const log = yield* Log;
  yield* log.data(plain(dim("\n  Recommendations:")));
  for (const f of findings) {
    const location = `${cyan(f.file)}:${f.line}`;
    yield* log.data(plain(`  ${yellow("⚠")} ${location} ${dim("—")} ${f.message}`));
    if (f.docsUrl) yield* log.data(plain(`    ${dim(f.docsUrl)}`));
  }
});
