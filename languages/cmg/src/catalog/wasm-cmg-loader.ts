// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createIsolatedWasmInstance,
  createMemoryViews,
  ensureMemoryCapacity,
  globalLibraryRegistry,
  type CachedMemoryViews,
} from "@modelscript/runtime";
import { getCmgStdLibWasmBytes } from "./cmg-std-lib-data.js";
import { ensureBuiltInCmgLibraryRegistered, lookupCmgModelSchema } from "./library-package-adapter.js";

const SLOT_STRIDE_BYTES = 2048;
const OFF_CON = 0x080;
const OFF_IO = 0x780;

export interface CmgModelConfig {
  modelType: string;
  id?: string | undefined;
  /** Positional parameter overrides matching schema order (or keyed map). */
  params?: number[] | Record<string, number> | undefined;
}

export interface CmgModelIO {
  pressure?: number | undefined;
  temperature?: number | undefined;
  sw?: number | undefined;
  sg?: number | undefined;
  bhp?: number | undefined;
  pMatrix?: number | undefined;
  pFracture?: number | undefined;
  dt?: number | undefined;
  mobility?: number | undefined;
  rateIn?: number | undefined;
  concentration?: number | undefined;
}

export interface CmgModelEvalOutput {
  out0: number;
  out1: number;
  out2: number;
  out3: number;
}

export interface CmgLinkedPhysicsInstance {
  id: string;
  modelType: string;
  archetypeId: number;
  init(io?: CmgModelIO): number;
  eval(io: CmgModelIO): CmgModelEvalOutput;
}

interface CmgWasmExports {
  memory: WebAssembly.Memory;
  cmgGetArenaBase(): number;
  cmgModelInit(archetypeId: number, slotPtr: number, conCount: number): number;
  cmgModelEval(archetypeId: number, slotPtr: number, conCount: number): number;
}

/**
 * Resolves the active `@modelscript/cmg-std-lib` `runtime.wasm` bytes from `globalLibraryRegistry`
 * (falling back to the zero-I/O pre-bundled payload).
 */
export function resolveCmgStdLibWasmBytes(): Uint8Array {
  ensureBuiltInCmgLibraryRegistered();
  for (const pkg of globalLibraryRegistry.getPackagesForLanguage("cmg")) {
    if (pkg.wasmBytes && pkg.wasmBytes.byteLength > 0) {
      return pkg.wasmBytes;
    }
  }
  return getCmgStdLibWasmBytes();
}

function writeIo(views: CachedMemoryViews, slotPtr: number, io: CmgModelIO): void {
  const base = (slotPtr + OFF_IO) >> 3;
  views.f64[base + 0] = io.pressure ?? io.pFracture ?? 22000.0;
  views.f64[base + 1] = io.temperature ?? 340.0;
  views.f64[base + 2] = io.sw ?? 0.2;
  views.f64[base + 3] = io.sg ?? 0.0;
  views.f64[base + 4] = io.bhp ?? io.pMatrix ?? 0.0;
  views.f64[base + 5] = io.dt ?? 0.0;
  views.f64[base + 6] = io.mobility ?? 1.0;
  views.f64[base + 7] = io.rateIn ?? io.concentration ?? 0.0;
}

function readOutput(views: CachedMemoryViews, slotPtr: number): CmgModelEvalOutput {
  const base = (slotPtr + OFF_IO) >> 3;
  return {
    out0: views.f64[base + 8] ?? 0,
    out1: views.f64[base + 9] ?? 0,
    out2: views.f64[base + 10] ?? 0,
    out3: views.f64[base + 11] ?? 0,
  };
}

/**
 * Instantiates a cleanroom AssemblyScript WASM runtime slot for a CMG reservoir physics model.
 */
export function instantiateCmgWasmModel(
  config: CmgModelConfig,
  wasmBytes?: Uint8Array,
): CmgLinkedPhysicsInstance | undefined {
  const schema = lookupCmgModelSchema(config.modelType);
  const archetypeId = typeof schema?.extra?.["archetypeId"] === "number" ? (schema.extra["archetypeId"] as number) : 0;
  if (!schema || archetypeId <= 0) return undefined;

  const bytes = wasmBytes ?? resolveCmgStdLibWasmBytes();
  const instance = createIsolatedWasmInstance(bytes);
  if (!instance) return undefined;

  const exports = instance.exports as unknown as CmgWasmExports;
  if (!exports.memory || typeof exports.cmgModelInit !== "function" || typeof exports.cmgModelEval !== "function") {
    return undefined;
  }

  const views = createMemoryViews(exports.memory);
  const slotPtr = exports.cmgGetArenaBase();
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
    init(io?: CmgModelIO): number {
      if (io) writeIo(views, slotPtr, io);
      return exports.cmgModelInit(archetypeId, slotPtr, conCount);
    },
    eval(io: CmgModelIO): CmgModelEvalOutput {
      writeIo(views, slotPtr, io);
      exports.cmgModelEval(archetypeId, slotPtr, conCount);
      return readOutput(views, slotPtr);
    },
  };
}
