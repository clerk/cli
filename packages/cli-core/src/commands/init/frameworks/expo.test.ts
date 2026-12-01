import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  commandLines,
  type InitScenario,
  makeInitWorld,
  runInit,
} from "../../../test/lib/init-platform.ts";
import { failureOf } from "../../../test/lib/platform.ts";
import {
  findAction,
  PROJECT,
  planInProject,
  runInProject,
} from "../../../test/lib/scaffold-platform.ts";
import { captureLog } from "../../../test/lib/effect.ts";
import type { InitOptions } from "../init.ts";
import { expo, wrapLastReturnWithProvider } from "./expo.ts";
import type { ProjectContext } from "./types.ts";

function makeCtx(overrides?: Partial<ProjectContext>): ProjectContext {
  return {
    cwd: PROJECT,
    framework: {
      dep: "expo",
      name: "Expo",
      sdk: "@clerk/expo",
      envVar: "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
      envFile: ".env.local" as const,
    },
    typescript: true,
    srcDir: false,
    packageManager: "npm",
    existingClerk: false,
    deps: { expo: "~52.0.0", "expo-router": "~4.0.0" },
    envFile: ".env",
    ...overrides,
  };
}

/** The plan for `ctx` over a project holding `files`. */
const scaffold = (ctx: ProjectContext, files: Record<string, string> = {}) =>
  planInProject(expo.scaffold(ctx), files);

const ROUTER_LAYOUT = `import { Stack } from "expo-router";
import { useFonts } from "expo-font";

export default function RootLayout() {
  const [loaded] = useFonts({});

  if (!loaded) {
    return null;
  }

  return (
    <Stack>
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
    </Stack>
  );
}
`;

const KEY_BLOCK = [
  'const publishableKey = process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY ?? "";',
  "",
  "if (!publishableKey) {",
  '  throw new Error("Missing EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY. Add your key to .env.\\nRun: 1) clerk auth login  2) clerk link  3) clerk env pull — then restart the dev server.");',
  "}",
];
const SECURE_STORE_STEP =
  "Install the secure token store (required by the token cache): `npx expo install expo-secure-store`";
const ENV_STEP =
  "Ensure EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY is set in your .env (pulled via `clerk env pull`)";
const SCREENS_STEP =
  "Add sign-in and sign-up screens, and enable the Native API at https://dashboard.clerk.com/~/native-applications — see: https://clerk.com/docs/expo/getting-started/quickstart";

it.effect("plans a new root layout and the setup steps", () =>
  Effect.gen(function* () {
    expect(yield* scaffold(makeCtx())).toEqual({
      actions: [
        {
          type: "create",
          path: "app/_layout.tsx",
          content: [
            'import { ClerkProvider } from "@clerk/expo";',
            'import { tokenCache } from "@clerk/expo/token-cache";',
            'import { Slot } from "expo-router";',
            "",
            ...KEY_BLOCK,
            "",
            "export default function RootLayout() {",
            "  return (",
            "    <ClerkProvider publishableKey={publishableKey} tokenCache={tokenCache}>",
            "      <Slot />",
            "    </ClerkProvider>",
            "  );",
            "}",
            "",
          ].join("\n"),
          description: "Create root layout with ClerkProvider and token cache",
        },
      ],
      postInstructions: [SECURE_STORE_STEP, ENV_STEP, SCREENS_STEP],
    });
  }),
);

it.effect("plans the existing root layout's wrap and the setup steps", () =>
  Effect.gen(function* () {
    expect(yield* scaffold(makeCtx(), { "app/_layout.tsx": ROUTER_LAYOUT })).toEqual({
      actions: [
        {
          path: "app/_layout.tsx",
          type: "modify",
          content: [
            'import { ClerkProvider } from "@clerk/expo";',
            'import { tokenCache } from "@clerk/expo/token-cache";',
            'import { Stack } from "expo-router";',
            'import { useFonts } from "expo-font";',
            "",
            ...KEY_BLOCK,
            "",
            "export default function RootLayout() {",
            "  const [loaded] = useFonts({});",
            "",
            "  if (!loaded) {",
            "    return null;",
            "  }",
            "",
            "  return (",
            "    <ClerkProvider publishableKey={publishableKey} tokenCache={tokenCache}>",
            "      <Stack>",
            '        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />',
            "      </Stack>",
            "    </ClerkProvider>",
            "  );",
            "}",
            "",
          ].join("\n"),
          description: "Wrap root layout with ClerkProvider and token cache",
        },
      ],
      postInstructions: [SECURE_STORE_STEP, ENV_STEP, SCREENS_STEP],
    });
  }),
);

it.effect("plans only the setup steps for a layout that already has ClerkProvider", () =>
  Effect.gen(function* () {
    expect(
      yield* scaffold(makeCtx(), {
        "app/_layout.tsx": `import { ClerkProvider } from "@clerk/expo";\n<ClerkProvider />\n`,
      }),
    ).toEqual({
      actions: [{ type: "skip", path: "app/_layout.tsx", skipReason: "Already has ClerkProvider" }],
      postInstructions: [ENV_STEP, SCREENS_STEP],
    });
  }),
);

it.effect("plans the manual wrap without expo-router or a layout", () =>
  Effect.gen(function* () {
    expect(yield* scaffold(makeCtx({ deps: { expo: "~52.0.0" } }))).toEqual({
      actions: [],
      postInstructions: [
        "Wrap your app root with <ClerkProvider> from @clerk/expo (with tokenCache from @clerk/expo/token-cache). See: https://clerk.com/docs/expo/getting-started/quickstart",
        ENV_STEP,
        SCREENS_STEP,
      ],
    });
  }),
);

it.effect("creates app/_layout.tsx when missing and expo-router is present", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx());

    const layout = findAction(plan.actions, "app/_layout.tsx");
    expect(layout.type).toBe("create");
    if (layout.type === "create") {
      expect(layout.content).toContain('import { ClerkProvider } from "@clerk/expo"');
      expect(layout.content).toContain('import { tokenCache } from "@clerk/expo/token-cache"');
      expect(layout.content).toContain("<Slot />");
      expect(layout.content).toContain("EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY");
      // Guard message points at the env file init actually writes to
      expect(layout.content).toContain("Add your key to .env.");
    }
  }),
);

it.effect("guard message references the project's env file", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ envFile: ".env.local" }));

    const layout = findAction(plan.actions, "app/_layout.tsx");
    if (layout.type === "create") {
      expect(layout.content).toContain("Add your key to .env.local.");
    }
  }),
);

it.effect("creates src/app/_layout.tsx when srcDir is true", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ srcDir: true }));

    expect(findAction(plan.actions, "src/app/_layout.tsx").type).toBe("create");
  }),
);

it.effect("creates _layout.jsx when typescript is false", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ typescript: false }));

    expect(findAction(plan.actions, "app/_layout.jsx").type).toBe("create");
  }),
);

it.effect("does not create a layout without expo-router — prints post-instruction", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ deps: { expo: "~52.0.0" } }));

    expect(plan.actions).toHaveLength(0);
    expect(plan.postInstructions.some((i) => i.includes("ClerkProvider"))).toBe(true);
  }),
);

it.effect("wraps the main return of an existing layout, not the guard return", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), { "app/_layout.tsx": ROUTER_LAYOUT });

    const layout = findAction(plan.actions, "app/_layout.tsx");
    expect(layout.type).toBe("modify");
    if (layout.type === "modify") {
      expect(layout.content).toContain(
        "<ClerkProvider publishableKey={publishableKey} tokenCache={tokenCache}>",
      );
      expect(layout.content).toContain("</ClerkProvider>");
      expect(layout.content).toContain("@clerk/expo/token-cache");
      expect(layout.content).toContain("process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY");
      // Guard return stays untouched
      expect(layout.content).toContain("return null;");
      // The provider wraps the Stack, not the guard
      const providerIdx = layout.content.indexOf("<ClerkProvider");
      const stackIdx = layout.content.indexOf("<Stack>");
      expect(providerIdx).toBeLessThan(stackIdx);
    }
  }),
);

it.effect("adds spaced, ordered imports when modifying an existing layout", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), { "app/_layout.tsx": ROUTER_LAYOUT });

    const layout = findAction(plan.actions, "app/_layout.tsx");
    expect(layout.type).toBe("modify");
    if (layout.type === "modify") {
      expect(layout.content).toContain('import { ClerkProvider } from "@clerk/expo"');
      expect(layout.content).toContain('import { tokenCache } from "@clerk/expo/token-cache"');
      // Provider import reads first, matching the create-path template
      expect(layout.content.indexOf('from "@clerk/expo"')).toBeLessThan(
        layout.content.indexOf('from "@clerk/expo/token-cache"'),
      );
    }
  }),
);

it.effect("wraps a single-line return without parentheses", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/_layout.tsx": `import { Slot } from "expo-router";

export default function RootLayout() {
  return <Slot />;
}
`,
    });

    const layout = findAction(plan.actions, "app/_layout.tsx");
    expect(layout.type).toBe("modify");
    if (layout.type === "modify") {
      expect(layout.content).toContain("<ClerkProvider");
      expect(layout.content).toContain("<Slot />");
    }
  }),
);

it.effect("skips when layout already has ClerkProvider", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/_layout.tsx": `import { ClerkProvider } from "@clerk/expo";
export default function RootLayout() {
  return <ClerkProvider><Slot /></ClerkProvider>;
}
`,
    });

    expect(findAction(plan.actions, "app/_layout.tsx")).toMatchObject({
      type: "skip",
      skipReason: "Already has ClerkProvider",
    });
  }),
);

it.effect("skips with reason when layout has no JSX return", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/_layout.tsx": `export default function RootLayout() {
  return null;
}
`,
    });

    const layout = findAction(plan.actions, "app/_layout.tsx");
    expect(layout.type).toBe("skip");
  }),
);

it.effect("recommends expo install for expo-secure-store when layout is written", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx());

    expect(
      plan.postInstructions.some((i) => i.includes("npx expo install expo-secure-store")),
    ).toBe(true);
  }),
);

it.effect("does not recommend expo-secure-store when already installed", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(
      makeCtx({
        deps: { expo: "~52.0.0", "expo-router": "~4.0.0", "expo-secure-store": "~14.0.0" },
      }),
    );

    expect(plan.postInstructions.some((i) => i.includes("expo-secure-store"))).toBe(false);
  }),
);

it.effect("includes env var and Native API post-instructions", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx());

    expect(plan.postInstructions.some((i) => i.includes("EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY"))).toBe(
      true,
    );
    expect(plan.postInstructions.some((i) => i.includes("native-applications"))).toBe(true);
  }),
);

it("wrapLastReturnWithProvider returns null for non-JSX content", () => {
  expect(wrapLastReturnWithProvider("const x = 1;")).toBeNull();
});

it("wraps the default export's return, not a later ErrorBoundary export", () => {
  const content = `import { Slot } from "expo-router";
import { View, Text } from "react-native";

export default function RootLayout() {
  return (
    <Slot />
  );
}

export function ErrorBoundary({ error }: { error: Error }) {
  return (
    <View>
      <Text>{error.message}</Text>
    </View>
  );
}
`;

  const wrapped = wrapLastReturnWithProvider(content)!;
  expect(wrapped).not.toBeNull();
  // Exactly one wrap, and it lands on the root layout's Slot
  expect(wrapped.match(/<ClerkProvider/g)).toHaveLength(1);
  const providerIdx = wrapped.indexOf("<ClerkProvider");
  expect(providerIdx).toBeLessThan(wrapped.indexOf("<Slot />"));
  expect(providerIdx).toBeLessThan(wrapped.indexOf("ErrorBoundary"));
  // The error boundary's JSX is untouched
  expect(wrapped).toContain("return (\n    <View>");
});

it("wraps a layout whose own JSX text contains an apostrophe", () => {
  const content = `import { Slot } from "expo-router";
import { Text, View } from "react-native";

export default function RootLayout() {
  return (
    <View>
      <Text>Don't panic</Text>
      <Slot />
    </View>
  );
}
`;

  const wrapped = wrapLastReturnWithProvider(content)!;
  expect(wrapped).not.toBeNull();
  expect(wrapped).toContain("<ClerkProvider");
  expect(wrapped).toContain("<Text>Don't panic</Text>");
  expect(wrapped.indexOf("<ClerkProvider")).toBeLessThan(wrapped.indexOf("<View>"));
});

it("wraps the root layout even when earlier JSX text contains an apostrophe", () => {
  const content = `import { Slot } from "expo-router";
import { View, Text } from "react-native";

function Banner() {
  return (
    <Text>Don't panic</Text>
  );
}

export default function RootLayout() {
  return (
    <View>
      <Banner />
      <Slot />
    </View>
  );
}
`;

  const wrapped = wrapLastReturnWithProvider(content)!;
  expect(wrapped).not.toBeNull();
  expect(wrapped.match(/<ClerkProvider/g)).toHaveLength(1);
  // The provider wraps the root layout's tree, not the Banner above it
  const providerIdx = wrapped.indexOf("<ClerkProvider");
  expect(providerIdx).toBeGreaterThan(wrapped.indexOf("function Banner"));
  expect(providerIdx).toBeLessThan(wrapped.indexOf("<Slot />"));
  expect(wrapped).toContain("<Text>Don't panic</Text>");
});

it("wraps the last single-line return, not a single-line guard", () => {
  const content = `import { Slot } from "expo-router";

export default function RootLayout() {
  const isLoaded = false;
  if (!isLoaded) return <Loading />;
  return <Slot />;
}
`;

  const wrapped = wrapLastReturnWithProvider(content)!;
  expect(wrapped).not.toBeNull();
  // The guard stays untouched; the main render gets wrapped
  expect(wrapped).toContain("if (!isLoaded) return <Loading />;");
  const providerIdx = wrapped.indexOf("<ClerkProvider");
  expect(providerIdx).toBeGreaterThan(wrapped.indexOf("<Loading />"));
  expect(wrapped.indexOf("<Slot />")).toBeGreaterThan(providerIdx);
});

it.effect("inserts the key block after a multi-line import, not inside it", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/_layout.tsx": `import { Slot } from "expo-router";
import {
  useFonts,
} from "expo-font";

export default function RootLayout() {
  return (
    <Slot />
  );
}
`,
    });

    const layout = findAction(plan.actions, "app/_layout.tsx");
    expect(layout.type).toBe("modify");
    if (layout.type === "modify") {
      // The multi-line import survives intact…
      expect(layout.content).toContain('} from "expo-font";');
      // …and the key block lands after it, not spliced between its braces
      const keyIdx = layout.content.indexOf("const publishableKey");
      expect(keyIdx).toBeGreaterThan(layout.content.indexOf('} from "expo-font";'));
    }
  }),
);

// Arrow-function layouts are the common React Native shape. When the default
// export can't be resolved the search used to fall back to the whole file,
// which put <ClerkProvider> inside a sibling ErrorBoundary and left the real
// layout unwrapped — scaffolded-looking output where every Clerk hook throws.
it.each([
  {
    name: "an arrow function reached through `export default Name`",
    body: `const RootLayout = () => {
  return (
    <Slot />
  );
};

export default RootLayout;`,
  },
  {
    name: "an inline arrow default export",
    body: `export default () => {
  return (
    <Slot />
  );
};`,
  },
  {
    name: "an async arrow with props",
    body: `export default async (props) => {
  return (
    <Slot />
  );
};`,
  },
  {
    name: "a typed arrow reached through `export default Name`",
    body: `const RootLayout: React.FC = () => {
  return (
    <Slot />
  );
};

export default RootLayout;`,
  },
  {
    name: "a function expression reached through `export default Name`",
    body: `const RootLayout = function () {
  return (
    <Slot />
  );
};

export default RootLayout;`,
  },
])("wraps the root layout, not ErrorBoundary, for $name", ({ body }) => {
  const content = `import { Slot } from "expo-router";

${body}

export function ErrorBoundary({ error }: { error: Error }) {
  return (
    <Text>{error.message}</Text>
  );
}
`;

  const wrapped = wrapLastReturnWithProvider(content)!;
  expect(wrapped).not.toBeNull();
  expect(wrapped.match(/<ClerkProvider/g)).toHaveLength(1);
  expect(wrapped.indexOf("<ClerkProvider")).toBeLessThan(wrapped.indexOf("ErrorBoundary"));
  // The error boundary's own render is untouched.
  expect(wrapped).toContain("return (\n    <Text>{error.message}</Text>\n  );");
});

// Failing closed produces an honest "unsupported shape" skip plus a
// post-instruction, which beats wrapping whatever return happens to be last.
it.each([
  {
    name: "a HOC-wrapped default export",
    content: `function RootLayout() {
  return (
    <Slot />
  );
}

export default withFoo(RootLayout);
`,
  },
  {
    name: "a concise arrow body with no return to wrap",
    content: `export default () => (
  <Slot />
);
`,
  },
  {
    name: "a default export referencing an unresolvable binding",
    content: `export default Layouts.Root;
`,
  },
])("returns null rather than guessing for $name", ({ content }) => {
  expect(wrapLastReturnWithProvider(content)).toBeNull();
});

it("wraps a single-line return that has a trailing comment, keeping the comment", () => {
  const content = `export default function RootLayout() {
  return <Slot name="main" />; // TODO: see docs -> here
}
`;

  const wrapped = wrapLastReturnWithProvider(content)!;
  expect(wrapped).not.toBeNull();
  expect(wrapped).toContain("<ClerkProvider");
  // The JSX is read back out of the real source, so its string attribute
  // survives the mask…
  expect(wrapped).toContain('<Slot name="main" />');
  // …and the trailing comment is not swallowed by the match.
  expect(wrapped).toContain("// TODO: see docs -> here");
});

it.effect("does not skip a layout whose only ClerkProvider is in a comment", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/_layout.tsx": `import { Slot } from "expo-router";

// TODO: wrap in <ClerkProvider>
export default function RootLayout() {
  return (
    <Slot />
  );
}
`,
    });

    const layout = findAction(plan.actions, "app/_layout.tsx");
    expect(layout.type).toBe("modify");
    if (layout.type === "modify") {
      expect(layout.content).toContain("<ClerkProvider publishableKey=");
    }
  }),
);

it.effect("a root layout that can't be read fails the plan with the file's error", () =>
  Effect.gen(function* () {
    const exit = yield* runInProject(
      expo.scaffold(makeCtx()),
      { "app/_layout.tsx": ROUTER_LAYOUT },
      { unreadable: ["app/_layout.tsx"] },
    );

    expect(failureOf(exit)).toMatchObject({
      _tag: "ProjectFileError",
      path: `${PROJECT}/app/_layout.tsx`,
    });
  }),
);

// `clerk init` in an Expo project held in memory, over the real service graph.
describe("clerk init in an in-memory Expo project", () => {
  const PACKAGE_JSON = JSON.stringify({
    name: "app",
    dependencies: { expo: "52.0.0", "expo-router": "4.0.0" },
  });
  const DETECTED = ["", "Detected Expo", "", "Installing @clerk/expo for Expo...", ""];

  /** A fresh in-memory project to run `clerk init` in, with `log.*` output captured. */
  const setup = Effect.gen(function* () {
    const captured = yield* captureLog;
    const world = makeInitWorld();
    return {
      captured,
      world,
      run: (options: InitOptions = {}, scenario: InitScenario = {}) =>
        runInit(world, options, { mode: "agent", onPath: ["npm"], ...scenario }),
      err: () => Bun.stripANSI(captured.err),
    };
  });

  it.effect("an agent's run wraps the root layout in ClerkProvider", () =>
    Effect.gen(function* () {
      const { captured, world, run, err } = yield* setup;
      world.write({
        "package.json": PACKAGE_JSON,
        "tsconfig.json": "{}",
        "app/_layout.tsx": ROUTER_LAYOUT,
      });

      const result = yield* run();

      expect(result.error).toBeUndefined();
      const plan = yield* planInProject(expo.scaffold(makeCtx({ envFile: ".env.local" })), {
        "app/_layout.tsx": ROUTER_LAYOUT,
      });
      expect(world.read("app/_layout.tsx")).toBe(
        plan.actions[0]?.type === "modify" ? plan.actions[0].content : undefined,
      );
      expect(captured.out).toBe("");
      expect(err()).toBe(
        [
          ...DETECTED,
          "clerk init will make the following changes:",
          "",
          "  MODIFY  app/_layout.tsx — Wrap root layout with ClerkProvider and token cache",
          "",
          "  After scaffolding, you'll need to:",
          `  • ${SECURE_STORE_STEP}`,
          "  • Ensure EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY is set in your .env.local (pulled via `clerk env pull`)",
          `  • ${SCREENS_STEP}`,
          "",
          "",
          "✓ Clerk has been set up in your project",
          "",
          "  ~ app/_layout.tsx",
          "",
          "",
          "  Set up Clerk for Expo:",
          "    Expo requires API keys — set them up manually:",
          "    clerk init --app <app_id>",
          "    clerk env pull",
          "",
          "No package runner found on PATH (looked for bunx, npx, pnpm, yarn). Install one and run `npx skills add <source>` manually.",
        ].join("\n"),
      );
      expect(commandLines(result.spawned)).toEqual(["npm install --ignore-scripts @clerk/expo"]);
      expect(result.stage).toBe("done");
    }),
  );

  it.effect("a project without a root layout gets a new one", () =>
    Effect.gen(function* () {
      const { world, run } = yield* setup;
      world.write({ "package.json": PACKAGE_JSON, "tsconfig.json": "{}" });

      const result = yield* run();

      expect(result.error).toBeUndefined();
      expect(world.read("app/_layout.tsx")).toContain(
        "<ClerkProvider publishableKey={publishableKey} tokenCache={tokenCache}>",
      );
      expect(result.stage).toBe("done");
    }),
  );

  it.effect("a root layout that can't be read fails at the scaffold stage", () =>
    Effect.gen(function* () {
      const { world, run, err } = yield* setup;
      world.write({ "package.json": PACKAGE_JSON, "app/_layout.jsx": ROUTER_LAYOUT });
      const layout = `${PROJECT}/app/_layout.jsx`;

      const result = yield* run({}, { unreadable: [layout] });

      expect(result.error).toEqual({
        kind: "unexpected",
        message: `PermissionDenied: FileSystem.readFileString (${layout})`,
      });
      expect(err()).toBe(DETECTED.slice(0, -1).join("\n"));
      expect(result.stage).toBe("scaffold");
    }),
  );
});
