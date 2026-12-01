// SPDX-License-Identifier: AGPL-3.0-or-later

import { expect } from "expect";
import cjsFs, * as cjsFsModule from "fs";
import fs, * as fsModule from "node:fs";
import path from "node:path";
import * as nodeTest from "node:test";

export interface TestSetupOptions {
  /** Minimum timeout (ms) enforced on hooks and tests when provided. */
  minTimeoutMs?: number | undefined;
  /** Install a minimal `globalThis.jest.fn` mock helper. */
  enableJestFnShim?: boolean | undefined;
  /** Also patch `node:fs` / `fs` namespace exports in addition to default `fs`. */
  patchFsModules?: boolean | undefined;
}

type HookOptions = { timeout?: number } & Record<string, unknown>;
type HookFn = (fn?: unknown, options?: unknown) => unknown;
type TestFn = ((name?: string, arg2?: unknown, arg3?: unknown) => unknown) & {
  only: (name?: string, arg2?: unknown, arg3?: unknown) => unknown;
  skip: unknown;
  todo: unknown;
};

interface JestMockFn {
  (this: unknown, ...args: unknown[]): unknown;
  _isMockFunction: boolean;
  getMockName: () => string;
  mock: { calls: unknown[][]; instances: unknown[]; results: unknown[] };
}

interface WritableFsTarget {
  writeFileSync?: (file: fs.PathOrFileDescriptor, ...args: unknown[]) => unknown;
}

function clampTimeout(timeout: number | undefined, minTimeoutMs: number | undefined): number | undefined {
  if (minTimeoutMs === undefined) return timeout;
  return Math.max(timeout ?? 0, minTimeoutMs);
}

function wrapHook(hookFn: HookFn, minTimeoutMs: number | undefined): (fn: unknown, options?: unknown) => unknown {
  return (fn: unknown, options?: unknown) => {
    if (typeof options === "number") {
      return hookFn(fn, { timeout: clampTimeout(options, minTimeoutMs) });
    }
    if (options && typeof options === "object") {
      const opts = options as HookOptions;
      if (minTimeoutMs !== undefined) {
        return hookFn(fn, { ...opts, timeout: clampTimeout(opts.timeout, minTimeoutMs) });
      }
      return hookFn(fn, opts);
    }
    if (minTimeoutMs !== undefined) {
      return hookFn(fn, { timeout: minTimeoutMs });
    }
    return hookFn(fn, options);
  };
}

function wrapTest(testFn: TestFn, minTimeoutMs: number | undefined): TestFn {
  const invoke = (
    target: (name?: string, arg2?: unknown, arg3?: unknown) => unknown,
    name: string,
    arg2?: unknown,
    arg3?: unknown,
  ): unknown => {
    if (typeof arg2 === "function" && typeof arg3 === "number") {
      return target(name, { timeout: clampTimeout(arg3, minTimeoutMs) }, arg2);
    }
    if (typeof arg2 === "function" && typeof arg3 === "object" && arg3 !== null) {
      const opts = arg3 as HookOptions;
      const nextOpts =
        minTimeoutMs !== undefined ? { ...opts, timeout: clampTimeout(opts.timeout, minTimeoutMs) } : opts;
      return target(name, nextOpts, arg2);
    }
    return target(name, arg2, arg3);
  };

  const wrapped = ((name: string, arg2?: unknown, arg3?: unknown) =>
    invoke(testFn, name, arg2, arg3)) as unknown as TestFn;
  wrapped.only = (name?: string, arg2?: unknown, arg3?: unknown) => invoke(testFn.only, name ?? "", arg2, arg3);
  wrapped.skip = testFn.skip;
  wrapped.todo = testFn.todo;
  return wrapped;
}

function patchWriteFileSync(target: unknown): void {
  const fsTarget = target as WritableFsTarget | null | undefined;
  if (!fsTarget || typeof fsTarget.writeFileSync !== "function") return;
  const orig = fsTarget.writeFileSync;
  try {
    fsTarget.writeFileSync = function (this: unknown, file: fs.PathOrFileDescriptor, ...args: unknown[]): unknown {
      if (typeof file === "string") {
        try {
          fs.mkdirSync(path.dirname(file), { recursive: true });
        } catch {
          // Ignore mkdir failures (e.g. invalid path); orig writeFileSync will surface the real error.
        }
      }
      return orig.apply(this, [file, ...args]);
    };
  } catch {
    // Module namespace objects may be read-only depending on loader mode.
  }
}

/**
 * Installs Jest-compatible `node:test` globals (`describe`, `it`, `test`, lifecycle hooks, `expect`)
 * and patches `fs.writeFileSync` to auto-create parent directories during tests.
 */
export function installTestSetup(options: TestSetupOptions = {}): void {
  const { minTimeoutMs, enableJestFnShim = false, patchFsModules = false } = options;
  const globalsRecord = globalThis as unknown as Record<string, unknown>;

  globalsRecord["describe"] = nodeTest.describe;
  globalsRecord["it"] = wrapTest(nodeTest.it as unknown as TestFn, minTimeoutMs);
  globalsRecord["test"] = wrapTest(nodeTest.test as unknown as TestFn, minTimeoutMs);
  globalsRecord["before"] = wrapHook(nodeTest.before as unknown as HookFn, minTimeoutMs);
  globalsRecord["beforeAll"] = wrapHook(nodeTest.before as unknown as HookFn, minTimeoutMs);
  globalsRecord["after"] = wrapHook(nodeTest.after as unknown as HookFn, minTimeoutMs);
  globalsRecord["afterAll"] = wrapHook(nodeTest.after as unknown as HookFn, minTimeoutMs);
  globalsRecord["beforeEach"] = wrapHook(nodeTest.beforeEach as unknown as HookFn, minTimeoutMs);
  globalsRecord["afterEach"] = wrapHook(nodeTest.afterEach as unknown as HookFn, minTimeoutMs);
  globalsRecord["expect"] = expect;

  if (enableJestFnShim) {
    globalsRecord["jest"] = {
      fn: (impl?: (...args: unknown[]) => unknown): JestMockFn => {
        const mockFn = function (this: unknown, ...args: unknown[]): unknown {
          mockFn.mock.calls.push(args);
          if (impl) return impl.apply(this, args);
          return undefined;
        } as unknown as JestMockFn;
        mockFn._isMockFunction = true;
        mockFn.getMockName = () => "jest.fn()";
        mockFn.mock = { calls: [], instances: [], results: [] };
        return mockFn;
      },
    };
  }

  patchWriteFileSync(fs);
  if (patchFsModules) {
    patchWriteFileSync(fsModule);
    patchWriteFileSync(cjsFs);
    patchWriteFileSync(cjsFsModule);
  }
}
