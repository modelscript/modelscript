// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Inbound `tool:fmi` FMU execution hook for SysML v2 definitions.
 *
 * Reads `.fmu` ZIP archives via `@modelscript/exchange`, parses `modelDescription.xml`,
 * maps SysML v2 scalar inputs/attributes to FMU variables, executes matching native host
 * shared libraries (FMI 2.0/3.0 via `python3 ctypes`), embedded WASM, or JS co-simulation
 * modules over `[startTime, stopTime]`, and falls back cleanly to deterministic
 * parameter/start-value evaluation with full provenance.
 */

import {
  extractAllFilesFromZip,
  getHostFmiPlatform,
  parseModelDescription,
  type FmiModelDescription,
  type FmiScalarVariable,
} from "@modelscript/exchange";
import type { KernelDiagnostic, KernelInput, KernelResult, PlotSeries, VisualArtifact } from "@modelscript/sdk";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as vm from "node:vm";

export interface FmiKernelInputs {
  definitionName?: string | undefined;
  packageName?: string | undefined;
  parameters?: Record<string, unknown> | undefined;
  scalarInputs?: Record<string, unknown> | undefined;
  attributes?: Record<string, unknown> | undefined;
  upstream?: Record<string, Record<string, number | string | boolean>> | undefined;
  [key: string]: unknown;
}

export interface RunFmiKernelOptions {
  /** Optional package root used to confine relative `.fmu` paths against traversal. */
  rootDir?: string | undefined;
  /** Optional target model name (e.g. from `fmi://model.fmu#ModelName`). */
  modelName?: string | undefined;
  /** Execution watchdog timeout in milliseconds for embedded JS models (default: 10000). */
  timeoutMs?: number | undefined;
  /** Simulation start time override. */
  startTime?: number | undefined;
  /** Simulation stop time override. */
  stopTime?: number | undefined;
  /** Co-simulation communication step size override. */
  stepSize?: number | undefined;
}

type FmiValue = number | string | boolean;
type ExecutionMode = "native-cosim" | "wasm-cosim" | "js-cosim" | "parameter-eval";

interface CoSimTrajectory {
  mode: ExecutionMode;
  moduleEntry: string;
  steps: number;
  times: number[];
  seriesByVar: Map<string, number[]>;
}

const RESERVED_INPUT_KEYS = new Set([
  "definitionName",
  "packageName",
  "parameters",
  "scalarInputs",
  "attributes",
  "files",
  "waveforms",
  "upstream",
  "implementation",
  "dependsOn",
]);

function resolveFmuTarget(
  fmuPath: string,
  opts: RunFmiKernelOptions,
): { absPath: string; requestedModelName?: string | undefined } {
  const withoutScheme = fmuPath.startsWith("fmi://") ? fmuPath.slice("fmi://".length) : fmuPath;
  const hashIdx = withoutScheme.indexOf("#");
  const rawPath = (hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme).trim();
  const fragment = hashIdx >= 0 ? withoutScheme.slice(hashIdx + 1).trim() : undefined;

  if (!rawPath) {
    throw new Error("FMU path must not be empty.");
  }

  let absPath: string;
  if (opts.rootDir) {
    const rootResolved = path.resolve(opts.rootDir);
    absPath = path.resolve(rootResolved, rawPath.replace(/^\.\//, ""));
    const rel = path.relative(rootResolved, absPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Path traversal rejected outside package root '${opts.rootDir}': '${rawPath}'.`);
    }
  } else {
    absPath = path.resolve(rawPath);
  }

  const requestedModelName = opts.modelName ?? (fragment && fragment.length > 0 ? fragment : undefined);
  return { absPath, requestedModelName };
}

function isPrimitive(val: unknown): val is FmiValue {
  return (typeof val === "number" && Number.isFinite(val)) || typeof val === "boolean" || typeof val === "string";
}

function extractFlatInputs(inputs: KernelInput | FmiKernelInputs): Record<string, FmiValue> {
  const flat: Record<string, FmiValue> = {};
  const record = inputs as Record<string, unknown>;

  for (const [k, v] of Object.entries(record)) {
    if (RESERVED_INPUT_KEYS.has(k)) continue;
    if (isPrimitive(v)) flat[k] = v;
  }

  const mergeBucket = (bucket: unknown): void => {
    if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) return;
    for (const [k, v] of Object.entries(bucket as Record<string, unknown>)) {
      if (k === "implementation" || k === "dependsOn") continue;
      if (isPrimitive(v)) flat[k] = v;
    }
  };

  mergeBucket(record["attributes"]);
  mergeBucket(record["parameters"]);
  mergeBucket(record["scalarInputs"]);
  return flat;
}

function defaultValueForVar(v: FmiScalarVariable): FmiValue {
  if (v.start !== undefined) {
    return coerceToFmiType(v.start, v.type);
  }
  switch (v.type) {
    case "Boolean":
      return false;
    case "String":
      return "";
    default:
      return 0;
  }
}

function coerceToFmiType(raw: unknown, fmiType: FmiScalarVariable["type"]): FmiValue {
  if (fmiType === "Boolean") {
    if (typeof raw === "boolean") return raw;
    if (typeof raw === "number") return raw !== 0;
    const s = String(raw).trim().toLowerCase();
    return s === "true" || s === "1";
  }
  if (fmiType === "String") {
    return String(raw);
  }
  if (fmiType === "Integer" || fmiType === "Enumeration") {
    const n = typeof raw === "number" ? raw : typeof raw === "boolean" ? (raw ? 1 : 0) : Number(raw);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  }
  const n = typeof raw === "number" ? raw : typeof raw === "boolean" ? (raw ? 1 : 0) : Number(raw);
  return Number.isFinite(n) ? n : 0;
}

function toNumericFmiValue(val: FmiValue): number {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (typeof val === "boolean") return val ? 1 : 0;
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

function fromNumericFmiValue(num: number, fmiType: FmiScalarVariable["type"]): FmiValue {
  if (fmiType === "Boolean") return num !== 0;
  if (fmiType === "Integer" || fmiType === "Enumeration") return Math.trunc(num);
  return num;
}

function getFiniteNum(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function collectArchivePlatforms(fileMap: ReadonlyMap<string, Uint8Array>): string[] {
  const platforms = new Set<string>();
  for (const key of fileMap.keys()) {
    if (key.startsWith("binaries/")) {
      const parts = key.split("/");
      if (parts.length >= 3 && parts[1]) {
        platforms.add(parts[1]);
      }
    }
  }
  return Array.from(platforms);
}

function findWasmEntries(fileMap: ReadonlyMap<string, Uint8Array>): string[] {
  const preferred: string[] = [];
  const other: string[] = [];
  for (const key of fileMap.keys()) {
    if (!key.toLowerCase().endsWith(".wasm")) continue;
    if (
      key.startsWith("binaries/wasm32/") ||
      key.startsWith("binaries/wasm32-unknown-unknown/") ||
      key.startsWith("resources/")
    ) {
      preferred.push(key);
    } else {
      other.push(key);
    }
  }
  return [...preferred, ...other];
}

interface JsFmuModelInstance {
  vars: Float64Array;
  time: number;
  getDerivatives?: () => void;
  doStep: (t: number, dt: number) => void;
}

interface JsModuleExportsInstance {
  initialize?: (startTime: number, stopTime: number, stepSize: number) => void;
  init?: () => void;
  setInputs?: (values: Record<string, FmiValue>) => void;
  setVar?: (nameOrVr: string | number, value: number) => void;
  doStep?: (t: number, dt: number) => void;
  getOutputs?: () => Record<string, FmiValue>;
  getVar?: (nameOrVr: string | number) => number;
}

function recordStepSnapshot(
  desc: FmiModelDescription,
  values: ReadonlyMap<string, FmiValue>,
  t: number,
  times: number[],
  seriesByVar: Map<string, number[]>,
): void {
  times.push(Number(t.toFixed(12)));
  for (const v of desc.variables) {
    if (v.type === "String" || v.type === "Clock") continue;
    const val = values.get(v.name) ?? defaultValueForVar(v);
    let arr = seriesByVar.get(v.name);
    if (!arr) {
      arr = [];
      seriesByVar.set(v.name, arr);
    }
    arr.push(toNumericFmiValue(val));
  }
}

interface NativeBinaryCandidate {
  entry: string;
  platformDir: string;
}

function getHostNativePlatformSearch(): { dirs: readonly string[]; ext: string } | null {
  if (process.platform === "linux") {
    if (process.arch === "x64") {
      return { dirs: ["binaries/linux64/", "binaries/x86_64-linux/"], ext: ".so" };
    }
    if (process.arch === "arm64") {
      return { dirs: ["binaries/aarch64-linux/"], ext: ".so" };
    }
    return null;
  }
  if (process.platform === "darwin") {
    if (process.arch === "arm64") {
      return {
        dirs: ["binaries/aarch64-darwin/", "binaries/darwin64/", "binaries/x86_64-darwin/"],
        ext: ".dylib",
      };
    }
    if (process.arch === "x64") {
      return {
        dirs: ["binaries/x86_64-darwin/", "binaries/darwin64/", "binaries/aarch64-darwin/"],
        ext: ".dylib",
      };
    }
    return null;
  }
  if (process.platform === "win32") {
    if (process.arch === "x64") {
      return { dirs: ["binaries/win64/", "binaries/x86_64-windows/"], ext: ".dll" };
    }
    return null;
  }
  return null;
}

function assertSafeArchiveEntryPath(entryPath: string): string {
  if (!entryPath || entryPath.includes("\0") || entryPath.includes("\\")) {
    throw new Error(`Unsafe archive entry path rejected: '${entryPath}'.`);
  }
  const segments = entryPath.split("/");
  if (segments.some((seg) => seg === "..")) {
    throw new Error(`Path traversal rejected in FMU archive entry: '${entryPath}'.`);
  }
  const normalized = path.posix.normalize(entryPath);
  if (
    normalized.startsWith("/") ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    /^[A-Za-z]:/.test(normalized)
  ) {
    throw new Error(`Path traversal rejected in FMU archive entry: '${entryPath}'.`);
  }
  return normalized;
}

function findNativeBinaryCandidates(
  fileMap: ReadonlyMap<string, Uint8Array>,
  desc: FmiModelDescription,
): NativeBinaryCandidate[] {
  const search = getHostNativePlatformSearch();
  if (!search) return [];

  const modelId =
    desc.coSimulationModelIdentifier ??
    desc.modelExchangeModelIdentifier ??
    desc.modelName.replace(/[^A-Za-z0-9_]/g, "_");
  const candidates: NativeBinaryCandidate[] = [];

  for (const dir of search.dirs) {
    const matchedInDir: string[] = [];
    for (const key of fileMap.keys()) {
      if (!key.startsWith(dir)) continue;
      if (key.toLowerCase().endsWith(search.ext)) {
        matchedInDir.push(key);
      }
    }
    matchedInDir.sort((a, b) => {
      const aPreferred = path.posix.basename(a).toLowerCase() === `${modelId.toLowerCase()}${search.ext}` ? 0 : 1;
      const bPreferred = path.posix.basename(b).toLowerCase() === `${modelId.toLowerCase()}${search.ext}` ? 0 : 1;
      if (aPreferred !== bPreferred) return aPreferred - bPreferred;
      return a.localeCompare(b);
    });
    for (const entry of matchedInDir) {
      candidates.push({ entry, platformDir: dir });
    }
  }

  return candidates;
}

function writeConfinedArchiveEntry(rootResolved: string, entryKey: string, bytes: Uint8Array): string {
  const safeRel = assertSafeArchiveEntryPath(entryKey);
  const destPath = path.resolve(rootResolved, safeRel);
  const relFromRoot = path.relative(rootResolved, destPath);
  if (!relFromRoot || relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
    throw new Error(`Path traversal rejected outside temp directory: '${entryKey}'.`);
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, bytes);
  return destPath;
}

const PYTHON_FMI_RUNNER_SCRIPT = String.raw`
import ctypes
import json
import os
import sys

def fail(code, msg):
    sys.stderr.write(json.dumps({"code": code, "message": msg}) + "\n")
    sys.exit(2)

def main():
    raw_cfg = sys.stdin.read()
    cfg = json.loads(raw_cfg)
    lib_path = cfg["libPath"]
    fmi_version = str(cfg.get("fmiVersion", "2.0"))
    model_name = str(cfg.get("modelName", "Model"))
    model_id = str(cfg.get("modelIdentifier", "") or "")
    guid = str(cfg.get("guid", "") or "")
    res_uri = str(cfg.get("resourceLocation", "") or "")
    res_path = str(cfg.get("resourcePath", "") or "")
    start_t = float(cfg["startTime"])
    stop_t = float(cfg["stopTime"])
    step_size = float(cfg["stepSize"])
    max_steps = int(cfg.get("maxSteps", 10000))
    mapped_names = set(cfg.get("mappedNames", []))
    variables = list(cfg.get("variables", []))
    output_path = cfg["outputPath"]

    if sys.platform == "win32" and hasattr(os, "add_dll_directory"):
        os.add_dll_directory(os.path.dirname(lib_path))

    try:
        lib = ctypes.CDLL(lib_path)
    except OSError as exc:
        fail("FMI_NATIVE_LOAD_FAILED", f"Failed to load native FMU binary '{os.path.basename(lib_path)}': {exc}")

    def resolve_sym(name):
        fn = getattr(lib, name, None)
        if fn is not None:
            return fn
        if model_id:
            fn = getattr(lib, f"{model_id}_{name}", None)
            if fn is not None:
                return fn
        return None

    def require_sym(name):
        fn = resolve_sym(name)
        if fn is None:
            fail("FMI_NATIVE_MISSING_SYMBOL", f"Required FMI symbol '{name}' is absent from '{os.path.basename(lib_path)}'.")
        return fn

    def check_status(op, status):
        if int(status) > 1:
            fail("FMI_NATIVE_STATUS_ERROR", f"{op} returned FMI error status {status}.")

    vars_by_type = {"Real": [], "Integer": [], "Boolean": [], "String": []}
    for v in variables:
        t = v["type"]
        if t == "Clock":
            continue
        if t == "Enumeration":
            t = "Integer"
        if t in vars_by_type:
            vars_by_type[t].append(v)

    current_vals = {v["name"]: v["value"] for v in variables}
    times = []
    series_by_var = {v["name"]: [] for v in variables if v["type"] not in ("String", "Clock")}

    def record_snapshot(t_val):
        times.append(round(float(t_val), 12))
        for v in variables:
            if v["type"] in ("String", "Clock"):
                continue
            val = current_vals.get(v["name"], 0.0)
            if isinstance(val, bool):
                num = 1.0 if val else 0.0
            else:
                num = float(val)
            series_by_var[v["name"]].append(num)

    is_fmi3 = fmi_version.startswith("3.")
    if is_fmi3 and resolve_sym("fmi3InstantiateCoSimulation") is None and resolve_sym("fmi2Instantiate") is not None:
        is_fmi3 = False

    if not is_fmi3:
        fn_inst = require_sym("fmi2Instantiate")
        fn_setup = require_sym("fmi2SetupExperiment")
        fn_enter_init = require_sym("fmi2EnterInitializationMode")
        fn_exit_init = require_sym("fmi2ExitInitializationMode")
        fn_do_step = require_sym("fmi2DoStep")
        fn_term = require_sym("fmi2Terminate")
        fn_free = require_sym("fmi2FreeInstance")

        fn_get_real = resolve_sym("fmi2GetReal")
        fn_set_real = resolve_sym("fmi2SetReal")
        fn_get_int = resolve_sym("fmi2GetInteger")
        fn_set_int = resolve_sym("fmi2SetInteger")
        fn_get_bool = resolve_sym("fmi2GetBoolean")
        fn_set_bool = resolve_sym("fmi2SetBoolean")
        fn_get_str = resolve_sym("fmi2GetString")
        fn_set_str = resolve_sym("fmi2SetString")

        class Fmi2CallbackFunctions(ctypes.Structure):
            _fields_ = [
                ("logger", ctypes.c_void_p),
                ("allocateMemory", ctypes.c_void_p),
                ("freeMemory", ctypes.c_void_p),
                ("stepFinished", ctypes.c_void_p),
                ("componentEnvironment", ctypes.c_void_p),
            ]

        c_double = ctypes.c_double
        c_uint = ctypes.c_uint
        c_int = ctypes.c_int
        c_size_t = ctypes.c_size_t
        c_void_p = ctypes.c_void_p
        c_char_p = ctypes.c_char_p

        fn_inst.restype = c_void_p
        fn_inst.argtypes = [c_char_p, c_int, c_char_p, c_char_p, ctypes.POINTER(Fmi2CallbackFunctions), c_int, c_int]
        fn_setup.restype = c_int
        fn_setup.argtypes = [c_void_p, c_int, c_double, c_double, c_int, c_double]
        fn_enter_init.restype = c_int
        fn_enter_init.argtypes = [c_void_p]
        fn_exit_init.restype = c_int
        fn_exit_init.argtypes = [c_void_p]
        fn_do_step.restype = c_int
        fn_do_step.argtypes = [c_void_p, c_double, c_double, c_int]
        fn_term.restype = c_int
        fn_term.argtypes = [c_void_p]
        fn_free.restype = None
        fn_free.argtypes = [c_void_p]

        if fn_get_real is not None:
            fn_get_real.restype = c_int
            fn_get_real.argtypes = [c_void_p, ctypes.POINTER(c_uint), c_size_t, ctypes.POINTER(c_double)]
        if fn_set_real is not None:
            fn_set_real.restype = c_int
            fn_set_real.argtypes = [c_void_p, ctypes.POINTER(c_uint), c_size_t, ctypes.POINTER(c_double)]
        if fn_get_int is not None:
            fn_get_int.restype = c_int
            fn_get_int.argtypes = [c_void_p, ctypes.POINTER(c_uint), c_size_t, ctypes.POINTER(c_int)]
        if fn_set_int is not None:
            fn_set_int.restype = c_int
            fn_set_int.argtypes = [c_void_p, ctypes.POINTER(c_uint), c_size_t, ctypes.POINTER(c_int)]
        if fn_get_bool is not None:
            fn_get_bool.restype = c_int
            fn_get_bool.argtypes = [c_void_p, ctypes.POINTER(c_uint), c_size_t, ctypes.POINTER(c_int)]
        if fn_set_bool is not None:
            fn_set_bool.restype = c_int
            fn_set_bool.argtypes = [c_void_p, ctypes.POINTER(c_uint), c_size_t, ctypes.POINTER(c_int)]
        if fn_get_str is not None:
            fn_get_str.restype = c_int
            fn_get_str.argtypes = [c_void_p, ctypes.POINTER(c_uint), c_size_t, ctypes.POINTER(c_char_p)]
        if fn_set_str is not None:
            fn_set_str.restype = c_int
            fn_set_str.argtypes = [c_void_p, ctypes.POINTER(c_uint), c_size_t, ctypes.POINTER(c_char_p)]

        libc = None
        try:
            libc = ctypes.CDLL("msvcrt" if sys.platform == "win32" else None)
        except OSError:
            libc = None

        alloc_ptr = None
        free_ptr = None
        if libc is not None:
            if hasattr(libc, "calloc"):
                libc.calloc.argtypes = [c_size_t, c_size_t]
                libc.calloc.restype = c_void_p
                alloc_ptr = ctypes.cast(libc.calloc, c_void_p)
            if hasattr(libc, "free"):
                libc.free.argtypes = [c_void_p]
                libc.free.restype = None
                free_ptr = ctypes.cast(libc.free, c_void_p)

        @ctypes.CFUNCTYPE(None, c_void_p, c_char_p, c_int, c_char_p, c_char_p)
        def noop_logger(_env, _inst, _status, _cat, _msg):
            return None

        cb = Fmi2CallbackFunctions(
            ctypes.cast(noop_logger, c_void_p),
            alloc_ptr,
            free_ptr,
            None,
            None,
        )

        comp = fn_inst(
            model_name.encode("utf-8"),
            1,
            guid.encode("utf-8"),
            res_uri.encode("utf-8"),
            ctypes.byref(cb),
            0,
            0,
        )
        if not comp:
            fail("FMI_NATIVE_INSTANTIATE_FAILED", f"fmi2Instantiate returned NULL for '{model_name}'.")

        def push_vars(inputs_only):
            reals = [v for v in vars_by_type["Real"] if v["name"] in mapped_names and v["variability"] != "constant" and (not inputs_only or v["causality"] == "input")]
            if reals:
                if fn_set_real is None:
                    fail("FMI_NATIVE_MISSING_SYMBOL", "fmi2SetReal is absent.")
                vrs = (c_uint * len(reals))(*[int(v["vr"]) for v in reals])
                vals = (c_double * len(reals))(*[float(current_vals[v["name"]]) for v in reals])
                check_status("fmi2SetReal", fn_set_real(comp, vrs, len(reals), vals))

            ints = [v for v in vars_by_type["Integer"] if v["name"] in mapped_names and v["variability"] != "constant" and (not inputs_only or v["causality"] == "input")]
            if ints:
                if fn_set_int is None:
                    fail("FMI_NATIVE_MISSING_SYMBOL", "fmi2SetInteger is absent.")
                vrs = (c_uint * len(ints))(*[int(v["vr"]) for v in ints])
                vals = (c_int * len(ints))(*[int(current_vals[v["name"]]) for v in ints])
                check_status("fmi2SetInteger", fn_set_int(comp, vrs, len(ints), vals))

            bools = [v for v in vars_by_type["Boolean"] if v["name"] in mapped_names and v["variability"] != "constant" and (not inputs_only or v["causality"] == "input")]
            if bools:
                if fn_set_bool is None:
                    fail("FMI_NATIVE_MISSING_SYMBOL", "fmi2SetBoolean is absent.")
                vrs = (c_uint * len(bools))(*[int(v["vr"]) for v in bools])
                vals = (c_int * len(bools))(*[1 if bool(current_vals[v["name"]]) else 0 for v in bools])
                check_status("fmi2SetBoolean", fn_set_bool(comp, vrs, len(bools), vals))

            strs = [v for v in vars_by_type["String"] if v["name"] in mapped_names and v["variability"] != "constant" and (not inputs_only or v["causality"] == "input")]
            if strs:
                if fn_set_str is None:
                    fail("FMI_NATIVE_MISSING_SYMBOL", "fmi2SetString is absent.")
                encoded = [str(current_vals[v["name"]]).encode("utf-8") for v in strs]
                vrs = (c_uint * len(strs))(*[int(v["vr"]) for v in strs])
                vals = (c_char_p * len(strs))(*encoded)
                check_status("fmi2SetString", fn_set_str(comp, vrs, len(strs), vals))

        def pull_vars():
            reals = vars_by_type["Real"]
            if reals:
                if fn_get_real is None:
                    fail("FMI_NATIVE_MISSING_SYMBOL", "fmi2GetReal is absent.")
                vrs = (c_uint * len(reals))(*[int(v["vr"]) for v in reals])
                out = (c_double * len(reals))()
                check_status("fmi2GetReal", fn_get_real(comp, vrs, len(reals), out))
                for idx, v in enumerate(reals):
                    current_vals[v["name"]] = float(out[idx])

            ints = vars_by_type["Integer"]
            if ints and fn_get_int is not None:
                vrs = (c_uint * len(ints))(*[int(v["vr"]) for v in ints])
                out = (c_int * len(ints))()
                check_status("fmi2GetInteger", fn_get_int(comp, vrs, len(ints), out))
                for idx, v in enumerate(ints):
                    current_vals[v["name"]] = int(out[idx])

            bools = vars_by_type["Boolean"]
            if bools and fn_get_bool is not None:
                vrs = (c_uint * len(bools))(*[int(v["vr"]) for v in bools])
                out = (c_int * len(bools))()
                check_status("fmi2GetBoolean", fn_get_bool(comp, vrs, len(bools), out))
                for idx, v in enumerate(bools):
                    current_vals[v["name"]] = bool(out[idx])

            strs = vars_by_type["String"]
            if strs and fn_get_str is not None:
                vrs = (c_uint * len(strs))(*[int(v["vr"]) for v in strs])
                out = (c_char_p * len(strs))()
                if int(fn_get_str(comp, vrs, len(strs), out)) <= 1:
                    for idx, v in enumerate(strs):
                        raw_s = out[idx]
                        current_vals[v["name"]] = raw_s.decode("utf-8", errors="replace") if raw_s is not None else ""

        steps = 0
        try:
            check_status("fmi2SetupExperiment", fn_setup(comp, 0, 1e-6, start_t, 1, stop_t))
            check_status("fmi2EnterInitializationMode", fn_enter_init(comp))
            push_vars(False)
            check_status("fmi2ExitInitializationMode", fn_exit_init(comp))
            pull_vars()
            record_snapshot(start_t)

            t = start_t
            eps = step_size * 1e-9
            while t + eps < stop_t and steps < max_steps:
                dt = min(step_size, stop_t - t)
                push_vars(True)
                check_status("fmi2DoStep", fn_do_step(comp, t, dt, 1))
                t += dt
                steps += 1
                pull_vars()
                record_snapshot(t)
        finally:
            try:
                fn_term(comp)
            except Exception:
                pass
            try:
                fn_free(comp)
            except Exception:
                pass
    else:
        fn_inst = require_sym("fmi3InstantiateCoSimulation")
        fn_enter_init = require_sym("fmi3EnterInitializationMode")
        fn_exit_init = require_sym("fmi3ExitInitializationMode")
        fn_do_step = require_sym("fmi3DoStep")
        fn_term = require_sym("fmi3Terminate")
        fn_free = require_sym("fmi3FreeInstance")

        fn_get_f64 = resolve_sym("fmi3GetFloat64")
        fn_set_f64 = resolve_sym("fmi3SetFloat64")
        fn_get_i32 = resolve_sym("fmi3GetInt32")
        fn_set_i32 = resolve_sym("fmi3SetInt32")
        fn_get_bool = resolve_sym("fmi3GetBoolean")
        fn_set_bool = resolve_sym("fmi3SetBoolean")
        fn_get_str = resolve_sym("fmi3GetString")
        fn_set_str = resolve_sym("fmi3SetString")

        c_double = ctypes.c_double
        c_uint = ctypes.c_uint
        c_int = ctypes.c_int
        c_int32 = ctypes.c_int32
        c_bool = ctypes.c_bool
        c_size_t = ctypes.c_size_t
        c_void_p = ctypes.c_void_p
        c_char_p = ctypes.c_char_p

        fn_inst.restype = c_void_p
        fn_inst.argtypes = [
            c_char_p, c_char_p, c_char_p, c_bool, c_bool, c_bool, c_bool,
            ctypes.POINTER(c_uint), c_size_t, c_void_p, c_void_p, c_void_p,
        ]
        fn_enter_init.restype = c_int
        fn_enter_init.argtypes = [c_void_p, c_bool, c_double, c_double, c_bool, c_double]
        fn_exit_init.restype = c_int
        fn_exit_init.argtypes = [c_void_p]
        fn_do_step.restype = c_int
        fn_do_step.argtypes = [
            c_void_p, c_double, c_double, c_bool,
            ctypes.POINTER(c_bool), ctypes.POINTER(c_bool), ctypes.POINTER(c_bool), ctypes.POINTER(c_double),
        ]
        fn_term.restype = c_int
        fn_term.argtypes = [c_void_p]
        fn_free.restype = None
        fn_free.argtypes = [c_void_p]

        for fn_arr, elem_t in (
            (fn_get_f64, c_double), (fn_set_f64, c_double),
            (fn_get_i32, c_int32), (fn_set_i32, c_int32),
            (fn_get_bool, c_bool), (fn_set_bool, c_bool),
            (fn_get_str, c_char_p), (fn_set_str, c_char_p),
        ):
            if fn_arr is not None:
                fn_arr.restype = c_int
                fn_arr.argtypes = [c_void_p, ctypes.POINTER(c_uint), c_size_t, ctypes.POINTER(elem_t), c_size_t]

        @ctypes.CFUNCTYPE(None, c_void_p, c_int, c_char_p, c_char_p)
        def noop_logger3(_env, _status, _cat, _msg):
            return None

        inst = fn_inst(
            model_name.encode("utf-8"),
            guid.encode("utf-8"),
            res_path.encode("utf-8"),
            False,
            False,
            False,
            False,
            None,
            0,
            None,
            ctypes.cast(noop_logger3, c_void_p),
            None,
        )
        if not inst:
            fail("FMI_NATIVE_INSTANTIATE_FAILED", f"fmi3InstantiateCoSimulation returned NULL for '{model_name}'.")

        def push_vars3(inputs_only):
            reals = [v for v in vars_by_type["Real"] if v["name"] in mapped_names and v["variability"] != "constant" and (not inputs_only or v["causality"] == "input")]
            if reals:
                if fn_set_f64 is None:
                    fail("FMI_NATIVE_MISSING_SYMBOL", "fmi3SetFloat64 is absent.")
                vrs = (c_uint * len(reals))(*[int(v["vr"]) for v in reals])
                vals = (c_double * len(reals))(*[float(current_vals[v["name"]]) for v in reals])
                check_status("fmi3SetFloat64", fn_set_f64(inst, vrs, len(reals), vals, len(reals)))

            ints = [v for v in vars_by_type["Integer"] if v["name"] in mapped_names and v["variability"] != "constant" and (not inputs_only or v["causality"] == "input")]
            if ints:
                if fn_set_i32 is None:
                    fail("FMI_NATIVE_MISSING_SYMBOL", "fmi3SetInt32 is absent.")
                vrs = (c_uint * len(ints))(*[int(v["vr"]) for v in ints])
                vals = (c_int32 * len(ints))(*[int(current_vals[v["name"]]) for v in ints])
                check_status("fmi3SetInt32", fn_set_i32(inst, vrs, len(ints), vals, len(ints)))

            bools = [v for v in vars_by_type["Boolean"] if v["name"] in mapped_names and v["variability"] != "constant" and (not inputs_only or v["causality"] == "input")]
            if bools:
                if fn_set_bool is None:
                    fail("FMI_NATIVE_MISSING_SYMBOL", "fmi3SetBoolean is absent.")
                vrs = (c_uint * len(bools))(*[int(v["vr"]) for v in bools])
                vals = (c_bool * len(bools))(*[bool(current_vals[v["name"]]) for v in bools])
                check_status("fmi3SetBoolean", fn_set_bool(inst, vrs, len(bools), vals, len(bools)))

            strs = [v for v in vars_by_type["String"] if v["name"] in mapped_names and v["variability"] != "constant" and (not inputs_only or v["causality"] == "input")]
            if strs:
                if fn_set_str is None:
                    fail("FMI_NATIVE_MISSING_SYMBOL", "fmi3SetString is absent.")
                encoded = [str(current_vals[v["name"]]).encode("utf-8") for v in strs]
                vrs = (c_uint * len(strs))(*[int(v["vr"]) for v in strs])
                vals = (c_char_p * len(strs))(*encoded)
                check_status("fmi3SetString", fn_set_str(inst, vrs, len(strs), vals, len(strs)))

        def pull_vars3():
            reals = vars_by_type["Real"]
            if reals:
                if fn_get_f64 is None:
                    fail("FMI_NATIVE_MISSING_SYMBOL", "fmi3GetFloat64 is absent.")
                vrs = (c_uint * len(reals))(*[int(v["vr"]) for v in reals])
                out = (c_double * len(reals))()
                check_status("fmi3GetFloat64", fn_get_f64(inst, vrs, len(reals), out, len(reals)))
                for idx, v in enumerate(reals):
                    current_vals[v["name"]] = float(out[idx])

            ints = vars_by_type["Integer"]
            if ints and fn_get_i32 is not None:
                vrs = (c_uint * len(ints))(*[int(v["vr"]) for v in ints])
                out = (c_int32 * len(ints))()
                check_status("fmi3GetInt32", fn_get_i32(inst, vrs, len(ints), out, len(ints)))
                for idx, v in enumerate(ints):
                    current_vals[v["name"]] = int(out[idx])

            bools = vars_by_type["Boolean"]
            if bools and fn_get_bool is not None:
                vrs = (c_uint * len(bools))(*[int(v["vr"]) for v in bools])
                out = (c_bool * len(bools))()
                check_status("fmi3GetBoolean", fn_get_bool(inst, vrs, len(bools), out, len(bools)))
                for idx, v in enumerate(bools):
                    current_vals[v["name"]] = bool(out[idx])

            strs = vars_by_type["String"]
            if strs and fn_get_str is not None:
                vrs = (c_uint * len(strs))(*[int(v["vr"]) for v in strs])
                out = (c_char_p * len(strs))()
                if int(fn_get_str(inst, vrs, len(strs), out, len(strs))) <= 1:
                    for idx, v in enumerate(strs):
                        raw_s = out[idx]
                        current_vals[v["name"]] = raw_s.decode("utf-8", errors="replace") if raw_s is not None else ""

        steps = 0
        try:
            check_status("fmi3EnterInitializationMode", fn_enter_init(inst, False, 1e-6, start_t, True, stop_t))
            push_vars3(False)
            check_status("fmi3ExitInitializationMode", fn_exit_init(inst))
            pull_vars3()
            record_snapshot(start_t)

            t = start_t
            eps = step_size * 1e-9
            ev_needed = c_bool(False)
            term_sim = c_bool(False)
            early_ret = c_bool(False)
            last_t = c_double(start_t)
            while t + eps < stop_t and steps < max_steps:
                dt = min(step_size, stop_t - t)
                push_vars3(True)
                ev_needed.value = False
                term_sim.value = False
                early_ret.value = False
                last_t.value = t
                check_status(
                    "fmi3DoStep",
                    fn_do_step(
                        inst, t, dt, True,
                        ctypes.byref(ev_needed), ctypes.byref(term_sim), ctypes.byref(early_ret), ctypes.byref(last_t),
                    ),
                )
                t = float(last_t.value) if early_ret.value else (t + dt)
                steps += 1
                pull_vars3()
                record_snapshot(t)
                if term_sim.value:
                    break
        finally:
            try:
                fn_term(inst)
            except Exception:
                pass
            try:
                fn_free(inst)
            except Exception:
                pass

    with open(output_path, "w", encoding="utf-8") as fh:
        json.dump(
            {
                "ok": True,
                "steps": steps,
                "times": times,
                "seriesByVar": series_by_var,
                "finalValues": current_vals,
            },
            fh,
        )

if __name__ == "__main__":
    main()
`;

interface PythonFmiRunnerOutput {
  ok: boolean;
  steps: number;
  times: number[];
  seriesByVar: Record<string, number[]>;
  finalValues: Record<string, FmiValue>;
}

function runPythonFmiSubprocess(
  payloadJson: string,
  timeoutMs: number,
): Promise<{ exitCode: number | null; stderr: string; errorCode?: string | undefined; timedOut: boolean }> {
  return new Promise((resolve) => {
    const cmd = process.platform === "win32" ? "python" : "python3";
    const child = spawn(cmd, ["-c", PYTHON_FMI_RUNNER_SCRIPT], {
      stdio: ["pipe", "ignore", "pipe"],
    });

    let stderr = "";
    let settled = false;
    let timedOut = false;

    const finish = (res: {
      exitCode: number | null;
      stderr: string;
      errorCode?: string | undefined;
      timedOut: boolean;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      finish({ exitCode: null, stderr, timedOut: true });
    }, timeoutMs);

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 16_384) stderr += chunk;
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      finish({ exitCode: null, stderr: err.message, errorCode: err.code, timedOut: false });
    });

    child.on("close", (code) => {
      finish({ exitCode: code, stderr, timedOut });
    });

    child.stdin?.on("error", () => {});
    child.stdin?.end(payloadJson, "utf8");
  });
}

async function tryRunNativeBinary(
  fileMap: ReadonlyMap<string, Uint8Array>,
  desc: FmiModelDescription,
  values: Map<string, FmiValue>,
  mappedVarNames: ReadonlySet<string>,
  startTime: number,
  stopTime: number,
  stepSize: number,
  timeoutMs: number,
  diagnostics: KernelDiagnostic[],
): Promise<CoSimTrajectory | null> {
  const candidates = findNativeBinaryCandidates(fileMap, desc);
  if (candidates.length === 0) return null;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-fmi-native-"));
  const rootResolved = path.resolve(tmpDir);
  try {
    // Validate and extract resources/ once for all native binary candidates
    const resourcesDir = path.join(rootResolved, "resources");
    fs.mkdirSync(resourcesDir, { recursive: true });
    for (const [entryKey, bytes] of fileMap.entries()) {
      if (entryKey.startsWith("resources/") && !entryKey.endsWith("/")) {
        writeConfinedArchiveEntry(rootResolved, entryKey, bytes);
      }
    }

    const extractedDirs = new Set<string>();
    const modelIdentifier =
      desc.coSimulationModelIdentifier ??
      desc.modelExchangeModelIdentifier ??
      desc.modelName.replace(/[^A-Za-z0-9_]/g, "_");
    const outputPath = path.join(rootResolved, "__fmi_result.json");

    for (const candidate of candidates) {
      try {
        if (!extractedDirs.has(candidate.platformDir)) {
          for (const [entryKey, bytes] of fileMap.entries()) {
            if (entryKey.startsWith(candidate.platformDir) && !entryKey.endsWith("/")) {
              writeConfinedArchiveEntry(rootResolved, entryKey, bytes);
            }
          }
          extractedDirs.add(candidate.platformDir);
        }

        const libPath = path.resolve(rootResolved, assertSafeArchiveEntryPath(candidate.entry));
        const payload = {
          libPath,
          fmiVersion: desc.fmiVersion,
          modelName: desc.modelName,
          modelIdentifier,
          guid: desc.instantiationToken ?? desc.guid,
          resourceLocation: pathToFileURL(resourcesDir).href,
          resourcePath: resourcesDir,
          startTime,
          stopTime,
          stepSize,
          maxSteps: 10_000,
          mappedNames: Array.from(mappedVarNames),
          variables: desc.variables.map((v) => ({
            name: v.name,
            vr: v.valueReference,
            type: v.type,
            causality: v.causality,
            variability: v.variability,
            initial: v.initial ?? null,
            value: values.get(v.name) ?? defaultValueForVar(v),
          })),
          outputPath,
        };

        const proc = await runPythonFmiSubprocess(JSON.stringify(payload), timeoutMs);
        if (proc.errorCode === "ENOENT") {
          diagnostics.push({
            severity: "warning",
            code: "FMI_NATIVE_PYTHON_MISSING",
            message: `Native FMU binary '${candidate.entry}' found, but Python 3 ('python3') is unavailable; checking fallback runners.`,
          });
          return null;
        }
        if (proc.timedOut) {
          diagnostics.push({
            severity: "warning",
            code: "FMI_NATIVE_TIMEOUT",
            message: `Native FMU binary '${candidate.entry}' timed out after ${timeoutMs}ms; checking fallback runners.`,
          });
          continue;
        }
        if (proc.exitCode !== 0 || !fs.existsSync(outputPath)) {
          let diagCode = "FMI_NATIVE_EXECUTION_FAILED";
          let diagMsg = proc.stderr.trim() || `exit code ${String(proc.exitCode)}`;
          const lastLine = proc.stderr.trim().split("\n").pop();
          if (lastLine) {
            try {
              const parsedErr = JSON.parse(lastLine) as { code?: string; message?: string };
              if (parsedErr.code) diagCode = parsedErr.code;
              if (parsedErr.message) diagMsg = parsedErr.message;
            } catch {
              // keep raw stderr message
            }
          }
          diagnostics.push({
            severity: "warning",
            code: diagCode,
            message: `Native FMU '${candidate.entry}' could not be executed (${diagMsg}); checking fallback runners.`,
          });
          continue;
        }

        const parsed = JSON.parse(fs.readFileSync(outputPath, "utf8")) as PythonFmiRunnerOutput;
        if (!parsed.ok) {
          diagnostics.push({
            severity: "warning",
            code: "FMI_NATIVE_EXECUTION_FAILED",
            message: `Native FMU '${candidate.entry}' returned an invalid result; checking fallback runners.`,
          });
          continue;
        }

        for (const v of desc.variables) {
          const updated = parsed.finalValues[v.name];
          if (updated !== undefined && isPrimitive(updated)) {
            values.set(v.name, coerceToFmiType(updated, v.type));
          }
        }

        const seriesByVar = new Map<string, number[]>();
        for (const [k, arr] of Object.entries(parsed.seriesByVar)) {
          seriesByVar.set(k, arr);
        }

        return {
          mode: "native-cosim",
          moduleEntry: candidate.entry,
          steps: parsed.steps,
          times: parsed.times,
          seriesByVar,
        };
      } catch (err) {
        diagnostics.push({
          severity: "warning",
          code: "FMI_NATIVE_EXECUTION_FAILED",
          message: `Native FMU '${candidate.entry}' failed (${err instanceof Error ? err.message : String(err)}); checking fallback runners.`,
        });
      }
    }
  } catch (err) {
    diagnostics.push({
      severity: "warning",
      code: "FMI_NATIVE_EXTRACT_FAILED",
      message: `Native FMU archive extraction failed (${err instanceof Error ? err.message : String(err)}); checking fallback runners.`,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return null;
}

async function tryRunEmbeddedWasm(
  fileMap: ReadonlyMap<string, Uint8Array>,
  desc: FmiModelDescription,
  values: Map<string, FmiValue>,
  startTime: number,
  stopTime: number,
  stepSize: number,
  diagnostics: KernelDiagnostic[],
): Promise<CoSimTrajectory | null> {
  const wasmEntries = findWasmEntries(fileMap);
  if (wasmEntries.length === 0) return null;

  for (const entry of wasmEntries) {
    const wasmBytes = fileMap.get(entry);
    if (!wasmBytes || wasmBytes.byteLength === 0) continue;

    try {
      const wasmCopy = new Uint8Array(wasmBytes);
      type WasmHost = {
        instantiate(
          bytes: ArrayBuffer,
          importObject?: Record<string, Record<string, unknown>>,
        ): Promise<{ instance: { exports: Record<string, unknown> } }>;
      };
      const wasmHost = (globalThis as { WebAssembly?: WasmHost }).WebAssembly;
      if (!wasmHost) return null;
      const imports: Record<string, Record<string, unknown>> = {
        env: {
          abort: () => {},
          emscripten_notify_memory_growth: () => {},
        },
        wasi_snapshot_preview1: {
          proc_exit: () => {},
          fd_write: () => 0,
        },
      };
      const instantiated = await wasmHost.instantiate(wasmCopy.buffer, imports);
      const exportsObj = instantiated.instance.exports;

      const pickFn = (names: readonly string[]): ((...args: number[]) => unknown) | undefined => {
        for (const n of names) {
          const fn = exportsObj[n];
          if (typeof fn === "function") return fn as (...args: number[]) => unknown;
        }
        return undefined;
      };

      const initFn = pickFn(["wasm_init", "_wasm_init", "initModel", "init"]);
      const doStepFn = pickFn(["wasm_do_step", "_wasm_do_step", "doStep", "step"]);
      const setVarFn = pickFn(["wasm_set_var", "_wasm_set_var", "setVar"]);
      const getVarFn = pickFn(["wasm_get_var", "_wasm_get_var", "getVar"]);
      const getDerivsFn = pickFn(["wasm_get_derivatives", "_wasm_get_derivatives", "getDerivatives"]);

      if (!doStepFn || !setVarFn || !getVarFn) {
        diagnostics.push({
          severity: "info",
          code: "FMI_WASM_NO_STEP_EXPORTS",
          message: `WASM module '${entry}' does not expose standard co-simulation exports (doStep/setVar/getVar); checking fallback runners.`,
        });
        continue;
      }

      if (initFn) initFn();

      const pushNumericVars = (inputsOnly: boolean): void => {
        for (const v of desc.variables) {
          if (v.type === "String" || v.type === "Clock") continue;
          if (inputsOnly && v.causality !== "input") continue;
          const val = values.get(v.name);
          if (val !== undefined) {
            setVarFn(v.valueReference, toNumericFmiValue(val));
          }
        }
      };

      const pullNumericVars = (): void => {
        for (const v of desc.variables) {
          if (v.type === "String" || v.type === "Clock") continue;
          const raw = getVarFn(v.valueReference);
          if (typeof raw === "number" && Number.isFinite(raw)) {
            values.set(v.name, fromNumericFmiValue(raw, v.type));
          }
        }
      };

      pushNumericVars(false);
      if (getDerivsFn) getDerivsFn();
      pullNumericVars();

      const times: number[] = [];
      const seriesByVar = new Map<string, number[]>();
      recordStepSnapshot(desc, values, startTime, times, seriesByVar);

      let t = startTime;
      let steps = 0;
      const eps = stepSize * 1e-9;
      const maxSteps = 10_000;
      while (t + eps < stopTime && steps < maxSteps) {
        const dt = Math.min(stepSize, stopTime - t);
        pushNumericVars(true);
        doStepFn(t, dt);
        t += dt;
        steps++;
        pullNumericVars();
        recordStepSnapshot(desc, values, t, times, seriesByVar);
      }

      return {
        mode: "wasm-cosim",
        moduleEntry: entry,
        steps,
        times,
        seriesByVar,
      };
    } catch (err) {
      diagnostics.push({
        severity: "warning",
        code: "FMI_WASM_INSTANTIATE_FAILED",
        message: `Embedded WASM '${entry}' could not be executed (${err instanceof Error ? err.message : String(err)}); checking fallback runners.`,
      });
    }
  }

  return null;
}

function tryRunEmbeddedJs(
  fileMap: ReadonlyMap<string, Uint8Array>,
  desc: FmiModelDescription,
  values: Map<string, FmiValue>,
  startTime: number,
  stopTime: number,
  stepSize: number,
  timeoutMs: number,
  diagnostics: KernelDiagnostic[],
): CoSimTrajectory | null {
  const entry = fileMap.has("resources/model.js")
    ? "resources/model.js"
    : fileMap.has("model.js")
      ? "model.js"
      : undefined;
  if (!entry) return null;

  const jsBytes = fileMap.get(entry);
  if (!jsBytes) return null;
  const jsSource = new TextDecoder().decode(jsBytes);

  const moduleObj: { exports: JsModuleExportsInstance & { FmuModel?: new () => JsFmuModelInstance } } = {
    exports: {},
  };

  const sandbox: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  Object.assign(sandbox, {
    Math,
    Number,
    Boolean,
    String,
    Array,
    Object,
    Float64Array,
    Float32Array,
    Int32Array,
    Uint8Array,
    JSON,
    NaN,
    Infinity,
    isFinite,
    isNaN,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    module: moduleObj,
    exports: moduleObj.exports,
  });

  const vmContext = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });

  vm.runInContext(jsSource, vmContext, { timeout: timeoutMs });

  const fmuModelCtor =
    (sandbox["FmuModel"] as (new () => JsFmuModelInstance) | undefined) ??
    (vm.runInContext("typeof FmuModel === 'function' ? FmuModel : undefined", vmContext, {
      timeout: timeoutMs,
    }) as (new () => JsFmuModelInstance) | undefined) ??
    moduleObj.exports.FmuModel;

  if (typeof fmuModelCtor === "function") {
    const model = new fmuModelCtor();
    if (model && model.vars instanceof Float64Array && typeof model.doStep === "function") {
      const syncToJs = (inputsOnly: boolean): void => {
        for (const v of desc.variables) {
          if (v.type === "String" || v.type === "Clock") continue;
          if (inputsOnly && v.causality !== "input") continue;
          const val = values.get(v.name);
          if (val !== undefined && v.valueReference >= 0 && v.valueReference < model.vars.length) {
            model.vars[v.valueReference] = toNumericFmiValue(val);
          }
        }
      };

      const syncFromJs = (): void => {
        for (const v of desc.variables) {
          if (v.type === "String" || v.type === "Clock") continue;
          if (v.valueReference >= 0 && v.valueReference < model.vars.length) {
            const raw = model.vars[v.valueReference];
            if (raw !== undefined && Number.isFinite(raw)) {
              values.set(v.name, fromNumericFmiValue(raw, v.type));
            }
          }
        }
      };

      syncToJs(false);
      model.time = startTime;
      if (typeof model.getDerivatives === "function") {
        vm.runInContext("this.__fmuInst.getDerivatives()", Object.assign(vmContext, { __fmuInst: model }), {
          timeout: timeoutMs,
        });
      }
      syncFromJs();

      const times: number[] = [];
      const seriesByVar = new Map<string, number[]>();
      recordStepSnapshot(desc, values, startTime, times, seriesByVar);

      let t = startTime;
      let steps = 0;
      const eps = stepSize * 1e-9;
      const maxSteps = 10_000;
      while (t + eps < stopTime && steps < maxSteps) {
        const dt = Math.min(stepSize, stopTime - t);
        syncToJs(true);
        vm.runInContext(
          "this.__fmuInst.doStep(this.__fmuT, this.__fmuDt)",
          Object.assign(vmContext, { __fmuInst: model, __fmuT: t, __fmuDt: dt }),
          { timeout: timeoutMs },
        );
        t += dt;
        steps++;
        syncFromJs();
        recordStepSnapshot(desc, values, t, times, seriesByVar);
      }

      return {
        mode: "js-cosim",
        moduleEntry: entry,
        steps,
        times,
        seriesByVar,
      };
    }
  }

  const exported = moduleObj.exports;
  if (exported && typeof exported.doStep === "function") {
    if (typeof exported.initialize === "function") {
      exported.initialize(startTime, stopTime, stepSize);
    } else if (typeof exported.init === "function") {
      exported.init();
    }

    const pushExports = (inputsOnly: boolean): void => {
      if (typeof exported.setInputs === "function") {
        const payload: Record<string, FmiValue> = {};
        for (const v of desc.variables) {
          if (inputsOnly && v.causality !== "input") continue;
          const val = values.get(v.name);
          if (val !== undefined) payload[v.name] = val;
        }
        exported.setInputs(payload);
      } else if (typeof exported.setVar === "function") {
        for (const v of desc.variables) {
          if (v.type === "String" || v.type === "Clock") continue;
          if (inputsOnly && v.causality !== "input") continue;
          const val = values.get(v.name);
          if (val !== undefined) exported.setVar(v.name, toNumericFmiValue(val));
        }
      }
    };

    const pullExports = (): void => {
      if (typeof exported.getOutputs === "function") {
        const outs = exported.getOutputs();
        if (outs && typeof outs === "object") {
          for (const [k, v] of Object.entries(outs)) {
            const sv = desc.variables.find((item) => item.name === k);
            if (sv && isPrimitive(v)) {
              values.set(k, coerceToFmiType(v, sv.type));
            }
          }
        }
      } else if (typeof exported.getVar === "function") {
        for (const v of desc.variables) {
          if (v.type === "String" || v.type === "Clock") continue;
          const raw = exported.getVar(v.name);
          if (typeof raw === "number" && Number.isFinite(raw)) {
            values.set(v.name, fromNumericFmiValue(raw, v.type));
          }
        }
      }
    };

    pushExports(false);
    pullExports();

    const times: number[] = [];
    const seriesByVar = new Map<string, number[]>();
    recordStepSnapshot(desc, values, startTime, times, seriesByVar);

    let t = startTime;
    let steps = 0;
    const eps = stepSize * 1e-9;
    const maxSteps = 10_000;
    while (t + eps < stopTime && steps < maxSteps) {
      const dt = Math.min(stepSize, stopTime - t);
      pushExports(true);
      exported.doStep(t, dt);
      t += dt;
      steps++;
      pullExports();
      recordStepSnapshot(desc, values, t, times, seriesByVar);
    }

    return {
      mode: "js-cosim",
      moduleEntry: entry,
      steps,
      times,
      seriesByVar,
    };
  }

  diagnostics.push({
    severity: "warning",
    code: "FMI_JS_NO_STEP_EXPORTS",
    message: `Embedded '${entry}' did not expose an FmuModel class or doStep() function; falling back to parameter evaluation.`,
  });
  return null;
}

/**
 * Executes an `.fmu` archive as a SysML v2 inbound kernel (`tool:fmi`).
 *
 * Reads `modelDescription.xml` via `@modelscript/exchange`, maps SysML inputs to FMU
 * variables, executes embedded WASM or JS co-simulation modules when present, and
 * falls back cleanly to deterministic parameter/start-value evaluation.
 */
export async function runFmiKernel(
  fmuPath: string,
  inputs: KernelInput | FmiKernelInputs = {},
  opts: RunFmiKernelOptions = {},
): Promise<KernelResult> {
  const { absPath, requestedModelName } = resolveFmuTarget(fmuPath, opts);
  if (!fs.existsSync(absPath)) {
    throw new Error(`FMU archive not found: ${absPath}`);
  }

  const fmuBytes = new Uint8Array(fs.readFileSync(absPath));
  const fileMap = extractAllFilesFromZip(fmuBytes);
  if (fileMap.size === 0) {
    throw new Error(`Invalid FMU archive (empty or corrupt ZIP): ${absPath}`);
  }

  const xmlBytes = fileMap.get("modelDescription.xml");
  if (!xmlBytes) {
    throw new Error(`Invalid FMU archive: missing modelDescription.xml in ${absPath}`);
  }

  const xml = new TextDecoder().decode(xmlBytes);
  const desc = parseModelDescription(xml);
  const kernelId = (inputs as KernelInput).definitionName ?? desc.modelName;
  const diagnostics: KernelDiagnostic[] = [];

  const interfaces: string[] = [];
  if (desc.supportsCoSimulation) {
    interfaces.push(
      desc.coSimulationModelIdentifier ? `CoSimulation(${desc.coSimulationModelIdentifier})` : "CoSimulation",
    );
  }
  if (desc.supportsModelExchange) {
    interfaces.push(
      desc.modelExchangeModelIdentifier ? `ModelExchange(${desc.modelExchangeModelIdentifier})` : "ModelExchange",
    );
  }
  if (desc.supportsScheduledExecution) {
    interfaces.push(
      desc.scheduledExecutionModelIdentifier
        ? `ScheduledExecution(${desc.scheduledExecutionModelIdentifier})`
        : "ScheduledExecution",
    );
  }

  diagnostics.push({
    severity: "info",
    code: "FMI_ARCHIVE_LOADED",
    message: `Loaded FMU '${desc.modelName}' (FMI ${desc.fmiVersion}, guid='${desc.guid}', interfaces=[${interfaces.join(", ") || "none"}], variables=${desc.variables.length}, entries=${fileMap.size}).`,
  });

  if (
    requestedModelName &&
    requestedModelName !== "run" &&
    requestedModelName !== desc.modelName &&
    requestedModelName !== desc.coSimulationModelIdentifier &&
    requestedModelName !== desc.modelExchangeModelIdentifier
  ) {
    diagnostics.push({
      severity: "warning",
      code: "FMI_MODEL_NAME_MISMATCH",
      message: `Requested FMU model '${requestedModelName}' differs from archive modelName '${desc.modelName}'.`,
    });
  }

  // Initialize variable values from modelDescription.xml start attributes
  const values = new Map<string, FmiValue>();
  for (const v of desc.variables) {
    values.set(v.name, defaultValueForVar(v));
  }

  // Map SysML scalar inputs / attributes onto matching FMU variables
  const flatInputs = extractFlatInputs(inputs);
  const matchedSysmlKeys = new Set<string>();
  const mappedVars: Array<{ fmuVar: string; value: FmiValue }> = [];

  for (const v of desc.variables) {
    let matchedKey: string | undefined;
    if (Object.prototype.hasOwnProperty.call(flatInputs, v.name)) {
      matchedKey = v.name;
    } else if (v.name.includes(".")) {
      const sanitized = v.name.replace(/\./g, "_");
      if (Object.prototype.hasOwnProperty.call(flatInputs, sanitized)) {
        matchedKey = sanitized;
      }
    }
    if (!matchedKey) continue;

    matchedSysmlKeys.add(matchedKey);
    if (v.variability === "constant") {
      diagnostics.push({
        severity: "warning",
        code: "FMI_CONSTANT_INPUT_IGNORED",
        message: `SysML input '${matchedKey}' targets constant FMU variable '${v.name}'; keeping declared constant value.`,
      });
      continue;
    }
    const coerced = coerceToFmiType(flatInputs[matchedKey], v.type);
    values.set(v.name, coerced);
    mappedVars.push({ fmuVar: v.name, value: coerced });
  }

  const unmappedInputs = Object.keys(flatInputs).filter(
    (k) => !matchedSysmlKeys.has(k) && k !== "startTime" && k !== "stopTime" && k !== "stepSize",
  );
  diagnostics.push({
    severity: "info",
    code: "FMI_INPUTS_MAPPED",
    message:
      mappedVars.length > 0
        ? `Mapped ${mappedVars.length} SysML input(s) to FMU variables: ${mappedVars.map((m) => `${m.fmuVar}=${String(m.value)}`).join(", ")}.`
        : "No SysML inputs matched FMU variables; using modelDescription.xml start/default values.",
  });
  if (unmappedInputs.length > 0) {
    diagnostics.push({
      severity: "info",
      code: "FMI_UNMAPPED_INPUTS",
      message: `Unmapped SysML attributes passed through without matching FMU variables: ${unmappedInputs.join(", ")}.`,
    });
  }

  const startTime = opts.startTime ?? getFiniteNum(flatInputs["startTime"]) ?? desc.defaultExperiment?.startTime ?? 0;
  const stopTime = opts.stopTime ?? getFiniteNum(flatInputs["stopTime"]) ?? desc.defaultExperiment?.stopTime ?? 1;
  const rawStepSize =
    opts.stepSize ??
    getFiniteNum(flatInputs["stepSize"]) ??
    desc.defaultExperiment?.stepSize ??
    (stopTime > startTime ? (stopTime - startTime) / 100 : 0.01);
  const stepSize = Number.isFinite(rawStepSize) && rawStepSize > 0 ? rawStepSize : 0.01;
  const timeoutMs = opts.timeoutMs ?? 10_000;

  // Attempt Tier 1: native host binary co-simulation (FMI 2.0/3.0 via python3 ctypes),
  // then Tier 2: embedded WASM, Tier 3: embedded JS, else deterministic parameter evaluation
  const mappedVarNames = new Set(mappedVars.map((m) => m.fmuVar));
  let trajectory: CoSimTrajectory | null = null;
  trajectory = await tryRunNativeBinary(
    fileMap,
    desc,
    values,
    mappedVarNames,
    startTime,
    stopTime,
    stepSize,
    timeoutMs,
    diagnostics,
  );
  if (!trajectory) {
    trajectory = await tryRunEmbeddedWasm(fileMap, desc, values, startTime, stopTime, stepSize, diagnostics);
  }
  if (!trajectory) {
    trajectory = tryRunEmbeddedJs(fileMap, desc, values, startTime, stopTime, stepSize, timeoutMs, diagnostics);
  }

  const hostPlatform = getHostFmiPlatform(desc.fmiVersion);
  const archivePlatforms = collectArchivePlatforms(fileMap);

  if (trajectory) {
    diagnostics.push({
      severity: "info",
      code: "FMI_EXECUTION_MODE",
      message: `Executed FMU '${desc.modelName}' via ${trajectory.mode} (${trajectory.moduleEntry}) over [${startTime}, ${stopTime}] in ${trajectory.steps} step(s) (dt=${stepSize}).`,
    });
  } else {
    const hasHostBinary =
      findNativeBinaryCandidates(fileMap, desc).length > 0 || archivePlatforms.includes(hostPlatform.platform);
    diagnostics.push({
      severity: "info",
      code: "FMI_EXECUTION_MODE",
      message: hasHostBinary
        ? `Native binary fallback and no embedded WASM/JS co-simulation module in '${desc.modelName}'; evaluated deterministic parameter/start-value snapshot (platform '${hostPlatform.platform}' binary present).`
        : `No host native binary ('${hostPlatform.platform}') or embedded WASM/JS co-simulation module in '${desc.modelName}' (bundled platforms: [${archivePlatforms.join(", ") || "none"}]); evaluated deterministic parameter/start-value snapshot.`,
    });
  }

  const mode: ExecutionMode = trajectory?.mode ?? "parameter-eval";
  const stepsCount = trajectory?.steps ?? 0;

  // Build parameters map for downstream SysML constraint & DAG propagation
  const parameters: Record<string, FmiValue> = {};
  for (const v of desc.variables) {
    const val = values.get(v.name);
    if (val !== undefined) {
      parameters[v.name] = val;
    }
  }
  if (!Object.prototype.hasOwnProperty.call(parameters, "fmiVersion")) {
    parameters["fmiVersion"] = desc.fmiVersion;
  }
  if (!Object.prototype.hasOwnProperty.call(parameters, "fmuModelName")) {
    parameters["fmuModelName"] = desc.modelName;
  }
  if (!Object.prototype.hasOwnProperty.call(parameters, "fmuExecutionMode")) {
    parameters["fmuExecutionMode"] = mode;
  }
  if (!Object.prototype.hasOwnProperty.call(parameters, "fmuSteps")) {
    parameters["fmuSteps"] = stepsCount;
  }

  const artifacts: VisualArtifact[] = [
    {
      kind: "table",
      id: `${kernelId}-fmu-variables`,
      title: `${desc.modelName} FMU Variables (FMI ${desc.fmiVersion}, ${mode})`,
      columns: ["Name", "Causality", "Variability", "Type", "VR", "Start", "Value", "Unit"],
      rows: desc.variables.map((v) => [
        v.name,
        v.causality,
        v.variability,
        v.type,
        v.valueReference,
        v.start !== undefined ? v.start : "",
        values.get(v.name) ?? "",
        v.unit ?? "",
      ]),
    },
  ];

  if (trajectory && trajectory.times.length > 0) {
    const plotSeries: PlotSeries[] = [];
    for (const v of desc.variables) {
      if (v.causality !== "output" && v.causality !== "input" && v.causality !== "local") continue;
      if (v.name.startsWith("der(")) continue;
      const y = trajectory.seriesByVar.get(v.name);
      if (y && y.length === trajectory.times.length) {
        plotSeries.push({ name: v.name, x: trajectory.times, y });
      }
    }
    if (plotSeries.length > 0) {
      artifacts.push({
        kind: "timeseries",
        id: `${kernelId}-fmu-trajectory`,
        title: `${desc.modelName} Co-Simulation Trajectory`,
        xLabel: "time [s]",
        yLabel: "value",
        series: plotSeries,
      });
    }
  }

  const hasErrors = diagnostics.some((d) => d.severity === "error");
  const summary =
    mode === "parameter-eval"
      ? `FMU '${desc.modelName}' (FMI ${desc.fmiVersion}, parameter-eval): ${mappedVars.length} input(s) mapped, ${desc.variables.length} variable(s)`
      : `FMU '${desc.modelName}' (FMI ${desc.fmiVersion}, ${mode}): ${stepsCount} step(s) over [${startTime}, ${stopTime}], ${mappedVars.length} input(s) mapped`;

  return {
    ok: !hasErrors,
    kernelId,
    parameters,
    diagnostics,
    artifacts,
    summary,
  };
}
