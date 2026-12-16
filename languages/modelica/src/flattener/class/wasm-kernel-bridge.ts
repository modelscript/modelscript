// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Legacy WASM kernel bridge compatibility shim.
 *
 * The WIP AssemblyScript flattener (`assembly/flattener.ts`) has been retired in favor
 * of the canonical TypeScript arena flattener and the opt-in `@modelscript/compiler` (`msx`)
 * Modelica compiler engine. Calls requesting `wasm`, `hybrid`, or `diff` backends route
 * cleanly to the TypeScript flattener.
 */

import type { DAEBuilder, SymbolId } from "@modelscript/runtime";
import type { WasmBailInfo } from "../support/wasm-bail-reasons.js";
import type { ClassFlattenerContext, CstNodeLike, WasmDiffStats } from "./types.js";

export interface WasmKernelFlattenParams {
  ctx: ClassFlattenerContext;
  rootClassId: SymbolId;
  dae: DAEBuilder;
  cachedArena?: DAEBuilder | null | undefined;
  classCst: CstNodeLike | null;
  wasmExports: ConstructorParameters<typeof DAEBuilder>[0] | undefined;
  rootName: string;
  specKind: string | null;
  rawKind: string;
  isOldInst: boolean;
}

export interface WasmKernelFlattenResult {
  dae: DAEBuilder;
  flattenedInWasm: boolean;
  wasmBail: WasmBailInfo | null;
  wasmDiffStats: WasmDiffStats | null;
  earlyReturn: boolean;
}

/**
 * Compatibility entrypoint that routes all legacy flattener backend modes
 * (`ts`, `wasm`, `hybrid`, `diff`) to the canonical TypeScript flattener.
 */
export function tryFlattenWithWasmKernel(params: WasmKernelFlattenParams): WasmKernelFlattenResult {
  return {
    dae: params.dae,
    flattenedInWasm: false,
    wasmBail: null,
    wasmDiffStats: null,
    earlyReturn: false,
  };
}
