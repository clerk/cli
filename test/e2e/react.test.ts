import { describe } from "vitest";
import { createFixtureHarness, runFixtureTests, runBrowserTests } from "./lib/fixture-test.ts";

describe("React with Vite and TypeScript", () => {
  const harness = createFixtureHarness("react");

  describe("clerk init", () => {
    runFixtureTests(harness);
    runBrowserTests(harness);
  });
});
