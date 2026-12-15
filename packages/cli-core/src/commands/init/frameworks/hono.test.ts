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
  expect(plan.postInstructions.join("\n")).toContain("before registering routes");
});

test("reuses a CommonJS clerkMiddleware binding", async () => {
  await Bun.write(
    join(tempDir, "src/index.cjs"),
    `const { Hono } = require("hono");
const { clerkMiddleware } = require('@clerk/hono');

const app = new Hono();
app.get("/", (c) => c.text("ok"));
module.exports = app;
`,
  );

  const entry = (await hono.scaffold(makeCtx())).actions[0];
  expect(entry?.type).toBe("modify");
  if (entry?.type !== "modify") return;
  expect(entry.content.match(/const \{ clerkMiddleware \} = require/g)).toHaveLength(1);
  expect(entry.content.indexOf('app.use("*", clerkMiddleware());')).toBeLessThan(
    entry.content.indexOf('app.get("/"'),
  );
});

test("does not reuse a CommonJS binding inside another function", async () => {
  await Bun.write(
    join(tempDir, "src/index.cjs"),
    `const { Hono } = require("hono");
function helper() {
  const { clerkMiddleware } = require("@clerk/hono");
  return clerkMiddleware;
}

const app = new Hono();
app.get("/", (c) => c.text("ok"));
module.exports = app;
`,
  );

  const entry = (await hono.scaffold(makeCtx())).actions[0];
  expect(entry?.type).toBe("modify");
  if (entry?.type !== "modify") return;
  expect(entry.content.match(/const \{ clerkMiddleware \} = require/g)).toHaveLength(2);
  expect(entry.content).toContain(
    'const app = new Hono();\nconst { clerkMiddleware } = require("@clerk/hono");\napp.use',
  );
});

test("reuses a CommonJS binding earlier in the app's function", async () => {
  await Bun.write(
    join(tempDir, "src/index.cjs"),
    `const { Hono } = require("hono");
function makeApp() {
  const { clerkMiddleware } = require("@clerk/hono");
  const app = new Hono();
  return app;
}
module.exports = makeApp();
`,
  );

  const entry = (await hono.scaffold(makeCtx())).actions[0];
  expect(entry?.type).toBe("modify");
  if (entry?.type !== "modify") return;
  expect(entry.content.match(/const \{ clerkMiddleware \} = require/g)).toHaveLength(1);
  expect(entry.content).toContain('const app = new Hono();\napp.use("*", clerkMiddleware());');
});

test("leaves a CommonJS binding declared after app creation for manual wiring", async () => {
  await Bun.write(
    join(tempDir, "src/index.cjs"),
    `const { Hono } = require("hono");
const app = new Hono();
const { clerkMiddleware } = require("@clerk/hono");
app.get("/", (c) => c.text("ok"));
module.exports = app;
`,
  );

  const plan = await hono.scaffold(makeCtx());
  expect(plan.actions[0]?.type).toBe("skip");
  expect(plan.postInstructions.join("\n")).toContain("before registering routes");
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
  expect(plan.postInstructions.join("\n")).not.toContain("Add `app.use");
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
