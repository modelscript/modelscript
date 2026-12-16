// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createIsolatedWasmInstance,
  createMemoryViews,
  ensureMemoryCapacity,
  globalLibraryRegistry,
  type CachedMemoryViews,
} from "@modelscript/runtime";
import { ensureBuiltInTNavigatorLibraryRegistered, lookupTNavigatorModelSchema } from "./library-package-adapter.js";
import { getTnavigatorStdLibWasmBytes } from "./tnavigator-std-lib-data.js";

const SLOT_STRIDE_BYTES = 2048;
const OFF_CON = 0x080;
const OFF_IO = 0x780;

export interface TNavigatorModelConfig {
  modelType: string;
  id?: string | undefined;
  /** Positional parameter overrides matching schema order (or keyed map). */
  params?: number[] | Record<string, number> | undefined;
}

export interface TNavigatorModelIO {
  u?: number | undefined;
  simValue?: number | undefined;
  obsValue?: number | undefined;
  weight?: number | undefined;
  baseValue?: number | undefined;
  multiplier?: number | undefined;
  dt?: number | undefined;
  aux?: number | undefined;
}

export interface TNavigatorModelEvalOutput {
  out0: number;
  out1: number;
  out2: number;
  out3: number;
}

export interface TNavigatorLinkedModelInstance {
  id: string;
  modelType: string;
  archetypeId: number;
  init(io?: TNavigatorModelIO): number;
  eval(io: TNavigatorModelIO): TNavigatorModelEvalOutput;
}

interface TNavigatorWasmExports {
  memory: WebAssembly.Memory;
  tnavGetArenaBase(): number;
  tnavModelInit(archetypeId: number, slotPtr: number, conCount: number): number;
  tnavModelEval(archetypeId: number, slotPtr: number, conCount: number): number;
}

/**
 * Resolves the active `@modelscript/tnavigator-std-lib` `runtime.wasm` bytes from `globalLibraryRegistry`
 * (falling back to the zero-I/O pre-bundled payload).
 */
export function resolveTNavigatorStdLibWasmBytes(): Uint8Array {
  ensureBuiltInTNavigatorLibraryRegistered();
  for (const pkg of globalLibraryRegistry.getPackagesForLanguage("tnavigator")) {
    if (pkg.wasmBytes && pkg.wasmBytes.byteLength > 0) {
      return pkg.wasmBytes;
    }
  }
  return getTnavigatorStdLibWasmBytes();
}

function writeIo(views: CachedMemoryViews, slotPtr: number, io: TNavigatorModelIO): void {
  const base = (slotPtr + OFF_IO) >> 3;
  views.f64[base + 0] = io.u ?? 0.5;
  views.f64[base + 1] = io.simValue ?? 0.0;
  views.f64[base + 2] = io.obsValue ?? Number.NaN;
  views.f64[base + 3] = io.weight ?? Number.NaN;
  views.f64[base + 4] = io.baseValue ?? 0.0;
  views.f64[base + 5] = io.multiplier ?? 1.0;
  views.f64[base + 6] = io.dt ?? 0.0;
  views.f64[base + 7] = io.aux ?? 0.0;
}

function readOutput(views: CachedMemoryViews, slotPtr: number): TNavigatorModelEvalOutput {
  const base = (slotPtr + OFF_IO) >> 3;
  return {
    out0: views.f64[base + 8] ?? 0,
    out1: views.f64[base + 9] ?? 0,
    out2: views.f64[base + 10] ?? 0,
    out3: views.f64[base + 11] ?? 0,
  };
}

/**
 * Instantiates a cleanroom AssemblyScript WASM runtime slot for a tNavigator UQ/HM/Arithmetic model.
 */
export function instantiateTNavigatorWasmModel(
  config: TNavigatorModelConfig,
  wasmBytes?: Uint8Array,
): TNavigatorLinkedModelInstance | undefined {
  const schema = lookupTNavigatorModelSchema(config.modelType);
  const archetypeId = typeof schema?.extra?.["archetypeId"] === "number" ? (schema.extra["archetypeId"] as number) : 0;
  if (!schema || archetypeId <= 0) return undefined;

  const bytes = wasmBytes ?? resolveTNavigatorStdLibWasmBytes();
  const instance = createIsolatedWasmInstance(bytes);
  if (!instance) return undefined;

  const exports = instance.exports as unknown as TNavigatorWasmExports;
  if (!exports.memory || typeof exports.tnavModelInit !== "function" || typeof exports.tnavModelEval !== "function") {
    return undefined;
  }

  const views = createMemoryViews(exports.memory);
  const slotPtr = exports.tnavGetArenaBase();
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
    init(io?: TNavigatorModelIO): number {
      if (io) writeIo(views, slotPtr, io);
      return exports.tnavModelInit(archetypeId, slotPtr, conCount);
    },
    eval(io: TNavigatorModelIO): TNavigatorModelEvalOutput {
      writeIo(views, slotPtr, io);
      exports.tnavModelEval(archetypeId, slotPtr, conCount);
      return readOutput(views, slotPtr);
    },
  };
}
