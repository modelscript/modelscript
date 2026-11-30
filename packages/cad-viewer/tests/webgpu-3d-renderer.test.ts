// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GLProps } from "@react-three/fiber";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import * as THREE from "three";
import {
  createProgressiveCadRenderer,
  createR3fProgressiveGlFactory,
  is3dWebGpuSupported,
  type ProgressiveRendererLike,
} from "../src/webgpu-3d-renderer";

const origNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");

function restoreNavigator(): void {
  if (origNavigatorDescriptor) {
    Object.defineProperty(globalThis, "navigator", origNavigatorDescriptor);
  } else {
    delete (globalThis as Record<string, unknown>)["navigator"];
  }
}

async function withNavigator(mockNavigator: unknown, fn: () => Promise<void> | void): Promise<void> {
  Object.defineProperty(globalThis, "navigator", {
    value: mockNavigator,
    configurable: true,
    writable: true,
  });
  try {
    await fn();
  } finally {
    restoreNavigator();
  }
}

function createFakeCanvas(onGetContext?: (contextId: string) => void): HTMLCanvasElement {
  return {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
    getContext: (contextId: string) => {
      onGetContext?.(contextId);
      return null;
    },
    style: {},
    width: 640,
    height: 480,
  } as unknown as HTMLCanvasElement;
}

describe("@modelscript/cad-viewer webgpu-3d-renderer", () => {
  afterEach(() => {
    restoreNavigator();
  });

  it("is3dWebGpuSupported returns false without navigator.gpu and true with mock navigator.gpu", async () => {
    await withNavigator(undefined, () => {
      assert.equal(is3dWebGpuSupported(), false);
    });

    await withNavigator({}, () => {
      assert.equal(is3dWebGpuSupported(), false);
    });

    await withNavigator({ gpu: {} }, () => {
      assert.equal(is3dWebGpuSupported(), true);
    });
  });

  it("createProgressiveCadRenderer initializes WebGPURenderer, configures ACES Filmic tone mapping and shadows", async () => {
    const canvas = createFakeCanvas();
    const capturedOpts: Record<string, unknown>[] = [];
    let initCalls = 0;

    class MockWebGPURenderer implements ProgressiveRendererLike {
      toneMapping: THREE.ToneMapping = THREE.NoToneMapping;
      toneMappingExposure = 1;
      shadowMap = { enabled: false };

      constructor(opts: Record<string, unknown>) {
        capturedOpts.push(opts);
      }

      async init(): Promise<this> {
        initCalls += 1;
        return this;
      }

      render(): void {}
    }

    await withNavigator({ gpu: {} }, async () => {
      const result = await createProgressiveCadRenderer(canvas, {
        antialias: false,
        alpha: true,
        loadWebGpuModule: async () => ({ WebGPURenderer: MockWebGPURenderer }),
      });

      assert.equal(result.backend, "webgpu");
      assert.equal(initCalls, 1);
      assert.equal(capturedOpts.length, 1);
      assert.deepEqual(capturedOpts[0], {
        canvas,
        antialias: false,
        alpha: true,
      });
      assert.equal(result.renderer.toneMapping, THREE.ACESFilmicToneMapping);
      assert.equal(result.renderer.toneMappingExposure, 1.05);
      assert.equal(result.renderer.shadowMap.enabled, true);

      const customResult = await createProgressiveCadRenderer(canvas, {
        toneMappingExposure: 1.35,
        shadows: false,
        loadWebGpuModule: async () => ({ WebGPURenderer: MockWebGPURenderer }),
      });

      assert.equal(customResult.backend, "webgpu");
      assert.equal(initCalls, 2);
      assert.equal(customResult.renderer.toneMapping, THREE.ACESFilmicToneMapping);
      assert.equal(customResult.renderer.toneMappingExposure, 1.35);
      assert.equal(customResult.renderer.shadowMap.enabled, false);
    });
  });

  it("falls back to WebGLRenderer when loadWebGpuModule or init fails and propagates headless context error cleanly", async () => {
    const requestedContexts: string[] = [];
    const canvas = createFakeCanvas((contextId) => {
      requestedContexts.push(contextId);
    });

    await withNavigator({ gpu: {} }, async () => {
      await assert.rejects(
        () =>
          createProgressiveCadRenderer(canvas, {
            loadWebGpuModule: async () => {
              throw new Error("Simulated WebGPU module load failure");
            },
          }),
        /Error creating WebGL context/i,
      );
      assert.ok(
        requestedContexts.some((ctx) => ctx === "webgl2" || ctx === "webgl"),
        `Expected WebGLRenderer fallback to query webgl/webgl2 context, got: ${JSON.stringify(requestedContexts)}`,
      );

      requestedContexts.length = 0;
      class FailingInitWebGPURenderer implements ProgressiveRendererLike {
        toneMapping: THREE.ToneMapping = THREE.NoToneMapping;
        toneMappingExposure = 1;
        shadowMap = { enabled: false };
        async init(): Promise<this> {
          throw new Error("Simulated WebGPU adapter init failure");
        }
        render(): void {}
      }

      await assert.rejects(
        () =>
          createProgressiveCadRenderer(canvas, {
            loadWebGpuModule: async () => ({ WebGPURenderer: FailingInitWebGPURenderer }),
          }),
        /Error creating WebGL context/i,
      );
      assert.ok(
        requestedContexts.some((ctx) => ctx === "webgl2" || ctx === "webgl"),
        "Expected WebGLRenderer fallback after init() rejection",
      );
    });
  });

  it("skips WebGPU when preferWebGpu is false and enters WebGLRenderer fallback directly", async () => {
    let webGpuLoaderCalled = false;
    const requestedContexts: string[] = [];
    const canvas = createFakeCanvas((contextId) => {
      requestedContexts.push(contextId);
    });

    await withNavigator({ gpu: {} }, async () => {
      await assert.rejects(
        () =>
          createProgressiveCadRenderer(canvas, {
            preferWebGpu: false,
            loadWebGpuModule: async () => {
              webGpuLoaderCalled = true;
              throw new Error("Should not be called");
            },
          }),
        /Error creating WebGL context/i,
      );
      assert.equal(webGpuLoaderCalled, false);
      assert.ok(requestedContexts.some((ctx) => ctx === "webgl2" || ctx === "webgl"));
    });
  });

  it("createR3fProgressiveGlFactory is assignable to R3F Canvas gl prop and returns configured renderer", async () => {
    const canvas = createFakeCanvas();

    class MockWebGPURenderer implements ProgressiveRendererLike {
      toneMapping: THREE.ToneMapping = THREE.NoToneMapping;
      toneMappingExposure = 1;
      shadowMap = { enabled: false };
      initialized = false;

      async init(): Promise<this> {
        this.initialized = true;
        return this;
      }

      render(): void {}
    }

    const glFactory = createR3fProgressiveGlFactory({
      toneMappingExposure: 1.2,
      shadows: true,
      loadWebGpuModule: async () => ({ WebGPURenderer: MockWebGPURenderer }),
    });

    const typedForR3fCanvas: GLProps = glFactory;
    assert.equal(typeof typedForR3fCanvas, "function");

    await withNavigator({ gpu: {} }, async () => {
      const renderer = await glFactory({ canvas });
      assert.equal((renderer as MockWebGPURenderer).initialized, true);
      assert.equal(renderer.toneMapping, THREE.ACESFilmicToneMapping);
      assert.equal(renderer.toneMappingExposure, 1.2);
      assert.equal(renderer.shadowMap.enabled, true);
    });
  });
});
