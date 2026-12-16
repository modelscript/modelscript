// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createIsolatedWasmInstance,
  createMemoryViews,
  ensureMemoryCapacity,
  globalLibraryRegistry,
  type CachedMemoryViews,
} from "@modelscript/runtime";
import { getIntersectStdLibWasmBytes } from "./intersect-std-lib-data.js";
import { ensureBuiltInIntersectLibraryRegistered, lookupIntersectModelSchema } from "./library-package-adapter.js";

const SLOT_STRIDE_BYTES = 2048;
const OFF_CON = 0x080;
const OFF_IO = 0x780;

export interface IntersectModelConfig {
  modelType: string;
  id?: string | undefined;
  /** Positional parameter overrides matching schema order (or keyed map). */
  params?: number[] | Record<string, number> | undefined;
}

export interface IntersectModelIO {
  pressure?: number | undefined;
  bhp?: number | undefined;
  mobility?: number | undefined;
  rateIn?: number | undefined;
  waterCut?: number | undefined;
  gor?: number | undefined;
  thp?: number | undefined;
  dt?: number | undefined;
}

export interface IntersectModelEvalOutput {
  out0: number;
  out1: number;
  out2: number;
  out3: number;
}

export interface IntersectLinkedPhysicsInstance {
  id: string;
  modelType: string;
  archetypeId: number;
  init(io?: IntersectModelIO): number;
  eval(io: IntersectModelIO): IntersectModelEvalOutput;
}

interface IntersectWasmExports {
  memory: WebAssembly.Memory;
  ixGetArenaBase(): number;
  ixModelInit(archetypeId: number, slotPtr: number, conCount: number): number;
  ixModelEval(archetypeId: number, slotPtr: number, conCount: number): number;
}

/**
 * Resolves the active `@modelscript/intersect-std-lib` `runtime.wasm` bytes from `globalLibraryRegistry`
 * (falling back to the zero-I/O pre-bundled payload).
 */
export function resolveIntersectStdLibWasmBytes(): Uint8Array {
  ensureBuiltInIntersectLibraryRegistered();
  for (const pkg of globalLibraryRegistry.getPackagesForLanguage("intersect")) {
    if (pkg.wasmBytes && pkg.wasmBytes.byteLength > 0) {
      return pkg.wasmBytes;
    }
  }
  return getIntersectStdLibWasmBytes();
}

function writeIo(views: CachedMemoryViews, slotPtr: number, io: IntersectModelIO): void {
  const base = (slotPtr + OFF_IO) >> 3;
  views.f64[base + 0] = io.pressure ?? 3000.0;
  views.f64[base + 1] = io.bhp ?? 2000.0;
  views.f64[base + 2] = io.mobility ?? 1.0;
  views.f64[base + 3] = io.rateIn ?? 1000.0;
  views.f64[base + 4] = io.waterCut ?? 0.0;
  views.f64[base + 5] = io.gor ?? 500.0;
  views.f64[base + 6] = io.thp ?? 200.0;
  views.f64[base + 7] = io.dt ?? 0.0;
}

function readOutput(views: CachedMemoryViews, slotPtr: number): IntersectModelEvalOutput {
  const base = (slotPtr + OFF_IO) >> 3;
  return {
    out0: views.f64[base + 8] ?? 0,
    out1: views.f64[base + 9] ?? 0,
    out2: views.f64[base + 10] ?? 0,
    out3: views.f64[base + 11] ?? 0,
  };
}

/**
 * Instantiates a cleanroom AssemblyScript WASM runtime slot for an INTERSECT physics/FM model.
 */
export function instantiateIntersectWasmModel(
  config: IntersectModelConfig,
  wasmBytes?: Uint8Array,
): IntersectLinkedPhysicsInstance | undefined {
  const schema = lookupIntersectModelSchema(config.modelType);
  const archetypeId = typeof schema?.extra?.["archetypeId"] === "number" ? (schema.extra["archetypeId"] as number) : 0;
  if (!schema || archetypeId <= 0) return undefined;

  const bytes = wasmBytes ?? resolveIntersectStdLibWasmBytes();
  const instance = createIsolatedWasmInstance(bytes);
  if (!instance) return undefined;

  const exports = instance.exports as unknown as IntersectWasmExports;
  if (!exports.memory || typeof exports.ixModelInit !== "function" || typeof exports.ixModelEval !== "function") {
    return undefined;
  }

  const views = createMemoryViews(exports.memory);
  const slotPtr = exports.ixGetArenaBase();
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
    init(io?: IntersectModelIO): number {
      if (io) writeIo(views, slotPtr, io);
      return exports.ixModelInit(archetypeId, slotPtr, conCount);
    },
    eval(io: IntersectModelIO): IntersectModelEvalOutput {
      writeIo(views, slotPtr, io);
      exports.ixModelEval(archetypeId, slotPtr, conCount);
      return readOutput(views, slotPtr);
    },
  };
}
