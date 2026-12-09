// SPDX-License-Identifier: AGPL-3.0-or-later

import * as THREE from "three";

/**
 * Minimal structural interface satisfied by Three.js `WebGPURenderer` and
 * compatible progressive renderer mocks, while remaining assignable to R3F's
 * `Renderer` contract.
 */
export interface ProgressiveRendererLike {
  init(): Promise<unknown>;
  toneMapping: THREE.ToneMapping;
  toneMappingExposure: number;
  shadowMap: {
    enabled: boolean;
  };
  render(scene: THREE.Scene, camera: THREE.Camera): unknown;
  dispose?: () => void;
  setSize?: (width: number, height: number, updateStyle?: boolean) => void;
  setPixelRatio?: (value?: number) => void;
  domElement?: HTMLCanvasElement | OffscreenCanvas;
}

export interface ProgressiveCadRendererOptions {
  preferWebGpu?: boolean | undefined;
  antialias?: boolean | undefined;
  alpha?: boolean | undefined;
  preserveDrawingBuffer?: boolean | undefined;
  powerPreference?: WebGLPowerPreference | undefined;
  toneMapping?: THREE.ToneMapping | undefined;
  toneMappingExposure?: number | undefined;
  shadows?: boolean | undefined;
  loadWebGpuModule?:
    | (() => Promise<{
        WebGPURenderer: new (opts: Record<string, unknown>) => ProgressiveRendererLike;
      }>)
    | undefined;
}

export interface ProgressiveCadRendererResult {
  renderer: THREE.WebGLRenderer | ProgressiveRendererLike;
  backend: "webgpu" | "webgl";
}

type R3fCanvasTarget = NonNullable<THREE.WebGLRendererParameters["canvas"]>;

export type ProgressiveGlFactory = (props: {
  canvas: R3fCanvasTarget;
}) => Promise<THREE.WebGLRenderer | ProgressiveRendererLike>;

/**
 * Returns `true` when the runtime exposes `navigator.gpu` for WebGPU 3D rendering.
 */
export function is3dWebGpuSupported(): boolean {
  return typeof navigator !== "undefined" && Boolean((navigator as { gpu?: unknown }).gpu);
}

function configureCadRenderer(
  renderer: THREE.WebGLRenderer | ProgressiveRendererLike,
  toneMapping: THREE.ToneMapping,
  toneMappingExposure: number,
  shadows: boolean,
): void {
  renderer.toneMapping = toneMapping;
  renderer.toneMappingExposure = toneMappingExposure;
  renderer.shadowMap.enabled = shadows;
}

/**
 * Progressively initializes a Three.js `WebGPURenderer` when `navigator.gpu` is
 * available and `preferWebGpu !== false`, automatically falling back to
 * `THREE.WebGLRenderer` on unsupported environments or WebGPU init failures.
 */
export async function createProgressiveCadRenderer(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  options?: ProgressiveCadRendererOptions,
): Promise<ProgressiveCadRendererResult> {
  const antialias = options?.antialias ?? true;
  const alpha = options?.alpha ?? false;
  const preserveDrawingBuffer = options?.preserveDrawingBuffer ?? false;
  const powerPreference = options?.powerPreference ?? "high-performance";
  const toneMapping = options?.toneMapping ?? THREE.ACESFilmicToneMapping;
  const toneMappingExposure = options?.toneMappingExposure ?? 1.05;
  const shadows = options?.shadows ?? true;

  if (options?.preferWebGpu !== false && is3dWebGpuSupported()) {
    try {
      const renderer: ProgressiveRendererLike = options?.loadWebGpuModule
        ? new (await options.loadWebGpuModule()).WebGPURenderer({
            canvas,
            antialias,
            alpha,
          })
        : new (await import("three/webgpu")).WebGPURenderer({
            canvas,
            antialias,
            alpha,
          });
      await renderer.init();
      configureCadRenderer(renderer, toneMapping, toneMappingExposure, shadows);
      return { renderer, backend: "webgpu" };
    } catch {
      // Fall back to WebGL2 below when WebGPU adapter/module initialization fails.
    }
  }

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias,
    alpha,
    preserveDrawingBuffer,
    powerPreference,
  });
  configureCadRenderer(renderer, toneMapping, toneMappingExposure, shadows);
  return { renderer, backend: "webgl" };
}

/**
 * Returns an async `@react-three/fiber` `<Canvas gl={...}>` factory that
 * progressively boots `WebGPURenderer` and falls back to `WebGLRenderer`.
 */
export function createR3fProgressiveGlFactory(options?: ProgressiveCadRendererOptions): ProgressiveGlFactory {
  return async (props) => {
    const { renderer } = await createProgressiveCadRenderer(
      props.canvas as HTMLCanvasElement | OffscreenCanvas,
      options,
    );
    return renderer;
  };
}
