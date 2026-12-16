import { describe } from "bun:test";
import { createFixtureHarness, runFixtureTests, runServerTests } from "./lib/fixture-test.ts";

describe("hono", () => {
  const harness = createFixtureHarness("hono");

  runFixtureTests(harness);
  runServerTests(harness);
});
