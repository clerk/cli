/**
 * TRANSITIONAL: maps `bun:test` onto Vitest while the suite is converted file
 * by file. Aliased in `vitest.config.mts`; deleted, with the alias, once no
 * test imports `bun:test`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, test, vi } from "vitest";

expect.extend({
  toStartWith(received: string, prefix: string) {
    const pass = typeof received === "string" && received.startsWith(prefix);
    return {
      pass,
      message: () =>
        `expected ${JSON.stringify(received)} ${pass ? "not " : ""}to start with ${JSON.stringify(prefix)}`,
    };
  },
  toEndWith(received: string, suffix: string) {
    const pass = typeof received === "string" && received.endsWith(suffix);
    return {
      pass,
      message: () =>
        `expected ${JSON.stringify(received)} ${pass ? "not " : ""}to end with ${JSON.stringify(suffix)}`,
    };
  },
  toBeString(received: unknown) {
    const pass = typeof received === "string";
    return {
      pass,
      message: () => `expected ${String(received)} ${pass ? "not " : ""}to be a string`,
    };
  },
});

type AnyFn = (...args: never[]) => unknown;
const mock = Object.assign(<T extends AnyFn>(fn?: T) => vi.fn(fn), {
  module: (path: string): never => {
    throw new Error(`mock.module(${path}) has no Vitest equivalent: convert this file`);
  },
  restore: () => vi.restoreAllMocks(),
});
const spyOn = vi.spyOn.bind(vi);
const setSystemTime = (time?: Date | number) => {
  if (time === undefined) {
    vi.useRealTimers();
    return;
  }
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(time);
};
const jest = vi;

export {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
  setSystemTime,
  spyOn,
  test,
};
export type Mock<T extends AnyFn = AnyFn> = ReturnType<typeof vi.fn<T>>;
