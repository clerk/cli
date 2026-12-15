import { findMatchingDelimiter, maskCommentsAndStrings } from "./source-scan.js";
import { scaffoldServerFramework, type ServerFrameworkConfig } from "./node-server.js";
import type { FrameworkScaffold } from "./types.js";

const HONO_DOCS_URL = "https://clerk.com/docs/hono/getting-started/quickstart";

const HONO_CONFIG: ServerFrameworkConfig = {
  clerkPackage: "@clerk/hono",
  clerkImport: "clerkMiddleware",
  // Matches `new Hono()` and `new Hono<{ Bindings: Bindings }>()`.
  creationPattern:
    /(?:const|let|var)\s+(\w+)(?:\s*:\s*[\w$.]+(?:<[^>]*>)?)?\s*=\s*new\s+Hono(?:\s*<[^>]*>)?\s*\(/,
  frameworkPackage: "hono",
  preferAppCreationFile: true,
  skipChainedCreation: true,
  allowBasePathChain: true,
  selectCreation: (content, matches) => {
    if (matches.length <= 1) return matches[0] ?? null;
    const exported = matches.filter((match) => {
      const name = match[1]!;
      return new RegExp(
        `(?:export\\s+default\\s+${name}\\b|module\\.exports\\s*=\\s*${name}\\b|fetch\\s*:\\s*${name}\\.fetch\\b)`,
      ).test(content);
    });
    return exported.length === 1 ? exported[0]! : null;
  },
  attachStatement: (appVar) => `${appVar}.use("*", clerkMiddleware());`,
  commonJsAttachStatement: (appVar) =>
    `${appVar}.use("*", require("@clerk/hono").clerkMiddleware());`,
  description: "Add clerkMiddleware() to Hono app",
  docsUrl: HONO_DOCS_URL,
  manualWiring:
    "Add `app.use('*', clerkMiddleware())` from @clerk/hono after creating your Hono app and before registering routes.",
  isAlreadyConfigured: (content, appVar, creationEnd) => {
    const masked = maskCommentsAndStrings(content);
    const names = new Set<string>();
    const localAuthNames = new Set<string>();
    for (const match of content.matchAll(
      /import\s+(?:\{([^}]*)\}|(\w+))\s+from\s*["'](\.[^"']+)["']/g,
    )) {
      if (masked[match.index] !== content[match.index]) continue;
      const bindings = match[1]?.split(",") ?? [match[2]!];
      for (const binding of bindings) {
        const name = binding
          .trim()
          .split(/\s+as\s+/)
          .at(-1)!;
        if (/auth|clerk/i.test(name) || /auth|clerk/i.test(match[3]!)) localAuthNames.add(name);
      }
    }
    for (const match of content.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']@clerk\/hono["']/g)) {
      if (masked[match.index] !== content[match.index]) continue;
      const alias = match[1]?.match(/\bclerkMiddleware\s+as\s+(\w+)/)?.[1];
      if (alias) names.add(alias);
      else if (/\bclerkMiddleware\b/.test(match[1]!)) names.add("clerkMiddleware");
    }
    if (
      /\b(?:const|let|var)\s*\{[^}]*\bclerkMiddleware\b[^}]*\}\s*=\s*require\s*\(\s*["']@clerk\/hono["']\s*\)/.test(
        content,
      )
    )
      names.add("clerkMiddleware");
    for (const match of masked.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*(\w+)\s*\(/g)) {
      if (names.has(match[2]!)) names.add(match[1]!);
    }
    let needsManualWiring = false;
    for (const match of masked.matchAll(/\.use\s*\(/g)) {
      const before = masked.slice(0, match.index);
      const onApp = before.match(/([\w$.]+)\s*$/)?.[1] === appVar;
      const onCreationChain = match.index < creationEnd && /\)\s*$/.test(before);
      if (!onApp && !onCreationChain) continue;
      const open = match.index + match[0].length - 1;
      const end = findMatchingDelimiter(masked, open, "(", ")");
      if (!end) continue;
      const args = masked.slice(open + 1, end - 1);
      if ([...names].some((name) => new RegExp(`\\b${name}\\s*(?:\\(|(?=\\s*(?:,|$)))`).test(args)))
        return true;
      if (
        /require\s*\(\s*["']\s*["']\s*\)\.clerkMiddleware\s*\(/.test(args) &&
        /require\s*\(\s*["']@clerk\/hono["']\s*\)\.clerkMiddleware\s*\(/.test(
          content.slice(open + 1, end - 1),
        )
      )
        return true;
      if (
        [...localAuthNames].some((name) =>
          new RegExp(`\\b${name}\\s*(?:\\(|(?=\\s*(?:,|$)))`).test(args),
        )
      ) {
        needsManualWiring = true;
      }
    }
    return needsManualWiring ? "manual" : false;
  },
  postInstructions: (ctx, wired) => [
    ...(wired ? [] : [`${HONO_CONFIG.manualWiring} See: ${HONO_DOCS_URL}`]),
    `Set ${ctx.framework.envVar} and CLERK_SECRET_KEY in ${ctx.envFile} (pulled via \`clerk env pull\`). Bun loads the file automatically.`,
    `On Node.js, load the file in your \`dev\` script, e.g. \`tsx watch --env-file=${ctx.envFile} src/index.ts\`. Without it, every request returns a 500.`,
    "On Cloudflare Workers, Wrangler loads the file when there's no `.dev.vars`. If your project has a `cloudflare.config.ts`, also declare both keys in its `env` with `bindings.secret()`. Add both keys as Worker secrets before you deploy.",
    `Protect routes with \`getAuth(c)\` and access the Backend API client through \`c.get('clerk')\`: ${HONO_DOCS_URL}`,
  ],
};

export const hono: FrameworkScaffold = {
  name: "Hono",
  dep: "hono",
  matches: (ctx) => ctx.framework.dep === "hono",
  scaffold: async (ctx) => scaffoldServerFramework(ctx, HONO_CONFIG),
};
