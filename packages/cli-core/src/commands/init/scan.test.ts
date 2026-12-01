import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import type { MainServices } from "../../lib/runtime.ts";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { fakePlatform, reportedFailureOf } from "../../test/lib/platform.ts";
import {
  detectAuthLibraries,
  printFindings,
  reportAuthLibraries,
  scanForIssues,
  type ScanFinding,
} from "./scan.ts";

const CWD = "/project";

const BETTER_AUTH_IMPORT = 'import { auth } from "better-auth";\n';

/**
 * Run `program` on a fake platform whose project at `CWD` holds `files`
 * (paths relative to the project).
 */
function inProject<A, E>(
  program: Effect.Effect<A, E, MainServices>,
  files: Record<string, string> = {},
  unreadable: ReadonlyArray<string> = [],
) {
  const platform = fakePlatform({
    files: Object.fromEntries(
      Object.entries(files).map(([path, contents]) => [`${CWD}/${path}`, contents]),
    ),
    unreadable: unreadable.map((path) => `${CWD}/${path}`),
  });
  return runCommand(program, platform.layer, "human");
}

const scan = Effect.fn("scan")(function* (files: Record<string, string>, frameworkDep: string) {
  const exit = yield* inProject(scanForIssues(CWD, frameworkDep), files);
  if (Exit.isFailure(exit))
    return yield* Effect.die(new Error(`scan failed: ${String(exit.cause)}`));
  return exit.value;
});

const messages = (findings: ScanFinding[]) => findings.map((finding) => finding.message);

describe("detectAuthLibraries", () => {
  it.each([
    ["NextAuth / Auth.js", { "next-auth": "5.0.0", next: "15.0.0" }],
    ["Auth0", { "@auth0/nextjs-auth0": "3.0.0" }],
    ["Auth0", { auth0: "4.0.0" }],
    ["Supabase Auth", { "@supabase/ssr": "0.5.0" }],
    ["Firebase", { firebase: "11.0.0" }],
    ["Passport.js", { passport: "0.7.0" }],
    ["Better Auth", { "better-auth": "1.0.0" }],
    ["Kinde", { "@kinde-oss/kinde-auth-nextjs": "2.0.0" }],
  ])("detects %s from %j", (name, deps) => {
    expect(detectAuthLibraries(deps).map((library) => library.name)).toEqual([name]);
  });

  it.each(["@workos-inc/authkit-nextjs", "@workos-inc/authkit-react"])(
    "detects WorkOS via %s",
    (pkg) => {
      expect(detectAuthLibraries({ [pkg]: "1.0.0" }).map((library) => library.name)).toEqual([
        "WorkOS",
      ]);
    },
  );

  // The Node SDK also serves WorkOS SSO and Directory Sync alone.
  it("does not call @workos-inc/node alone WorkOS auth", () => {
    expect(detectAuthLibraries({ "@workos-inc/node": "7.0.0" })).toEqual([]);
  });

  it("detects multiple auth libraries", () => {
    expect(
      detectAuthLibraries({ firebase: "11.0.0", "next-auth": "5.0.0" }).map((lib) => lib.name),
    ).toEqual(["NextAuth / Auth.js", "Firebase"]);
  });

  it("finds nothing without an auth library", () => {
    expect(detectAuthLibraries({ react: "19.0.0", next: "15.0.0" })).toEqual([]);
  });
});

describe("reportAuthLibraries", () => {
  it.effect("prints a migration guide for each detected library on stdout", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* inProject(reportAuthLibraries({ "next-auth": "5.0.0", firebase: "11.0.0" }));

      expect(captured.stdout.map((line) => Bun.stripANSI(line))).toEqual([
        "\n⚠ Detected NextAuth / Auth.js in your project.",
        "  Migration guide: https://clerk.com/docs/guides/development/migrating/authjs",
        "\n⚠ Detected Firebase in your project.",
        "  Migration guide: https://clerk.com/docs/guides/development/migrating/firebase",
      ]);
    }),
  );

  it.effect("prints nothing without an auth library", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* inProject(reportAuthLibraries({ react: "19.0.0" }));

      expect(captured.out).toBe("");
      expect(captured.err).toBe("");
    }),
  );
});

describe("printFindings", () => {
  it.effect("prints each finding with its location and docs link on stdout", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* inProject(
        printFindings([
          { file: "src/env.ts", line: 2, message: "Hardcoded secret key", docsUrl: "https://d" },
          { file: "lib/auth.ts", line: 1, message: "NextAuth import still in use" },
        ]),
      );

      expect(captured.stdout.map((line) => Bun.stripANSI(line))).toEqual([
        "\n  Recommendations:",
        "  ⚠ src/env.ts:2 — Hardcoded secret key",
        "    https://d",
        "  ⚠ lib/auth.ts:1 — NextAuth import still in use",
      ]);
    }),
  );

  it.effect("prints nothing without findings", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* inProject(printFindings([]));

      expect(captured.out).toBe("");
    }),
  );
});

describe("scanForIssues", () => {
  it.effect("reports every issue in a representative project", () =>
    Effect.gen(function* () {
      const findings = yield* scan(
        {
          "package.json": '{"dependencies":{"next":"15.0.0"}}',
          "app/page.tsx": 'import { ClerkProvider } from "@clerk/nextjs";\n',
          "lib/auth.ts": 'import NextAuth from "next-auth";\nconst s = getServerSession(opts);\n',
          "config/keys.mjs":
            "x\nCLERK_SECRET_KEY = sk_test_1\nNEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_2\n",
          "components/Login.vue": 'import { x } from "@supabase/ssr";\n',
          "pages/a.astro": 'import { y } from "@kinde-oss/kinde-auth-nextjs";\n',
          "server.cjs": "import passport from 'passport';\n",
        },
        "next",
      );

      expect(findings).toEqual([
        { file: "components/Login.vue", line: 1, message: "Supabase Auth import still in use" },
        {
          file: "config/keys.mjs",
          line: 3,
          message: "Hardcoded publishable key",
          docsUrl: "https://clerk.com/docs/deployments/clerk-environment-variables",
        },
        {
          file: "config/keys.mjs",
          line: 2,
          message: "Hardcoded secret key",
          docsUrl: "https://clerk.com/docs/deployments/clerk-environment-variables",
        },
        { file: "lib/auth.ts", line: 1, message: "NextAuth import still in use" },
        { file: "lib/auth.ts", line: 2, message: "NextAuth getServerSession() call still in use" },
        { file: "pages/a.astro", line: 1, message: "Kinde import still in use" },
        { file: "server.cjs", line: 1, message: "Passport import still in use" },
      ]);
    }),
  );

  // `@workos-inc/node` alone also serves SSO and Directory Sync, so the code
  // names User Management, not the package.
  it.effect("detects User Management through the WorkOS Node SDK", () =>
    Effect.gen(function* () {
      const findings = yield* scan(
        {
          "src/auth.ts":
            "const user = await workos.userManagement.authenticateWithCode({ code });\n",
        },
        "next",
      );
      expect(findings.map((f) => f.message)).toContain("WorkOS User Management still in use");
    }),
  );

  it.effect("does not flag WorkOS SSO alone", () =>
    Effect.gen(function* () {
      const findings = yield* scan(
        {
          "src/auth.ts":
            "const { profile } = await workos.sso.getProfileAndToken({ code, clientId });\n",
        },
        "next",
      );
      expect(findings.some((f) => f.message.includes("WorkOS"))).toBe(false);
    }),
  );

  it.effect("skips Next.js-only scans for other frameworks", () =>
    Effect.gen(function* () {
      const findings = yield* scan(
        { "src/auth.ts": 'import NextAuth from "next-auth";\nawait getServerSession(opts);\n' },
        "react",
      );

      expect(findings).toEqual([]);
    }),
  );

  it.effect.each<[string, string, string]>([
    ["Firebase Auth import still in use", "src/auth.ts", 'import { a } from "firebase/auth";\n'],
    ["Better Auth import still in use", "src/auth.vue", BETTER_AUTH_IMPORT],
    ["Auth0 import still in use", "src/auth.jsx", 'import { a } from "@auth0/auth0-react";\n'],
    ["Hardcoded secret key", "src/env.js", "CLERK_SECRET_KEY = sk_test_abc123;"],
  ])("reports %j", ([message, path, contents]) =>
    Effect.gen(function* () {
      expect(messages(yield* scan({ [path]: contents }, "react"))).toEqual([message]);
    }),
  );

  it.effect("reports the line of the match", () =>
    Effect.gen(function* () {
      const findings = yield* scan(
        { "src/auth.ts": `const a = 1;\nconst b = 2;\n${BETTER_AUTH_IMPORT}` },
        "react",
      );

      expect(findings.map((finding) => finding.line)).toEqual([3]);
    }),
  );

  it.effect("returns every finding without a cap", () =>
    Effect.gen(function* () {
      const files = Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [
          `src/file${i}.ts`,
          `CLERK_SECRET_KEY = sk_test_${i};`,
        ]),
      );

      expect(yield* scan(files, "next")).toHaveLength(12);
    }),
  );

  it.effect.each([
    "node_modules/some-pkg/index.js",
    "packages/app/node_modules/dep/index.js",
    ".next/server/chunks.js",
    "dist/out.js",
    "build/out.js",
    ".output/out.js",
    ".nuxt/out.js",
    ".git/hooks/pre-commit.js",
    ".storybook/main.ts",
    ".eslintrc.js",
    "notes.md",
    "Upper.TS",
    "dir.ts/inner.txt",
  ])("ignores %s", (path) =>
    Effect.gen(function* () {
      expect(yield* scan({ [path]: BETTER_AUTH_IMPORT }, "react")).toEqual([]);
    }),
  );

  it.effect("fails on a file it can't read, naming the file", () =>
    Effect.gen(function* () {
      const exit = yield* inProject(
        scanForIssues(CWD, "react"),
        { "src/locked.ts": BETTER_AUTH_IMPORT },
        ["src/locked.ts"],
      );

      expect(reportedFailureOf(exit).message).toContain(`${CWD}/src/locked.ts`);
    }),
  );

  it.effect("does not follow symbolic links", () =>
    Effect.gen(function* () {
      const platform = fakePlatform({
        files: { [`${CWD}/real/auth.ts`]: BETTER_AUTH_IMPORT },
        links: {
          [`${CWD}/linked-dir`]: `${CWD}/real`,
          [`${CWD}/linked.ts`]: `${CWD}/real/auth.ts`,
          [`${CWD}/dangling.ts`]: `${CWD}/missing.ts`,
        },
      });
      const exit = yield* runCommand(scanForIssues(CWD, "react"), platform.layer, "human");

      expect(Exit.isSuccess(exit) && exit.value.map((finding) => finding.file)).toEqual([
        "real/auth.ts",
      ]);
    }),
  );
});
