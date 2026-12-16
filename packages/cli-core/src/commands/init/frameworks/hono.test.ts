import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hono } from "./hono.ts";
import type { ProjectContext } from "./types.ts";

let tempDir: string;

function makeCtx(): ProjectContext {
  return {
    cwd: tempDir,
    framework: {
      dep: "hono",
      name: "Hono",
      sdk: "@clerk/hono",
      envVar: "CLERK_PUBLISHABLE_KEY",
      envFile: ".env",
    },
    typescript: true,
    srcDir: true,
    packageManager: "npm",
    existingClerk: false,
    deps: { hono: "^4.0.0" },
    envFile: ".env",
  };
}

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "clerk-hono-"));
  await mkdir(join(tempDir, "src"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

test("wires a Hono app before its routes", async () => {
  await Bun.write(
    join(tempDir, "src/index.ts"),
    `import { Hono } from "hono";

const app = new Hono();
app.get("/", (c) => c.json({ ok: true }));
export default app;
`,
  );

  const plan = await hono.scaffold(makeCtx());
  const entry = plan.actions.find((action) => action.path === "src/index.ts");
  expect(entry?.type).toBe("modify");
  if (entry?.type !== "modify") return;

  expect(entry.content).toContain('import { clerkMiddleware } from "@clerk/hono";');
  expect(entry.content).toContain('app.use("*", clerkMiddleware());');
  expect(entry.content.indexOf("app.use(")).toBeLessThan(entry.content.indexOf('app.get("/"'));
  expect(plan.postInstructions.join("\n")).toContain("c.get('clerk')");
  expect(plan.postInstructions.join("\n")).not.toContain("clerkClient");
  expect(plan.postInstructions.join("\n")).toContain("--env-file=.env");
  expect(plan.postInstructions.join("\n")).toContain("bindings.secret()");
  expect(plan.postInstructions.join("\n")).toContain("Bun loads the file automatically");
});

test.each(["tsx", "jsx"])("finds a Hono app in an %s entry", async (extension) => {
  await Bun.write(
    join(tempDir, `src/index.${extension}`),
    `import { Hono } from "hono";
const app = new Hono();
export default app;
`,
  );
  const entry = (await hono.scaffold(makeCtx())).actions[0];
  expect(entry?.path).toBe(`src/index.${extension}`);
  expect(entry?.type).toBe("modify");
});

test("leaves chained route declarations for manual wiring", async () => {
  await Bun.write(
    join(tempDir, "src/index.ts"),
    `import { Hono } from "hono";

const app = new Hono().get("/", (c) => c.text("ok"));
export default app;
`,
  );

  const plan = await hono.scaffold(makeCtx());
  expect(plan.actions[0]?.type).toBe("skip");
  expect(plan.postInstructions.join("\n")).toContain("before your routes");
});

test("wires a basePath-only chain before routes", async () => {
  await Bun.write(
    join(tempDir, "src/index.ts"),
    `import { Hono } from "hono";
const app = new Hono().basePath("/api");
app.get("/protected", (c) => c.text("ok"));
export default app;
`,
  );
  const entry = (await hono.scaffold(makeCtx())).actions[0];
  expect(entry?.type).toBe("modify");
  if (entry?.type !== "modify") return;
  expect(entry.content.indexOf("app.use(")).toBeLessThan(
    entry.content.indexOf('app.get("/protected"'),
  );
});

test.each([
  ['app.use("*", logger(), clerkMiddleware());', 'import { clerkMiddleware } from "@clerk/hono";'],
  ['app.use("*", clerkMiddleware());', 'import { clerkMiddleware } from "@clerk/hono";'],
])("recognizes existing middleware: %s", async (registration, clerkImport) => {
  await Bun.write(
    join(tempDir, "src/index.ts"),
    `${clerkImport}
import { Hono } from "hono";
const app = new Hono();
${registration}
export default app;
`,
  );
  const plan = await hono.scaffold(makeCtx());
  expect(plan.actions[0]?.type).toBe("skip");
  expect(plan.postInstructions.join("\n")).not.toContain("only if it is missing");
});

test("recognizes Clerk middleware on a chained app", async () => {
  await Bun.write(
    join(tempDir, "src/index.ts"),
    `import { Hono } from "hono";
import { clerkMiddleware } from "@clerk/hono";
const app = new Hono().use("*", clerkMiddleware()).get("/", (c) => c.text("ok"));
export default app;
`,
  );
  const plan = await hono.scaffold(makeCtx());
  expect(plan.actions[0]?.type).toBe("skip");
  expect(plan.postInstructions.join("\n")).not.toContain("only if it is missing");
});

test("asks for manual wiring when auth middleware comes from another file", async () => {
  await Bun.write(
    join(tempDir, "src/index.ts"),
    `import { Hono } from "hono";
import { auth } from "./auth";
const app = new Hono();
app.use("*", auth);
export default app;
`,
  );
  const plan = await hono.scaffold(makeCtx());
  expect(plan.actions[0]?.type).toBe("skip");
  expect(plan.postInstructions.join("\n")).toContain("only if it is missing");
});

test.each([
  'import { clerkMiddleware } from "@clerk/hono";\nconst clerk = clerkMiddleware();\napp.use("*", clerk);',
  'import { clerkMiddleware as clerk } from "@clerk/hono";\napp.use("*", clerk);',
  'import { clerkMiddleware } from "@clerk/hono";\nconst mw = clerkMiddleware({ secretKey: "sk_test", publishableKey: "pk_test" });\napp.use("*", mw);',
  'import { clerkMiddleware } from "@clerk/hono";\napp.all("*", clerkMiddleware());',
  'import * as clerk from "@clerk/hono";\napp.use("*", clerk.clerkMiddleware());',
  'const clerk = require("@clerk/hono");\napp.use("*", clerk.clerkMiddleware());',
  'app.use("*", basicAuth({ username: "a", password: "b" }));',
  "app.use(logger()).use(clerkMiddleware());",
])("leaves possible auth middleware for manual review: %s", async (registration) => {
  await Bun.write(
    join(tempDir, "src/index.ts"),
    `import { Hono } from "hono";
const app = new Hono();
${registration}
export default app;
`,
  );
  const plan = await hono.scaffold(makeCtx());
  expect(plan.actions[0]?.type).toBe("skip");
  expect(plan.postInstructions.join("\n")).toContain("only if it is missing");
});

test("leaves multiple Hono apps in one file for manual wiring", async () => {
  await Bun.write(
    join(tempDir, "src/app.ts"),
    `import { Hono } from "hono";
const users = new Hono();
const app = new Hono();
app.route("/users", users);
export default app;
`,
  );
  const plan = await hono.scaffold(makeCtx());
  expect(plan.actions).toHaveLength(0);
  expect(plan.postInstructions.join("\n")).toContain("only if it is missing");
});

test("leaves Hono apps in multiple files for manual wiring", async () => {
  await Bun.write(
    join(tempDir, "src/app.ts"),
    `import { Hono } from "hono";
const users = new Hono();
export default users;
`,
  );
  await Bun.write(
    join(tempDir, "src/main.ts"),
    `import { Hono } from "hono";
import users from "./app";
const app = new Hono();
app.route("/users", users);
export default app;
`,
  );
  const plan = await hono.scaffold(makeCtx());
  expect(plan.actions).toHaveLength(0);
  expect(plan.postInstructions.join("\n")).toContain("only if it is missing");
});

test("leaves ambiguous exported apps for manual wiring", async () => {
  for (const file of ["app", "main"]) {
    await Bun.write(
      join(tempDir, `src/${file}.ts`),
      `import { Hono } from "hono";
const app = new Hono();
export default app;
`,
    );
  }
  const plan = await hono.scaffold(makeCtx());
  expect(plan.actions).toHaveLength(0);
  expect(plan.postInstructions.join("\n")).toContain("only if it is missing");
});

test.each([
  ["no existing binding", ""],
  ["an earlier binding", 'const { clerkMiddleware } = require("@clerk/hono");'],
  [
    "a helper-local binding",
    'function helper() { const { clerkMiddleware } = require("@clerk/hono"); }',
  ],
  ["a later binding", 'const { clerkMiddleware } = require("@clerk/hono");'],
  ["a hoisted var", 'if (true) { var { clerkMiddleware } = require("@clerk/hono"); }'],
])("wires CommonJS with %s without adding a binding", async (caseName, binding) => {
  const beforeApp = caseName === "a later binding" ? "" : binding;
  const afterApp = caseName === "a later binding" ? binding : "";
  await Bun.write(
    join(tempDir, "src/index.cjs"),
    `const { Hono } = require("hono");
${beforeApp}
const app = new Hono();
${afterApp}
app.get("/", (c) => c.text("ok"));
module.exports = app;
`,
  );

  const entry = (await hono.scaffold(makeCtx())).actions[0];
  expect(entry?.type).toBe("modify");
  if (entry?.type !== "modify") return;
  expect(entry.content).toContain('app.use("*", require("@clerk/hono").clerkMiddleware());');
  expect(entry.content.indexOf("app.use(")).toBeLessThan(entry.content.indexOf('app.get("/"'));
  await Bun.write(join(tempDir, "src/index.cjs"), entry.content);
  expect((await hono.scaffold(makeCtx())).actions[0]?.type).toBe("skip");
});

test("does not shadow an enclosing CommonJS binding", async () => {
  await Bun.write(
    join(tempDir, "src/index.cjs"),
    `const { Hono } = require("hono");
const { clerkMiddleware } = require("@clerk/hono");
function makeApp() {
  const auth = clerkMiddleware;
  const app = new Hono();
  return app;
}
module.exports = makeApp();
`,
  );

  const entry = (await hono.scaffold(makeCtx())).actions[0];
  expect(entry?.type).toBe("modify");
  if (entry?.type !== "modify") return;
  expect(entry.content).toContain('app.use("*", require("@clerk/hono").clerkMiddleware());');
  expect(entry.content.match(/const \{ clerkMiddleware \} = require/g)).toHaveLength(1);
});

test("leaves a local auth middleware for manual review", async () => {
  await Bun.write(
    join(tempDir, "src/index.cjs"),
    `const { Hono } = require("hono");
const { getAuth } = require("@clerk/hono");
const app = new Hono();
app.use("*", require("./local-auth").clerkMiddleware());
module.exports = app;
`,
  );

  const entry = (await hono.scaffold(makeCtx())).actions[0];
  expect(entry?.type).toBe("skip");
});

test("wires the app file when the Node.js entry imports it", async () => {
  const server = `import { serve } from "@hono/node-server";
import app from "./app.js";

serve({ fetch: app.fetch, port: 3000 });
`;
  await Bun.write(join(tempDir, "src/index.ts"), server);
  await Bun.write(
    join(tempDir, "src/app.ts"),
    `import { Hono } from "hono";

const app = new Hono();
app.get("/", (c) => c.json({ ok: true }));
export default app;
`,
  );

  const plan = await hono.scaffold(makeCtx());
  const appAction = plan.actions.find((action) => action.path === "src/app.ts");
  expect(appAction?.type).toBe("modify");
  if (appAction?.type !== "modify") return;
  expect(appAction.content).toContain('app.use("*", clerkMiddleware());');
  expect(appAction.content.indexOf("app.use(")).toBeLessThan(
    appAction.content.indexOf('app.get("/"'),
  );
  expect(plan.actions).not.toContainEqual(expect.objectContaining({ path: "src/index.ts" }));
  expect(await Bun.file(join(tempDir, "src/index.ts")).text()).toBe(server);
  expect(plan.postInstructions.join("\n")).not.toContain("only if it is missing");
});

test("leaves middleware registered in the Node.js entry for manual review", async () => {
  await Bun.write(
    join(tempDir, "src/index.ts"),
    `import { serve } from "@hono/node-server";
import { clerkMiddleware } from "@clerk/hono";
import app from "./app.js";
app.use("*", clerkMiddleware());
serve({ fetch: app.fetch, port: 3000 });
`,
  );
  await Bun.write(
    join(tempDir, "src/app.ts"),
    `import { Hono } from "hono";
const app = new Hono();
export default app;
`,
  );

  const plan = await hono.scaffold(makeCtx());
  expect(plan.actions).toHaveLength(0);
  expect(plan.postInstructions.join("\n")).toContain("only if it is missing");
});

test("leaves an inline root app and a named subrouter for manual review", async () => {
  await Bun.write(
    join(tempDir, "src/index.ts"),
    `import { Hono } from "hono";
import users from "./app.js";
export default new Hono().route("/users", users);
`,
  );
  await Bun.write(
    join(tempDir, "src/app.ts"),
    `import { Hono } from "hono";
const users = new Hono();
export default users;
`,
  );

  const plan = await hono.scaffold(makeCtx());
  expect(plan.actions).toHaveLength(0);
  expect(plan.postInstructions.join("\n")).toContain("only if it is missing");
});

test("leaves an inline subrouter in the app file for manual review", async () => {
  await Bun.write(
    join(tempDir, "src/app.ts"),
    `import { Hono } from "hono";
const app = new Hono();
app.route("/users", new Hono());
export default app;
`,
  );

  const plan = await hono.scaffold(makeCtx());
  expect(plan.actions).toHaveLength(0);
  expect(plan.postInstructions.join("\n")).toContain("only if it is missing");
});

test("handles the typed Worker binding shape from the quickstart", async () => {
  await Bun.write(
    join(tempDir, "src/index.ts"),
    `import { Hono } from "hono";

type Bindings = { CLERK_SECRET_KEY: string };
const app = new Hono<{ Bindings: Bindings }>();
app.get("/", (c) => c.text("Hello"));
export default app;
`,
  );

  const entry = (await hono.scaffold(makeCtx())).actions[0];
  expect(entry?.type).toBe("modify");
  if (entry?.type !== "modify") return;
  expect(entry.content).toContain(
    'new Hono<{ Bindings: Bindings }>();\napp.use("*", clerkMiddleware());',
  );
});

test("adds middleware when the SDK is imported but not attached", async () => {
  await Bun.write(
    join(tempDir, "src/index.ts"),
    `import { getAuth } from "@clerk/hono";
import { Hono } from "hono";

const app = new Hono();
app.get("/", (c) => c.json(getAuth(c)));
`,
  );

  const entry = (await hono.scaffold(makeCtx())).actions[0];
  expect(entry?.type).toBe("modify");
  if (entry?.type !== "modify") return;
  expect(entry.content).toMatch(/import \{[^}]*clerkMiddleware[^}]*\} from "@clerk\/hono"/);
  expect(entry.content).toContain('app.use("*", clerkMiddleware());');
});

test("a repeated scaffold does not add another middleware registration", async () => {
  await Bun.write(
    join(tempDir, "src/index.ts"),
    `import { Hono } from "hono";
const app = new Hono();
export default app;
`,
  );

  const first = (await hono.scaffold(makeCtx())).actions[0];
  expect(first?.type).toBe("modify");
  if (first?.type !== "modify") return;
  await Bun.write(join(tempDir, "src/index.ts"), first.content);

  const second = (await hono.scaffold(makeCtx())).actions[0];
  expect(second?.type).toBe("skip");
});

test("prints manual wiring when the entry has no Hono creation", async () => {
  await Bun.write(
    join(tempDir, "src/index.ts"),
    `export default { fetch: () => new Response() };\n`,
  );

  const plan = await hono.scaffold(makeCtx());
  expect(plan.actions[0]?.type).toBe("skip");
  expect(plan.postInstructions.join("\n")).toContain("app.use('*', clerkMiddleware())");
});
