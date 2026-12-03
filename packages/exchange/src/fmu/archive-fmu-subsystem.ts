// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Universal FMU Archive Subsystem Loader & Executor.
 *
 * Inspects an `.fmu` ZIP archive and executes it directly in-process / in-browser
 * using the following strict priority order:
 *   1. WebAssembly (`binaries/wasm<arch>/*.wasm` or `resources/*.wasm`)
 *   2. JavaScript (`resources/model.js`, `binaries/js/*.js`, or `resources/*.js`)
 *   3. Native binary (`binaries/<platform>/*.dll`, `*.so`, `*.dylib`) via Wasm-Machina (`UniversalBinaryRunner`)
 *   4. Fallback (`DefaultFmuSubsystem` seeded with `modelDescription.xml` start values)
 *
 * Zero Node-only dependencies — safe for Browser, Web Worker, and Node.js.
 */

import { DefaultFmuSubsystem, type FmuInstanceMetadata, type FmuSubsystem } from "@modelscript/runtime";
import { readZipEntries, readZipEntry, readZipTextEntry } from "@modelscript/runtime/wasm_container.js";
import { type FmiModelDescription, parseModelDescription } from "./model-description.js";
import { UniversalBinaryRunner, type UniversalRunnerVariable } from "./pe-emulator/universal-runner.js";

export type FmuExecutionBackend = "wasm" | "js" | "machina-pe" | "machina-elf" | "machina-macho" | "fallback";

export interface ArchiveFmuSubsystem extends FmuSubsystem {
  readonly backend: FmuExecutionBackend;
  readonly fmiVersion: string;
  readonly description: FmiModelDescription;
  setParameter?(name: string, value: number): void;
}

export interface DetectedFmuBackend {
  backend: FmuExecutionBackend;
  entryPath?: string | undefined;
}

function normalizeZipPath(path: string): string {
  return path.replace(/^[./\\]+/, "").replace(/\\/g, "/");
}

function findEntryCaseInsensitive(
  entries: { name: string; isDirectory?: boolean }[],
  candidate: string,
): string | null {
  const norm = normalizeZipPath(candidate).toLowerCase();
  for (const e of entries) {
    if (e.isDirectory) continue;
    if (normalizeZipPath(e.name).toLowerCase() === norm) {
      return e.name;
    }
  }
  return null;
}

function findFirstMatchingEntry(
  entries: { name: string; isDirectory?: boolean }[],
  predicate: (lowerNormPath: string) => boolean,
): string | null {
  for (const e of entries) {
    if (e.isDirectory) continue;
    const norm = normalizeZipPath(e.name).toLowerCase();
    if (predicate(norm)) return e.name;
  }
  return null;
}

/**
 * Inspects an `.fmu` archive's entries and selects the highest-priority execution backend:
 * WASM -> JS -> Native binary (PE / ELF / Mach-O via Wasm-Machina) -> Fallback.
 */
export function detectFmuArchiveBackend(fmuBytes: Uint8Array): DetectedFmuBackend {
  const entries = readZipEntries(fmuBytes);
  if (entries.length === 0) {
    return { backend: "fallback" };
  }

  // 1. Prefer WebAssembly binaries
  const wasmPriorityPrefixes = [
    "binaries/wasm32/",
    "binaries/wasm32-unknown-unknown/",
    "binaries/wasm32-wasi/",
    "binaries/wasm64/",
  ];
  for (const prefix of wasmPriorityPrefixes) {
    const hit = findFirstMatchingEntry(entries, (p) => p.startsWith(prefix) && p.endsWith(".wasm"));
    if (hit) return { backend: "wasm", entryPath: hit };
  }
  const anyWasmBin = findFirstMatchingEntry(
    entries,
    (p) => (p.startsWith("binaries/wasm") || p.startsWith("resources/")) && p.endsWith(".wasm"),
  );
  if (anyWasmBin) return { backend: "wasm", entryPath: anyWasmBin };

  // 2. Prefer JavaScript implementations
  const modelJs = findEntryCaseInsensitive(entries, "resources/model.js");
  if (modelJs) return { backend: "js", entryPath: modelJs };
  const jsBin = findFirstMatchingEntry(entries, (p) => p.startsWith("binaries/js/") && p.endsWith(".js"));
  if (jsBin) return { backend: "js", entryPath: jsBin };
  const wasmGlueJs = findFirstMatchingEntry(entries, (p) => p.startsWith("binaries/wasm") && p.endsWith(".js"));
  if (wasmGlueJs) return { backend: "js", entryPath: wasmGlueJs };
  const resourceJs = findFirstMatchingEntry(
    entries,
    (p) => p.startsWith("resources/") && p.endsWith(".js") && !p.endsWith(".min.js.map"),
  );
  if (resourceJs) return { backend: "js", entryPath: resourceJs };

  // 3. Fall back to native binaries executed in Wasm-Machina (FMI 3.0 tuples first, then FMI 2.0)
  const pePrefixes = ["binaries/x86_64-windows/", "binaries/win64/", "binaries/x86-windows/", "binaries/win32/"];
  for (const prefix of pePrefixes) {
    const hit = findFirstMatchingEntry(entries, (p) => p.startsWith(prefix) && p.endsWith(".dll"));
    if (hit) return { backend: "machina-pe", entryPath: hit };
  }

  const elfPrefixes = [
    "binaries/x86_64-linux/",
    "binaries/linux64/",
    "binaries/aarch64-linux/",
    "binaries/x86-linux/",
    "binaries/linux32/",
  ];
  for (const prefix of elfPrefixes) {
    const hit = findFirstMatchingEntry(entries, (p) => p.startsWith(prefix) && p.endsWith(".so"));
    if (hit) return { backend: "machina-elf", entryPath: hit };
  }

  const machoPrefixes = ["binaries/aarch64-darwin/", "binaries/x86_64-darwin/", "binaries/darwin64/"];
  for (const prefix of machoPrefixes) {
    const hit = findFirstMatchingEntry(entries, (p) => p.startsWith(prefix) && p.endsWith(".dylib"));
    if (hit) return { backend: "machina-macho", entryPath: hit };
  }

  // Catch-all for any native binary inside binaries/
  const anyDll = findFirstMatchingEntry(entries, (p) => p.startsWith("binaries/") && p.endsWith(".dll"));
  if (anyDll) return { backend: "machina-pe", entryPath: anyDll };
  const anySo = findFirstMatchingEntry(entries, (p) => p.startsWith("binaries/") && p.endsWith(".so"));
  if (anySo) return { backend: "machina-elf", entryPath: anySo };
  const anyDylib = findFirstMatchingEntry(entries, (p) => p.startsWith("binaries/") && p.endsWith(".dylib"));
  if (anyDylib) return { backend: "machina-macho", entryPath: anyDylib };

  return { backend: "fallback" };
}

function extractIoLists(desc: FmiModelDescription, instanceMeta?: Partial<FmuInstanceMetadata>) {
  const inputs: string[] = [];
  const outputs: string[] = [];
  const parameters: string[] = [];
  const vrByName = new Map<string, number>();
  const startByName = new Map<string, number>();

  for (const v of desc.variables) {
    vrByName.set(v.name, v.valueReference);
    if (typeof v.start === "number" && Number.isFinite(v.start)) {
      startByName.set(v.name, v.start);
    }
    if (v.causality === "input") inputs.push(v.name);
    else if (v.causality === "output") outputs.push(v.name);
    else if (v.causality === "parameter" || v.causality === "calculatedParameter") parameters.push(v.name);
  }

  if (instanceMeta?.inputs) {
    for (const n of instanceMeta.inputs) {
      if (!inputs.includes(n)) inputs.push(n);
    }
  }
  if (instanceMeta?.outputs) {
    for (const n of instanceMeta.outputs) {
      if (!outputs.includes(n)) outputs.push(n);
    }
  }
  if (instanceMeta?.parameters) {
    for (const n of instanceMeta.parameters) {
      if (!parameters.includes(n)) parameters.push(n);
    }
  }

  return { inputs, outputs, parameters, vrByName, startByName };
}

function buildWasmImportObject(mod: WebAssembly.Module): WebAssembly.Imports {
  const imports: Record<string, Record<string, WebAssembly.ImportValue>> = {};
  const sharedMemory = new WebAssembly.Memory({ initial: 64, maximum: 1024 });

  const envImpl: Record<string, WebAssembly.ImportValue> = {
    memory: sharedMemory,
    sin: Math.sin,
    cos: Math.cos,
    tan: Math.tan,
    asin: Math.asin,
    acos: Math.acos,
    atan: Math.atan,
    atan2: Math.atan2,
    sinh: Math.sinh,
    cosh: Math.cosh,
    tanh: Math.tanh,
    exp: Math.exp,
    log: Math.log,
    log10: Math.log10,
    pow: Math.pow,
    sqrt: Math.sqrt,
    fabs: Math.abs,
    abs: Math.abs,
    floor: Math.floor,
    ceil: Math.ceil,
    round: Math.round,
    trunc: Math.trunc,
    fmod: (a: number, b: number) => a % b,
    hypot: Math.hypot,
    fmin: Math.min,
    fmax: Math.max,
    copysign: (x: number, y: number) => (y < 0 || Object.is(y, -0) ? -Math.abs(x) : Math.abs(x)),
    abort: () => {
      throw new Error("WASM FMU aborted");
    },
    emscripten_notify_memory_growth: () => {},
    __assert_fail: () => {},
  };

  const wasiImpl: Record<string, WebAssembly.ImportValue> = {
    fd_write: () => 0,
    fd_seek: () => 0,
    fd_close: () => 0,
    proc_exit: () => {},
    environ_sizes_get: () => 0,
    environ_get: () => 0,
    args_sizes_get: () => 0,
    args_get: () => 0,
    clock_time_get: () => 0,
    random_get: () => 0,
  };

  for (const desc of WebAssembly.Module.imports(mod)) {
    const modName = desc.module;
    if (!imports[modName]) imports[modName] = {};
    const target = imports[modName]!;
    if (desc.kind === "function") {
      if (modName === "env" && desc.name in envImpl) {
        target[desc.name] = envImpl[desc.name]!;
      } else if ((modName === "wasi_snapshot_preview1" || modName === "wasi_unstable") && desc.name in wasiImpl) {
        target[desc.name] = wasiImpl[desc.name]!;
      } else if (desc.name in envImpl) {
        target[desc.name] = envImpl[desc.name]!;
      } else {
        target[desc.name] = () => 0;
      }
    } else if (desc.kind === "memory") {
      target[desc.name] = sharedMemory;
    } else if (desc.kind === "table") {
      target[desc.name] = new WebAssembly.Table({ initial: 16, element: "anyfunc" });
    } else if (desc.kind === "global") {
      target[desc.name] = new WebAssembly.Global({ value: "i32", mutable: true }, 0);
    }
  }

  return imports;
}

class WasmArchiveFmuSubsystem implements ArchiveFmuSubsystem {
  readonly backend: FmuExecutionBackend = "wasm";
  readonly fmiVersion: string;
  readonly description: FmiModelDescription;
  readonly modelName: string;
  readonly inputNames: string[];
  readonly outputNames: string[];
  readonly parameterNames: string[];

  private readonly instance: WebAssembly.Instance;
  private readonly memory: WebAssembly.Memory | null;
  private readonly vrByName: Map<string, number>;
  private readonly startByName: Map<string, number>;
  private readonly paramOverrides = new Map<string, number>();
  private readonly shadowOutputs = new Map<string, number>();
  private fmiComponentPtr = 0;
  private initialized = false;
  private scratchOffset = 0;

  constructor(instance: WebAssembly.Instance, desc: FmiModelDescription, instanceMeta?: Partial<FmuInstanceMetadata>) {
    this.instance = instance;
    this.description = desc;
    this.fmiVersion = desc.fmiVersion;
    this.modelName = instanceMeta?.instanceName || desc.modelName || "fmu";

    const io = extractIoLists(desc, instanceMeta);
    this.inputNames = io.inputs;
    this.outputNames = io.outputs;
    this.parameterNames = io.parameters;
    this.vrByName = io.vrByName;
    this.startByName = io.startByName;

    const exports = instance.exports as Record<string, unknown>;
    this.memory = exports["memory"] instanceof WebAssembly.Memory ? (exports["memory"] as WebAssembly.Memory) : null;
  }

  private getFn(names: string[]): ((...args: number[]) => number) | undefined {
    const exports = this.instance.exports as Record<string, unknown>;
    for (const name of names) {
      const fn = exports[name];
      if (typeof fn === "function") return fn as (...args: number[]) => number;
    }
    return undefined;
  }

  private allocScratch(bytes: number): number {
    const malloc = this.getFn(["malloc", "_malloc"]);
    if (malloc) {
      return malloc(bytes);
    }
    if (!this.memory) return 0;
    if (this.scratchOffset === 0) {
      if (this.memory.buffer.byteLength < 65536) {
        this.memory.grow(1);
      }
      this.scratchOffset = Math.max(1024, this.memory.buffer.byteLength - 4096);
    }
    const ptr = this.scratchOffset;
    this.scratchOffset += (bytes + 7) & ~7;
    if (this.scratchOffset > this.memory.buffer.byteLength) {
      this.memory.grow(1);
    }
    return ptr;
  }

  private writeCString(str: string): number {
    if (!this.memory) return 0;
    const enc = new TextEncoder().encode(str);
    const ptr = this.allocScratch(enc.length + 1);
    const u8 = new Uint8Array(this.memory.buffer);
    u8.set(enc, ptr);
    u8[ptr + enc.length] = 0;
    return ptr;
  }

  private setVarByVr(vr: number, val: number): void {
    const wasmSetVar = this.getFn(["wasm_set_var", "_wasm_set_var"]);
    if (wasmSetVar) {
      wasmSetVar(vr, val);
      return;
    }
    const varsPtrFn = this.getFn(["wasm_get_vars_ptr", "_wasm_get_vars_ptr"]);
    if (varsPtrFn && this.memory) {
      const ptr = varsPtrFn();
      if (ptr >= 0) {
        new DataView(this.memory.buffer).setFloat64(ptr + vr * 8, val, true);
        return;
      }
    }
    const fmiSetReal = this.getFn(["fmi2SetReal", "_fmi2SetReal", "fmi3SetFloat64", "_fmi3SetFloat64"]);
    if (fmiSetReal && this.memory) {
      const vrPtr = this.allocScratch(4);
      const valPtr = this.allocScratch(8);
      const dv = new DataView(this.memory.buffer);
      dv.setUint32(vrPtr, vr, true);
      dv.setFloat64(valPtr, val, true);
      fmiSetReal(this.fmiComponentPtr, vrPtr, 1, valPtr);
    }
  }

  private getVarByVr(vr: number): number {
    const wasmGetVar = this.getFn(["wasm_get_var", "_wasm_get_var"]);
    if (wasmGetVar) {
      return wasmGetVar(vr);
    }
    const varsPtrFn = this.getFn(["wasm_get_vars_ptr", "_wasm_get_vars_ptr"]);
    if (varsPtrFn && this.memory) {
      const ptr = varsPtrFn();
      if (ptr >= 0) {
        return new DataView(this.memory.buffer).getFloat64(ptr + vr * 8, true);
      }
    }
    const fmiGetReal = this.getFn(["fmi2GetReal", "_fmi2GetReal", "fmi3GetFloat64", "_fmi3GetFloat64"]);
    if (fmiGetReal && this.memory) {
      const vrPtr = this.allocScratch(4);
      const valPtr = this.allocScratch(8);
      const dv = new DataView(this.memory.buffer);
      dv.setUint32(vrPtr, vr, true);
      dv.setFloat64(valPtr, 0, true);
      fmiGetReal(this.fmiComponentPtr, vrPtr, 1, valPtr);
      return dv.getFloat64(valPtr, true);
    }
    return 0;
  }

  setParameter(name: string, value: number): void {
    this.paramOverrides.set(name, value);
    if (this.initialized) {
      const vr = this.vrByName.get(name);
      if (vr !== undefined) this.setVarByVr(vr, value);
    }
  }

  initialize(startTime: number, stopTime: number, _stepSize: number): void {
    this.scratchOffset = 0;

    // 1. ModelScript WASM ABI
    const wasmInit = this.getFn(["wasm_init", "_wasm_init"]);
    if (wasmInit) {
      wasmInit();
      for (const [name, startVal] of this.startByName) {
        const vr = this.vrByName.get(name);
        if (vr !== undefined) this.setVarByVr(vr, startVal);
      }
      for (const [name, pVal] of this.paramOverrides) {
        const vr = this.vrByName.get(name);
        if (vr !== undefined) this.setVarByVr(vr, pVal);
      }
      this.initialized = true;
      this.refreshOutputs();
      return;
    }

    // 2. Standard FMI 2.0 / 3.0 WASM C-ABI
    const instantiate2 = this.getFn(["fmi2Instantiate", "_fmi2Instantiate"]);
    const instantiate3 = this.getFn(["fmi3InstantiateCoSimulation", "_fmi3InstantiateCoSimulation"]);
    const instNamePtr = this.writeCString(this.modelName);
    const guidPtr = this.writeCString(this.description.guid || "");

    if (instantiate2) {
      this.fmiComponentPtr = instantiate2(instNamePtr, 1, guidPtr, 0, 0, 0, 0);
    } else if (instantiate3) {
      this.fmiComponentPtr = instantiate3(instNamePtr, guidPtr, 0, 0, 0, 0, 0, 0, 0);
    }

    const setupExp = this.getFn(["fmi2SetupExperiment", "_fmi2SetupExperiment"]);
    if (setupExp) {
      setupExp(this.fmiComponentPtr, 0, 1e-5, startTime, 1, stopTime);
    }

    const enterInit = this.getFn([
      "fmi2EnterInitializationMode",
      "_fmi2EnterInitializationMode",
      "fmi3EnterInitializationMode",
      "_fmi3EnterInitializationMode",
    ]);
    if (enterInit) {
      if (enterInit === this.getFn(["fmi3EnterInitializationMode", "_fmi3EnterInitializationMode"])) {
        enterInit(this.fmiComponentPtr, 0, 1e-5, startTime, 1, stopTime);
      } else {
        enterInit(this.fmiComponentPtr);
      }
    }

    for (const [name, startVal] of this.startByName) {
      const vr = this.vrByName.get(name);
      if (vr !== undefined) this.setVarByVr(vr, startVal);
    }
    for (const [name, pVal] of this.paramOverrides) {
      const vr = this.vrByName.get(name);
      if (vr !== undefined) this.setVarByVr(vr, pVal);
    }

    const exitInit = this.getFn([
      "fmi2ExitInitializationMode",
      "_fmi2ExitInitializationMode",
      "fmi3ExitInitializationMode",
      "_fmi3ExitInitializationMode",
    ]);
    if (exitInit) {
      exitInit(this.fmiComponentPtr);
    }

    this.initialized = true;
    this.refreshOutputs();
  }

  setInputs(inputs: Map<string, number>): void {
    for (const [name, val] of inputs) {
      const vr = this.vrByName.get(name);
      if (vr !== undefined) {
        this.setVarByVr(vr, val);
      }
    }
  }

  doStep(currentTime: number, stepSize: number): void {
    const wasmDoStep = this.getFn(["wasm_do_step", "_wasm_do_step"]);
    if (wasmDoStep) {
      wasmDoStep(currentTime, stepSize);
      this.refreshOutputs();
      return;
    }
    const fmi2DoStep = this.getFn(["fmi2DoStep", "_fmi2DoStep"]);
    if (fmi2DoStep) {
      fmi2DoStep(this.fmiComponentPtr, currentTime, stepSize, 1);
      this.refreshOutputs();
      return;
    }
    const fmi3DoStep = this.getFn(["fmi3DoStep", "_fmi3DoStep"]);
    if (fmi3DoStep) {
      fmi3DoStep(this.fmiComponentPtr, currentTime, stepSize, 1, 0, 0, 0, 0);
      this.refreshOutputs();
    }
  }

  private refreshOutputs(): void {
    for (const outName of this.outputNames) {
      const vr = this.vrByName.get(outName);
      if (vr !== undefined) {
        this.shadowOutputs.set(outName, this.getVarByVr(vr));
      }
    }
  }

  getOutputs(): Map<string, number> {
    return new Map(this.shadowOutputs);
  }

  terminate(): void {
    const term = this.getFn(["fmi2Terminate", "_fmi2Terminate", "fmi3Terminate", "_fmi3Terminate"]);
    if (term && this.fmiComponentPtr) {
      term(this.fmiComponentPtr);
    }
    const freeFn = this.getFn(["fmi2FreeInstance", "_fmi2FreeInstance", "fmi3FreeInstance", "_fmi3FreeInstance"]);
    if (freeFn && this.fmiComponentPtr) {
      freeFn(this.fmiComponentPtr);
      this.fmiComponentPtr = 0;
    }
  }
}

interface JsFmuModelLike {
  vars?: Float64Array | number[] | undefined;
  time?: number | undefined;
  isInitPhase?: number | undefined;
  doStep?: ((currentTime: number, stepSize: number) => void) | undefined;
  getDerivatives?: (() => void) | undefined;
  setVar?: ((nameOrVr: string | number, val: number) => void) | undefined;
  getVar?: ((nameOrVr: string | number) => number) | undefined;
}

function instantiateJsFmuModel(jsSource: string): JsFmuModelLike {
  const sanitized = jsSource.replace(/^\s*export\s+(?=(class|function|const|let|var)\b)/gm, "");
  const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const fn = new Function(
    "module",
    "exports",
    `${sanitized}\n;
    if (typeof FmuModel !== "undefined") return new FmuModel();
    if (typeof createFmu === "function") return createFmu();
    if (typeof module.exports === "function") return new (module.exports)();
    if (module.exports && typeof module.exports.FmuModel === "function") return new (module.exports.FmuModel)();
    if (module.exports && typeof module.exports.default === "function") return new (module.exports.default)();
    return module.exports;`,
  );
  const res = fn(moduleObj, moduleObj.exports) as JsFmuModelLike | null | undefined;
  if (!res || typeof res.doStep !== "function") {
    throw new Error("JavaScript FMU entry did not expose an FmuModel with doStep(t, dt).");
  }
  return res;
}

class JsArchiveFmuSubsystem implements ArchiveFmuSubsystem {
  readonly backend: FmuExecutionBackend = "js";
  readonly fmiVersion: string;
  readonly description: FmiModelDescription;
  readonly modelName: string;
  readonly inputNames: string[];
  readonly outputNames: string[];
  readonly parameterNames: string[];

  private readonly jsSource: string;
  private model: JsFmuModelLike | null = null;
  private readonly vrByName: Map<string, number>;
  private readonly startByName: Map<string, number>;
  private readonly paramOverrides = new Map<string, number>();
  private readonly shadowOutputs = new Map<string, number>();

  constructor(jsSource: string, desc: FmiModelDescription, instanceMeta?: Partial<FmuInstanceMetadata>) {
    this.jsSource = jsSource;
    this.description = desc;
    this.fmiVersion = desc.fmiVersion;
    this.modelName = instanceMeta?.instanceName || desc.modelName || "fmu";

    const io = extractIoLists(desc, instanceMeta);
    this.inputNames = io.inputs;
    this.outputNames = io.outputs;
    this.parameterNames = io.parameters;
    this.vrByName = io.vrByName;
    this.startByName = io.startByName;
  }

  private setVarOnModel(name: string, val: number): void {
    if (!this.model) return;
    const vr = this.vrByName.get(name);
    if (typeof this.model.setVar === "function") {
      this.model.setVar(vr !== undefined ? vr : name, val);
    } else if (this.model.vars && vr !== undefined && vr >= 0 && vr < this.model.vars.length) {
      this.model.vars[vr] = val;
    }
  }

  private getVarFromModel(name: string): number {
    if (!this.model) return 0;
    const vr = this.vrByName.get(name);
    if (typeof this.model.getVar === "function") {
      return this.model.getVar(vr !== undefined ? vr : name);
    }
    if (this.model.vars && vr !== undefined && vr >= 0 && vr < this.model.vars.length) {
      return this.model.vars[vr] ?? 0;
    }
    return 0;
  }

  private refreshOutputs(): void {
    for (const outName of this.outputNames) {
      this.shadowOutputs.set(outName, this.getVarFromModel(outName));
    }
  }

  setParameter(name: string, value: number): void {
    this.paramOverrides.set(name, value);
    if (this.model) {
      this.setVarOnModel(name, value);
    }
  }

  initialize(startTime: number, _stopTime: number, _stepSize: number): void {
    this.model = instantiateJsFmuModel(this.jsSource);
    this.model.time = startTime;
    for (const [name, startVal] of this.startByName) {
      this.setVarOnModel(name, startVal);
    }
    for (const [name, pVal] of this.paramOverrides) {
      this.setVarOnModel(name, pVal);
    }
    this.model.getDerivatives?.();
    this.refreshOutputs();
  }

  setInputs(inputs: Map<string, number>): void {
    for (const [name, val] of inputs) {
      this.setVarOnModel(name, val);
    }
  }

  doStep(currentTime: number, stepSize: number): void {
    if (!this.model) return;
    this.model.doStep?.(currentTime, stepSize);
    this.refreshOutputs();
  }

  getOutputs(): Map<string, number> {
    return new Map(this.shadowOutputs);
  }

  terminate(): void {
    this.model = null;
  }
}

class MachinaArchiveFmuSubsystem implements ArchiveFmuSubsystem {
  readonly backend: FmuExecutionBackend;
  readonly fmiVersion: string;
  readonly description: FmiModelDescription;
  readonly modelName: string;
  readonly inputNames: string[];
  readonly outputNames: string[];
  readonly parameterNames: string[];

  private readonly binaryBuffer: Uint8Array;
  private runner: UniversalBinaryRunner | null = null;
  private readonly paramOverrides = new Map<string, number>();
  private readonly pendingInputs = new Map<string, number>();
  private readonly shadowOutputs = new Map<string, number>();

  constructor(
    binaryBuffer: Uint8Array,
    backend: FmuExecutionBackend,
    desc: FmiModelDescription,
    instanceMeta?: Partial<FmuInstanceMetadata>,
  ) {
    this.binaryBuffer = binaryBuffer;
    this.backend = backend;
    this.description = desc;
    this.fmiVersion = desc.fmiVersion;
    this.modelName = instanceMeta?.instanceName || desc.modelName || "fmu";

    const io = extractIoLists(desc, instanceMeta);
    this.inputNames = io.inputs;
    this.outputNames = io.outputs;
    this.parameterNames = io.parameters;
  }

  setParameter(name: string, value: number): void {
    this.paramOverrides.set(name, value);
    if (this.runner) {
      this.runner.setVar(name, value);
    }
  }

  initialize(startTime: number, _stopTime: number, _stepSize: number): void {
    const variables: UniversalRunnerVariable[] = this.description.variables.map((v) => ({
      name: v.name,
      valueReference: v.valueReference,
      causality: v.causality,
      start: this.paramOverrides.has(v.name)
        ? this.paramOverrides.get(v.name)
        : typeof v.start === "number"
          ? v.start
          : typeof v.start === "boolean"
            ? v.start
              ? 1
              : 0
            : undefined,
    }));

    this.runner = new UniversalBinaryRunner(this.binaryBuffer, {
      modelName: this.description.modelName,
      guid: this.description.guid,
      variables,
    });
    this.runner.init(startTime);

    for (const [name, val] of this.paramOverrides) {
      this.runner.setVar(name, val);
    }
    this.refreshOutputs();
  }

  setInputs(inputs: Map<string, number>): void {
    this.pendingInputs.clear();
    for (const [name, val] of inputs) {
      this.pendingInputs.set(name, val);
    }
  }

  doStep(currentTime: number, stepSize: number): void {
    if (!this.runner) return;
    const inputObj: Record<string, number> = {};
    for (const [name, val] of this.pendingInputs) {
      inputObj[name] = val;
    }
    const res = this.runner.step(currentTime, stepSize, inputObj);
    for (const outName of this.outputNames) {
      if (outName in res) {
        this.shadowOutputs.set(outName, res[outName]!);
      } else {
        this.shadowOutputs.set(outName, this.runner.getVar(outName));
      }
    }
  }

  private refreshOutputs(): void {
    if (!this.runner) return;
    for (const outName of this.outputNames) {
      this.shadowOutputs.set(outName, this.runner.getVar(outName));
    }
  }

  getOutputs(): Map<string, number> {
    return new Map(this.shadowOutputs);
  }

  terminate(): void {
    if (this.runner) {
      try {
        this.runner.terminate();
      } finally {
        this.runner = null;
      }
    }
  }
}

function createFallbackArchiveSubsystem(
  desc: FmiModelDescription,
  instanceMeta?: Partial<FmuInstanceMetadata>,
): ArchiveFmuSubsystem {
  const io = extractIoLists(desc, instanceMeta);
  const sub = new DefaultFmuSubsystem(
    instanceMeta?.instanceName || desc.modelName || "fmu",
    io.inputs,
    io.outputs,
    io.parameters,
  );
  for (const [name, val] of io.startByName) {
    if (io.outputs.includes(name)) sub.setOutput(name, val);
    if (io.parameters.includes(name)) sub.setParameter(name, val);
  }
  return Object.assign(sub, {
    backend: "fallback" as const,
    fmiVersion: desc.fmiVersion,
    description: desc,
    setParameter: (name: string, value: number) => sub.setParameter(name, value),
  });
}

function parseArchiveMetadata(fmuBytes: Uint8Array): FmiModelDescription {
  const xml = readZipTextEntry(fmuBytes, "modelDescription.xml");
  if (!xml) {
    throw new Error("FMU archive does not contain modelDescription.xml.");
  }
  return parseModelDescription(xml);
}

function instantiateNonWasmBackend(
  fmuBytes: Uint8Array,
  desc: FmiModelDescription,
  detected: DetectedFmuBackend,
  instanceMeta?: Partial<FmuInstanceMetadata>,
): ArchiveFmuSubsystem {
  if (detected.backend === "js" && detected.entryPath) {
    const jsText = readZipTextEntry(fmuBytes, detected.entryPath);
    if (jsText) {
      try {
        return new JsArchiveFmuSubsystem(jsText, desc, instanceMeta);
      } catch {
        // Fall through to Machina / fallback if JS fails to evaluate
      }
    }
  }

  if (
    (detected.backend === "machina-pe" || detected.backend === "machina-elf" || detected.backend === "machina-macho") &&
    detected.entryPath
  ) {
    const binBytes = readZipEntry(fmuBytes, detected.entryPath);
    if (binBytes) {
      return new MachinaArchiveFmuSubsystem(binBytes, detected.backend, desc, instanceMeta);
    }
  }

  // Secondary JS check if WASM failed to instantiate in a hybrid archive
  const entries = readZipEntries(fmuBytes);
  const fallbackJsEntry = findEntryCaseInsensitive(entries, "resources/model.js");
  if (fallbackJsEntry) {
    const jsText = readZipTextEntry(fmuBytes, fallbackJsEntry);
    if (jsText) {
      try {
        return new JsArchiveFmuSubsystem(jsText, desc, instanceMeta);
      } catch {
        // Ignore and continue to fallback
      }
    }
  }

  return createFallbackArchiveSubsystem(desc, instanceMeta);
}

/**
 * Asynchronously instantiate an `ArchiveFmuSubsystem` from raw `.fmu` ZIP bytes,
 * preferring bundled WASM -> JavaScript -> Wasm-Machina native binary -> fallback.
 */
export async function createArchiveFmuSubsystem(
  fmuBytes: Uint8Array,
  instanceMeta?: Partial<FmuInstanceMetadata>,
): Promise<ArchiveFmuSubsystem> {
  const desc = parseArchiveMetadata(fmuBytes);
  const detected = detectFmuArchiveBackend(fmuBytes);

  if (detected.backend === "wasm" && detected.entryPath) {
    const wasmBytes = readZipEntry(fmuBytes, detected.entryPath);
    if (wasmBytes) {
      try {
        const mod = await WebAssembly.compile(new Uint8Array(wasmBytes));
        const imports = buildWasmImportObject(mod);
        const instance = await WebAssembly.instantiate(mod, imports);
        return new WasmArchiveFmuSubsystem(instance, desc, instanceMeta);
      } catch {
        // Fall through to JS / Machina if WASM fails to instantiate
      }
    }
  }

  return instantiateNonWasmBackend(fmuBytes, desc, detected, instanceMeta);
}

/**
 * Synchronously instantiate an `ArchiveFmuSubsystem` from raw `.fmu` ZIP bytes,
 * preferring bundled WASM -> JavaScript -> Wasm-Machina native binary -> fallback.
 */
export function createArchiveFmuSubsystemSync(
  fmuBytes: Uint8Array,
  instanceMeta?: Partial<FmuInstanceMetadata>,
): ArchiveFmuSubsystem {
  const desc = parseArchiveMetadata(fmuBytes);
  const detected = detectFmuArchiveBackend(fmuBytes);

  if (detected.backend === "wasm" && detected.entryPath) {
    const wasmBytes = readZipEntry(fmuBytes, detected.entryPath);
    if (wasmBytes) {
      try {
        const mod = new WebAssembly.Module(new Uint8Array(wasmBytes));
        const imports = buildWasmImportObject(mod);
        const instance = new WebAssembly.Instance(mod, imports);
        return new WasmArchiveFmuSubsystem(instance, desc, instanceMeta);
      } catch {
        // Fall through to JS / Machina if WASM fails to instantiate synchronously
      }
    }
  }

  return instantiateNonWasmBackend(fmuBytes, desc, detected, instanceMeta);
}
