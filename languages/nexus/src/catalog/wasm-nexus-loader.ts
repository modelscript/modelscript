// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createIsolatedWasmInstance,
  createMemoryViews,
  ensureMemoryCapacity,
  globalLibraryRegistry,
  type CachedMemoryViews,
} from "@modelscript/runtime";
import { ensureBuiltInNexusLibraryRegistered, lookupNexusModelSchema } from "./library-package-adapter.js";
import { getNexusStdLibWasmBytes } from "./nexus-std-lib-data.js";

const SLOT_STRIDE_BYTES = 2048;
const OFF_CON = 0x080;
const OFF_IO = 0x780;

export interface NexusModelConfig {
  modelType: string;
  id?: string | undefined;
  /** Positional parameter overrides matching schema order (or keyed map). */
  params?: number[] | Record<string, number> | undefined;
}

export interface NexusModelIO {
  io0?: number | undefined;
  io1?: number | undefined;
  io2?: number | undefined;
  io3?: number | undefined;
  io4?: number | undefined;
  io5?: number | undefined;
  io6?: number | undefined;
  io7?: number | undefined;
  // Semantic aliases for Beggs-Brill, Gilbert Choke, and Nodal Residual
  pIn?: number | undefined;
  pUp?: number | undefined;
  pNode?: number | undefined;
  pressure?: number | undefined;
  qLiquid?: number | undefined;
  pDown?: number | undefined;
  pIn1?: number | undefined;
  qGas?: number | undefined;
  glr?: number | undefined;
  pIn2?: number | undefined;
  waterCut?: number | undefined;
  pOut?: number | undefined;
  qExt?: number | undefined;
}

export interface NexusModelEvalOutput {
  out0: number;
  out1: number;
  out2: number;
  out3: number;
}

export interface NexusLinkedPhysicsInstance {
  id: string;
  modelType: string;
  archetypeId: number;
  init(io?: NexusModelIO): number;
  eval(io: NexusModelIO): NexusModelEvalOutput;
}

interface NexusWasmExports {
  memory: WebAssembly.Memory;
  nxGetArenaBase(): number;
  nxModelInit(archetypeId: number, slotPtr: number, conCount: number): number;
  nxModelEval(archetypeId: number, slotPtr: number, conCount: number): number;
}

/**
 * Resolves the active `@modelscript/nexus-std-lib` `runtime.wasm` bytes from `globalLibraryRegistry`
 * (falling back to the zero-I/O pre-bundled payload).
 */
export function resolveNexusStdLibWasmBytes(): Uint8Array {
  ensureBuiltInNexusLibraryRegistered();
  for (const pkg of globalLibraryRegistry.getPackagesForLanguage("nexus")) {
    if (pkg.wasmBytes && pkg.wasmBytes.byteLength > 0) {
      return pkg.wasmBytes;
    }
  }
  return getNexusStdLibWasmBytes();
}

function writeIo(views: CachedMemoryViews, slotPtr: number, io: NexusModelIO): void {
  const base = (slotPtr + OFF_IO) >> 3;
  views.f64[base + 0] = io.io0 ?? io.pIn ?? io.pUp ?? io.pNode ?? io.pressure ?? 1500.0;
  views.f64[base + 1] = io.io1 ?? io.qLiquid ?? io.pDown ?? io.pIn1 ?? 1000.0;
  views.f64[base + 2] = io.io2 ?? io.qGas ?? io.glr ?? io.pIn2 ?? 0.0;
  views.f64[base + 3] = io.io3 ?? io.waterCut ?? io.pOut ?? 0.0;
  views.f64[base + 4] = io.io4 ?? io.qExt ?? 0.0;
  views.f64[base + 5] = io.io5 ?? 0.0;
  views.f64[base + 6] = io.io6 ?? 0.0;
  views.f64[base + 7] = io.io7 ?? 0.0;
}

function readOutput(views: CachedMemoryViews, slotPtr: number): NexusModelEvalOutput {
  const base = (slotPtr + OFF_IO) >> 3;
  return {
    out0: views.f64[base + 8] ?? 0,
    out1: views.f64[base + 9] ?? 0,
    out2: views.f64[base + 10] ?? 0,
    out3: views.f64[base + 11] ?? 0,
  };
}

/**
 * Instantiates a cleanroom AssemblyScript WASM runtime slot for a Nexus surface physics model.
 */
export function instantiateNexusWasmModel(
  config: NexusModelConfig,
  wasmBytes?: Uint8Array,
): NexusLinkedPhysicsInstance | undefined {
  const schema = lookupNexusModelSchema(config.modelType);
  const archetypeId = typeof schema?.extra?.["archetypeId"] === "number" ? (schema.extra["archetypeId"] as number) : 0;
  if (!schema || archetypeId <= 0) return undefined;

  const bytes = wasmBytes ?? resolveNexusStdLibWasmBytes();
  const instance = createIsolatedWasmInstance(bytes);
  if (!instance) return undefined;

  const exports = instance.exports as unknown as NexusWasmExports;
  if (!exports.memory || typeof exports.nxModelInit !== "function" || typeof exports.nxModelEval !== "function") {
    return undefined;
  }

  const views = createMemoryViews(exports.memory);
  const slotPtr = exports.nxGetArenaBase();
  ensureMemoryCapacity(views, slotPtr + SLOT_STRIDE_BYTES);

  const conBase = (slotPtr + OFF_CON) >> 3;
  const positional = Array.isArray(config.params) ? config.params : undefined;
  const keyed = config.params && !Array.isArray(config.params) ? config.params : undefined;
  const conCount = Math.max(schema.parameters.length, positional?.length ?? 0);

  for (let i = 0; i < conCount; i++) {
    const paramSpec = schema.parameters[i];
    const override = positional ? positional[i] : paramSpec ? keyed?.[paramSpec.key] : undefined;
    const defaultVal = paramSpec?.defaultValue;
    views.f64[conBase + i] =
      override !== undefined && Number.isFinite(override)
        ? override
        : typeof defaultVal === "number"
          ? defaultVal
          : 0.0;
  }

  return {
    id: config.id ?? schema.name,
    modelType: schema.name,
    archetypeId,
    init(io?: NexusModelIO): number {
      if (io) writeIo(views, slotPtr, io);
      return exports.nxModelInit(archetypeId, slotPtr, conCount);
    },
    eval(io: NexusModelIO): NexusModelEvalOutput {
      writeIo(views, slotPtr, io);
      exports.nxModelEval(archetypeId, slotPtr, conCount);
      return readOutput(views, slotPtr);
    },
  };
}
