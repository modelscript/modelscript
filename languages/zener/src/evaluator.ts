// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/zener — Deterministic Sandboxed Starlark Elaborator.
 *
 * Evaluates `.zen` Starlark sources inside strict step, loop, and call-depth
 * budgets with zero filesystem or network access, resolving `@stdlib/*` shims
 * and optional workspace `files` into an elaborated `NetlistGraph`, BOM,
 * `pinNetMap`, `io`/`config` declarations, and design `check()` records.
 */

import type { BomEntry, Net, NetlistComponent, NetlistGraph, NetlistPin } from "@modelscript/eda/ecad";
import { ZenerErrorCode } from "./errors.js";
import { parseZener } from "./parser/zener-parser.js";
import { ZENER_STDLIB_UNITS, inferDefaultZenerFootprint, parseZenerPhysicalValue } from "./stdlib.js";
import type {
  ZenerCheckRecord,
  ZenerComponent,
  ZenerConfigDecl,
  ZenerDiagnostic,
  ZenerElaborationResult,
  ZenerExpr,
  ZenerFunctionDecl,
  ZenerIoDecl,
  ZenerLoadRecord,
  ZenerNet,
  ZenerParamDef,
  ZenerPhysicalValue,
  ZenerStmt,
} from "./types.js";

export interface ZenerEvalOptions {
  moduleName?: string | undefined;
  files?: Record<string, string> | undefined;
  configs?: Record<string, unknown> | undefined;
  ios?: Record<string, unknown> | undefined;
  maxSteps?: number | undefined;
  maxLoopIterations?: number | undefined;
  maxCallDepth?: number | undefined;
}

interface NetObject {
  readonly __zenType: "net";
  readonly id: string;
  readonly name: string;
  readonly kind: "net" | "power" | "ground" | "interface";
  readonly voltageV?: number | undefined;
}

interface InterfaceObject {
  readonly __zenType: "interface";
  readonly name: string;
  readonly kind: string;
  readonly fields: Record<string, unknown>;
}

interface CallableValue {
  readonly __zenType: "builtin" | "user_fn";
  readonly name: string;
  readonly fn?: (posArgs: unknown[], kwArgs: Record<string, unknown>, line: number) => unknown;
  readonly params?: ZenerParamDef[];
  readonly body?: ZenerStmt[];
  readonly closure?: EnvScope;
}

type EnvScope = Map<string, unknown>;

class ReturnSignal extends Error {
  constructor(public readonly value: unknown) {
    super("ReturnSignal");
    this.name = "ReturnSignal";
  }
}

class SandboxBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxBudgetError";
  }
}

function isNetObject(v: unknown): v is NetObject {
  return typeof v === "object" && v !== null && (v as { __zenType?: unknown }).__zenType === "net";
}

function isInterfaceObject(v: unknown): v is InterfaceObject {
  return typeof v === "object" && v !== null && (v as { __zenType?: unknown }).__zenType === "interface";
}

function isPhysicalValue(v: unknown): v is ZenerPhysicalValue {
  return (
    typeof v === "object" &&
    v !== null &&
    "nominal" in v &&
    "unit" in v &&
    "raw" in v &&
    typeof (v as { nominal?: unknown }).nominal === "number"
  );
}

function isCallable(v: unknown): v is CallableValue {
  return (
    typeof v === "object" &&
    v !== null &&
    ((v as { __zenType?: unknown }).__zenType === "builtin" || (v as { __zenType?: unknown }).__zenType === "user_fn")
  );
}

function isTruthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object" && !isNetObject(v) && !isCallable(v) && !isPhysicalValue(v)) {
    return Object.keys(v).length > 0;
  }
  return true;
}

function makeBuiltin(
  name: string,
  fn: (posArgs: unknown[], kwArgs: Record<string, unknown>, line: number) => unknown,
): CallableValue {
  return { __zenType: "builtin", name, fn };
}

function inferVoltageFromName(name: string): number | undefined {
  const m = /(\d+(?:\.\d+)?)\s*V|(\d+)V(\d+)/i.exec(name);
  if (!m) return undefined;
  if (m[1]) return Number.parseFloat(m[1]);
  if (m[2] && m[3]) return Number.parseFloat(`${m[2]}.${m[3]}`);
  return undefined;
}

interface ElaboratorSharedState {
  moduleName: string;
  components: ZenerComponent[];
  netsByName: Map<string, ZenerNet>;
  pinNetMap: Map<string, string>;
  ios: ZenerIoDecl[];
  configs: ZenerConfigDecl[];
  checks: ZenerCheckRecord[];
  loads: ZenerLoadRecord[];
  functions: ZenerFunctionDecl[];
  diagnostics: ZenerDiagnostic[];
  files: Record<string, string>;
  moduleStack: string[];
  stepsExecuted: number;
  maxSteps: number;
  maxLoopIterations: number;
  maxCallDepth: number;
  autoNetSeq: number;
  seenComponentNames: Set<string>;
}

function tickStep(state: ElaboratorSharedState, line: number): void {
  state.stepsExecuted++;
  if (state.stepsExecuted > state.maxSteps) {
    throw new SandboxBudgetError(`Exceeded maximum evaluation step budget (${state.maxSteps}) at line ${line}`);
  }
}

function registerNet(
  state: ElaboratorSharedState,
  rawName: string,
  kind: ZenerNet["kind"],
  voltageV?: number,
): NetObject {
  const name = rawName.trim() || `N_${++state.autoNetSeq}`;
  let existing = state.netsByName.get(name);
  if (!existing) {
    const inferredV = voltageV ?? (kind === "ground" ? 0 : kind === "power" ? inferVoltageFromName(name) : undefined);
    existing = {
      id: name,
      name,
      kind,
      ...(inferredV !== undefined ? { voltageV: inferredV } : {}),
      pins: [],
      properties: { kind },
    };
    state.netsByName.set(name, existing);
  }
  return {
    __zenType: "net",
    id: existing.id,
    name: existing.name,
    kind: existing.kind,
    ...(existing.voltageV !== undefined ? { voltageV: existing.voltageV } : {}),
  };
}

function registerComponent(
  state: ElaboratorSharedState,
  prefix: string,
  compName: string,
  kind: string,
  footprint: string,
  rawValue: unknown,
  mpn: string | undefined,
  pinBindings: Record<string, unknown>,
  extraProps: Record<string, string | number | boolean>,
  line: number,
): Record<string, unknown> {
  const fullName = prefix ? `${prefix}_${compName}` : compName;
  if (state.seenComponentNames.has(fullName)) {
    state.diagnostics.push({
      code: ZenerErrorCode.DUPLICATE_COMPONENT.code,
      severity: "error",
      message: ZenerErrorCode.DUPLICATE_COMPONENT.message(fullName),
      span: { startOffset: 0, endOffset: 0, line },
    });
  } else {
    state.seenComponentNames.add(fullName);
  }

  let valueStr: string | undefined;
  let physVal: ZenerPhysicalValue | undefined;
  if (isPhysicalValue(rawValue)) {
    valueStr = rawValue.raw;
    physVal = rawValue;
  } else if (typeof rawValue === "string" && rawValue.trim() !== "") {
    valueStr = rawValue.trim();
    physVal = parseZenerPhysicalValue(valueStr) ?? undefined;
  } else if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
    valueStr = String(rawValue);
    physVal = parseZenerPhysicalValue(rawValue) ?? undefined;
  }

  const pins: string[] = [];
  const connections: Record<string, string> = {};
  const compObj: Record<string, unknown> = {
    name: fullName,
    kind,
    footprint,
    ...(valueStr !== undefined ? { value: valueStr } : {}),
  };

  for (const [pinName, target] of Object.entries(pinBindings)) {
    if (!pins.includes(pinName)) pins.push(pinName);
    let netObj: NetObject | undefined;
    if (isNetObject(target)) {
      netObj = target;
    } else if (typeof target === "string" && target.trim() !== "") {
      netObj = registerNet(state, target, "net");
    }
    if (netObj) {
      connections[pinName] = netObj.name;
      const qualifiedPin = `${fullName}.${pinName}`;
      state.pinNetMap.set(qualifiedPin, netObj.name);
      const netEntry = state.netsByName.get(netObj.name);
      if (netEntry && !netEntry.pins.includes(qualifiedPin)) {
        netEntry.pins.push(qualifiedPin);
      }
      compObj[pinName] = netObj;
    }
  }

  const resolvedFootprint = footprint.trim() || inferDefaultZenerFootprint(kind, pins.length);
  const comp: ZenerComponent = {
    refDes: fullName,
    name: fullName,
    kind,
    footprint: resolvedFootprint,
    ...(valueStr !== undefined ? { value: valueStr } : {}),
    ...(physVal !== undefined ? { physicalValue: physVal } : {}),
    ...(mpn !== undefined ? { mpn } : {}),
    pins,
    connections,
    properties: extraProps,
    modulePath: [...state.moduleStack],
  };
  state.components.push(comp);
  return compObj;
}

function normalizeGenericKindAndPins(
  kind: string,
  posArgs: unknown[],
  kwArgs: Record<string, unknown>,
  seqRef: { count: number },
): {
  name: string;
  footprint: string;
  value: unknown;
  mpn: string | undefined;
  pins: Record<string, unknown>;
  extraProps: Record<string, string | number | boolean>;
} {
  const rawName = kwArgs["name"] ?? posArgs[0];
  const name =
    typeof rawName === "string" && rawName.trim() !== ""
      ? rawName.trim()
      : `${kind.charAt(0).toUpperCase()}${++seqRef.count}`;

  const value = kwArgs["value"] ?? kwArgs["resistance"] ?? kwArgs["capacitance"] ?? kwArgs["inductance"] ?? posArgs[1];
  const footprint = String(kwArgs["package"] ?? kwArgs["footprint"] ?? "");
  const mpn = typeof kwArgs["mpn"] === "string" ? kwArgs["mpn"] : undefined;

  const pins: Record<string, unknown> = {};
  if (typeof kwArgs["pins"] === "object" && kwArgs["pins"] !== null && !Array.isArray(kwArgs["pins"])) {
    for (const [k, v] of Object.entries(kwArgs["pins"] as Record<string, unknown>)) {
      pins[k] = v;
    }
  }

  const reservedKeys = new Set([
    "name",
    "value",
    "resistance",
    "capacitance",
    "inductance",
    "package",
    "footprint",
    "mpn",
    "pins",
    "properties",
    "symbol",
    "dnp",
  ]);

  const extraProps: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(kwArgs)) {
    if (reservedKeys.has(k)) continue;
    if (isNetObject(v)) {
      pins[k] = v;
    } else if (/^(?:P\d+|A|K|IN|OUT|GND|VCC|VDD|SDA|SCL|EN|RST|CLK|D\d+|pin_?\d+)$/i.test(k) && typeof v === "string") {
      pins[k] = v;
    } else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      extraProps[k] = v;
    }
  }

  // Provide default 2-pin placeholders if none bound yet for generic passives
  if (Object.keys(pins).length === 0 && kind !== "Component") {
    if (kind === "Diode" || kind === "LED") {
      if (kwArgs["A"] !== undefined) pins["A"] = kwArgs["A"];
      if (kwArgs["K"] !== undefined) pins["K"] = kwArgs["K"];
    }
  }

  return { name, footprint, value, mpn, pins, extraProps };
}

function buildModuleEnvironment(
  state: ElaboratorSharedState,
  prefix: string,
  overrideIos: Record<string, unknown>,
  overrideConfigs: Record<string, unknown>,
): EnvScope {
  const env: EnvScope = new Map<string, unknown>();
  const seqRef = { count: 0 };

  const lookupScope = (name: string): unknown => env.get(name);
  void lookupScope;

  // Net / Power / Ground
  env.set(
    "Net",
    makeBuiltin("Net", (pos) => {
      const name = pos[0] !== undefined ? String(pos[0]) : `N_${++state.autoNetSeq}`;
      return registerNet(state, name, "net");
    }),
  );

  env.set(
    "Power",
    makeBuiltin("Power", (pos, kw) => {
      const name = pos[0] !== undefined ? String(pos[0]) : String(kw["name"] ?? "VCC");
      const rawV = kw["voltage"] ?? pos[1];
      const volt =
        typeof rawV === "number"
          ? rawV
          : isPhysicalValue(rawV)
            ? rawV.nominal
            : typeof rawV === "string"
              ? parseZenerPhysicalValue(rawV)?.nominal
              : undefined;
      return registerNet(state, name, "power", volt);
    }),
  );

  env.set(
    "Ground",
    makeBuiltin("Ground", (pos, kw) => {
      const name = pos[0] !== undefined ? String(pos[0]) : String(kw["name"] ?? "GND");
      return registerNet(state, name, "ground", 0);
    }),
  );

  // io() and config()
  env.set(
    "io",
    makeBuiltin("io", (pos, kw) => {
      const name = String(pos[0] ?? kw["name"] ?? `io_${state.ios.length + 1}`);
      const ty = pos[1] ?? kw["type"];
      const direction = typeof kw["direction"] === "string" ? kw["direction"] : undefined;
      const supplied = overrideIos[name] ?? kw["default"];
      let resolved: unknown = supplied;
      let typeLabel = "Net";

      if (isNetObject(supplied)) {
        resolved = supplied;
        typeLabel = supplied.kind;
      } else if (isCallable(ty) && ty.name === "Ground") {
        typeLabel = "Ground";
        resolved = registerNet(state, typeof supplied === "string" ? supplied : name.toUpperCase(), "ground", 0);
      } else if (isCallable(ty) && ty.name === "Power") {
        typeLabel = "Power";
        resolved = registerNet(state, typeof supplied === "string" ? supplied : name.toUpperCase(), "power");
      } else {
        resolved = registerNet(state, typeof supplied === "string" ? supplied : name, "net");
      }

      state.ios.push({
        name,
        type: typeLabel,
        ...(direction !== undefined ? { direction } : {}),
        ...(isNetObject(resolved) ? { netName: resolved.name } : {}),
      });
      return resolved;
    }),
  );

  env.set(
    "config",
    makeBuiltin("config", (pos, kw) => {
      const name = String(pos[0] ?? kw["name"] ?? `cfg_${state.configs.length + 1}`);
      const ty = pos[1] ?? kw["type"];
      const defaultValue = kw["default"] ?? pos[2] ?? null;
      const resolvedValue = name in overrideConfigs ? overrideConfigs[name] : defaultValue;
      const typeLabel = isCallable(ty) ? ty.name : typeof ty === "string" ? ty : typeof defaultValue;
      state.configs.push({ name, type: typeLabel, defaultValue, resolvedValue });
      return resolvedValue;
    }),
  );

  // Component and generic stdlib constructors
  const makeComponentCtor = (kind: string) =>
    makeBuiltin(kind, (pos, kw, line) => {
      const norm = normalizeGenericKindAndPins(kind, pos, kw, seqRef);
      return registerComponent(
        state,
        prefix,
        norm.name,
        kind,
        norm.footprint,
        norm.value,
        norm.mpn,
        norm.pins,
        norm.extraProps,
        line,
      );
    });

  env.set("Component", makeComponentCtor("Component"));
  env.set("Resistor", makeComponentCtor("Resistor"));
  env.set("Capacitor", makeComponentCtor("Capacitor"));
  env.set("Inductor", makeComponentCtor("Inductor"));
  env.set("Diode", makeComponentCtor("Diode"));
  env.set("LED", makeComponentCtor("LED"));
  env.set("Led", makeComponentCtor("LED"));
  env.set("Crystal", makeComponentCtor("Crystal"));

  // Interfaces (I2C, SPI, UART, USB, DiffPair, interface)
  const makeInterfaceCtor = (kind: string, defaultFields: string[]) =>
    makeBuiltin(kind, (pos, kw) => {
      const baseName = String(pos[0] ?? kw["name"] ?? kind.toLowerCase());
      const fields: Record<string, unknown> = {};
      for (const f of defaultFields) {
        fields[f] = kw[f] ?? registerNet(state, `${baseName}_${f}`, "net");
      }
      for (const [k, v] of Object.entries(kw)) {
        if (k === "name") continue;
        fields[k] = v;
      }
      return { __zenType: "interface", name: baseName, kind, fields } satisfies InterfaceObject;
    });

  env.set("I2C", makeInterfaceCtor("I2C", ["SDA", "SCL"]));
  env.set("SPI", makeInterfaceCtor("SPI", ["MOSI", "MISO", "SCK", "CS"]));
  env.set("UART", makeInterfaceCtor("UART", ["TX", "RX"]));
  env.set("USB", makeInterfaceCtor("USB", ["DP", "DM", "VBUS", "GND"]));
  env.set("DiffPair", makeInterfaceCtor("DiffPair", ["P", "N"]));
  env.set("interface", makeInterfaceCtor("Interface", []));

  // Module(path) -> callable submodule instantiator
  env.set(
    "Module",
    makeBuiltin("Module", (pos, _kw, line) => {
      const modPath = String(pos[0] ?? "");
      const source = state.files[modPath] ?? state.files[modPath.replace(/^\.\//, "")];
      if (source === undefined) {
        state.diagnostics.push({
          code: ZenerErrorCode.UNRESOLVED_LOAD.code,
          severity: "error",
          message: ZenerErrorCode.UNRESOLVED_LOAD.message(modPath),
          span: { startOffset: 0, endOffset: 0, line },
        });
        return makeBuiltin("MissingModule", () => ({}));
      }
      return makeBuiltin(`Module(${modPath})`, (mPos, mKw, mLine) => {
        const subName = String(mKw["name"] ?? mPos[0] ?? `sub_${++seqRef.count}`);
        const nextPrefix = prefix ? `${prefix}_${subName}` : subName;
        const subIos: Record<string, unknown> = {};
        const subConfigs: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(mKw)) {
          if (k === "name") continue;
          if (isNetObject(v) || isInterfaceObject(v)) subIos[k] = v;
          else subConfigs[k] = v;
        }
        state.moduleStack.push(subName);
        try {
          return evaluateModuleSource(source, state, nextPrefix, subIos, subConfigs, 0, mLine);
        } finally {
          state.moduleStack.pop();
        }
      });
    }),
  );

  // Design checks & diagnostics
  env.set(
    "check",
    makeBuiltin("check", (pos, kw, line) => {
      const passed = isTruthy(pos[0]);
      const message = String(pos[1] ?? kw["message"] ?? "Design check failed");
      state.checks.push({ passed, message, line });
      if (!passed) {
        state.diagnostics.push({
          code: ZenerErrorCode.CHECK_FAILED.code,
          severity: "error",
          message: ZenerErrorCode.CHECK_FAILED.message(message),
          span: { startOffset: 0, endOffset: 0, line },
        });
      }
      return passed;
    }),
  );
  env.set(
    "warn",
    makeBuiltin("warn", (pos, _kw, line) => {
      state.diagnostics.push({
        code: "Z4000",
        severity: "warning",
        message: String(pos[0] ?? "Warning"),
        span: { startOffset: 0, endOffset: 0, line },
      });
      return null;
    }),
  );
  env.set(
    "error",
    makeBuiltin("error", (pos, _kw, line) => {
      const msg = String(pos[0] ?? "Error");
      state.diagnostics.push({
        code: ZenerErrorCode.EVALUATION_ERROR.code,
        severity: "error",
        message: ZenerErrorCode.EVALUATION_ERROR.message(msg),
        span: { startOffset: 0, endOffset: 0, line },
      });
      return null;
    }),
  );

  // Starlark built-in functions
  env.set(
    "range",
    makeBuiltin("range", (pos) => {
      let start = 0;
      let stop = 0;
      let step = 1;
      if (pos.length === 1) stop = Number(pos[0]);
      else if (pos.length >= 2) {
        start = Number(pos[0]);
        stop = Number(pos[1]);
        if (pos[2] !== undefined) step = Number(pos[2]);
      }
      if (!Number.isFinite(start) || !Number.isFinite(stop) || !Number.isFinite(step) || step === 0) return [];
      const out: number[] = [];
      for (let v = start; step > 0 ? v < stop : v > stop; v += step) {
        out.push(v);
        if (out.length >= state.maxLoopIterations) break;
      }
      return out;
    }),
  );
  env.set(
    "len",
    makeBuiltin("len", (pos) => {
      const v = pos[0];
      if (typeof v === "string" || Array.isArray(v)) return v.length;
      if (typeof v === "object" && v !== null) return Object.keys(v).length;
      return 0;
    }),
  );
  env.set(
    "str",
    makeBuiltin("str", (pos) => (pos[0] === undefined || pos[0] === null ? "None" : String(pos[0]))),
  );
  env.set(
    "int",
    makeBuiltin("int", (pos) => Math.trunc(Number(pos[0] ?? 0))),
  );
  env.set(
    "float",
    makeBuiltin("float", (pos) => Number(pos[0] ?? 0)),
  );
  env.set(
    "bool",
    makeBuiltin("bool", (pos) => isTruthy(pos[0])),
  );
  env.set(
    "abs",
    makeBuiltin("abs", (pos) => Math.abs(Number(pos[0] ?? 0))),
  );
  env.set(
    "min",
    makeBuiltin("min", (pos) => {
      const items = pos.length === 1 && Array.isArray(pos[0]) ? pos[0] : pos;
      return items.length ? Math.min(...items.map(Number)) : 0;
    }),
  );
  env.set(
    "max",
    makeBuiltin("max", (pos) => {
      const items = pos.length === 1 && Array.isArray(pos[0]) ? pos[0] : pos;
      return items.length ? Math.max(...items.map(Number)) : 0;
    }),
  );
  env.set(
    "enumerate",
    makeBuiltin("enumerate", (pos) => {
      const arr = Array.isArray(pos[0]) ? pos[0] : [];
      const start = Number(pos[1] ?? 0);
      return arr.map((item, idx) => [start + idx, item]);
    }),
  );
  env.set(
    "zip",
    makeBuiltin("zip", (pos) => {
      const lists = pos.map((a) => (Array.isArray(a) ? a : []));
      if (lists.length === 0) return [];
      const n = Math.min(...lists.map((l) => l.length));
      const out: unknown[][] = [];
      for (let i = 0; i < n; i++) out.push(lists.map((l) => l[i]));
      return out;
    }),
  );
  env.set(
    "sorted",
    makeBuiltin("sorted", (pos, kw) => {
      const arr = Array.isArray(pos[0]) ? [...pos[0]] : [];
      arr.sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
      if (kw["reverse"]) arr.reverse();
      return arr;
    }),
  );
  env.set(
    "reversed",
    makeBuiltin("reversed", (pos) => (Array.isArray(pos[0]) ? [...pos[0]].reverse() : [])),
  );
  env.set(
    "list",
    makeBuiltin("list", (pos) => (Array.isArray(pos[0]) ? [...pos[0]] : [])),
  );
  env.set(
    "tuple",
    makeBuiltin("tuple", (pos) => (Array.isArray(pos[0]) ? [...pos[0]] : [])),
  );
  env.set(
    "dict",
    makeBuiltin("dict", (_pos, kw) => ({ ...kw })),
  );
  env.set(
    "struct",
    makeBuiltin("struct", (_pos, kw) => ({ ...kw })),
  );
  env.set(
    "enum",
    makeBuiltin("enum", (pos) => {
      const out: Record<string, string> = {};
      for (const item of pos) out[String(item)] = String(item);
      return out;
    }),
  );
  env.set(
    "hasattr",
    makeBuiltin("hasattr", (pos) => {
      const obj = pos[0];
      const attr = String(pos[1] ?? "");
      if (isInterfaceObject(obj)) return attr in obj.fields;
      return typeof obj === "object" && obj !== null && attr in obj;
    }),
  );
  env.set(
    "getattr",
    makeBuiltin("getattr", (pos) => {
      const obj = pos[0];
      const attr = String(pos[1] ?? "");
      if (isInterfaceObject(obj) && attr in obj.fields) return obj.fields[attr];
      if (typeof obj === "object" && obj !== null && attr in obj) {
        return (obj as Record<string, unknown>)[attr];
      }
      return pos[2] ?? null;
    }),
  );
  env.set(
    "print",
    makeBuiltin("print", () => null),
  );

  // Built-in unit constructors available directly or via @stdlib/units.zen
  for (const [uName, uFn] of Object.entries(ZENER_STDLIB_UNITS)) {
    env.set(
      uName,
      makeBuiltin(uName, (pos) => uFn(Number(pos[0] ?? 0))),
    );
  }

  return env;
}

function resolveStdlibLoad(
  loadPath: string,
  rootEnv: EnvScope,
  state: ElaboratorSharedState,
  line: number,
): Record<string, unknown> | null {
  const norm = loadPath.trim();
  if (norm === "@stdlib/units.zen" || norm.endsWith("/units.zen")) {
    const mod: Record<string, unknown> = {};
    for (const k of Object.keys(ZENER_STDLIB_UNITS)) {
      mod[k] = rootEnv.get(k);
    }
    return mod;
  }
  if (norm === "@stdlib/interfaces.zen" || norm.endsWith("/interfaces.zen")) {
    return {
      Net: rootEnv.get("Net"),
      Power: rootEnv.get("Power"),
      Ground: rootEnv.get("Ground"),
      I2C: rootEnv.get("I2C"),
      SPI: rootEnv.get("SPI"),
      UART: rootEnv.get("UART"),
      USB: rootEnv.get("USB"),
      DiffPair: rootEnv.get("DiffPair"),
    };
  }
  const genericMap: Record<string, string> = {
    "@stdlib/generics/Resistor.zen": "Resistor",
    "@stdlib/generics/Capacitor.zen": "Capacitor",
    "@stdlib/generics/Inductor.zen": "Inductor",
    "@stdlib/generics/Diode.zen": "Diode",
    "@stdlib/generics/Led.zen": "LED",
    "@stdlib/generics/LED.zen": "LED",
    "@stdlib/generics/Crystal.zen": "Crystal",
  };
  if (norm in genericMap) {
    const sym = genericMap[norm]!;
    return { [sym]: rootEnv.get(sym), Led: rootEnv.get("LED"), LED: rootEnv.get("LED") };
  }

  const fileSource = state.files[norm] ?? state.files[norm.replace(/^\.\//, "")];
  if (fileSource !== undefined) {
    return evaluateModuleSource(fileSource, state, "", {}, {}, 0, line);
  }

  return null;
}

function resolveAttr(obj: unknown, attr: string, line: number): unknown {
  if (isInterfaceObject(obj)) {
    if (attr in obj.fields) return obj.fields[attr];
  }
  if (typeof obj === "string") {
    if (attr === "upper") return makeBuiltin("str.upper", () => obj.toUpperCase());
    if (attr === "lower") return makeBuiltin("str.lower", () => obj.toLowerCase());
    if (attr === "strip") return makeBuiltin("str.strip", () => obj.trim());
    if (attr === "replace") {
      return makeBuiltin("str.replace", (pos) => obj.split(String(pos[0] ?? "")).join(String(pos[1] ?? "")));
    }
    if (attr === "split") {
      return makeBuiltin("str.split", (pos) =>
        pos[0] !== undefined ? obj.split(String(pos[0])) : obj.trim().split(/\s+/),
      );
    }
    if (attr === "join") {
      return makeBuiltin("str.join", (pos) => (Array.isArray(pos[0]) ? pos[0].map(String).join(obj) : ""));
    }
    if (attr === "startswith") return makeBuiltin("str.startswith", (pos) => obj.startsWith(String(pos[0] ?? "")));
    if (attr === "endswith") return makeBuiltin("str.endswith", (pos) => obj.endsWith(String(pos[0] ?? "")));
    if (attr === "format") {
      return makeBuiltin("str.format", (pos, kw) => {
        let idx = 0;
        return obj.replace(/\{([^}]*)\}/g, (_m, key: string) => {
          if (key === "") return String(pos[idx++] ?? "");
          if (/^\d+$/.test(key)) return String(pos[Number(key)] ?? "");
          return String(kw[key] ?? "");
        });
      });
    }
  }
  if (Array.isArray(obj)) {
    if (attr === "append")
      return makeBuiltin("list.append", (pos) => {
        obj.push(pos[0]);
        return null;
      });
    if (attr === "extend")
      return makeBuiltin("list.extend", (pos) => {
        if (Array.isArray(pos[0])) obj.push(...pos[0]);
        return null;
      });
  }
  if (typeof obj === "object" && obj !== null && !Array.isArray(obj)) {
    const rec = obj as Record<string, unknown>;
    if (attr in rec) return rec[attr];
    if (attr === "get")
      return makeBuiltin("dict.get", (pos) => (String(pos[0]) in rec ? rec[String(pos[0])] : (pos[1] ?? null)));
    if (attr === "keys") return makeBuiltin("dict.keys", () => Object.keys(rec));
    if (attr === "values") return makeBuiltin("dict.values", () => Object.values(rec));
    if (attr === "items") return makeBuiltin("dict.items", () => Object.entries(rec));
  }
  throw new Error(`Attribute '${attr}' not found at line ${line}`);
}

function evalExpr(
  expr: ZenerExpr,
  env: EnvScope,
  rootEnv: EnvScope,
  state: ElaboratorSharedState,
  callDepth: number,
): unknown {
  tickStep(state, expr.line);

  switch (expr.kind) {
    case "number":
    case "string":
    case "boolean":
      return expr.value;
    case "none":
      return null;
    case "ident": {
      if (env.has(expr.name)) return env.get(expr.name);
      if (rootEnv.has(expr.name)) return rootEnv.get(expr.name);
      throw new Error(`Undefined identifier '${expr.name}' at line ${expr.line}`);
    }
    case "list":
    case "tuple":
      return expr.elements.map((e) => evalExpr(e, env, rootEnv, state, callDepth));
    case "dict": {
      const out: Record<string, unknown> = {};
      for (const entry of expr.entries) {
        const k = String(evalExpr(entry.key, env, rootEnv, state, callDepth));
        out[k] = evalExpr(entry.value, env, rootEnv, state, callDepth);
      }
      return out;
    }
    case "listcomp": {
      const iterVal = evalExpr(expr.iter, env, rootEnv, state, callDepth);
      if (!Array.isArray(iterVal)) {
        throw new Error(`List comprehension iterable is not a list at line ${expr.line}`);
      }
      const out: unknown[] = [];
      const childEnv = new Map(env);
      let count = 0;
      for (const item of iterVal) {
        if (++count > state.maxLoopIterations) {
          throw new SandboxBudgetError(`List comprehension exceeded ${state.maxLoopIterations} iterations`);
        }
        childEnv.set(expr.varName, item);
        if (expr.cond && !isTruthy(evalExpr(expr.cond, childEnv, rootEnv, state, callDepth))) continue;
        out.push(evalExpr(expr.expr, childEnv, rootEnv, state, callDepth));
      }
      return out;
    }
    case "unary": {
      const v = evalExpr(expr.operand, env, rootEnv, state, callDepth);
      if (expr.op === "-") return -Number(v);
      if (expr.op === "+") return +Number(v);
      return !isTruthy(v);
    }
    case "ifexpr": {
      const cond = isTruthy(evalExpr(expr.cond, env, rootEnv, state, callDepth));
      return evalExpr(cond ? expr.body : expr.elseBody, env, rootEnv, state, callDepth);
    }
    case "binary": {
      if (expr.op === "and") {
        const l = evalExpr(expr.left, env, rootEnv, state, callDepth);
        return isTruthy(l) ? evalExpr(expr.right, env, rootEnv, state, callDepth) : l;
      }
      if (expr.op === "or") {
        const l = evalExpr(expr.left, env, rootEnv, state, callDepth);
        return isTruthy(l) ? l : evalExpr(expr.right, env, rootEnv, state, callDepth);
      }
      const l = evalExpr(expr.left, env, rootEnv, state, callDepth);
      const r = evalExpr(expr.right, env, rootEnv, state, callDepth);
      switch (expr.op) {
        case "+":
          if (typeof l === "string" || typeof r === "string") return `${String(l)}${String(r)}`;
          if (Array.isArray(l) && Array.isArray(r)) return [...l, ...r];
          return Number(l) + Number(r);
        case "-":
          return Number(l) - Number(r);
        case "*":
          if (typeof l === "string" && typeof r === "number") return l.repeat(Math.max(0, Math.trunc(r)));
          return Number(l) * Number(r);
        case "/":
          return Number(l) / Number(r);
        case "//":
          return Math.floor(Number(l) / Number(r));
        case "%":
          if (typeof l === "string") {
            const vals = Array.isArray(r) ? r : [r];
            let idx = 0;
            return l.replace(/%[sdfr]/g, () => String(vals[idx++] ?? ""));
          }
          return Number(l) % Number(r);
        case "==":
          return l === r;
        case "!=":
          return l !== r;
        case "<":
          return Number(l) < Number(r);
        case "<=":
          return Number(l) <= Number(r);
        case ">":
          return Number(l) > Number(r);
        case ">=":
          return Number(l) >= Number(r);
        case "in":
          if (typeof r === "string") return r.includes(String(l));
          if (Array.isArray(r)) return r.includes(l);
          if (typeof r === "object" && r !== null) return String(l) in r;
          return false;
        case "not in":
          if (typeof r === "string") return !r.includes(String(l));
          if (Array.isArray(r)) return !r.includes(l);
          if (typeof r === "object" && r !== null) return !(String(l) in r);
          return true;
        default:
          throw new Error(`Unsupported binary operator '${expr.op}' at line ${expr.line}`);
      }
    }
    case "attr": {
      const obj = evalExpr(expr.object, env, rootEnv, state, callDepth);
      return resolveAttr(obj, expr.attr, expr.line);
    }
    case "index": {
      const obj = evalExpr(expr.object, env, rootEnv, state, callDepth);
      const idx = evalExpr(expr.index, env, rootEnv, state, callDepth);
      if (Array.isArray(obj) || typeof obj === "string") {
        const n = Number(idx);
        const norm = n < 0 ? obj.length + n : n;
        return obj[norm];
      }
      if (typeof obj === "object" && obj !== null) {
        return (obj as Record<string, unknown>)[String(idx)];
      }
      return undefined;
    }
    case "call": {
      const callee = evalExpr(expr.callee, env, rootEnv, state, callDepth);
      const posArgs: unknown[] = [];
      const kwArgs: Record<string, unknown> = {};
      for (const arg of expr.args) {
        const val = evalExpr(arg.value, env, rootEnv, state, callDepth);
        if (arg.name !== undefined) kwArgs[arg.name] = val;
        else posArgs.push(val);
      }

      if (!isCallable(callee)) {
        throw new Error(`Value is not callable at line ${expr.line}`);
      }
      if (callee.__zenType === "builtin" && callee.fn) {
        return callee.fn(posArgs, kwArgs, expr.line);
      }

      if (callDepth + 1 > state.maxCallDepth) {
        throw new SandboxBudgetError(`Exceeded maximum call depth (${state.maxCallDepth}) at line ${expr.line}`);
      }
      const fnEnv = new Map(callee.closure ?? rootEnv);
      const params = callee.params ?? [];
      for (let i = 0; i < params.length; i++) {
        const param = params[i]!;
        if (i < posArgs.length) {
          fnEnv.set(param.name, posArgs[i]);
        } else if (param.name in kwArgs) {
          fnEnv.set(param.name, kwArgs[param.name]);
        } else if (param.defaultValue) {
          fnEnv.set(param.name, evalExpr(param.defaultValue, callee.closure ?? rootEnv, rootEnv, state, callDepth + 1));
        } else {
          fnEnv.set(param.name, null);
        }
      }
      try {
        execStatements(callee.body ?? [], fnEnv, rootEnv, state, callDepth + 1);
      } catch (sig) {
        if (sig instanceof ReturnSignal) return sig.value;
        throw sig;
      }
      return null;
    }
  }
}

function assignTarget(
  target: ZenerExpr,
  op: "=" | "+=" | "-=" | "*=",
  value: unknown,
  env: EnvScope,
  rootEnv: EnvScope,
  state: ElaboratorSharedState,
  callDepth: number,
): void {
  const applyOp = (cur: unknown): unknown => {
    if (op === "=") return value;
    if (op === "+=") {
      if (typeof cur === "string") return `${cur}${String(value)}`;
      if (Array.isArray(cur) && Array.isArray(value)) return [...cur, ...value];
      return Number(cur) + Number(value);
    }
    if (op === "-=") return Number(cur) - Number(value);
    return Number(cur) * Number(value);
  };

  if (target.kind === "ident") {
    const cur = env.has(target.name) ? env.get(target.name) : rootEnv.get(target.name);
    env.set(target.name, applyOp(cur));
    return;
  }
  if (target.kind === "index") {
    const container = evalExpr(target.object, env, rootEnv, state, callDepth);
    const key = evalExpr(target.index, env, rootEnv, state, callDepth);
    if (Array.isArray(container)) {
      const idx = Number(key);
      container[idx] = applyOp(container[idx]);
      return;
    }
    if (typeof container === "object" && container !== null) {
      const rec = container as Record<string, unknown>;
      const k = String(key);
      rec[k] = applyOp(rec[k]);
      return;
    }
  }
  if (target.kind === "attr") {
    const container = evalExpr(target.object, env, rootEnv, state, callDepth);
    if (typeof container === "object" && container !== null) {
      const rec = container as Record<string, unknown>;
      rec[target.attr] = applyOp(rec[target.attr]);
      return;
    }
  }
  throw new Error(`Invalid assignment target at line ${target.line}`);
}

function execStatements(
  stmts: ZenerStmt[],
  env: EnvScope,
  rootEnv: EnvScope,
  state: ElaboratorSharedState,
  callDepth: number,
): void {
  for (const stmt of stmts) {
    tickStep(state, stmt.line);

    switch (stmt.kind) {
      case "pass":
        break;
      case "return": {
        const val = stmt.value ? evalExpr(stmt.value, env, rootEnv, state, callDepth) : null;
        throw new ReturnSignal(val);
      }
      case "load": {
        state.loads.push({
          path: stmt.path,
          symbols: stmt.bindings.map((b) => b.local),
          line: stmt.line,
        });
        const mod = resolveStdlibLoad(stmt.path, rootEnv, state, stmt.line);
        if (!mod) {
          state.diagnostics.push({
            code: ZenerErrorCode.UNRESOLVED_LOAD.code,
            severity: "warning",
            message: ZenerErrorCode.UNRESOLVED_LOAD.message(stmt.path),
            span: { startOffset: 0, endOffset: 0, line: stmt.line },
          });
          break;
        }
        for (const b of stmt.bindings) {
          if (b.exported in mod) {
            env.set(b.local, mod[b.exported]);
          } else if (rootEnv.has(b.exported)) {
            env.set(b.local, rootEnv.get(b.exported));
          }
        }
        break;
      }
      case "def": {
        state.functions.push({
          name: stmt.name,
          params: stmt.params.map((p) => p.name),
          line: stmt.line,
        });
        env.set(stmt.name, {
          __zenType: "user_fn",
          name: stmt.name,
          params: stmt.params,
          body: stmt.body,
          closure: env,
        } satisfies CallableValue);
        break;
      }
      case "assign": {
        const val = evalExpr(stmt.value, env, rootEnv, state, callDepth);
        assignTarget(stmt.target, stmt.op, val, env, rootEnv, state, callDepth);
        break;
      }
      case "expr": {
        evalExpr(stmt.expr, env, rootEnv, state, callDepth);
        break;
      }
      case "for": {
        const iterVal = evalExpr(stmt.iter, env, rootEnv, state, callDepth);
        const items = Array.isArray(iterVal)
          ? iterVal
          : typeof iterVal === "object" && iterVal !== null
            ? Object.keys(iterVal)
            : [];
        let loopCount = 0;
        for (const item of items) {
          if (++loopCount > state.maxLoopIterations) {
            throw new SandboxBudgetError(
              `Exceeded maximum loop iteration budget (${state.maxLoopIterations}) at line ${stmt.line}`,
            );
          }
          if (stmt.targets.length === 1) {
            env.set(stmt.targets[0]!, item);
          } else if (Array.isArray(item)) {
            for (let t = 0; t < stmt.targets.length; t++) {
              env.set(stmt.targets[t]!, item[t]);
            }
          }
          execStatements(stmt.body, env, rootEnv, state, callDepth);
        }
        break;
      }
      case "if": {
        for (const branch of stmt.branches) {
          if (!branch.cond || isTruthy(evalExpr(branch.cond, env, rootEnv, state, callDepth))) {
            execStatements(branch.body, env, rootEnv, state, callDepth);
            break;
          }
        }
        break;
      }
    }
  }
}

function evaluateModuleSource(
  source: string,
  state: ElaboratorSharedState,
  prefix: string,
  overrideIos: Record<string, unknown>,
  overrideConfigs: Record<string, unknown>,
  callDepth: number,
  fromLine: number,
): Record<string, unknown> {
  const ast = parseZener(source);
  for (const d of ast.diagnostics) {
    state.diagnostics.push(d);
  }
  const env = buildModuleEnvironment(state, prefix, overrideIos, overrideConfigs);
  try {
    execStatements(ast.statements, env, env, state, callDepth);
  } catch (err) {
    if (err instanceof SandboxBudgetError) {
      state.diagnostics.push({
        code: ZenerErrorCode.SANDBOX_BUDGET_EXCEEDED.code,
        severity: "error",
        message: ZenerErrorCode.SANDBOX_BUDGET_EXCEEDED.message(err.message),
        span: { startOffset: 0, endOffset: 0, line: fromLine || 1 },
      });
    } else if (!(err instanceof ReturnSignal)) {
      const msg = err instanceof Error ? err.message : String(err);
      state.diagnostics.push({
        code: ZenerErrorCode.EVALUATION_ERROR.code,
        severity: "error",
        message: ZenerErrorCode.EVALUATION_ERROR.message(msg),
        span: { startOffset: 0, endOffset: 0, line: fromLine || 1 },
      });
    }
  }

  const exports: Record<string, unknown> = {};
  for (const [k, v] of env.entries()) {
    if (!isCallable(v) || v.__zenType === "user_fn") {
      exports[k] = v;
    }
  }
  return exports;
}

/**
 * Evaluates a Diode Zener (`.zen`) Starlark module inside a deterministic,
 * bounded sandbox and produces an elaborated netlist, BOM, and diagnostics.
 */
export function evaluateZener(source: string, options?: ZenerEvalOptions): ZenerElaborationResult {
  const moduleName = options?.moduleName?.trim() || "ZenerBoard";
  const state: ElaboratorSharedState = {
    moduleName,
    components: [],
    netsByName: new Map<string, ZenerNet>(),
    pinNetMap: new Map<string, string>(),
    ios: [],
    configs: [],
    checks: [],
    loads: [],
    functions: [],
    diagnostics: [],
    files: options?.files ?? {},
    moduleStack: [moduleName],
    stepsExecuted: 0,
    maxSteps: options?.maxSteps ?? 50_000,
    maxLoopIterations: options?.maxLoopIterations ?? 4_096,
    maxCallDepth: options?.maxCallDepth ?? 64,
    autoNetSeq: 0,
    seenComponentNames: new Set<string>(),
  };

  const exports = evaluateModuleSource(source, state, "", options?.ios ?? {}, options?.configs ?? {}, 0, 1);

  const netlistComponents: NetlistComponent[] = state.components.map((c) => ({
    name: c.refDes,
    pins: [...c.pins],
    placement: {
      footprint: c.footprint || null,
      layer: "TopCopper",
      x: 0,
      y: 0,
      angle: 0,
    },
  }));

  const nets = Array.from(state.netsByName.values());
  const netlistNets: Net[] = nets.map((n) => ({
    id: n.id,
    pins: n.pins.map((p): NetlistPin => {
      const dotIdx = p.indexOf(".");
      const component = dotIdx >= 0 ? p.slice(0, dotIdx) : p;
      const localName = dotIdx >= 0 ? p.slice(dotIdx + 1) : "1";
      return { name: p, component, localName };
    }),
  }));

  const netlist: NetlistGraph = {
    components: netlistComponents,
    nets: netlistNets,
    totalPins: state.components.reduce((acc, c) => acc + c.pins.length, 0),
    totalConnections: state.pinNetMap.size,
  };

  const bom: Record<string, BomEntry> = {};
  for (const comp of state.components) {
    const val = comp.value ?? comp.kind;
    bom[comp.refDes] = {
      refDes: comp.refDes,
      value: val,
      footprint: comp.footprint,
      ...(comp.mpn !== undefined ? { mpn: comp.mpn } : {}),
    };
  }

  return {
    moduleName,
    netlist,
    components: state.components,
    nets,
    pinNetMap: state.pinNetMap,
    bom,
    ios: state.ios,
    configs: state.configs,
    checks: state.checks,
    loads: state.loads,
    functions: state.functions,
    diagnostics: state.diagnostics,
    stepsExecuted: state.stepsExecuted,
    exports,
  };
}
