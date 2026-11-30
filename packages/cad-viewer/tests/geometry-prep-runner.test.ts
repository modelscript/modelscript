// SPDX-License-Identifier: AGPL-3.0-or-later

import { sliceSectionContoursAtPlane } from "@modelscript/cad";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import * as THREE from "three";
import {
  disposeGeometryPrepWorker,
  extractCreaseEdgesAsync,
  hasActiveGeometryPrepWorker,
  registerBrowserGeometryPrepWorkerUrl,
  sliceSectionContoursAsync,
} from "../src/geometry-prep-runner";
import { extractCreaseEdgesFromBuffers, type GeometryPrepRequest } from "../src/geometry-prep.worker";
import { buildCleanCreaseEdgeGeometry } from "../src/HeroCadMaterials";

const origWorkerDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Worker");

function restoreWorkerGlobal(): void {
  if (origWorkerDescriptor) {
    Object.defineProperty(globalThis, "Worker", origWorkerDescriptor);
  } else {
    delete (globalThis as Record<string, unknown>)["Worker"];
  }
}

function makeBoxBuffers(): { positions: Float32Array; indices: Uint32Array; geo: THREE.BoxGeometry } {
  const geo = new THREE.BoxGeometry(2, 2, 2);
  const posAttr = geo.getAttribute("position");
  const idxAttr = geo.getIndex();
  assert.ok(posAttr && idxAttr);
  return {
    positions: new Float32Array(posAttr.array),
    indices: new Uint32Array(idxAttr.array),
    geo,
  };
}

describe("@modelscript/cad-viewer geometry-prep-runner", () => {
  afterEach(() => {
    disposeGeometryPrepWorker();
    registerBrowserGeometryPrepWorkerUrl(null);
    restoreWorkerGlobal();
  });

  it("extractCreaseEdgesAsync falls back synchronously in Node and extracts 12 sharp box edges (72 floats)", async () => {
    const { positions, indices, geo } = makeBoxBuffers();
    try {
      const edges = await extractCreaseEdgesAsync(positions, indices, 32);
      assert.equal(hasActiveGeometryPrepWorker(), false);
      assert.ok(edges instanceof Float32Array);
      assert.equal(edges.length, 72);

      // Every segment must have length 2 (box edge), not 2*sqrt(2) (face diagonal)
      for (let i = 0; i < edges.length; i += 6) {
        const len = Math.hypot(edges[i + 3]! - edges[i]!, edges[i + 4]! - edges[i + 1]!, edges[i + 5]! - edges[i + 2]!);
        assert.ok(Math.abs(len - 2) < 1e-5, `Expected box edge length 2, got ${len}`);
      }

      // Matches Three.js buildCleanCreaseEdgeGeometry output
      const threeEdges = buildCleanCreaseEdgeGeometry(geo, 32);
      const threeArr = new Float32Array(threeEdges.getAttribute("position").array);
      threeEdges.dispose();
      assert.deepEqual(edges, threeArr);

      // Non-indexed triangle soup also produces 12 sharp edges = 72 floats
      const nonIndexedGeo = geo.toNonIndexed();
      const nonIndexedPositions = new Float32Array(nonIndexedGeo.getAttribute("position").array);
      nonIndexedGeo.dispose();
      const nonIndexedEdges = await extractCreaseEdgesAsync(nonIndexedPositions, null, 32);
      assert.equal(nonIndexedEdges.length, 72);
    } finally {
      geo.dispose();
    }
  });

  it("sliceSectionContoursAsync slices planar cross-section contours synchronously in Node", async () => {
    const { positions, indices, geo } = makeBoxBuffers();
    try {
      const contours = await sliceSectionContoursAsync(positions, indices, [0, 1, 0], 0);
      assert.equal(hasActiveGeometryPrepWorker(), false);
      assert.ok(contours instanceof Float32Array);
      assert.ok(contours.length > 0);
      assert.equal(contours.length % 6, 0);

      for (let i = 0; i < contours.length; i += 3) {
        const x = contours[i]!;
        const y = contours[i + 1]!;
        const z = contours[i + 2]!;
        assert.ok(Math.abs(y) < 1e-5, `Contour point must lie on y=0 plane, got y=${y}`);
        assert.ok(
          Math.abs(Math.max(Math.abs(x), Math.abs(z)) - 1) < 1e-5,
          `Contour point (${x}, ${z}) must lie on unit box perimeter`,
        );
      }
    } finally {
      geo.dispose();
    }
  });

  it("round-trips crease extraction and section slicing via mock globalThis.Worker and cleans up via disposeGeometryPrepWorker", async () => {
    const constructed: Array<{ url: string | URL; options: unknown; terminated: boolean }> = [];
    const customUrl = "https://cdn.example.test/workers/geometry-prep.worker.js";

    class MockGeometryPrepWorker {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      private readonly record: { url: string | URL; options: unknown; terminated: boolean };

      constructor(url: string | URL, options?: unknown) {
        this.record = { url, options, terminated: false };
        constructed.push(this.record);
      }

      postMessage(req: GeometryPrepRequest): void {
        queueMicrotask(() => {
          const result =
            req.kind === "crease-edges"
              ? extractCreaseEdgesFromBuffers(req.positions, req.indices, req.thresholdDeg)
              : new Float32Array(sliceSectionContoursAtPlane(req.positions, req.indices, req.normal, req.constant));
          this.onmessage?.({
            data: {
              id: req.id,
              result,
            },
          });
        });
      }

      terminate(): void {
        this.record.terminated = true;
      }
    }

    Object.defineProperty(globalThis, "Worker", {
      value: MockGeometryPrepWorker,
      configurable: true,
      writable: true,
    });

    const { positions, indices, geo } = makeBoxBuffers();
    try {
      registerBrowserGeometryPrepWorkerUrl(customUrl);
      assert.equal(hasActiveGeometryPrepWorker(), false);

      const edges = await extractCreaseEdgesAsync(positions, indices, 32);
      assert.equal(constructed.length, 1);
      assert.equal(constructed[0]!.url, customUrl);
      assert.deepEqual(constructed[0]!.options, { type: "module" });
      assert.equal(hasActiveGeometryPrepWorker(), true);
      assert.equal(edges.length, 72);

      // Second request (section slicing) reuses the pooled worker
      const contours = await sliceSectionContoursAsync(positions, indices, [0, 1, 0], 0);
      assert.equal(constructed.length, 1);
      assert.ok(contours.length > 0);
      assert.equal(contours.length % 6, 0);

      disposeGeometryPrepWorker();
      assert.equal(hasActiveGeometryPrepWorker(), false);
      assert.equal(constructed[0]!.terminated, true);
    } finally {
      geo.dispose();
    }
  });

  it("uses sibling ./geometry-prep.worker.js URL by default and falls back synchronously on Worker failure", async () => {
    const urls: Array<string | URL> = [];

    class FailingMockWorker {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;

      constructor(url: string | URL) {
        urls.push(url);
      }

      postMessage(): void {
        queueMicrotask(() => {
          this.onerror?.({ message: "Simulated worker crash" });
        });
      }

      terminate(): void {}
    }

    Object.defineProperty(globalThis, "Worker", {
      value: FailingMockWorker,
      configurable: true,
      writable: true,
    });

    const { positions, indices, geo } = makeBoxBuffers();
    try {
      registerBrowserGeometryPrepWorkerUrl(null);
      const edges = await extractCreaseEdgesAsync(positions, indices, 32);
      assert.equal(urls.length, 1);
      assert.ok(String(urls[0]).endsWith("/geometry-prep.worker.js"));
      assert.equal(hasActiveGeometryPrepWorker(), false);
      assert.equal(edges.length, 72);

      const contours = await sliceSectionContoursAsync(positions, indices, [1, 0, 0], 0);
      assert.ok(contours.length > 0);
      assert.equal(contours.length % 6, 0);
    } finally {
      geo.dispose();
    }
  });
});
