/**
 * Vite plugin for Bun's `import x from "./file" with { type: "file" }`, which
 * gives the module the file's path (the android starter's Gradle wrapper
 * files). Vite has no loader for a `.jar` or an extensionless script, so the
 * suite, which runs on Vite's module runner, resolves each such import to a
 * module exporting the absolute path, which is what Bun gives a source
 * checkout.
 */
import type { Plugin } from "vite";

const FILE_IMPORTS = /\/starter\/(?:gradle-wrapper\.jar|gradlew|gradlew\.bat)$/;

export function bunFileImports(): Plugin {
  return {
    name: "clerk-cli:bun-file-imports",
    enforce: "pre",
    load(id) {
      if (!FILE_IMPORTS.test(id)) return undefined;
      return `export default ${JSON.stringify(id)};`;
    },
  };
}
