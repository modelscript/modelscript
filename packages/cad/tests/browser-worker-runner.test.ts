// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  disposeCadWorker,
  evaluateSolidAsync,
  hasActiveCadWorker,
  registerBrowserCadWorkerUrl,
} from "../src/cad-worker-runner.js";
import { ManifoldWorker } from "../src/manifold-worker.js";
import { SolidKind, type BoxSolid } from "../src/types.js";

const SAMPLE_BOX: BoxSolid = {
  kind: SolidKind.Box,
  width: 2,
  height: 3,
  depth: 4,
};

const origWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
const origWorkerDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Worker");

function restoreGlobals(): void {
  if (origWindowDescriptor) {
    Object.defineProperty(globalThis, "window", origWindowDescriptor);
  } else {
    delete (globalThis as Record<string, unknown>)["window"];
  }
  if (origWorkerDescriptor) {
    Object.defineProperty(globalThis, "Worker", origWorkerDescriptor);
  } else {
    delete (globalThis as Record<string, unknown>)["Worker"];
  }
}

describe("@modelscript/cad browser cad-worker-runner", () => {
  afterEach(async () => {
    await disposeCadWorker();
    registerBrowserCadWorkerUrl(null);
    restoreGlobals();
  });

  it("falls back to synchronous ManifoldWorker.evaluateSolid when module Worker creation is blocked", async () => {
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });
    Object.defineProperty(globalThis, "Worker", {
      value: class BlockedWorker {
        constructor() {
          throw new Error("Blocked by Content-Security-Policy");
        }
      },
      configurable: true,
      writable: true,
    });

    const expected = ManifoldWorker.evaluateSolid(SAMPLE_BOX);
    const mesh = await evaluateSolidAsync(SAMPLE_BOX);

    assert.equal(hasActiveCadWorker(), false);
    assert.ok(mesh.vertices instanceof Float32Array);
    assert.ok(mesh.indices instanceof Uint32Array);
    assert.equal(mesh.vertices.length, expected.vertices.length);
    assert.equal(mesh.indices.length, expected.indices.length);
  });

  it("falls back to synchronous evaluation when browser Worker emits an error event", async () => {
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });
    Object.defineProperty(globalThis, "Worker", {
      value: class FailingWorker {
        onmessage: ((ev: unknown) => void) | null = null;
        onerror: ((ev: unknown) => void) | null = null;
        postMessage(): void {
          queueMicrotask(() => {
            this.onerror?.({ message: "Worker script failed to load" });
          });
        }
        terminate(): void {}
      },
      configurable: true,
      writable: true,
    });

    const expected = ManifoldWorker.evaluateSolid(SAMPLE_BOX);
    const mesh = await evaluateSolidAsync(SAMPLE_BOX);

    assert.equal(hasActiveCadWorker(), false);
    assert.equal(mesh.vertices.length, expected.vertices.length);
    assert.equal(mesh.indices.length, expected.indices.length);
  });

  it("round-trips evaluation through globalThis.Worker with registerBrowserCadWorkerUrl and cleans up via disposeCadWorker", async () => {
    const constructed: Array<{ url: string | URL; options: unknown; terminated: boolean }> = [];
    const customUrl = "https://cdn.example.test/workers/manifold-thread.js";

    class MockBrowserWorker {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      private readonly record: { url: string | URL; options: unknown; terminated: boolean };

      constructor(url: string | URL, options?: unknown) {
        this.record = { url, options, terminated: false };
        constructed.push(this.record);
      }

      postMessage(payload: { id: number; solid: BoxSolid }): void {
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              id: payload.id,
              mesh: {
                vertices: [1, 2, 3, 4, 5, 6, 7, 8, 9],
                indices: [0, 1, 2],
                normals: [0, 0, 1, 0, 0, 1, 0, 0, 1],
                faceTagIndices: [0],
                tags: [],
              },
            },
          });
        });
      }

      terminate(): void {
        this.record.terminated = true;
      }
    }

    Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });
    Object.defineProperty(globalThis, "Worker", {
      value: MockBrowserWorker,
      configurable: true,
      writable: true,
    });

    registerBrowserCadWorkerUrl(customUrl);
    assert.equal(hasActiveCadWorker(), false);

    const mesh = await evaluateSolidAsync(SAMPLE_BOX);

    assert.equal(constructed.length, 1);
    assert.equal(constructed[0]!.url, customUrl);
    assert.deepEqual(constructed[0]!.options, { type: "module" });
    assert.equal(hasActiveCadWorker(), true);

    assert.ok(mesh.vertices instanceof Float32Array);
    assert.ok(mesh.indices instanceof Uint32Array);
    assert.ok(mesh.normals instanceof Float32Array);
    assert.ok(mesh.faceTagIndices instanceof Uint32Array);
    assert.deepEqual(Array.from(mesh.vertices), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(Array.from(mesh.indices), [0, 1, 2]);

    // Second call reuses the pooled browser worker
    await evaluateSolidAsync(SAMPLE_BOX);
    assert.equal(constructed.length, 1);

    await disposeCadWorker();
    assert.equal(hasActiveCadWorker(), false);
    assert.equal(constructed[0]!.terminated, true);
  });

  it("uses sibling ./manifold-thread.js URL when custom URL is reset to null", async () => {
    const urls: Array<string | URL> = [];

    class DefaultUrlMockWorker {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;

      constructor(url: string | URL) {
        urls.push(url);
      }

      postMessage(payload: { id: number }): void {
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              id: payload.id,
              mesh: ManifoldWorker.evaluateSolid(SAMPLE_BOX),
            },
          });
        });
      }

      terminate(): void {}
    }

    Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });
    Object.defineProperty(globalThis, "Worker", {
      value: DefaultUrlMockWorker,
      configurable: true,
      writable: true,
    });

    registerBrowserCadWorkerUrl(null);
    await evaluateSolidAsync(SAMPLE_BOX);

    assert.equal(urls.length, 1);
    assert.ok(String(urls[0]).endsWith("/manifold-thread.js"));
  });
});
